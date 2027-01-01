use crate::db::telemetry::{
    record_play_event_with_status as db_record_play_event_with_status, PlayEventInput,
};
use crate::db::LocalTrack;
use crate::forensics::{ForensicsReport, VerdictKind};
use crate::missing::diff::normalize_title;
use crate::server::is_direct_local_request;
use crate::server::routes::audit::OptionalPeerAddr;
use crate::server::routes::telemetry::note_new_play_and_maybe_refresh;
use crate::server::state::{ApiError, AppState};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;

const BRIDGE_API_VERSION: u32 = 1;

fn require_direct_local(
    peer: Option<SocketAddr>,
    headers: &HeaderMap,
    server_port: u16,
) -> Result<(), Response> {
    if is_direct_local_request(peer, headers, server_port) {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "bridge_local_only",
                "message": "Noctis bridge endpoints are restricted to direct local loopback requests"
            })),
        )
            .into_response())
    }
}

pub fn normalize_fs_path(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix(r"\\?\")
        .or_else(|| trimmed.strip_prefix("//?/"))
        .unwrap_or(trimmed);
    let mut normalized = stripped.replace('\\', "/");
    while normalized.ends_with('/') && normalized.len() > 1 {
        normalized.pop();
    }
    normalized.to_ascii_lowercase()
}

pub fn is_lossy_codec(codec: &str, bit_depth: Option<i64>, bitrate_kbps: Option<i64>) -> bool {
    let c = codec.trim().to_ascii_lowercase();
    matches!(c.as_str(), "mp3" | "aac" | "ogg" | "opus" | "wma")
        || (c == "m4a" && bit_depth.is_none() && bitrate_kbps.unwrap_or(0) < 500)
}

pub fn format_quality_label(
    codec: &str,
    bit_depth: Option<i64>,
    sample_rate: Option<i64>,
    bitrate_kbps: Option<i64>,
) -> String {
    let upper = if codec.trim().is_empty() {
        "AUDIO".to_string()
    } else {
        codec.trim().to_ascii_uppercase()
    };
    if is_lossy_codec(codec, bit_depth, bitrate_kbps) {
        if let Some(br) = bitrate_kbps.filter(|b| *b > 0) {
            return format!("{} {} kbps", upper, br);
        }
        return upper;
    }
    match (bit_depth.filter(|b| *b > 0), sample_rate.filter(|s| *s > 0)) {
        (Some(bd), Some(sr)) => {
            let khz = if sr % 1000 == 0 {
                format!("{}", sr / 1000)
            } else {
                format!("{:.1}", sr as f64 / 1000.0)
            };
            format!("{}-bit / {} kHz {}", bd, khz, upper)
        }
        (None, Some(sr)) => {
            let khz = if sr % 1000 == 0 {
                format!("{}", sr / 1000)
            } else {
                format!("{:.1}", sr as f64 / 1000.0)
            };
            format!("{} kHz {}", khz, upper)
        }
        (Some(bd), None) => format!("{}-bit {}", bd, upper),
        (None, None) => upper,
    }
}

pub fn compute_bridge_verdict(
    codec: &str,
    bit_depth: Option<i64>,
    bitrate_kbps: Option<i64>,
    quality_tier: &str,
    report: Option<&ForensicsReport>,
) -> &'static str {
    if quality_tier == "suspect"
        || matches!(
            report.map(|r| &r.verdict),
            Some(VerdictKind::Fail | VerdictKind::Suspect)
        )
    {
        return "suspect";
    }
    if quality_tier == "hires_verified" {
        return "hires";
    }
    if quality_tier == "cd_verified" {
        return "lossless";
    }
    if is_lossy_codec(codec, bit_depth, bitrate_kbps) || quality_tier == "lossy_upgradeable" {
        return "lossy";
    }
    if let Some(rep) = report {
        match rep.recommended_quality_tier() {
            "hires_verified" => return "hires",
            "cd_verified" => return "lossless",
            "suspect" => return "suspect",
            "lossy_upgradeable" => return "lossy",
            _ => {}
        }
    }
    "unscanned"
}

pub fn build_track_imported_event(
    job_id: &str,
    file_path: &str,
    artist: &str,
    title: &str,
    album: &str,
    report: Option<&ForensicsReport>,
    replaced_local_track_id: Option<i64>,
) -> serde_json::Value {
    let fallback_codec = std::path::Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let codec = report
        .map(|r| r.codec.as_str())
        .filter(|c| !c.is_empty())
        .unwrap_or(&fallback_codec);
    let bit_depth = report.and_then(|r| r.bit_depth.map(|b| b as i64));
    let sample_rate = report.and_then(|r| r.sample_rate.map(|s| s as i64));
    let quality_tier = report
        .map(|r| r.recommended_quality_tier())
        .unwrap_or("unverified");
    let verdict = compute_bridge_verdict(codec, bit_depth, None, quality_tier, report);
    let quality_label = format_quality_label(codec, bit_depth, sample_rate, None);

    serde_json::json!({
        "type": "track_imported",
        "data": {
            "job_id": job_id,
            "file_path": file_path,
            "artist": artist,
            "title": title,
            "album": album,
            "verdict": verdict,
            "quality_label": quality_label,
            "replaced_local_track_id": replaced_local_track_id,
        }
    })
}

fn row_to_local_track(r: &rusqlite::Row<'_>) -> rusqlite::Result<LocalTrack> {
    Ok(LocalTrack {
        id: r.get(0)?,
        album_id: r.get(1)?,
        artist_id: r.get(2)?,
        artist_name: r.get(3)?,
        album_title: r.get(4)?,
        file_path: r.get(5)?,
        filename: r.get(6)?,
        file_size: r.get(7)?,
        codec: r.get(8)?,
        bit_depth: r.get(9)?,
        sample_rate: r.get(10)?,
        bitrate_kbps: r.get(11)?,
        duration_ms: r.get(12)?,
        title: r.get(13)?,
        track_number: r.get(14)?,
        disc_number: r.get(15)?,
        isrc: r.get(16)?,
        quality_tier: r.get(17)?,
        audit_json: r.get(18)?,
        master_ceiling: r.get(19)?,
        master_ceiling_source: r.get(20)?,
        integrity_status: r.get(21)?,
    })
}

pub(crate) struct LocalTrackLookupIndex {
    by_norm_path: std::collections::HashMap<String, i64>,
    by_meta: std::collections::HashMap<(String, String), Vec<(i64, String)>>,
}

impl LocalTrackLookupIndex {
    pub(crate) fn load(conn: &Connection) -> anyhow::Result<Self> {
        let mut stmt = conn.prepare(
            "SELECT t.id, t.file_path, ar.display_name, t.title, al.title
             FROM local_tracks t
             JOIN local_artists ar ON ar.id = t.artist_id
             JOIN local_albums al ON al.id = t.album_id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?;
        let mut by_norm_path = std::collections::HashMap::new();
        let mut by_meta: std::collections::HashMap<(String, String), Vec<(i64, String)>> =
            std::collections::HashMap::new();
        for (id, file_path, artist_name, title, album_title) in rows.flatten() {
            let norm_path = normalize_fs_path(&file_path);
            if !norm_path.is_empty() {
                by_norm_path.entry(norm_path).or_insert(id);
            }
            let norm_artist = normalize_title(&artist_name);
            let norm_title = normalize_title(&title);
            if !norm_artist.is_empty() && !norm_title.is_empty() {
                by_meta
                    .entry((norm_artist, norm_title))
                    .or_default()
                    .push((id, normalize_title(&album_title)));
            }
        }
        Ok(Self {
            by_norm_path,
            by_meta,
        })
    }

    pub(crate) fn resolve(
        &self,
        file_path: Option<&str>,
        artist: Option<&str>,
        title: Option<&str>,
        album: Option<&str>,
    ) -> Option<i64> {
        if let Some(raw_path) = file_path.map(str::trim).filter(|s| !s.is_empty()) {
            let norm_target = normalize_fs_path(raw_path);
            if let Some(&id) = self.by_norm_path.get(&norm_target) {
                return Some(id);
            }
        }

        let norm_artist = artist.map(normalize_title).unwrap_or_default();
        let norm_title = title.map(normalize_title).unwrap_or_default();
        if norm_artist.is_empty() || norm_title.is_empty() {
            return None;
        }
        let norm_album = album.map(normalize_title).unwrap_or_default();
        let candidates = self.by_meta.get(&(norm_artist, norm_title))?;
        if !norm_album.is_empty() {
            if let Some((id, _)) = candidates.iter().find(|(_, al)| *al == norm_album) {
                return Some(*id);
            }
        }
        candidates.first().map(|(id, _)| *id)
    }
}

fn resolve_local_track(
    conn: &Connection,
    file_path: Option<&str>,
    artist: Option<&str>,
    title: Option<&str>,
    album: Option<&str>,
) -> anyhow::Result<Option<LocalTrack>> {
    const BASE_SELECT: &str =
        "SELECT t.id, t.album_id, t.artist_id, ar.display_name, al.title,
                t.file_path, t.filename, t.file_size, t.codec, t.bit_depth,
                t.sample_rate, t.bitrate_kbps, t.duration_ms, t.title,
                t.track_number, t.disc_number, t.isrc, t.quality_tier, t.audit_json,
                t.master_ceiling, t.master_ceiling_source, t.integrity_status
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id";

    // 1. Exact or normalized file_path match
    if let Some(raw_path) = file_path.map(str::trim).filter(|s| !s.is_empty()) {
        let exact_sql = format!("{} WHERE t.file_path = ?1 LIMIT 1", BASE_SELECT);
        if let Ok(track) = conn.query_row(&exact_sql, params![raw_path], row_to_local_track) {
            return Ok(Some(track));
        }
        let norm_target = normalize_fs_path(raw_path);
        let norm_sql = format!(
            "{} WHERE LOWER(REPLACE(t.file_path, '\\', '/')) = ?1 LIMIT 1",
            BASE_SELECT
        );
        if let Ok(track) = conn.query_row(&norm_sql, params![norm_target], row_to_local_track) {
            return Ok(Some(track));
        }
        // Fallback scan for paths with \\?\ prefixes stored on disk
        let mut stmt = conn.prepare(BASE_SELECT)?;
        let rows = stmt.query_map([], row_to_local_track)?;
        for track in rows.flatten() {
            if normalize_fs_path(&track.file_path) == norm_target {
                return Ok(Some(track));
            }
        }
    }

    // 2. Normalized artist + title (+ optional album) match
    let norm_artist = artist.map(normalize_title).unwrap_or_default();
    let norm_title = title.map(normalize_title).unwrap_or_default();
    if norm_artist.is_empty() || norm_title.is_empty() {
        return Ok(None);
    }
    let norm_album = album.map(normalize_title).unwrap_or_default();

    let mut stmt = conn.prepare(BASE_SELECT)?;
    let rows = stmt.query_map([], row_to_local_track)?;
    let mut best: Option<LocalTrack> = None;
    for track in rows.flatten() {
        if normalize_title(&track.artist_name) == norm_artist
            && normalize_title(&track.title) == norm_title
        {
            if !norm_album.is_empty() && normalize_title(&track.album_title) == norm_album {
                return Ok(Some(track));
            }
            if best.is_none() {
                best = Some(track);
            }
        }
    }
    Ok(best)
}

#[derive(Debug, Serialize)]
pub struct ActiveJobSummary {
    pub job_id: String,
    pub status: String,
    pub progress: f64,
    pub speed_bps: i64,
    pub error_msg: Option<String>,
}

fn find_active_job(
    conn: &Connection,
    local_track_id: Option<i64>,
    artist: Option<&str>,
    title: Option<&str>,
) -> anyhow::Result<Option<ActiveJobSummary>> {
    if let Some(tid) = local_track_id {
        if let Ok(job) = conn.query_row(
            "SELECT id, status, progress, speed_bps, error_msg
             FROM download_jobs
             WHERE replace_local_track_id = ?1
               AND status NOT IN ('completed', 'failed')
             ORDER BY updated_at DESC
             LIMIT 1",
            params![tid],
            |r| {
                Ok(ActiveJobSummary {
                    job_id: r.get(0)?,
                    status: r.get(1)?,
                    progress: r.get(2)?,
                    speed_bps: r.get(3)?,
                    error_msg: r.get(4)?,
                })
            },
        ) {
            return Ok(Some(job));
        }
    }

    let norm_artist = artist.map(normalize_title).unwrap_or_default();
    let norm_title = title.map(normalize_title).unwrap_or_default();
    if norm_artist.is_empty() || norm_title.is_empty() {
        return Ok(None);
    }

    let mut stmt = conn.prepare(
        "SELECT id, target_artist, target_track, status, progress, speed_bps, error_msg
         FROM download_jobs
         WHERE status NOT IN ('completed', 'failed')
         ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, f64>(4)?,
            r.get::<_, i64>(5)?,
            r.get::<_, Option<String>>(6)?,
        ))
    })?;
    for (id, ta, tt, status, progress, speed_bps, error_msg) in rows.flatten() {
        if normalize_title(&ta) == norm_artist && normalize_title(&tt) == norm_title {
            return Ok(Some(ActiveJobSummary {
                job_id: id,
                status,
                progress,
                speed_bps,
                error_msg,
            }));
        }
    }
    Ok(None)
}

// 1. GET /api/v1/bridge/ping
pub async fn ping(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> Result<Response, ApiError> {
    let (server_port, library_path) = {
        let cfg = st.cfg.read().unwrap();
        (cfg.server_port, cfg.library_path.clone())
    };
    if let Err(resp) = require_direct_local(peer, &headers, server_port) {
        return Ok(resp);
    }

    let active_downloads: i64 = st
        .db
        .run_read(|conn| {
            let count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM download_jobs
                 WHERE status IN ('queued', 'searching', 'downloading', 'verifying', 'importing', 'awaiting_selection')",
                [],
                |r| r.get(0),
            )?;
            Ok(count)
        })
        .await?;

    Ok(Json(serde_json::json!({
        "app": "crate",
        "version": env!("CARGO_PKG_VERSION"),
        "library_path": library_path,
        "active_downloads": active_downloads,
        "bridge_api_version": BRIDGE_API_VERSION,
    }))
    .into_response())
}

// 2. POST /api/v1/bridge/scrobble
#[derive(Debug, Deserialize)]
pub struct BridgeScrobbleRequest {
    pub artist: String,
    pub title: String,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub duration_secs: Option<f64>,
    #[serde(default)]
    pub listened_secs: Option<f64>,
    #[serde(default)]
    #[allow(dead_code)]
    pub is_favorite: Option<bool>,
    #[serde(default)]
    pub played_at: Option<i64>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub discovery_origin: Option<String>,
    #[serde(default)]
    pub incognito: Option<bool>,
}

pub async fn scrobble(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<BridgeScrobbleRequest>,
) -> Result<Response, ApiError> {
    let server_port = st.cfg.read().unwrap().server_port;
    if let Err(resp) = require_direct_local(peer, &headers, server_port) {
        return Ok(resp);
    }

    if body.artist.trim().is_empty() || body.title.trim().is_empty() {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "artist and title are required" })),
        )
            .into_response());
    }

    let now = Utc::now().timestamp();
    let track_duration_ms = body
        .duration_secs
        .filter(|s| *s > 0.0)
        .map(|s| (s * 1000.0).round() as i64);
    let duration_listened_ms = match body.listened_secs {
        Some(secs) => (secs.max(0.0) * 1000.0).round() as i64,
        None => track_duration_ms.unwrap_or(180_000),
    };

    let is_fav = body.is_favorite.unwrap_or(false);
    let fav_artist_name = body.artist.trim().to_string();
    let (id, is_new_play) = st
        .db
        .run(move |conn| {
            if is_fav && !fav_artist_name.is_empty() {
                let fav_key = normalize_title(&fav_artist_name);
                if !fav_key.is_empty() {
                    let _ = conn.execute(
                        "INSERT INTO noctis_favorite_artists (artist_key, artist_name, updated_at)
                         VALUES (?1, ?2, ?3)
                         ON CONFLICT(artist_key) DO UPDATE SET
                            artist_name = excluded.artist_name,
                            updated_at = excluded.updated_at",
                        params![fav_key, fav_artist_name, now],
                    );
                }
            }
            let matched = resolve_local_track(
                conn,
                body.file_path.as_deref(),
                Some(&body.artist),
                Some(&body.title),
                body.album.as_deref(),
            )?;

            let input = PlayEventInput {
                track_title: body.title,
                artist_name: body.artist,
                album_title: body
                    .album
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| matched.as_ref().map(|t| t.album_title.clone())),
                local_track_id: matched.as_ref().map(|t| t.id),
                local_album_id: matched.as_ref().map(|t| t.album_id),
                local_artist_id: matched.as_ref().map(|t| t.artist_id),
                catalog_provider: None,
                catalog_album_id: None,
                catalog_artist_id: None,
                duration_listened_ms,
                listen_duration_ms: Some(duration_listened_ms),
                track_duration_ms: track_duration_ms
                    .or_else(|| matched.as_ref().and_then(|t| t.duration_ms)),
                source: Some("noctis".to_string()),
                discovery_origin: body
                    .discovery_origin
                    .or_else(|| Some("noctis_import".to_string())),
                session_id: body.session_id,
                incognito: body.incognito,
                played_at: body.played_at,
            };
            db_record_play_event_with_status(conn, &input, now)
        })
        .await?;

    if id.is_some() || is_fav {
        st.catalog.invalidate_affinity();
    }
    if is_new_play {
        note_new_play_and_maybe_refresh(&st);
    }

    Ok(Json(serde_json::json!({
        "ok": id.is_some(),
        "id": id,
        "recorded": is_new_play,
        "deduplicated": id.is_some() && !is_new_play,
    }))
    .into_response())
}

// 3. POST /api/v1/bridge/noctis-sync
#[derive(Debug, Deserialize)]
pub struct NoctisArtworkHint {
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub album: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub track_path: Option<String>,
    pub artwork_path: String,
}

#[derive(Debug, Deserialize)]
pub struct NoctisPlaylistInput {
    pub playlist_id: String,
    pub name: String,
    #[serde(default)]
    pub track_paths: Vec<String>,
    #[serde(default)]
    pub updated_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct NoctisTrackSyncInput {
    #[serde(default, alias = "filePath", alias = "path", alias = "FilePath")]
    pub file_path: Option<String>,
    #[serde(default, alias = "Artist")]
    pub artist: Option<String>,
    #[serde(default, alias = "Album")]
    pub album: Option<String>,
    #[serde(default, alias = "Title")]
    pub title: Option<String>,
    #[serde(default, alias = "playCount", alias = "PlayCount")]
    pub play_count: Option<i64>,
    #[serde(default, alias = "Bpm", alias = "BPM")]
    pub bpm: Option<f64>,
    #[serde(default, alias = "musicalKey", alias = "MusicalKey", alias = "key", alias = "Key")]
    pub musical_key: Option<String>,
    #[serde(default, alias = "Genre")]
    pub genre: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct NoctisSyncRequest {
    #[serde(default)]
    pub favorite_artists: Vec<String>,
    #[serde(default)]
    pub artwork_hints: Vec<NoctisArtworkHint>,
    #[serde(default)]
    pub playlists: Vec<NoctisPlaylistInput>,
    #[serde(
        default,
        alias = "track_stats",
        alias = "trackStats",
        alias = "TrackStats",
        alias = "Tracks"
    )]
    pub tracks: Vec<NoctisTrackSyncInput>,
    #[serde(default)]
    pub app_version: Option<String>,
    #[serde(default)]
    pub sync_favorites: bool,
}

pub async fn noctis_sync(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<NoctisSyncRequest>,
) -> Result<Response, ApiError> {
    let server_port = st.cfg.read().unwrap().server_port;
    if let Err(resp) = require_direct_local(peer, &headers, server_port) {
        return Ok(resp);
    }

    let now = Utc::now().timestamp();
    let (artwork_count, playlists_count, favorites_followed, tracks_synced, external_plays_added) = st
        .db
        .run(move |conn| {
            let tx = conn.transaction()?;

            tx.execute(
                "INSERT INTO noctis_bridge_state (id, noctis_version, last_sync_at)
                 VALUES (1, ?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET
                    noctis_version = COALESCE(excluded.noctis_version, noctis_bridge_state.noctis_version),
                    last_sync_at = excluded.last_sync_at",
                params![body.app_version.as_deref().map(str::trim).filter(|s| !s.is_empty()), now],
            )?;

            let mut artwork_count: usize = 0;
            for hint in &body.artwork_hints {
                let art_path = hint.artwork_path.trim();
                if art_path.is_empty() {
                    continue;
                }
                let track_path_norm = hint
                    .track_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(normalize_fs_path);
                let cache_key = if let Some(ref tp) = track_path_norm {
                    format!("path::{}", tp)
                } else {
                    let key_parts = format!(
                        "meta::{}::{}::{}",
                        normalize_title(&hint.artist),
                        normalize_title(&hint.album),
                        normalize_title(&hint.title)
                    );
                    if key_parts == "meta::::::" {
                        continue;
                    }
                    key_parts
                };
                tx.execute(
                    "INSERT INTO noctis_artwork_cache
                        (cache_key, artist, album, track_title, track_path, artwork_path, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     ON CONFLICT(cache_key) DO UPDATE SET
                        artist = excluded.artist,
                        album = excluded.album,
                        track_title = excluded.track_title,
                        track_path = COALESCE(excluded.track_path, noctis_artwork_cache.track_path),
                        artwork_path = excluded.artwork_path,
                        updated_at = excluded.updated_at",
                    params![
                        cache_key,
                        hint.artist.trim(),
                        hint.album.trim(),
                        hint.title.trim(),
                        track_path_norm,
                        art_path,
                        now,
                    ],
                )?;
                artwork_count += 1;
            }

            let mut playlists_count: usize = 0;
            for pl in &body.playlists {
                let pid = pl.playlist_id.trim();
                let name = pl.name.trim();
                if pid.is_empty() || name.is_empty() {
                    continue;
                }
                let paths_json = serde_json::to_string(&pl.track_paths)?;
                let pl_updated = pl.updated_at.unwrap_or(now);
                tx.execute(
                    "INSERT INTO noctis_playlists (playlist_id, name, track_paths_json, updated_at)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(playlist_id) DO UPDATE SET
                        name = excluded.name,
                        track_paths_json = excluded.track_paths_json,
                        updated_at = excluded.updated_at",
                    params![pid, name, paths_json, pl_updated],
                )?;
                playlists_count += 1;
            }

            let mut favorites_followed: usize = 0;
            if !body.favorite_artists.is_empty() {
                for fav in &body.favorite_artists {
                    let trimmed = fav.trim();
                    let norm_fav = normalize_title(trimmed);
                    if norm_fav.is_empty() {
                        continue;
                    }
                    tx.execute(
                        "INSERT INTO noctis_favorite_artists (artist_key, artist_name, updated_at)
                         VALUES (?1, ?2, ?3)
                         ON CONFLICT(artist_key) DO UPDATE SET
                            artist_name = excluded.artist_name,
                            updated_at = excluded.updated_at",
                        params![norm_fav, trimmed, now],
                    )?;
                }
            }
            if body.sync_favorites && !body.favorite_artists.is_empty() {
                let mut local_artists: Vec<(i64, String, i64)> = Vec::new();
                {
                    let mut stmt = tx.prepare(
                        "SELECT id, display_name, track_discography FROM local_artists",
                    )?;
                    let rows = stmt.query_map([], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
                    })?;
                    for row in rows.flatten() {
                        local_artists.push(row);
                    }
                }
                for fav in &body.favorite_artists {
                    let norm_fav = normalize_title(fav);
                    if norm_fav.is_empty() {
                        continue;
                    }
                    for (artist_id, display_name, tracked) in &mut local_artists {
                        if *tracked == 0 && normalize_title(display_name) == norm_fav {
                            tx.execute(
                                "UPDATE local_artists SET track_discography = 1, updated_at = ?1 WHERE id = ?2",
                                params![now, *artist_id],
                            )?;
                            *tracked = 1;
                            favorites_followed += 1;
                        }
                    }
                }
            }

            // High-Water Mark Delta reconciliation for Noctis historical PlayCount, BPM, and MusicalKey
            // Pre-load local track lookup maps once (O(N + M)) instead of per-track SQL scans (O(M * N)).
            let lookup_index = if body.tracks.is_empty() {
                None
            } else {
                Some(LocalTrackLookupIndex::load(&tx)?)
            };
            let mut tracks_synced: usize = 0;
            let mut external_plays_added: i64 = 0;
            for item in &body.tracks {
                let matched_id = lookup_index.as_ref().and_then(|idx| {
                    idx.resolve(
                        item.file_path.as_deref(),
                        item.artist.as_deref(),
                        item.title.as_deref(),
                        item.album.as_deref(),
                    )
                });

                let track_key = if let Some(tid) = matched_id {
                    format!("local::{}", tid)
                } else if let Some(tp) = item
                    .file_path
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    format!("path::{}", normalize_fs_path(tp))
                } else {
                    let a = normalize_title(item.artist.as_deref().unwrap_or(""));
                    let al = normalize_title(item.album.as_deref().unwrap_or(""));
                    let t = normalize_title(item.title.as_deref().unwrap_or(""));
                    if a.is_empty() || t.is_empty() {
                        continue;
                    }
                    format!("meta::{}::{}::{}", a, al, t)
                };

                let mut delta: i64 = 0;
                if let Some(raw_count) = item.play_count {
                    let noctis_count = raw_count.max(0);
                    let legacy_play_count: i64 = tx
                        .query_row(
                            "SELECT legacy_play_count FROM noctis_sync_state WHERE track_key = ?1",
                            params![&track_key],
                            |r| r.get(0),
                        )
                        .unwrap_or(0);
                    delta = (noctis_count - legacy_play_count).max(0);
                    let high_water = legacy_play_count.max(noctis_count);
                    tx.execute(
                        "INSERT INTO noctis_sync_state (track_key, legacy_play_count, last_sync_at)
                         VALUES (?1, ?2, ?3)
                         ON CONFLICT(track_key) DO UPDATE SET
                            legacy_play_count = MAX(noctis_sync_state.legacy_play_count, excluded.legacy_play_count),
                            last_sync_at = excluded.last_sync_at",
                        params![&track_key, high_water, now],
                    )?;
                }

                if let Some(tid) = matched_id {
                    let bpm_clean = item.bpm.filter(|b| b.is_finite() && *b > 0.0 && *b < 400.0);
                    let key_clean = item
                        .musical_key
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    let genre_clean = item
                        .genre
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);

                    tx.execute(
                        "UPDATE local_tracks
                         SET external_play_count = external_play_count + ?1,
                             bpm = COALESCE(?2, bpm),
                             musical_key = COALESCE(?3, musical_key),
                             genre = COALESCE(NULLIF(TRIM(genre), ''), ?4),
                             updated_at = ?5
                         WHERE id = ?6",
                        params![delta, bpm_clean, key_clean, genre_clean, now, tid],
                    )?;
                    external_plays_added += delta;
                    tracks_synced += 1;
                }
            }

            tx.commit()?;
            Ok((
                artwork_count,
                playlists_count,
                favorites_followed,
                tracks_synced,
                external_plays_added,
            ))
        })
        .await?;

    st.catalog.invalidate_affinity();

    Ok(Json(serde_json::json!({
        "ok": true,
        "artwork_hints_synced": artwork_count,
        "playlists_synced": playlists_count,
        "favorites_followed": favorites_followed,
        "tracks_synced": tracks_synced,
        "external_plays_added": external_plays_added,
        "synced_at": now,
    }))
    .into_response())
}

// 4. GET /api/v1/bridge/track-status
#[derive(Debug, Deserialize)]
pub struct TrackStatusQuery {
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub artist: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub album: Option<String>,
}

pub async fn track_status(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Query(q): Query<TrackStatusQuery>,
) -> Result<Response, ApiError> {
    let server_port = st.cfg.read().unwrap().server_port;
    if let Err(resp) = require_direct_local(peer, &headers, server_port) {
        return Ok(resp);
    }

    let (track_opt, active_job) = st
        .db
        .run_read(move |conn| {
            let track = resolve_local_track(
                conn,
                q.path.as_deref(),
                q.artist.as_deref(),
                q.title.as_deref(),
                q.album.as_deref(),
            )?;
            let job = find_active_job(
                conn,
                track.as_ref().map(|t| t.id),
                track
                    .as_ref()
                    .map(|t| t.artist_name.as_str())
                    .or(q.artist.as_deref()),
                track
                    .as_ref()
                    .map(|t| t.title.as_str())
                    .or(q.title.as_deref()),
            )?;
            Ok((track, job))
        })
        .await?;

    if let Some(track) = track_opt {
        let report = track
            .audit_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<ForensicsReport>(raw).ok());
        let verdict = compute_bridge_verdict(
            &track.codec,
            track.bit_depth,
            track.bitrate_kbps,
            &track.quality_tier,
            report.as_ref(),
        );
        let quality_label = format_quality_label(
            &track.codec,
            track.bit_depth,
            track.sample_rate,
            track.bitrate_kbps,
        );
        return Ok(Json(serde_json::json!({
            "found": true,
            "local_track_id": track.id,
            "album_id": track.album_id,
            "artist_id": track.artist_id,
            "artist": track.artist_name,
            "album": track.album_title,
            "title": track.title,
            "file_path": track.file_path,
            "codec": track.codec,
            "bit_depth": track.bit_depth,
            "sample_rate": track.sample_rate,
            "bitrate_kbps": track.bitrate_kbps,
            "duration_ms": track.duration_ms,
            "quality_tier": track.quality_tier,
            "quality_label": quality_label,
            "master_ceiling": track.master_ceiling,
            "master_ceiling_source": track.master_ceiling_source,
            "upgrade_suppressed": matches!(track.master_ceiling.as_deref(), Some("confirmed_best" | "lossy_best")),
            "spectral_cutoff_hz": report.as_ref().and_then(|r| r.detected_cutoff_hz),
            "md5_valid": report.as_ref().and_then(|r| r.md5_valid),
            "verdict": verdict,
            "verdict_reason": report.as_ref().and_then(|r| r.reason.clone()),
            "active_job": active_job,
        }))
        .into_response());
    }

    Ok(Json(serde_json::json!({
        "found": false,
        "verdict": "unscanned",
        "active_job": active_job,
    }))
    .into_response())
}

// 5. POST /api/v1/bridge/upgrade-track
#[derive(Debug, Deserialize)]
pub struct UpgradeTrackRequest {
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub album: Option<String>,
}

pub async fn upgrade_track(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<UpgradeTrackRequest>,
) -> Result<Response, ApiError> {
    let server_port = st.cfg.read().unwrap().server_port;
    if let Err(resp) = require_direct_local(peer, &headers, server_port) {
        return Ok(resp);
    }

    let now = Utc::now().timestamp();
    let outcome = st
        .db
        .run(move |conn| -> anyhow::Result<Result<(String, String, bool, Option<i64>), &'static str>> {
            let matched = resolve_local_track(
                conn,
                body.file_path.as_deref(),
                Some(&body.artist),
                Some(&body.title),
                body.album.as_deref(),
            )?;

            let target_artist = if !body.artist.trim().is_empty() {
                body.artist.trim().to_string()
            } else if let Some(ref t) = matched {
                t.artist_name.clone()
            } else {
                return Ok(Err("artist and title are required"));
            };
            let target_title = if !body.title.trim().is_empty() {
                body.title.trim().to_string()
            } else if let Some(ref t) = matched {
                t.title.clone()
            } else {
                return Ok(Err("artist and title are required"));
            };
            let target_album = body
                .album
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .or_else(|| matched.as_ref().map(|t| t.album_title.clone()))
                .unwrap_or_default();

            let replace_local_track_id = matched.as_ref().map(|t| t.id);

            if let Some(existing) = find_active_job(
                conn,
                replace_local_track_id,
                Some(&target_artist),
                Some(&target_title),
            )? {
                return Ok(Ok((
                    existing.job_id,
                    existing.status,
                    true,
                    replace_local_track_id,
                )));
            }

            let cover_url: Option<String> = if let Some(ref t) = matched {
                conn.query_row(
                    "SELECT cover_url FROM local_albums WHERE id = ?1",
                    params![t.album_id],
                    |r| r.get(0),
                )
                .ok()
                .flatten()
            } else {
                None
            };

            let replace_reason: Option<&'static str> = matched.as_ref().map(|t| {
                if matches!(
                    t.integrity_status.as_deref(),
                    Some("corrupt" | "md5_mismatch" | "truncated")
                ) {
                    "corrupt_heal"
                } else {
                    "lossy_upgrade"
                }
            });

            let id = uuid::Uuid::new_v4().to_string();
            conn.execute(
                "INSERT INTO download_jobs (
                    id, target_artist, target_album, target_track, target_track_number, target_disc_number,
                    target_duration_ms, target_isrc, catalog_album_id, catalog_track_id, cover_url,
                    replace_local_track_id, replace_reason, status, progress, speed_bps, attempts, explicit_pick,
                    created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL, ?9, ?10, ?11, 'queued', 0.0, 0, 0, 0, ?12, ?12)",
                params![
                    id,
                    target_artist,
                    target_album,
                    target_title,
                    matched.as_ref().and_then(|t| t.track_number),
                    matched.as_ref().and_then(|t| t.disc_number),
                    matched.as_ref().and_then(|t| t.duration_ms),
                    matched.as_ref().and_then(|t| t.isrc.clone()),
                    cover_url,
                    replace_local_track_id,
                    replace_reason,
                    now,
                ],
            )?;

            Ok(Ok((id, "queued".to_string(), false, replace_local_track_id)))
        })
        .await?;

    match outcome {
        Err(msg) => Ok((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": msg }))).into_response()),
        Ok((job_id, status, already_active, replace_local_track_id)) => {
            if !already_active {
                let _ = st.events.send(serde_json::json!({
                    "type": "job_updated",
                    "data": { "queued": 1 }
                }));
            }
            Ok(Json(serde_json::json!({
                "job_id": job_id,
                "status": status,
                "already_active": already_active,
                "replace_local_track_id": replace_local_track_id,
            }))
            .into_response())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::CatalogService;
    use crate::config::AppConfig;
    use crate::db::Database;
    use crate::server::build_router;
    use crate::soulseek::client::new_search_limiter;
    use crate::soulseek::daemon::SlskdManager;
    use axum::body::{to_bytes, Body};
    use axum::extract::ConnectInfo;
    use axum::http::{Method, Request};
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::{Arc, RwLock};
    use tokio::sync::broadcast;
    use tower::ServiceExt;

    fn test_bridge_state(remote_enabled: bool) -> AppState {
        let tmp = std::env::temp_dir().join(format!(
            "crate_bridge_test_{}.db",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open(&tmp).expect("open test db");
        let mut cfg = AppConfig::default();
        cfg.library_path = r"D:\TestLibrary".to_string();
        cfg.remote_api_token = "0123456789abcdef0123456789abcdef".to_string();
        cfg.remote_access_enabled = remote_enabled;
        let catalog = CatalogService::new(db.clone());
        let (events, _) = broadcast::channel(16);
        let (library_watcher_tx, _) =
            tokio::sync::watch::channel(std::path::PathBuf::from(&cfg.library_path));
        AppState {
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
        }
    }

    fn make_req(
        method: Method,
        uri: &str,
        peer: SocketAddr,
        headers: Vec<(&str, &str)>,
        json_body: Option<serde_json::Value>,
    ) -> Request<Body> {
        let mut builder = Request::builder().method(method).uri(uri);
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
            builder = builder.header("host", "127.0.0.1:48120");
        }
        for (k, v) in headers {
            builder = builder.header(k, v);
        }
        let body = if let Some(val) = json_body {
            builder = builder.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&val).unwrap())
        } else {
            Body::empty()
        };
        let mut req = builder.body(body).unwrap();
        req.extensions_mut().insert(ConnectInfo(peer));
        req
    }

    async fn read_json(resp: axum::response::Response) -> serde_json::Value {
        let bytes = to_bytes(resp.into_body(), 1024 * 1024).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn bridge_scrobble_updates_telemetry_and_deduplicates_rapid_repeats() {
        let state = test_bridge_state(false);
        let app = build_router(state.clone());
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 52001);
        let ts = Utc::now().timestamp();

        let payload = serde_json::json!({
            "artist": "Boards of Canada",
            "title": "Roygbiv",
            "album": "Music Has the Right to Children",
            "duration_secs": 151.0,
            "listened_secs": 120.0,
            "played_at": ts
        });

        let res1 = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/scrobble",
                lo,
                vec![],
                Some(payload.clone()),
            ))
            .await
            .unwrap();
        assert_eq!(res1.status(), StatusCode::OK);
        let j1 = read_json(res1).await;
        assert_eq!(j1["ok"], true);
        assert_eq!(j1["recorded"], true);
        assert_eq!(j1["deduplicated"], false);

        // Second scrobble within 60s window must deduplicate
        let mut payload2 = payload.clone();
        payload2["played_at"] = serde_json::json!(ts + 15);
        payload2["listened_secs"] = serde_json::json!(140.0);
        let res2 = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/scrobble",
                lo,
                vec![],
                Some(payload2),
            ))
            .await
            .unwrap();
        assert_eq!(res2.status(), StatusCode::OK);
        let j2 = read_json(res2).await;
        assert_eq!(j2["ok"], true);
        assert_eq!(j2["recorded"], false);
        assert_eq!(j2["deduplicated"], true);

        let (events_count, affinity_plays, affinity_ms): (i64, i64, i64) = state
            .db
            .run(|conn| {
                let c: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM play_events WHERE artist_key = 'boards of canada'",
                    [],
                    |r| r.get(0),
                )?;
                let (p, ms): (i64, i64) = conn.query_row(
                    "SELECT play_count, total_ms FROM artist_affinity WHERE artist_key = 'boards of canada'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                Ok((c, p, ms))
            })
            .await
            .unwrap();
        assert_eq!(events_count, 1);
        assert_eq!(affinity_plays, 1);
        assert_eq!(affinity_ms, 140_000);
    }

    #[tokio::test]
    async fn bridge_noctis_sync_persists_artwork_playlists_and_optional_favorites() {
        let state = test_bridge_state(false);
        let now = Utc::now().timestamp();
        state
            .db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO local_artists (folder_name, display_name, track_discography, is_local_only, updated_at)
                     VALUES ('Burial', 'Burial', 0, 0, ?1)",
                    params![now],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let app = build_router(state.clone());
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 52002);

        // First sync with sync_favorites = false should NOT toggle track_discography
        let res1 = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/noctis-sync",
                lo,
                vec![],
                Some(serde_json::json!({
                    "app_version": "1.9.2",
                    "favorite_artists": ["Burial"],
                    "sync_favorites": false,
                    "artwork_hints": [
                        {
                            "artist": "Burial",
                            "album": "Untrue",
                            "title": "Archangel",
                            "track_path": r"D:\TestLibrary\Burial\Untrue\02 Archangel.flac",
                            "artwork_path": r"C:\Users\test\AppData\Local\Noctis\art\untrue.jpg"
                        }
                    ],
                    "playlists": [
                        {
                            "playlist_id": "pl-late-night",
                            "name": "Late Night",
                            "track_paths": [r"D:\TestLibrary\Burial\Untrue\02 Archangel.flac"]
                        }
                    ]
                })),
            ))
            .await
            .unwrap();
        assert_eq!(res1.status(), StatusCode::OK);
        let j1 = read_json(res1).await;
        assert_eq!(j1["artwork_hints_synced"], 1);
        assert_eq!(j1["playlists_synced"], 1);
        assert_eq!(j1["favorites_followed"], 0);

        let (art_path, pl_name, tracked_before, noctis_ver): (String, String, i64, Option<String>) =
            state
                .db
                .run(|conn| {
                    let art: String = conn.query_row(
                        "SELECT artwork_path FROM noctis_artwork_cache LIMIT 1",
                        [],
                        |r| r.get(0),
                    )?;
                    let pl: String = conn.query_row(
                        "SELECT name FROM noctis_playlists WHERE playlist_id = 'pl-late-night'",
                        [],
                        |r| r.get(0),
                    )?;
                    let tr: i64 = conn.query_row(
                        "SELECT track_discography FROM local_artists WHERE display_name = 'Burial'",
                        [],
                        |r| r.get(0),
                    )?;
                    let ver: Option<String> = conn.query_row(
                        "SELECT noctis_version FROM noctis_bridge_state WHERE id = 1",
                        [],
                        |r| r.get(0),
                    )?;
                    Ok((art, pl, tr, ver))
                })
                .await
                .unwrap();
        assert_eq!(art_path, r"C:\Users\test\AppData\Local\Noctis\art\untrue.jpg");
        assert_eq!(pl_name, "Late Night");
        assert_eq!(tracked_before, 0);
        assert_eq!(noctis_ver.as_deref(), Some("1.9.2"));

        // Second sync with sync_favorites = true marks Burial followed
        let res2 = app
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/noctis-sync",
                lo,
                vec![],
                Some(serde_json::json!({
                    "favorite_artists": ["Burial"],
                    "sync_favorites": true
                })),
            ))
            .await
            .unwrap();
        assert_eq!(res2.status(), StatusCode::OK);
        let j2 = read_json(res2).await;
        assert_eq!(j2["favorites_followed"], 1);

        let tracked_after: i64 = state
            .db
            .run(|conn| {
                Ok(conn.query_row(
                    "SELECT track_discography FROM local_artists WHERE display_name = 'Burial'",
                    [],
                    |r| r.get(0),
                )?)
            })
            .await
            .unwrap();
        assert_eq!(tracked_after, 1);
    }

    #[tokio::test]
    async fn bridge_track_status_and_upgrade_track_match_by_normalized_path_and_metadata() {
        let state = test_bridge_state(false);
        let now = Utc::now().timestamp();
        let report_json = serde_json::to_string(&ForensicsReport {
            verdict: VerdictKind::Pass,
            reason: None,
            codec: "flac".to_string(),
            bit_depth: Some(24),
            sample_rate: Some(96000),
            md5_valid: Some(true),
            zero_padded_ratio: Some(0.01),
            detected_cutoff_hz: Some(42100.0),
            cliff_drop_db: Some(5.0),
            upper_floor_db: Some(-70.0),
            spectrum_bins_db: vec![],
            max_freq_hz: 48000.0,
            ..Default::default()
        })
        .unwrap();

        let track_id: i64 = state
            .db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Daft Punk', 'Daft Punk', ?1)",
                    params![now],
                )?;
                let artist_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_albums (artist_id, folder_path, title, updated_at) VALUES (?1, 'D:\\TestLibrary\\Daft Punk\\RAM', 'Random Access Memories', ?2)",
                    params![artist_id, now],
                )?;
                let album_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_tracks (
                        album_id, artist_id, file_path, filename, mtime, file_size,
                        codec, bit_depth, sample_rate, bitrate_kbps, duration_ms,
                        title, track_number, disc_number, quality_tier, audit_json, updated_at
                     ) VALUES (?1, ?2, ?3, '01 Give Life Back to Music.flac', ?4, 123456,
                        'flac', 24, 96000, 3100, 274000,
                        'Give Life Back to Music', 1, 1, 'hires_verified', ?5, ?4)",
                    params![
                        album_id,
                        artist_id,
                        r"D:\TestLibrary\Daft Punk\RAM\01 Give Life Back to Music.flac",
                        now,
                        report_json,
                    ],
                )?;
                Ok(conn.last_insert_rowid())
            })
            .await
            .unwrap();

        let app = build_router(state.clone());
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 52003);

        // 1. Lookup by normalized path (forward slashes + lowercase)
        let encoded_path = urlencoding::encode("d:/testlibrary/daft punk/ram/01 give life back to music.flac");
        let res_path = app
            .clone()
            .oneshot(make_req(
                Method::GET,
                &format!("/api/v1/bridge/track-status?path={}", encoded_path),
                lo,
                vec![],
                None,
            ))
            .await
            .unwrap();
        assert_eq!(res_path.status(), StatusCode::OK);
        let j_path = read_json(res_path).await;
        assert_eq!(j_path["found"], true);
        assert_eq!(j_path["local_track_id"], track_id);
        assert_eq!(j_path["verdict"], "hires");
        assert_eq!(j_path["quality_label"], "24-bit / 96 kHz FLAC");
        assert_eq!(j_path["spectral_cutoff_hz"], 42100.0);

        // 2. Lookup by artist + title
        let res_meta = app
            .clone()
            .oneshot(make_req(
                Method::GET,
                "/api/v1/bridge/track-status?artist=Daft%20Punk&title=Give%20Life%20Back%20to%20Music",
                lo,
                vec![],
                None,
            ))
            .await
            .unwrap();
        assert_eq!(res_meta.status(), StatusCode::OK);
        let j_meta = read_json(res_meta).await;
        assert_eq!(j_meta["found"], true);
        assert_eq!(j_meta["local_track_id"], track_id);
        assert_eq!(j_meta["verdict"], "hires");

        // 3. Upgrade track queues job once and deduplicates second call
        let up1 = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/upgrade-track",
                lo,
                vec![],
                Some(serde_json::json!({
                    "file_path": "d:/testlibrary/daft punk/ram/01 give life back to music.flac",
                    "artist": "Daft Punk",
                    "title": "Give Life Back to Music"
                })),
            ))
            .await
            .unwrap();
        assert_eq!(up1.status(), StatusCode::OK);
        let ju1 = read_json(up1).await;
        assert_eq!(ju1["already_active"], false);
        assert_eq!(ju1["status"], "queued");
        assert_eq!(ju1["replace_local_track_id"], track_id);

        let up2 = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/upgrade-track",
                lo,
                vec![],
                Some(serde_json::json!({
                    "artist": "Daft Punk",
                    "title": "Give Life Back to Music"
                })),
            ))
            .await
            .unwrap();
        assert_eq!(up2.status(), StatusCode::OK);
        let ju2 = read_json(up2).await;
        assert_eq!(ju2["already_active"], true);
        assert_eq!(ju2["job_id"], ju1["job_id"]);

        // 4. Ping reflects active download count
        let ping_res = app
            .oneshot(make_req(Method::GET, "/api/v1/bridge/ping", lo, vec![], None))
            .await
            .unwrap();
        assert_eq!(ping_res.status(), StatusCode::OK);
        let j_ping = read_json(ping_res).await;
        assert_eq!(j_ping["app"], "crate");
        assert_eq!(j_ping["bridge_api_version"], 1);
        assert_eq!(j_ping["active_downloads"], 1);
    }

    #[tokio::test]
    async fn bridge_rejects_non_loopback_and_proxied_requests_with_403() {
        let state = test_bridge_state(true);
        let app = build_router(state);
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 52004);
        let remote = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50)), 52005);

        // Proxied GET without token -> 403
        let r1 = app
            .clone()
            .oneshot(make_req(
                Method::GET,
                "/api/v1/bridge/ping",
                lo,
                vec![("x-forwarded-for", "203.0.113.10")],
                None,
            ))
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::FORBIDDEN);

        // Proxied POST WITH valid remote bearer token -> still 403
        let r2 = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/scrobble",
                lo,
                vec![
                    ("x-forwarded-for", "203.0.113.10"),
                    ("authorization", "Bearer 0123456789abcdef0123456789abcdef"),
                ],
                Some(serde_json::json!({ "artist": "A", "title": "B" })),
            ))
            .await
            .unwrap();
        assert_eq!(r2.status(), StatusCode::FORBIDDEN);

        // Non-loopback peer IP WITH valid remote bearer token -> still 403
        let r3 = app
            .oneshot(make_req(
                Method::GET,
                "/api/v1/bridge/track-status?artist=A&title=B",
                remote,
                vec![("authorization", "Bearer 0123456789abcdef0123456789abcdef")],
                None,
            ))
            .await
            .unwrap();
        assert_eq!(r3.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn track_imported_ws_event_contains_required_noctis_fields() {
        let report = ForensicsReport {
            verdict: VerdictKind::Pass,
            reason: None,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            md5_valid: Some(true),
            zero_padded_ratio: None,
            detected_cutoff_hz: Some(21400.0),
            cliff_drop_db: None,
            upper_floor_db: None,
            spectrum_bins_db: vec![],
            max_freq_hz: 22050.0,
            ..Default::default()
        };
        let ev = build_track_imported_event(
            "job-123",
            r"D:\TestLibrary\Four Tet\Rounds\01 Hands.flac",
            "Four Tet",
            "Hands",
            "Rounds",
            Some(&report),
            Some(42),
        );
        assert_eq!(ev["type"], "track_imported");
        assert_eq!(ev["data"]["job_id"], "job-123");
        assert_eq!(
            ev["data"]["file_path"],
            r"D:\TestLibrary\Four Tet\Rounds\01 Hands.flac"
        );
        assert_eq!(ev["data"]["artist"], "Four Tet");
        assert_eq!(ev["data"]["title"], "Hands");
        assert_eq!(ev["data"]["album"], "Rounds");
        assert_eq!(ev["data"]["verdict"], "lossless");
        assert_eq!(ev["data"]["quality_label"], "16-bit / 44.1 kHz FLAC");
        assert_eq!(ev["data"]["replaced_local_track_id"], 42);
    }

    #[tokio::test]
    async fn noctis_sync_high_water_mark_delta_reconciles_playcount_bpm_and_key_without_double_counting() {
        let state = test_bridge_state(false);
        let now = Utc::now().timestamp();
        let track_path = r"D:\TestLibrary\Aphex Twin\SAW\01 Xtal.flac";

        let track_id: i64 = state
            .db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Aphex Twin', 'Aphex Twin', ?1)",
                    params![now],
                )?;
                let artist_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_albums (artist_id, folder_path, title, updated_at) VALUES (?1, 'D:\\TestLibrary\\Aphex Twin\\SAW', 'Selected Ambient Works', ?2)",
                    params![artist_id, now],
                )?;
                let album_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_tracks (
                        album_id, artist_id, file_path, filename, mtime, file_size,
                        codec, duration_ms, title, updated_at
                     ) VALUES (?1, ?2, ?3, '01 Xtal.flac', ?4, 99999, 'flac', 294000, 'Xtal', ?4)",
                    params![album_id, artist_id, track_path, now],
                )?;
                Ok(conn.last_insert_rowid())
            })
            .await
            .unwrap();

        let app = build_router(state.clone());
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 52010);

        // Sync 1: Noctis reports PlayCount = 15, BPM = 115.5, MusicalKey = "F#m"
        let r1 = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/noctis-sync",
                lo,
                vec![],
                Some(serde_json::json!({
                    "tracks": [{
                        "file_path": track_path,
                        "PlayCount": 15,
                        "Bpm": 115.5,
                        "MusicalKey": "F#m"
                    }]
                })),
            ))
            .await
            .unwrap();
        assert_eq!(r1.status(), StatusCode::OK);
        let j1 = read_json(r1).await;
        assert_eq!(j1["tracks_synced"], 1);
        assert_eq!(j1["external_plays_added"], 15);

        // Sync 2: Repeated identical sync (PlayCount still 15) -> delta = 0 (ZERO double-counting)
        let r2 = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/noctis-sync",
                lo,
                vec![],
                Some(serde_json::json!({
                    "tracks": [{
                        "file_path": track_path,
                        "PlayCount": 15,
                        "Bpm": 115.5,
                        "MusicalKey": "F#m"
                    }]
                })),
            ))
            .await
            .unwrap();
        assert_eq!(r2.status(), StatusCode::OK);
        let j2 = read_json(r2).await;
        assert_eq!(j2["external_plays_added"], 0);

        // Sync 3: Lower count (e.g. partial DB reset in Noctis = 10) -> delta = 0, high-water preserved
        let r3 = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/noctis-sync",
                lo,
                vec![],
                Some(serde_json::json!({
                    "tracks": [{
                        "file_path": track_path,
                        "PlayCount": 10
                    }]
                })),
            ))
            .await
            .unwrap();
        assert_eq!(r3.status(), StatusCode::OK);
        let j3 = read_json(r3).await;
        assert_eq!(j3["external_plays_added"], 0);

        // Sync 4: Noctis count increases to 22 -> delta = 7 (22 - 15)
        let r4 = app
            .oneshot(make_req(
                Method::POST,
                "/api/v1/bridge/noctis-sync",
                lo,
                vec![],
                Some(serde_json::json!({
                    "tracks": [{
                        "file_path": track_path,
                        "PlayCount": 22,
                        "Bpm": 116.0,
                        "MusicalKey": "F# minor"
                    }]
                })),
            ))
            .await
            .unwrap();
        assert_eq!(r4.status(), StatusCode::OK);
        let j4 = read_json(r4).await;
        assert_eq!(j4["external_plays_added"], 7);

        let (ext_plays, bpm, mkey, legacy_hwm): (i64, Option<f64>, Option<String>, i64) = state
            .db
            .run(move |conn| {
                let (e, b, k): (i64, Option<f64>, Option<String>) = conn.query_row(
                    "SELECT external_play_count, bpm, musical_key FROM local_tracks WHERE id = ?1",
                    params![track_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )?;
                let hwm: i64 = conn.query_row(
                    "SELECT legacy_play_count FROM noctis_sync_state WHERE track_key = ?1",
                    params![format!("local::{}", track_id)],
                    |r| r.get(0),
                )?;
                Ok((e, b, k, hwm))
            })
            .await
            .unwrap();

        assert_eq!(ext_plays, 22);
        assert_eq!(legacy_hwm, 22);
        assert_eq!(bpm, Some(116.0));
        assert_eq!(mkey.as_deref(), Some("F# minor"));
    }

    #[test]
    fn local_track_lookup_index_resolves_normalized_paths_and_metadata_in_memory() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("bridge_lookup.db")).unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at)
                 VALUES (1, 'Madvillain', 'Madvillain', 1),
                        (2, 'Burial', 'Burial', 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at)
                 VALUES (10, 1, 'D:\\Music\\Madvillain\\Madvillainy', 'Madvillainy', 1, 1),
                        (20, 2, 'D:\\Music\\Burial\\Untrue', 'Untrue', 1, 1),
                        (21, 2, 'D:\\Music\\Burial\\Untrue Deluxe', 'Untrue Deluxe', 1, 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, title, updated_at)
                 VALUES (100, 10, 1, 'D:\\Music\\Madvillain\\Madvillainy\\01 Accordion.flac', '01 Accordion.flac', 1, 1000, 'flac', 'Accordion', 1),
                        (200, 20, 2, 'D:\\Music\\Burial\\Untrue\\02 Archangel.flac', '02 Archangel.flac', 1, 1000, 'flac', 'Archangel', 1),
                        (201, 21, 2, 'D:\\Music\\Burial\\Untrue Deluxe\\02 Archangel.flac', '02 Archangel.flac', 1, 1000, 'flac', 'Archangel', 1)",
                [],
            )?;

            let idx = super::LocalTrackLookupIndex::load(conn)?;

            // Case-insensitive + slash-normalized + \\?\ prefix path match
            assert_eq!(
                idx.resolve(
                    Some("d:/music/madvillain/madvillainy/01 accordion.flac"),
                    None,
                    None,
                    None
                ),
                Some(100)
            );
            assert_eq!(
                idx.resolve(
                    Some(r"\\?\D:\Music\Madvillain\Madvillainy\01 Accordion.flac"),
                    None,
                    None,
                    None
                ),
                Some(100)
            );

            // Fallback normalized (artist, title, album) lookup disambiguates album editions
            assert_eq!(
                idx.resolve(
                    Some("Z:/moved/elsewhere/archangel.flac"),
                    Some("burial"),
                    Some("Archangel"),
                    Some("Untrue Deluxe")
                ),
                Some(201)
            );
            assert_eq!(
                idx.resolve(None, Some("Burial"), Some("Archangel"), Some("Untrue")),
                Some(200)
            );
            assert_eq!(
                idx.resolve(Some("Z:/missing.flac"), Some("Unknown"), Some("Nope"), None),
                None
            );
            Ok(())
        })
        .unwrap();
    }
}
