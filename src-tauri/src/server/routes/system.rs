use crate::byok::{
    delete_keychain_secret, get_keychain_secret, list_all_provider_statuses, read_provider_status,
    set_keychain_secret, test_provider_key, ByokProvider, ByokProviderStatus, ByokTestResult,
};
use crate::config::{app_data_dir, config_path, db_path, save_config, save_config_to_path, AppConfig};
use crate::db::Database;
use crate::library::scanner::AUDIO_EXTS;
use crate::server::is_direct_local_request;
use crate::server::routes::audit::OptionalPeerAddr;
use crate::server::routes::downloads::build_share_health;
use crate::server::state::{ApiError, AppState};
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use regex::Regex;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::io::{Cursor, Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use walkdir::WalkDir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

pub const BACKUP_SCHEMA_VERSION: u32 = 1;
pub const MAX_BACKUP_ARCHIVE_BYTES: usize = 256 * 1024 * 1024;
const MAX_BACKUP_UNCOMPRESSED_BYTES: u64 = 512 * 1024 * 1024;
const MAX_MANIFEST_JSON_BYTES: u64 = 256 * 1024;
const MAX_CONFIG_TOML_BYTES: u64 = 1024 * 1024;
const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";

fn ensure_local_only(
    st: &AppState,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    feature: &str,
) -> Option<Response> {
    let server_port = st.cfg.read().unwrap().server_port;
    if is_direct_local_request(peer, headers, server_port) {
        None
    } else {
        Some(
            (
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "error": "local_only",
                    "message": format!("{} is only available from local desktop.", feature),
                })),
            )
                .into_response(),
        )
    }
}

// ============================================================================
// 1. OS-Native BYOK Integrations API (Strictly Loopback-Only)
// ============================================================================

#[derive(Serialize)]
pub struct ByokListResponse {
    pub providers: Vec<ByokProviderStatus>,
}

pub async fn list_byok_providers(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> Response {
    if let Some(denied) = ensure_local_only(&st, &headers, peer, "BYOK integrations") {
        return denied;
    }
    let cfg = st.cfg.read().unwrap().clone();
    let providers = tokio::task::spawn_blocking(move || list_all_provider_statuses(&cfg))
        .await
        .unwrap_or_default();
    Json(ByokListResponse { providers }).into_response()
}

#[derive(Deserialize, Default)]
pub struct UpdateByokBody {
    pub enabled: Option<bool>,
    pub api_key: Option<String>,
}

pub async fn update_byok_provider(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    AxumPath(provider_raw): AxumPath<String>,
    Json(body): Json<UpdateByokBody>,
) -> Result<Response, ApiError> {
    if let Some(denied) = ensure_local_only(&st, &headers, peer, "BYOK integrations") {
        return Ok(denied);
    }
    let Some(provider) = ByokProvider::parse(&provider_raw) else {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "unsupported_provider" })),
        )
            .into_response());
    };

    if let Some(raw_key) = body.api_key {
        let trimmed = raw_key.trim().to_string();
        if !trimmed.is_empty() {
            tokio::task::spawn_blocking(move || set_keychain_secret(provider, &trimmed))
                .await
                .map_err(|e| anyhow::anyhow!("keychain task panicked: {}", e))??;
        }
    }

    let (cfg_snapshot, should_save) = {
        let mut cfg = st.cfg.write().unwrap();
        let mut changed = false;
        if let Some(enabled) = body.enabled {
            cfg.byok.set_enabled(provider.as_str(), enabled);
            changed = true;
        }
        (cfg.clone(), changed)
    };
    if should_save {
        let cfg_save = cfg_snapshot.clone();
        tokio::task::spawn_blocking(move || save_config(&cfg_save))
            .await
            .map_err(|e| anyhow::anyhow!("config save task panicked: {}", e))??;
    }

    let status = tokio::task::spawn_blocking(move || read_provider_status(&cfg_snapshot, provider))
        .await
        .map_err(|e| anyhow::anyhow!("keychain status task panicked: {}", e))?;

    Ok(Json(status).into_response())
}

pub async fn delete_byok_provider(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    AxumPath(provider_raw): AxumPath<String>,
) -> Result<Response, ApiError> {
    if let Some(denied) = ensure_local_only(&st, &headers, peer, "BYOK integrations") {
        return Ok(denied);
    }
    let Some(provider) = ByokProvider::parse(&provider_raw) else {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "unsupported_provider" })),
        )
            .into_response());
    };

    tokio::task::spawn_blocking(move || delete_keychain_secret(provider))
        .await
        .map_err(|e| anyhow::anyhow!("keychain delete task panicked: {}", e))??;

    let cfg_snapshot = {
        let mut cfg = st.cfg.write().unwrap();
        cfg.byok.set_enabled(provider.as_str(), false);
        cfg.clone()
    };
    let cfg_save = cfg_snapshot.clone();
    tokio::task::spawn_blocking(move || save_config(&cfg_save))
        .await
        .map_err(|e| anyhow::anyhow!("config save task panicked: {}", e))??;

    let status = tokio::task::spawn_blocking(move || read_provider_status(&cfg_snapshot, provider))
        .await
        .map_err(|e| anyhow::anyhow!("keychain status task panicked: {}", e))?;

    Ok(Json(status).into_response())
}

#[derive(Deserialize, Default)]
pub struct TestByokBody {
    pub api_key: Option<String>,
}

pub async fn test_byok_provider(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    AxumPath(provider_raw): AxumPath<String>,
    body: Option<Json<TestByokBody>>,
) -> Result<Response, ApiError> {
    if let Some(denied) = ensure_local_only(&st, &headers, peer, "BYOK integrations") {
        return Ok(denied);
    }
    let Some(provider) = ByokProvider::parse(&provider_raw) else {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "unsupported_provider" })),
        )
            .into_response());
    };

    let override_key = body
        .and_then(|b| b.0.api_key)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let key = match override_key {
        Some(k) => Some(k),
        None => tokio::task::spawn_blocking(move || get_keychain_secret(provider))
            .await
            .map_err(|e| anyhow::anyhow!("keychain read task panicked: {}", e))??,
    };

    let result: ByokTestResult = match key {
        Some(k) => test_provider_key(st.catalog.http_client(), provider, &k).await,
        None => ByokTestResult {
            ok: false,
            message: format!("No {} key stored in OS keychain.", provider.display_name()),
        },
    };

    Ok(Json(result).into_response())
}

// ============================================================================
// 2. Sanitized Diagnostic Report API
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticLibraryStats {
    pub artists: i64,
    pub albums: i64,
    pub tracks: i64,
    pub corrupted_count: i64,
    pub suspect_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticSoulseekStats {
    pub port: u16,
    pub upnp_ok: bool,
    pub share_health_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticDbStats {
    pub file_size_bytes: u64,
    pub journal_mode: String,
    pub wal_mode: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticData {
    pub generated_at: String,
    pub os: String,
    pub arch: String,
    pub crate_version: String,
    pub rust_version: String,
    pub tauri_version: String,
    pub tray_backend: String,
    pub db: DiagnosticDbStats,
    pub library: DiagnosticLibraryStats,
    pub soulseek: DiagnosticSoulseekStats,
    pub byok_enabled_providers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticReportResponse {
    pub markdown: String,
    pub data: DiagnosticData,
}

fn win_user_path_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)[A-Z]:\\Users\\[^\s\\/"'`]+(?:\\[^\s"'`<>|]+)?"#).unwrap()
    })
}

fn unix_user_path_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?:/Users/|/home/)[^\s/"'`]+(?:/[^\s"'`<>|]+)?"#).unwrap()
    })
}

fn ipv4_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b(?:\d{1,3}\.){3}\d{1,3}\b").unwrap())
}

fn secret_kv_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:bearer\s+|api[_-]?key\s*[:=]\s*|token\s*[:=]\s*|password\s*[:=]\s*)[A-Za-z0-9._\-/+=]{4,}")
            .unwrap()
    })
}

fn replace_path_variants(mut text: String, path: &Path, placeholder: &str) -> String {
    let raw = path.to_string_lossy().to_string();
    let trimmed = raw.trim().trim_end_matches(['\\', '/']);
    if trimmed.is_empty() || trimmed == "." {
        return text;
    }
    let slash_variant = trimmed.replace('\\', "/");
    let backslash_variant = trimmed.replace('/', "\\");
    for variant in [trimmed.to_string(), slash_variant, backslash_variant] {
        if !variant.is_empty() && text.contains(&variant) {
            text = text.replace(&variant, placeholder);
        }
    }
    text
}

/// Strictly scrubs local filesystem paths, home directories, IPs, tokens, usernames, and secrets.
pub fn sanitize_diagnostic_text(raw: &str, cfg: &AppConfig, data_dir: &Path) -> String {
    let mut out = raw.to_string();
    if !cfg.library_path.trim().is_empty() {
        out = replace_path_variants(out, Path::new(&cfg.library_path), "<USER_MUSIC_DIR>");
    }
    out = replace_path_variants(out, data_dir, "<APP_DATA_DIR>");
    if let Some(home) = dirs::home_dir() {
        out = replace_path_variants(out, &home, "<USER_HOME>");
    }
    for secret in [
        cfg.remote_api_token.as_str(),
        cfg.slskd_api_key.as_str(),
        cfg.soulseek_password.as_str(),
        cfg.soulseek_username.as_str(),
    ] {
        let s = secret.trim();
        if s.len() >= 3 && out.contains(s) {
            out = out.replace(s, "<REDACTED>");
        }
    }
    out = win_user_path_regex()
        .replace_all(&out, "<USER_MUSIC_DIR>")
        .into_owned();
    out = unix_user_path_regex()
        .replace_all(&out, "<USER_MUSIC_DIR>")
        .into_owned();
    out = ipv4_regex().replace_all(&out, "<REDACTED_IP>").into_owned();
    out = secret_kv_regex()
        .replace_all(&out, "<REDACTED_SECRET>")
        .into_owned();
    out
}

pub fn render_diagnostic_markdown(data: &DiagnosticData, cfg: &AppConfig, data_dir: &Path) -> String {
    let byok_line = if data.byok_enabled_providers.is_empty() {
        "none".to_string()
    } else {
        data.byok_enabled_providers.join(", ")
    };
    let db_mb = (data.db.file_size_bytes as f64) / (1024.0 * 1024.0);
    let raw_md = format!(
        "# Crate Diagnostic Report\n\n\
         - **Generated (UTC):** {}\n\
         - **Crate Version:** {}\n\
         - **Platform:** {} ({})\n\
         - **Rust / Tauri:** {} / tauri {}\n\
         - **Tray Backend:** {}\n\
         - **Paths:** `<USER_MUSIC_DIR>` · `<APP_DATA_DIR>`\n\n\
         ## Database\n\
         - **Size:** {:.2} MiB ({} bytes)\n\
         - **Journal Mode:** {} (WAL active: {})\n\n\
         ## Library Totals\n\
         - **Artists:** {}\n\
         - **Albums:** {}\n\
         - **Tracks:** {}\n\
         - **Corrupted:** {}\n\
         - **Suspect:** {}\n\n\
         ## Soulseek\n\
         - **Listen Port:** {}\n\
         - **UPnP Mapped:** {}\n\
         - **Share Health:** {}\n\n\
         ## Enabled BYOK Providers (Names Only)\n\
         - **Active:** {}\n",
        data.generated_at,
        data.crate_version,
        data.os,
        data.arch,
        data.rust_version,
        data.tauri_version,
        data.tray_backend,
        db_mb,
        data.db.file_size_bytes,
        data.db.journal_mode,
        data.db.wal_mode,
        data.library.artists,
        data.library.albums,
        data.library.tracks,
        data.library.corrupted_count,
        data.library.suspect_count,
        data.soulseek.port,
        data.soulseek.upnp_ok,
        data.soulseek.share_health_label,
        byok_line,
    );
    sanitize_diagnostic_text(&raw_md, cfg, data_dir)
}

pub async fn build_diagnostic_report(
    db: &Database,
    cfg: &AppConfig,
    slskd_running: bool,
    upnp_mapped: bool,
    upnp_error: Option<&str>,
    data_dir: &Path,
) -> anyhow::Result<DiagnosticReportResponse> {
    let db_file_path = db
        .path()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| data_dir.join("music_manager.db"));
    let db_file_size_bytes = std::fs::metadata(&db_file_path).map(|m| m.len()).unwrap_or(0);

    let (journal_mode, library) = db
        .run_read(|conn| {
            let jm: String = conn
                .query_row("PRAGMA journal_mode", [], |r| r.get(0))
                .unwrap_or_else(|_| "unknown".to_string());
            let artists: i64 = conn
                .query_row("SELECT COUNT(*) FROM local_artists", [], |r| r.get(0))
                .unwrap_or(0);
            let albums: i64 = conn
                .query_row("SELECT COUNT(*) FROM local_albums", [], |r| r.get(0))
                .unwrap_or(0);
            let tracks: i64 = conn
                .query_row("SELECT COUNT(*) FROM local_tracks", [], |r| r.get(0))
                .unwrap_or(0);
            let corrupted_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM local_tracks
                     WHERE COALESCE(integrity_status, '') IN ('corrupt', 'md5_mismatch', 'truncated')",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            let suspect_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM local_tracks
                     WHERE quality_tier = 'suspect'
                       AND COALESCE(integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            Ok((
                jm,
                DiagnosticLibraryStats {
                    artists,
                    albums,
                    tracks,
                    corrupted_count,
                    suspect_count,
                },
            ))
        })
        .await?;

    let tray_backend = if cfg!(target_os = "linux") {
        "linux-ksni".to_string()
    } else {
        "native".to_string()
    };

    let logged_in = slskd_running && !cfg.soulseek_username.trim().is_empty();
    let health = build_share_health(
        slskd_running,
        logged_in,
        cfg.listen_port,
        cfg.upnp_enabled,
        upnp_mapped,
        upnp_error,
        cfg.upload_slots.clamp(1, 20),
        cfg.upload_speed_limit_kib,
        0,
        0,
        if library.tracks > 0 { 1 } else { 0 },
        library.tracks,
        0,
    );

    let wal_mode = journal_mode.eq_ignore_ascii_case("wal");
    let data = DiagnosticData {
        generated_at: Utc::now().to_rfc3339(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        crate_version: env!("CARGO_PKG_VERSION").to_string(),
        rust_version: env!("CRATE_RUSTC_VERSION").to_string(),
        tauri_version: tauri::VERSION.to_string(),
        tray_backend,
        db: DiagnosticDbStats {
            file_size_bytes: db_file_size_bytes,
            journal_mode,
            wal_mode,
        },
        library,
        soulseek: DiagnosticSoulseekStats {
            port: cfg.listen_port,
            upnp_ok: health.upnp_ok,
            share_health_label: health.status_label,
        },
        byok_enabled_providers: cfg.byok.enabled_names(),
    };

    let markdown = render_diagnostic_markdown(&data, cfg, data_dir);
    Ok(DiagnosticReportResponse { markdown, data })
}

pub async fn get_system_diagnostics(
    State(st): State<AppState>,
) -> Result<Json<DiagnosticReportResponse>, ApiError> {
    let cfg = st.cfg.read().unwrap().clone();
    let running = st.slskd.is_process_running() && !st.slskd.is_paused();
    let (upnp_mapped, upnp_error) = st.slskd.upnp_status();
    let data_dir = app_data_dir();
    let report = build_diagnostic_report(
        &st.db,
        &cfg,
        running,
        upnp_mapped,
        upnp_error.as_deref(),
        &data_dir,
    )
    .await?;
    Ok(Json(report))
}

// ============================================================================
// 3. Portable `.cratebak` Backup Export & Restore (Strictly Loopback-Only)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupManifest {
    pub schema_version: u32,
    pub crate_version: String,
    pub exported_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreBackupResponse {
    pub ok: bool,
    pub restored_tables: Vec<String>,
    pub requires_restart: bool,
}

pub fn is_safe_archive_entry_name(name: &str) -> bool {
    if name.is_empty()
        || name.contains('\0')
        || name.contains("..")
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
    {
        return false;
    }
    matches!(name, "manifest.json" | "config.user.toml" | "music_manager.db")
}

/// Runs `checkpoint_wal_truncate()`, writes a clean SQLite snapshot, sanitized `config.user.toml`,
/// and `manifest.json` into a `.cratebak` ZIP archive.
pub async fn create_backup_archive_bytes(db: &Database, cfg: &AppConfig) -> anyhow::Result<Vec<u8>> {
    let _ = db.checkpoint_wal_truncate().await?;

    let tmp = tempfile::tempdir()?;
    let snap_path = tmp.path().join("music_manager.db");
    db.backup_to(snap_path.clone()).await?;

    let manifest = BackupManifest {
        schema_version: BACKUP_SCHEMA_VERSION,
        crate_version: env!("CARGO_PKG_VERSION").to_string(),
        exported_at: Utc::now().to_rfc3339(),
    };
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)?;
    let sanitized_cfg = cfg.sanitized_for_backup();
    let config_toml = toml::to_string_pretty(&sanitized_cfg)?;

    let out_bytes = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<u8>> {
        let mut buf = Cursor::new(Vec::<u8>::new());
        {
            let mut zip = ZipWriter::new(&mut buf);
            let opts = SimpleFileOptions::default()
                .compression_method(CompressionMethod::Deflated)
                .unix_permissions(0o600);

            zip.start_file("manifest.json", opts)?;
            zip.write_all(&manifest_bytes)?;

            zip.start_file("config.user.toml", opts)?;
            zip.write_all(config_toml.as_bytes())?;

            zip.start_file("music_manager.db", opts)?;
            let mut db_file = std::fs::File::open(&snap_path)?;
            std::io::copy(&mut db_file, &mut zip)?;

            zip.finish()?;
        }
        Ok(buf.into_inner())
    })
    .await??;

    Ok(out_bytes)
}

fn read_bounded_entry<R: Read>(reader: R, max_bytes: u64, label: &str) -> anyhow::Result<Vec<u8>> {
    let mut limited = reader.take(max_bytes + 1);
    let mut out = Vec::new();
    limited.read_to_end(&mut out)?;
    if (out.len() as u64) > max_bytes {
        anyhow::bail!("Backup entry '{}' exceeds maximum allowed size", label);
    }
    Ok(out)
}

pub async fn restore_backup_archive(
    archive_bytes: Bytes,
    db: &Database,
    current_db_path: &Path,
    target_config_path: &Path,
    current_cfg: &AppConfig,
) -> anyhow::Result<(RestoreBackupResponse, Option<AppConfig>)> {
    if archive_bytes.is_empty() {
        anyhow::bail!("Backup archive is empty");
    }
    if archive_bytes.len() > MAX_BACKUP_ARCHIVE_BYTES {
        anyhow::bail!("Backup archive exceeds maximum allowed size (256 MiB)");
    }

    let staged_dir = tempfile::tempdir()?;
    let staged_db_path = staged_dir.path().join("music_manager.db");
    let staged_db_path_clone = staged_db_path.clone();

    let (restored_tables, restored_cfg_opt) = tokio::task::spawn_blocking(
        move || -> anyhow::Result<(Vec<String>, Option<AppConfig>)> {
            let mut archive = ZipArchive::new(Cursor::new(archive_bytes))
                .map_err(|_| anyhow::anyhow!("Invalid .cratebak zip archive"))?;

            if archive.len() == 0 || archive.len() > 16 {
                anyhow::bail!("Invalid backup archive entry count");
            }

            let mut total_uncompressed: u64 = 0;
            let mut manifest_bytes: Option<Vec<u8>> = None;
            let mut config_bytes: Option<Vec<u8>> = None;
            let mut db_written = false;

            for i in 0..archive.len() {
                let mut entry = archive.by_index(i)?;
                let raw_name = entry.name().to_string();
                if entry.is_dir() || !is_safe_archive_entry_name(&raw_name) {
                    anyhow::bail!("Unsafe or disallowed archive entry: {}", raw_name);
                }

                match raw_name.as_str() {
                    "manifest.json" => {
                        let data =
                            read_bounded_entry(&mut entry, MAX_MANIFEST_JSON_BYTES, "manifest.json")?;
                        total_uncompressed = total_uncompressed.saturating_add(data.len() as u64);
                        manifest_bytes = Some(data);
                    }
                    "config.user.toml" => {
                        let data = read_bounded_entry(
                            &mut entry,
                            MAX_CONFIG_TOML_BYTES,
                            "config.user.toml",
                        )?;
                        total_uncompressed = total_uncompressed.saturating_add(data.len() as u64);
                        config_bytes = Some(data);
                    }
                    "music_manager.db" => {
                        let mut out_file = std::fs::File::create(&staged_db_path_clone)?;
                        let mut limited =
                            (&mut entry).take(MAX_BACKUP_UNCOMPRESSED_BYTES.saturating_add(1));
                        let mut header_buf = [0u8; 16];
                        let n = limited.read(&mut header_buf)?;
                        if n < 16 || &header_buf != SQLITE_HEADER_MAGIC {
                            anyhow::bail!("Invalid SQLite header magic in music_manager.db");
                        }
                        out_file.write_all(&header_buf)?;
                        let rest = std::io::copy(&mut limited, &mut out_file)?;
                        let written = 16u64.saturating_add(rest);
                        total_uncompressed = total_uncompressed.saturating_add(written);
                        if written > MAX_BACKUP_UNCOMPRESSED_BYTES
                            || total_uncompressed > MAX_BACKUP_UNCOMPRESSED_BYTES
                        {
                            anyhow::bail!("Backup uncompressed payload exceeds safety cap");
                        }
                        out_file.flush()?;
                        out_file.sync_all()?;
                        db_written = true;
                    }
                    _ => anyhow::bail!("Unexpected archive entry: {}", raw_name),
                }

                if total_uncompressed > MAX_BACKUP_UNCOMPRESSED_BYTES {
                    anyhow::bail!("Backup uncompressed payload exceeds safety cap");
                }
            }

            let manifest_raw = manifest_bytes
                .ok_or_else(|| anyhow::anyhow!("Backup archive is missing manifest.json"))?;
            let manifest: BackupManifest = serde_json::from_slice(&manifest_raw)
                .map_err(|_| anyhow::anyhow!("Invalid manifest.json in backup archive"))?;
            if manifest.schema_version == 0 || manifest.schema_version > BACKUP_SCHEMA_VERSION {
                anyhow::bail!(
                    "Unsupported backup schema_version {}",
                    manifest.schema_version
                );
            }

            if !db_written {
                anyhow::bail!("Backup archive is missing music_manager.db");
            }

            // Verify staged SQLite integrity and inspect tables before touching live DB
            let check_conn = Connection::open_with_flags(
                &staged_db_path_clone,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|_| anyhow::anyhow!("Staged music_manager.db could not be opened as SQLite"))?;

            let integrity: String = check_conn
                .query_row("PRAGMA quick_check", [], |r| r.get(0))
                .map_err(|_| anyhow::anyhow!("SQLite integrity check failed"))?;
            if !integrity.eq_ignore_ascii_case("ok") {
                anyhow::bail!("SQLite quick_check reported corruption: {}", integrity);
            }

            let mut stmt = check_conn.prepare(
                "SELECT name FROM sqlite_master
                 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
                 ORDER BY name",
            )?;
            let tables: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .flatten()
                .collect();

            for required in ["local_artists", "local_albums", "local_tracks"] {
                if !tables.iter().any(|t| t == required) {
                    anyhow::bail!("Backup database is missing required table '{}'", required);
                }
            }

            let parsed_cfg = if let Some(cfg_raw) = config_bytes {
                let cfg_str = String::from_utf8(cfg_raw)
                    .map_err(|_| anyhow::anyhow!("config.user.toml is not valid UTF-8"))?;
                let parsed: AppConfig = toml::from_str(&cfg_str)
                    .map_err(|e| anyhow::anyhow!("Invalid config.user.toml: {}", e))?;
                Some(parsed)
            } else {
                None
            };

            Ok((tables, parsed_cfg))
        },
    )
    .await??;

    // Back up current DB cleanly to `.bak` before swapping
    let db_bak_path = PathBuf::from(format!("{}.bak", current_db_path.display()));
    let _ = db.checkpoint_wal_truncate().await;
    db.backup_to(db_bak_path).await?;

    // Restore staged DB cleanly into live DB (works across Windows open file handles!)
    db.restore_from(staged_db_path).await?;
    let _ = db.checkpoint_wal_truncate().await;

    // Restore sanitized config while preserving existing machine-local secrets
    let merged_cfg = if let Some(mut incoming) = restored_cfg_opt {
        if incoming.remote_api_token.trim().is_empty() {
            incoming.remote_api_token = current_cfg.remote_api_token.clone();
        }
        if incoming.slskd_api_key.trim().is_empty() {
            incoming.slskd_api_key = current_cfg.slskd_api_key.clone();
        }
        if incoming.soulseek_password.trim().is_empty() {
            incoming.soulseek_password = current_cfg.soulseek_password.clone();
        }
        let target_cfg_owned = target_config_path.to_path_buf();
        let incoming_save = incoming.clone();
        tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
            if target_cfg_owned.exists() {
                let cfg_bak = PathBuf::from(format!("{}.bak", target_cfg_owned.display()));
                let _ = std::fs::copy(&target_cfg_owned, cfg_bak);
            }
            save_config_to_path(&incoming_save, &target_cfg_owned)
        })
        .await??;
        Some(incoming)
    } else {
        None
    };

    Ok((
        RestoreBackupResponse {
            ok: true,
            restored_tables,
            requires_restart: true,
        },
        merged_cfg,
    ))
}

pub async fn export_system_backup(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> Result<Response, ApiError> {
    if let Some(denied) = ensure_local_only(&st, &headers, peer, "Backup export") {
        return Ok(denied);
    }
    let cfg = st.cfg.read().unwrap().clone();
    let archive_bytes = create_backup_archive_bytes(&st.db, &cfg).await?;
    let filename = format!("crate-backup-{}.cratebak", Utc::now().format("%Y%m%d-%H%M%S"));
    let disposition = format!("attachment; filename=\"{}\"", filename);

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(val) = HeaderValue::from_str(&disposition) {
        resp_headers.insert(header::CONTENT_DISPOSITION, val);
    }
    resp_headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));

    Ok((StatusCode::OK, resp_headers, archive_bytes).into_response())
}

pub async fn restore_system_backup(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    body: Bytes,
) -> Response {
    if let Some(denied) = ensure_local_only(&st, &headers, peer, "Backup restore") {
        return denied;
    }

    let current_cfg = st.cfg.read().unwrap().clone();
    let target_db = st.db.path().map(Path::to_path_buf).unwrap_or_else(db_path);
    let target_cfg = config_path();

    match restore_backup_archive(body, &st.db, &target_db, &target_cfg, &current_cfg).await {
        Ok((resp, merged_cfg)) => {
            if let Some(updated_cfg) = merged_cfg {
                let next_lib = PathBuf::from(&updated_cfg.library_path);
                if let Ok(mut guard) = st.cfg.write() {
                    *guard = updated_cfg;
                }
                let _ = st.library_watcher_tx.send(next_lib);
            }
            st.catalog.invalidate_local_lookup();
            st.catalog.invalidate_affinity();
            (StatusCode::OK, Json(resp)).into_response()
        }
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "ok": false,
                "error": err.to_string(),
            })),
        )
            .into_response(),
    }
}

// ============================================================================
// 4. 60-Second Onboarding Auto-Detect API (Strictly Loopback-Only)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OnboardingDetectResponse {
    pub detected_music_dir: Option<String>,
    pub detected_track_count: usize,
    pub track_count_capped: bool,
    pub noctis_detected: bool,
    pub soulseek_port_ok: bool,
    pub upnp_ok: bool,
}

const ONBOARDING_IGNORED_DIRS: &[&str] = &[
    ".trash",
    ".incoming",
    ".git",
    "@eadir",
    "$recycle.bin",
    "system volume information",
];

/// Fast, strictly read-only bounded shallow audio file counter.
/// Skips `.trash`, `.incoming`, and hidden dot-directories and stops cleanly at `max_count` or `budget`.
pub fn count_audio_files_bounded(
    dir: &Path,
    max_depth: usize,
    max_count: usize,
    budget: Duration,
) -> (usize, bool) {
    if !dir.is_dir() {
        return (0, false);
    }
    let deadline = Instant::now() + budget;
    let mut count = 0usize;
    let mut checked = 0usize;
    let mut capped = false;

    let walker = WalkDir::new(dir)
        .max_depth(max_depth)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().is_dir() {
                let name = entry.file_name().to_string_lossy();
                let lower = name.to_ascii_lowercase();
                if lower.starts_with('.') || ONBOARDING_IGNORED_DIRS.contains(&lower.as_str()) {
                    return false;
                }
            }
            true
        });

    for entry in walker.flatten() {
        checked += 1;
        if checked % 64 == 0 && Instant::now() >= deadline {
            capped = true;
            break;
        }
        if !entry.file_type().is_file() {
            continue;
        }
        let is_audio = entry
            .path()
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| AUDIO_EXTS.contains(&e.to_ascii_lowercase().as_str()))
            .unwrap_or(false);
        if is_audio {
            count += 1;
            if count >= max_count {
                capped = true;
                break;
            }
        }
    }

    (count, capped)
}

fn has_noctis_data_folder() -> bool {
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            candidates.push(PathBuf::from(appdata).join("Noctis"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(local).join("Noctis"));
        }
    }
    if let Some(cfg_dir) = dirs::config_dir() {
        candidates.push(cfg_dir.join("Noctis"));
    }
    if let Some(data_dir) = dirs::data_local_dir() {
        candidates.push(data_dir.join("Noctis"));
    }
    candidates.into_iter().any(|p| p.is_dir())
}

async fn detect_noctis_quick(db: &Database) -> bool {
    if has_noctis_data_folder() {
        return true;
    }
    let has_bridge_sync = db
        .run_read(|conn| {
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM noctis_bridge_state", [], |r| r.get(0))
                .unwrap_or(0);
            Ok(count > 0)
        })
        .await
        .unwrap_or(false);
    if has_bridge_sync {
        return true;
    }
    // Quick <= 200ms local Noctis server port probe
    tokio::time::timeout(
        Duration::from_millis(200),
        tokio::net::TcpStream::connect(("127.0.0.1", 48121)),
    )
    .await
    .map(|r| r.is_ok())
    .unwrap_or(false)
}

pub async fn get_onboarding_detect(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> Response {
    if let Some(denied) = ensure_local_only(&st, &headers, peer, "Onboarding auto-detect") {
        return denied;
    }

    let cfg = st.cfg.read().unwrap().clone();
    let slskd_running = st.slskd.is_process_running() && !st.slskd.is_paused();
    let (upnp_mapped, _) = st.slskd.upnp_status();
    let upnp_ok = slskd_running && cfg.upnp_enabled && upnp_mapped;
    let soulseek_port_ok = slskd_running && (!cfg.upnp_enabled || upnp_mapped);

    let default_music_dir = dirs::audio_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Music")))
        .filter(|p| p.is_dir())
        .or_else(|| {
            let configured = PathBuf::from(&cfg.library_path);
            if configured.is_dir() {
                Some(configured)
            } else {
                None
            }
        });

    let scan_dir = default_music_dir.clone();
    let count_fut = tokio::task::spawn_blocking(move || match scan_dir {
        Some(dir) => count_audio_files_bounded(&dir, 4, 10_000, Duration::from_millis(250)),
        None => (0, false),
    });
    let noctis_fut = detect_noctis_quick(&st.db);

    let (count_res, noctis_detected) = tokio::join!(count_fut, noctis_fut);
    let (detected_track_count, track_count_capped) = count_res.unwrap_or((0, false));

    Json(OnboardingDetectResponse {
        detected_music_dir: default_music_dir.map(|p| p.to_string_lossy().to_string()),
        detected_track_count,
        track_count_capped,
        noctis_detected,
        soulseek_port_ok,
        upnp_ok,
    })
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct OpenExternalUrlBody {
    pub url: String,
}

pub fn validate_external_url(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("URL must be between 1 and 2048 characters");
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '\'' | '`'))
    {
        return Err("URL contains invalid whitespace, quotes, or control characters");
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "Malformed URL")?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err("Only http:// and https:// URLs are allowed");
    }
    if parsed.host_str().map(|h| h.is_empty()).unwrap_or(true) {
        return Err("URL must include a valid host");
    }
    let normalized = parsed.to_string();
    if normalized
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || matches!(c, '"' | '\'' | '`'))
    {
        return Err("Normalized URL contains invalid characters");
    }
    Ok(normalized)
}

#[cfg(target_os = "windows")]
fn open_url_windows(url: &str) -> std::io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: isize,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    const SW_SHOWNORMAL: i32 = 1;
    let op: Vec<u16> = OsStr::new("open")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let file: Vec<u16> = OsStr::new(url)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let rc = unsafe {
        ShellExecuteW(
            0,
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if rc <= 32 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            format!("ShellExecuteW failed with status code {}", rc),
        ));
    }
    Ok(())
}

/// POST /api/v1/system/open-url
/// Strictly direct loopback only: opens a validated http/https URL in the OS default browser.
pub async fn open_external_url(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<OpenExternalUrlBody>,
) -> Response {
    if let Some(denied) = ensure_local_only(&st, &headers, peer, "External browser opener") {
        return denied;
    }

    let safe_url = match validate_external_url(&body.url) {
        Ok(u) => u,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "invalid_url", "message": msg })),
            )
                .into_response();
        }
    };

    #[cfg(target_os = "windows")]
    let launch_res: std::io::Result<()> = {
        let url_owned = safe_url.clone();
        match tokio::task::spawn_blocking(move || open_url_windows(&url_owned)).await {
            Ok(res) => res,
            Err(e) => Err(std::io::Error::new(
                std::io::ErrorKind::Other,
                format!("ShellExecuteW task failed: {}", e),
            )),
        }
    };

    #[cfg(target_os = "linux")]
    let launch_res = std::process::Command::new("xdg-open")
        .arg(&safe_url)
        .spawn()
        .map(|_| ());

    #[cfg(target_os = "macos")]
    let launch_res = std::process::Command::new("open")
        .arg(&safe_url)
        .spawn()
        .map(|_| ());

    match launch_res {
        Ok(()) => Json(serde_json::json!({ "ok": true, "url": safe_url })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "error": "opener_failed",
                "message": format!("Failed to launch system browser: {}", e)
            })),
        )
            .into_response(),
    }
}

#[derive(Debug, Serialize)]
pub struct TrashStatsResponse {
    pub file_count: usize,
    pub total_bytes: u64,
    pub legacy_file_count: usize,
    pub legacy_total_bytes: u64,
    pub retention_days: u32,
}

#[derive(Debug, Deserialize, Default)]
pub struct EmptyTrashBody {
    #[serde(default)]
    pub include_legacy: bool,
}

/// GET /api/v1/system/trash-stats
/// Returns Crate AppData trash stats, legacy `<library_path>/.trash` stats, and retention setting.
pub async fn get_trash_stats(State(st): State<AppState>) -> Response {
    let (lib_path, retention_days) = {
        let cfg = st.cfg.read().unwrap();
        (PathBuf::from(&cfg.library_path), cfg.trash_retention_days)
    };
    let app_trash = crate::config::crate_trash_dir();
    let legacy_trash = crate::config::legacy_trash_dir(&lib_path);

    let (app_stats, legacy_stats) = tokio::task::spawn_blocking(move || {
        let a = crate::importer::tagger::compute_trash_dir_stats(&app_trash);
        let l = crate::importer::tagger::compute_trash_dir_stats(&legacy_trash);
        (a, l)
    })
    .await
    .unwrap_or_default();

    Json(TrashStatsResponse {
        file_count: app_stats.file_count,
        total_bytes: app_stats.total_bytes,
        legacy_file_count: legacy_stats.file_count,
        legacy_total_bytes: legacy_stats.total_bytes,
        retention_days,
    })
    .into_response()
}

/// POST /api/v1/system/empty-trash
/// Loopback-only: safely deletes files inside `app_data_dir/trash` (and `<library_path>/.trash`
/// ONLY when `include_legacy: true`), clearing matching `library_undo_log` rows.
pub async fn empty_trash(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    body: Option<Json<EmptyTrashBody>>,
) -> Response {
    if let Some(denied) = ensure_local_only(&st, &headers, peer, "Empty Trash") {
        return denied;
    }

    let include_legacy = body.map(|b| b.0.include_legacy).unwrap_or(false);
    let lib_path = PathBuf::from(&st.cfg.read().unwrap().library_path);
    let app_trash = crate::config::crate_trash_dir();
    let legacy_trash = crate::config::legacy_trash_dir(&lib_path);

    let app_trash_canon_before = std::fs::canonicalize(&app_trash).ok();
    let legacy_trash_canon_before = if include_legacy {
        std::fs::canonicalize(&legacy_trash).ok()
    } else {
        None
    };

    let app_trash_for_task = app_trash.clone();
    let legacy_trash_for_task = legacy_trash.clone();
    let empty_res = tokio::task::spawn_blocking(move || -> anyhow::Result<(usize, u64, usize, u64)> {
        let (removed_files, freed_bytes) =
            crate::importer::tagger::empty_trash_directory(&app_trash_for_task, false)?;
        let (legacy_removed_files, legacy_freed_bytes) = if include_legacy {
            crate::importer::tagger::empty_trash_directory(&legacy_trash_for_task, true)?
        } else {
            (0, 0)
        };
        Ok((
            removed_files,
            freed_bytes,
            legacy_removed_files,
            legacy_freed_bytes,
        ))
    })
    .await;

    let (removed_files, freed_bytes, legacy_removed_files, legacy_freed_bytes) = match empty_res {
        Ok(Ok(tuple)) => tuple,
        Ok(Err(e)) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "ok": false,
                    "error": format!("Failed to empty Trash: {}", e)
                })),
            )
                .into_response();
        }
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "ok": false,
                    "error": format!("Empty Trash task failed: {}", e)
                })),
            )
                .into_response();
        }
    };

    let mut emptied_prefixes: Vec<String> = vec![app_trash.to_string_lossy().to_ascii_lowercase()];
    if let Some(c) = app_trash_canon_before {
        emptied_prefixes.push(c.to_string_lossy().to_ascii_lowercase());
    }
    if include_legacy {
        emptied_prefixes.push(legacy_trash.to_string_lossy().to_ascii_lowercase());
        if let Some(c) = legacy_trash_canon_before {
            emptied_prefixes.push(c.to_string_lossy().to_ascii_lowercase());
        }
    }

    let cleared_undo_rows: usize = st
        .db
        .run(move |conn| {
            let mut stmt =
                conn.prepare("SELECT id, entries_json FROM library_undo_log")?;
            let rows: Vec<(String, String)> = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
                .flatten()
                .collect();
            drop(stmt);

            let mut to_delete: Vec<String> = Vec::new();
            for (row_id, entries_json) in rows {
                let entries: Vec<crate::library::duplicates::UndoMovedFileEntry> =
                    serde_json::from_str(&entries_json).unwrap_or_default();
                if entries.is_empty() {
                    continue;
                }
                let matches_emptied = entries.iter().all(|e| {
                    let norm = e.trash_path.to_ascii_lowercase();
                    let stripped = norm.strip_prefix(r"\\?\").unwrap_or(&norm);
                    let in_emptied = emptied_prefixes.iter().any(|pref| {
                        let p_strip = pref.strip_prefix(r"\\?\").unwrap_or(pref);
                        norm.starts_with(pref) || stripped.starts_with(p_strip)
                    });
                    in_emptied && !Path::new(&e.trash_path).exists()
                });
                if matches_emptied {
                    to_delete.push(row_id);
                }
            }
            let count = to_delete.len();
            for id in to_delete {
                conn.execute("DELETE FROM library_undo_log WHERE id = ?1", rusqlite::params![id])?;
            }
            Ok(count)
        })
        .await
        .unwrap_or(0);

    Json(serde_json::json!({
        "ok": true,
        "removed_files": removed_files,
        "freed_bytes": freed_bytes,
        "legacy_removed_files": legacy_removed_files,
        "legacy_freed_bytes": legacy_freed_bytes,
        "cleared_undo_rows": cleared_undo_rows,
    }))
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::CatalogService;
    use crate::server::build_router;
    use crate::soulseek::client::new_search_limiter;
    use crate::soulseek::daemon::SlskdManager;
    use axum::body::Body;
    use axum::extract::ConnectInfo;
    use axum::http::{Method, Request};
    use rusqlite::params;
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::{Arc, RwLock};
    use tokio::sync::broadcast;
    use tower::ServiceExt;

    #[test]
    fn validate_external_url_allows_http_https_and_rejects_unsafe_schemes() {
        assert_eq!(
            validate_external_url("https://discord.gg/xnfAFuZFQu").unwrap(),
            "https://discord.gg/xnfAFuZFQu"
        );
        assert_eq!(
            validate_external_url("https://github.com/HalilMan/crate/issues").unwrap(),
            "https://github.com/HalilMan/crate/issues"
        );
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_external_url("data:text/html,hi").is_err());
        assert!(validate_external_url("").is_err());
        assert!(validate_external_url("https://example.com/\nfoo").is_err());
    }

    #[tokio::test]
    async fn diagnostic_report_sanitizes_paths_ips_tokens_and_passwords() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Database::open(&dir.path().join("music_manager.db")).expect("open db");
        let mut cfg = AppConfig::default();
        cfg.library_path = r"C:\Users\alice\Music\PrivateCollection".to_string();
        cfg.remote_api_token = "tok_super_secret_remote_bearer_12345".to_string();
        cfg.slskd_api_key = "slskd_secret_key_98765".to_string();
        cfg.soulseek_username = "alice_slsk_user".to_string();
        cfg.soulseek_password = "MyUltraSecretPassword!".to_string();
        cfg.byok.fanart_tv.enabled = true;
        cfg.byok.listenbrainz.enabled = true;

        let report = build_diagnostic_report(
            &db,
            &cfg,
            true,
            true,
            None,
            dir.path(),
        )
        .await
        .expect("build diagnostics");

        assert!(report.markdown.contains("<USER_MUSIC_DIR>"));
        assert!(report.markdown.contains("<APP_DATA_DIR>"));
        assert!(report.markdown.contains("fanart_tv"));
        assert!(report.markdown.contains("listenbrainz"));
        assert!(!report.markdown.contains(r"C:\Users\alice"));
        assert!(!report.markdown.contains("PrivateCollection"));
        assert!(!report.markdown.contains(&cfg.remote_api_token));
        assert!(!report.markdown.contains(&cfg.slskd_api_key));
        assert!(!report.markdown.contains(&cfg.soulseek_password));
        assert!(!report.markdown.contains(&cfg.soulseek_username));

        // Verify raw sanitizer scrubs leaked paths, IPs, and auth headers
        let dirty = format!(
            "Path {} on 192.168.1.42 with Bearer {} and password={} and C:\\Users\\bob\\Secret\\file.flac",
            cfg.library_path, cfg.remote_api_token, cfg.soulseek_password
        );
        let cleaned = sanitize_diagnostic_text(&dirty, &cfg, dir.path());
        assert!(!cleaned.contains("alice"));
        assert!(!cleaned.contains("bob"));
        assert!(!cleaned.contains("192.168.1.42"));
        assert!(!cleaned.contains(&cfg.remote_api_token));
        assert!(!cleaned.contains(&cfg.soulseek_password));
        assert!(cleaned.contains("<USER_MUSIC_DIR>"));
        assert!(cleaned.contains("<REDACTED_IP>"));
    }

    #[tokio::test]
    async fn cratebak_export_and_restore_roundtrip_and_rejects_malicious_zips() {
        let src_dir = tempfile::tempdir().expect("src tempdir");
        let src_db_path = src_dir.path().join("music_manager.db");
        let src_db = Database::open(&src_db_path).expect("open src db");

        // Seed artist + album + track in source DB
        src_db
            .run(|conn| {
                conn.execute(
                    "INSERT INTO local_artists (folder_name, display_name, updated_at)
                     VALUES ('Radiohead', 'Radiohead', 1000)",
                    [],
                )?;
                let artist_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_albums (artist_id, folder_path, title, updated_at)
                     VALUES (?1, '/music/Radiohead/In Rainbows', 'In Rainbows', 1000)",
                    params![artist_id],
                )?;
                let album_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, updated_at)
                     VALUES (?1, ?2, '/music/Radiohead/In Rainbows/01 15 Step.flac', '01 15 Step.flac', 1000, 12345, 'flac', '15 Step', 1000)",
                    params![album_id, artist_id],
                )?;
                Ok(())
            })
            .await
            .expect("seed src db");

        let mut src_cfg = AppConfig::default();
        src_cfg.filename_template = "{track} - {artist} - {title}".to_string();
        src_cfg.remote_api_token = "secret_remote_token_must_not_export".to_string();
        src_cfg.slskd_api_key = "secret_slskd_key_must_not_export".to_string();
        src_cfg.soulseek_password = "secret_slsk_password_must_not_export".to_string();
        src_cfg.byok.genius.enabled = true;

        let archive_bytes = create_backup_archive_bytes(&src_db, &src_cfg)
            .await
            .expect("export backup");

        // Inspect archive to ensure secrets were stripped from config.user.toml
        {
            let mut zip = ZipArchive::new(Cursor::new(&archive_bytes)).expect("open zip");
            let mut cfg_entry = zip.by_name("config.user.toml").expect("config entry");
            let mut cfg_str = String::new();
            cfg_entry.read_to_string(&mut cfg_str).expect("read config");
            assert!(!cfg_str.contains("secret_remote_token_must_not_export"));
            assert!(!cfg_str.contains("secret_slskd_key_must_not_export"));
            assert!(!cfg_str.contains("secret_slsk_password_must_not_export"));
            assert!(cfg_str.contains("{track} - {artist} - {title}"));
        }

        // Restore into a fresh destination directory with its own live DB & config
        let dst_dir = tempfile::tempdir().expect("dst tempdir");
        let dst_db_path = dst_dir.path().join("music_manager.db");
        let dst_cfg_path = dst_dir.path().join("config.toml");
        let dst_db = Database::open(&dst_db_path).expect("open dst db");
        let mut dst_cfg = AppConfig::default();
        dst_cfg.remote_api_token = "local_machine_token_keep".to_string();
        dst_cfg.slskd_api_key = "local_slskd_key_keep".to_string();
        dst_cfg.soulseek_password = "local_slsk_pass_keep".to_string();
        save_config_to_path(&dst_cfg, &dst_cfg_path).expect("save initial dst config");

        let (res, merged_cfg) = restore_backup_archive(
            Bytes::from(archive_bytes),
            &dst_db,
            &dst_db_path,
            &dst_cfg_path,
            &dst_cfg,
        )
        .await
        .expect("restore backup");

        assert!(res.ok);
        assert!(res.requires_restart);
        assert!(res.restored_tables.iter().any(|t| t == "local_tracks"));
        assert!(PathBuf::from(format!("{}.bak", dst_db_path.display())).exists());
        assert!(PathBuf::from(format!("{}.bak", dst_cfg_path.display())).exists());

        let restored_title: String = dst_db
            .run(|conn| Ok(conn.query_row("SELECT title FROM local_tracks LIMIT 1", [], |r| r.get(0))?))
            .await
            .expect("query restored track");
        assert_eq!(restored_title, "15 Step");

        let merged = merged_cfg.expect("merged config");
        assert_eq!(merged.filename_template, "{track} - {artist} - {title}");
        assert!(merged.byok.genius.enabled);
        assert_eq!(merged.remote_api_token, "local_machine_token_keep");
        assert_eq!(merged.slskd_api_key, "local_slskd_key_keep");
        assert_eq!(merged.soulseek_password, "local_slsk_pass_keep");

        // Reject zip-slip attack entry
        let mut bad_zip_slip = Cursor::new(Vec::new());
        {
            let mut z = ZipWriter::new(&mut bad_zip_slip);
            let opts = SimpleFileOptions::default();
            z.start_file("../evil.txt", opts).unwrap();
            z.write_all(b"pwned").unwrap();
            z.finish().unwrap();
        }
        let err_slip = restore_backup_archive(
            Bytes::from(bad_zip_slip.into_inner()),
            &dst_db,
            &dst_db_path,
            &dst_cfg_path,
            &dst_cfg,
        )
        .await
        .unwrap_err();
        assert!(err_slip.to_string().contains("Unsafe"));

        // Reject invalid SQLite header magic
        let mut bad_magic = Cursor::new(Vec::new());
        {
            let mut z = ZipWriter::new(&mut bad_magic);
            let opts = SimpleFileOptions::default();
            z.start_file("manifest.json", opts).unwrap();
            z.write_all(br#"{"schema_version":1,"crate_version":"2.4.0","exported_at":"2026-01-01T00:00:00Z"}"#)
                .unwrap();
            z.start_file("music_manager.db", opts).unwrap();
            z.write_all(b"NOT_A_REAL_SQLITE_HEADER_1234567890").unwrap();
            z.finish().unwrap();
        }
        let err_magic = restore_backup_archive(
            Bytes::from(bad_magic.into_inner()),
            &dst_db,
            &dst_db_path,
            &dst_cfg_path,
            &dst_cfg,
        )
        .await
        .unwrap_err();
        assert!(err_magic.to_string().contains("SQLite header magic"));
    }

    #[test]
    fn onboarding_audio_counter_ignores_trash_and_incoming_in_tempdir() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();

        // Valid audio files
        std::fs::create_dir_all(root.join("Artist A").join("Album 1")).unwrap();
        std::fs::write(root.join("Artist A").join("Album 1").join("01 Track.flac"), b"f").unwrap();
        std::fs::write(root.join("Artist A").join("Album 1").join("02 Track.MP3"), b"m").unwrap();
        std::fs::write(root.join("Artist A").join("Album 1").join("cover.jpg"), b"j").unwrap();
        std::fs::write(root.join("Artist A").join("Album 1").join("01 Track.lrc"), b"l").unwrap();

        // Ignored folders (.trash, .incoming, hidden)
        std::fs::create_dir_all(root.join(".trash")).unwrap();
        std::fs::write(root.join(".trash").join("deleted.flac"), b"x").unwrap();
        std::fs::create_dir_all(root.join(".incoming")).unwrap();
        std::fs::write(root.join(".incoming").join("staging.flac"), b"y").unwrap();
        std::fs::create_dir_all(root.join(".hidden")).unwrap();
        std::fs::write(root.join(".hidden").join("secret.wav"), b"z").unwrap();

        let (count, capped) = count_audio_files_bounded(root, 4, 10_000, Duration::from_secs(2));
        assert_eq!(count, 2);
        assert!(!capped);

        // Verify max_count cap works
        let (capped_count, is_capped) =
            count_audio_files_bounded(root, 4, 1, Duration::from_secs(2));
        assert_eq!(capped_count, 1);
        assert!(is_capped);
    }

    #[tokio::test]
    async fn loopback_guards_reject_remote_requests_on_byok_backup_and_onboarding() {
        let dir = tempfile::tempdir().expect("tempdir");
        let db = Database::open(&dir.path().join("test.db")).expect("open db");
        let mut cfg = AppConfig::default();
        cfg.remote_api_token = "0123456789abcdef0123456789abcdef".to_string();
        cfg.remote_access_enabled = true;
        let catalog = CatalogService::new(db.clone());
        let (events, _) = broadcast::channel(16);
        let (library_watcher_tx, _) =
            tokio::sync::watch::channel(PathBuf::from(&cfg.library_path));
        let st = AppState {
            db,
            cfg: Arc::new(RwLock::new(cfg)),
            catalog,
            slskd: SlskdManager::new(),
            slskd_limiter: new_search_limiter(4500),
            events,
            app_handle: Arc::new(RwLock::new(None)),
            remote_player: Arc::new(RwLock::new(
                crate::server::routes::player::RemotePlayerState::default(),
            )),
            mobile_ws_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            library_watcher_tx,
            integrity_sweep: Arc::new(crate::server::state::IntegritySweepState::default()),
            duplicate_scan: Arc::new(crate::server::state::DuplicateScanState::default()),
            auth_throttle: Arc::new(crate::server::state::AuthThrottle::new()),
            media_tickets: Arc::new(crate::server::state::MediaTicketStore::new()),
        };
        let app = build_router(st);
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51234);

        let proxied = |method: Method, uri: &str| {
            let mut req = Request::builder()
                .method(method)
                .uri(uri)
                .header("host", "127.0.0.1:48120")
                .header("x-forwarded-for", "203.0.113.10")
                .header("authorization", "Bearer 0123456789abcdef0123456789abcdef")
                .header("x-crate-client", "1")
                .body(Body::empty())
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(lo));
            req
        };

        for (method, uri) in [
            (Method::GET, "/api/v1/integrations/byok"),
            (Method::POST, "/api/v1/integrations/byok/fanart_tv"),
            (Method::DELETE, "/api/v1/integrations/byok/fanart_tv"),
            (Method::POST, "/api/v1/integrations/byok/fanart_tv/test"),
            (Method::POST, "/api/v1/system/backup/export"),
            (Method::POST, "/api/v1/system/backup/restore"),
            (Method::GET, "/api/v1/system/onboarding-detect"),
        ] {
            let res = app.clone().oneshot(proxied(method, uri)).await.unwrap();
            assert_eq!(
                res.status(),
                StatusCode::FORBIDDEN,
                "expected 403 for proxied request to {}",
                uri
            );
        }

        // Diagnostics endpoint succeeds when authenticated (and returns sanitized payload)
        let res_diag = app
            .oneshot(proxied(Method::GET, "/api/v1/system/diagnostics"))
            .await
            .unwrap();
        assert_eq!(res_diag.status(), StatusCode::OK);
    }

    #[test]
    fn validate_external_url_rejects_unsafe_schemes_whitespace_and_quotes() {
        assert!(validate_external_url("https://github.com/HalilMan/crate").is_ok());
        assert!(validate_external_url("http://example.com/docs").is_ok());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("file:///C:/Windows/calc.exe").is_err());
        assert!(validate_external_url("https://example.com/a b").is_err());
        assert!(validate_external_url("https://example.com/\"evil\"").is_err());
        assert!(validate_external_url("https://example.com/\ncalc").is_err());
    }
}
