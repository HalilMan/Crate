use crate::db::local_search::{sync_local_album_fts, sync_local_track_fts};
use crate::db::Database;
use crate::importer::tagger::move_file_to_trash;
use crate::library::duplicates::{
    build_duplicate_groups, compute_audio_file_fingerprint, load_tracks_with_cached_fingerprints,
    record_undo_entry, remove_tracks_from_db, resolve_duplicates, save_track_fingerprint,
    undo_library_trash, DuplicateResolutionItem, DuplicateScanStatus, DuplicatesResponse,
    UndoMovedFileEntry,
};
use crate::library::scanner::scan_library;
use crate::server::is_direct_local_request;
use crate::server::routes::settings::OptionalPeerAddr;
use crate::server::state::{ApiError, AppState};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use lofty::config::WriteOptions;
use lofty::file::TaggedFileExt;
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey, Tag, TagExt};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path as FsPath, PathBuf};
use std::sync::atomic::Ordering;

/// Formats a Windows `explorer.exe` raw argument `/select,"<clean_path>"` safely:
/// normalizes `/` to `\`, strips extended-length `\\?\` prefixes, and rejects
/// embedded quotes or control characters so spaces, brackets, and Unicode work reliably.
pub fn format_windows_explorer_select_arg(raw_path: &str) -> Result<String, &'static str> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Empty path");
    }
    if trimmed.contains('"')
        || trimmed.contains('\0')
        || trimmed.contains('\r')
        || trimmed.contains('\n')
    {
        return Err("Path contains unsafe characters for Windows Explorer");
    }
    let normalized = trimmed.replace('/', "\\");
    let clean = normalized
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{}", rest))
        .or_else(|| normalized.strip_prefix(r"\\?\").map(|s| s.to_string()))
        .unwrap_or(normalized);
    Ok(format!("/select,\"{}\"", clean))
}

#[derive(Deserialize)]
pub struct RevealBody {
    pub album_id: Option<i64>,
    pub track_id: Option<i64>,
}

pub async fn reveal_in_explorer(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<RevealBody>,
) -> Result<Response, ApiError> {
    let server_port = st.cfg.read().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Reveal in Explorer is only available on desktop" })),
        )
            .into_response());
    }

    let lib_root = st.cfg.read().library_path.clone();
    let resolved: Option<(String, Option<String>, bool)> = st
        .db
        .run_read(move |conn| {
            if let Some(tid) = body.track_id {
                let p: Option<String> = conn
                    .query_row(
                        "SELECT file_path FROM local_tracks WHERE id = ?1",
                        params![tid],
                        |r| r.get(0),
                    )
                    .ok();
                return Ok(p.map(|s| (s, None, true)));
            }
            if let Some(aid) = body.album_id {
                let p: Option<String> = conn
                    .query_row(
                        "SELECT folder_path FROM local_albums WHERE id = ?1",
                        params![aid],
                        |r| r.get(0),
                    )
                    .ok();
                if let Some(fp) = p {
                    let track_parent: Option<String> = conn
                        .query_row(
                            "SELECT file_path FROM local_tracks WHERE album_id = ?1 LIMIT 1",
                            params![aid],
                            |r| r.get::<_, String>(0),
                        )
                        .ok()
                        .and_then(|tp| {
                            std::path::Path::new(&tp)
                                .parent()
                                .map(|d| d.to_string_lossy().to_string())
                        });
                    return Ok(Some((fp, track_parent, false)));
                }
                return Ok(None);
            }
            Ok(None)
        })
        .await?;

    let Some((primary_raw, fallback_raw, is_file)) = resolved else {
        return Ok((StatusCode::NOT_FOUND, "Target album or track not found").into_response());
    };

    let reveal_outcome = tokio::task::spawn_blocking(
        move || -> Result<String, (StatusCode, String)> {
            let target_raw = if std::path::Path::new(&primary_raw).exists() {
                primary_raw
            } else if let Some(fb) = fallback_raw {
                fb
            } else {
                return Err((StatusCode::NOT_FOUND, "Target path not found on disk".to_string()));
            };

            let root_canon = std::fs::canonicalize(&lib_root)
                .unwrap_or_else(|_| std::path::PathBuf::from(&lib_root));
            let target_canon = std::fs::canonicalize(&target_raw)
                .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))?;
            if !target_canon.starts_with(&root_canon) {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Path is outside configured library".to_string(),
                ));
            }

            #[cfg(target_os = "windows")]
            let display_path = {
                use std::os::windows::process::CommandExt;
                let raw = target_canon.to_string_lossy();
                let normalized = raw.replace('/', "\\");
                let clean = normalized
                    .strip_prefix(r"\\?\UNC\")
                    .map(|rest| format!(r"\\{}", rest))
                    .or_else(|| normalized.strip_prefix(r"\\?\").map(|s| s.to_string()))
                    .unwrap_or(normalized);
                if clean.contains('"')
                    || clean.contains('\0')
                    || clean.contains('\r')
                    || clean.contains('\n')
                {
                    return Err((
                        StatusCode::BAD_REQUEST,
                        "Path contains unsupported quote or control characters".to_string(),
                    ));
                }
                let mut cmd = std::process::Command::new("explorer.exe");
                if is_file {
                    let select_arg = format_windows_explorer_select_arg(&clean)
                        .map_err(|msg| (StatusCode::BAD_REQUEST, msg.to_string()))?;
                    cmd.raw_arg(select_arg);
                } else {
                    cmd.raw_arg(format!("\"{}\"", clean));
                }
                let _ = cmd.spawn();
                clean
            };

            #[cfg(target_os = "linux")]
            let display_path = {
                let encoded_path = target_canon
                    .to_string_lossy()
                    .split('/')
                    .map(|seg| urlencoding::encode(seg).into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                let file_uri = format!("file://{}", encoded_path);
                let method = if is_file {
                    "org.freedesktop.FileManager1.ShowItems"
                } else {
                    "org.freedesktop.FileManager1.ShowFolders"
                };
                let dbus_ok = std::process::Command::new("dbus-send")
                    .args([
                        "--session",
                        "--dest=org.freedesktop.FileManager1",
                        "--type=method_call",
                        "/org/freedesktop/FileManager1",
                        method,
                        &format!("array:string:{}", file_uri),
                        "string:",
                    ])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);

                if !dbus_ok {
                    let fallback_dir = if is_file {
                        target_canon.parent().unwrap_or(&target_canon)
                    } else {
                        target_canon.as_path()
                    };
                    let _ = std::process::Command::new("xdg-open")
                        .arg(fallback_dir)
                        .spawn();
                }
                target_canon.to_string_lossy().to_string()
            };

            #[cfg(target_os = "macos")]
            let display_path = {
                let mut cmd = std::process::Command::new("open");
                if is_file {
                    cmd.arg("-R");
                }
                cmd.arg(&target_canon);
                let _ = cmd.spawn();
                target_canon.to_string_lossy().to_string()
            };

            Ok(display_path)
        },
    )
    .await
    .map_err(|e| ApiError(e.into()))?;

    match reveal_outcome {
        Ok(path) => Ok(Json(serde_json::json!({ "ok": true, "path": path })).into_response()),
        Err((status, msg)) => Ok((status, msg).into_response()),
    }
}

// ============================================================================
// Acoustic Duplicate Finder, Safe Consolidation, Undo & Batch Library Tools
// ============================================================================

struct DuplicateScanRunningGuard {
    state: std::sync::Arc<crate::server::state::DuplicateScanState>,
}

impl Drop for DuplicateScanRunningGuard {
    fn drop(&mut self) {
        self.state.running.store(false, Ordering::SeqCst);
        let mut status = self.state.status.write();
        if status.running {
            status.running = false;
            status.current_file = None;
            if status.finished_at.is_none() {
                status.finished_at = Some(Utc::now().timestamp());
            }
        }
    }
}

pub async fn start_duplicates_scan(
    State(st): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if st
        .duplicate_scan
        .running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        let status = st.duplicate_scan.status.read().clone();
        return Ok(Json(serde_json::json!({
            "started": false,
            "already_running": true,
            "status": status,
        })));
    }
    let running_guard = DuplicateScanRunningGuard {
        state: st.duplicate_scan.clone(),
    };

    let initial = DuplicateScanStatus {
        running: true,
        started_at: Some(Utc::now().timestamp()),
        ..Default::default()
    };
    *st.duplicate_scan.status.write() = initial.clone();

    let st_bg = st.clone();
    tokio::spawn(async move {
        let _running_guard = running_guard;
        let scan_res: anyhow::Result<()> = async {
            let candidates = st_bg
                .db
                .run_read(|conn| load_tracks_with_cached_fingerprints(conn))
                .await?;
            let total = candidates.len();
            {
                let mut status = st_bg.duplicate_scan.status.write();
                status.total = total;
            }
            let _ = st_bg.events.send(serde_json::json!({
                "type": "duplicate_scan_progress",
                "data": st_bg.duplicate_scan.status.read().clone(),
            }));

            let mut tracks_out = Vec::with_capacity(total);
            let mut fp_map: HashMap<i64, (Vec<u32>, u32)> = HashMap::new();
            let mut cached_hits = 0usize;
            let mut fingerprinted = 0usize;

            for (idx, cand) in candidates.into_iter().enumerate() {
                let track_id = cand.item.track_id;
                let file_path = PathBuf::from(&cand.item.file_path);
                let file_size = cand.item.file_size;
                let mtime = cand.mtime;
                let duration_ms = cand.item.duration_ms;

                if cand.cached_valid {
                    if let (Some(fp), Some(simhash)) = (cand.cached_fp, cand.cached_simhash) {
                        if !fp.is_empty() {
                            fp_map.insert(track_id, (fp, simhash));
                        }
                    }
                    cached_hits += 1;
                } else if tokio::fs::metadata(&file_path)
                    .await
                    .map(|m| m.is_file())
                    .unwrap_or(false)
                {
                    let path_clone = file_path.clone();
                    let decoded = tokio::time::timeout(
                        std::time::Duration::from_secs(20),
                        tokio::task::spawn_blocking(move || {
                            compute_audio_file_fingerprint(&path_clone)
                        }),
                    )
                    .await;
                    if let Ok(Ok(Ok((raw_fp, simhash, est_dur)))) = decoded {
                        if !raw_fp.is_empty() {
                            let fp_for_db = raw_fp.clone();
                            let dur = duration_ms.or(est_dur);
                            let _ = st_bg
                                .db
                                .run(move |conn| {
                                    save_track_fingerprint(
                                        conn, track_id, file_size, mtime, dur, simhash, &fp_for_db,
                                    )
                                })
                                .await;
                            fp_map.insert(track_id, (raw_fp, simhash));
                            fingerprinted += 1;
                        }
                    }
                }

                let processed = idx + 1;
                if processed % 10 == 0 || processed == total {
                    let snap = {
                        let mut status = st_bg.duplicate_scan.status.write();
                        status.processed = processed;
                        status.cached_hits = cached_hits;
                        status.fingerprinted = fingerprinted;
                        status.current_file = Some(cand.item.filename.clone());
                        status.clone()
                    };
                    let _ = st_bg.events.send(serde_json::json!({
                        "type": "duplicate_scan_progress",
                        "data": snap,
                    }));
                }

                tracks_out.push(cand.item);
            }

            let groups = tokio::task::spawn_blocking(move || {
                build_duplicate_groups(&tracks_out, &fp_map)
            })
            .await
            .unwrap_or_default();

            let reclaimable: i64 = groups.iter().map(|g| g.reclaimable_bytes).sum();
            let group_count = groups.len();
            *st_bg.duplicate_scan.groups.write() = groups;

            let final_status = {
                let mut status = st_bg.duplicate_scan.status.write();
                status.running = false;
                status.processed = total;
                status.cached_hits = cached_hits;
                status.fingerprinted = fingerprinted;
                status.group_count = group_count;
                status.reclaimable_bytes = reclaimable;
                status.current_file = None;
                status.finished_at = Some(Utc::now().timestamp());
                status.last_error = None;
                status.clone()
            };
            st_bg.duplicate_scan.running.store(false, Ordering::SeqCst);
            let _ = st_bg.events.send(serde_json::json!({
                "type": "duplicate_scan_complete",
                "data": final_status,
            }));
            Ok(())
        }
        .await;

        if let Err(e) = scan_res {
            let mut status = st_bg.duplicate_scan.status.write();
            status.running = false;
            status.finished_at = Some(Utc::now().timestamp());
            status.last_error = Some(e.to_string());
        }
    });

    Ok(Json(serde_json::json!({
        "started": true,
        "already_running": false,
        "status": initial,
    })))
}

pub async fn get_duplicates(
    State(st): State<AppState>,
) -> Result<Json<DuplicatesResponse>, ApiError> {
    let existing_ids: HashSet<i64> = st
        .db
        .run_read(|conn| {
            let mut stmt = conn.prepare("SELECT id FROM local_tracks")?;
            let rows = stmt.query_map([], |r| r.get::<_, i64>(0))?;
            Ok(rows.flatten().collect())
        })
        .await?;

    let mut status = st.duplicate_scan.status.read().clone();
    let cached_groups = st.duplicate_scan.groups.read().clone();

    let mut live_groups = Vec::new();
    for mut g in cached_groups {
        g.tracks.retain(|t| existing_ids.contains(&t.track_id));
        if g.tracks.len() >= 2 {
            if !g.tracks.iter().any(|t| t.track_id == g.recommended_keeper_id) {
                g.recommended_keeper_id = g.tracks[0].track_id;
                g.tracks[0].is_recommended_keeper = true;
            }
            g.reclaimable_bytes = g
                .tracks
                .iter()
                .filter(|t| t.track_id != g.recommended_keeper_id)
                .map(|t| t.file_size.max(0))
                .sum();
            live_groups.push(g);
        }
    }

    status.group_count = live_groups.len();
    status.reclaimable_bytes = live_groups.iter().map(|g| g.reclaimable_bytes).sum();

    Ok(Json(DuplicatesResponse {
        status,
        groups: live_groups,
    }))
}

#[derive(Deserialize)]
pub struct ResolveDuplicatesBody {
    pub resolutions: Vec<DuplicateResolutionItem>,
    #[serde(default)]
    pub dry_run: bool,
}

pub async fn resolve_library_duplicates(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<ResolveDuplicatesBody>,
) -> Result<Response, ApiError> {
    let (server_port, lib_root) = {
        let cfg = st.cfg.read();
        (cfg.server_port, PathBuf::from(&cfg.library_path))
    };
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Duplicate consolidation is only available on desktop" })),
        )
            .into_response());
    }

    let result = resolve_duplicates(&st.db, &lib_root, body.resolutions, body.dry_run).await?;
    if !body.dry_run && result.moved_count > 0 {
        st.catalog.invalidate_local_lookup();
        let _ = st.events.send(serde_json::json!({
            "type": "library_updated",
            "data": { "reason": "duplicate_resolve", "moved_count": result.moved_count }
        }));
    }
    Ok(Json(result).into_response())
}

#[derive(Deserialize, Default)]
pub struct UndoBody {
    pub undo_id: Option<String>,
}

pub async fn undo_library_action(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    body: Option<Json<UndoBody>>,
) -> Result<Response, ApiError> {
    let (server_port, cfg_snap) = {
        let cfg = st.cfg.read();
        (cfg.server_port, cfg.clone())
    };
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Library undo is only available on desktop" })),
        )
            .into_response());
    }

    let req_id = body.and_then(|b| b.undo_id.clone());
    let lib_root = PathBuf::from(&cfg_snap.library_path);
    let result = undo_library_trash(&st.db, &lib_root, req_id).await?;

    if result.restored_count > 0 {
        let _ = scan_library(st.db.clone(), cfg_snap, st.events.clone()).await;
        st.catalog.invalidate_local_lookup();
        let _ = st.events.send(serde_json::json!({
            "type": "library_updated",
            "data": { "reason": "undo_restore", "restored_count": result.restored_count }
        }));
    }

    Ok(Json(result).into_response())
}

#[derive(Deserialize)]
pub struct BatchTrashBody {
    #[serde(default)]
    pub track_ids: Vec<i64>,
    #[serde(default)]
    pub album_ids: Vec<i64>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Serialize)]
pub struct BatchTrashResponse {
    pub dry_run: bool,
    pub undo_id: Option<String>,
    pub track_count: usize,
    pub moved_count: usize,
    pub freed_bytes: i64,
    pub sample_titles: Vec<String>,
    pub errors: Vec<String>,
}

async fn resolve_batch_target_tracks(
    db: &Database,
    track_ids: Vec<i64>,
    album_ids: Vec<i64>,
) -> anyhow::Result<Vec<(i64, i64, String, String, String, String, i64)>> {
    db.run_read(move |conn| {
        let mut id_set: HashSet<i64> = track_ids.into_iter().collect();
        for chunk in album_ids.chunks(500) {
            if chunk.is_empty() {
                continue;
            }
            let ph = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!("SELECT id FROM local_tracks WHERE album_id IN ({})", ph);
            let mut stmt = conn.prepare(&sql)?;
            let params_vals: Vec<rusqlite::types::Value> = chunk
                .iter()
                .map(|&id| rusqlite::types::Value::Integer(id))
                .collect();
            let rows = stmt.query_map(rusqlite::params_from_iter(params_vals), |r| {
                r.get::<_, i64>(0)
            })?;
            for id in rows.flatten() {
                id_set.insert(id);
            }
        }
        if id_set.is_empty() {
            return Ok(Vec::new());
        }
        let mut sorted_ids: Vec<i64> = id_set.into_iter().collect();
        sorted_ids.sort_unstable();
        struct BatchRow {
            id: i64,
            album_id: i64,
            file_path: String,
            title: String,
            artist: String,
            album: String,
            file_size: i64,
            disc: i64,
            track: i64,
        }
        let mut results: Vec<BatchRow> = Vec::with_capacity(sorted_ids.len());
        for chunk in sorted_ids.chunks(500) {
            let ph = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!(
                "SELECT t.id, t.album_id, t.file_path, t.title, ar.display_name, al.title, t.file_size,
                        COALESCE(t.disc_number, 1), COALESCE(t.track_number, 999)
                 FROM local_tracks t
                 JOIN local_artists ar ON ar.id = t.artist_id
                 JOIN local_albums al ON al.id = t.album_id
                 WHERE t.id IN ({})",
                ph
            );
            let mut stmt = conn.prepare(&sql)?;
            let params_vals: Vec<rusqlite::types::Value> = chunk
                .iter()
                .map(|&id| rusqlite::types::Value::Integer(id))
                .collect();
            let rows = stmt.query_map(rusqlite::params_from_iter(params_vals), |r| {
                Ok(BatchRow {
                    id: r.get(0)?,
                    album_id: r.get(1)?,
                    file_path: r.get(2)?,
                    title: r.get(3)?,
                    artist: r.get(4)?,
                    album: r.get(5)?,
                    file_size: r.get(6)?,
                    disc: r.get(7)?,
                    track: r.get(8)?,
                })
            })?;
            results.extend(rows.flatten());
        }
        results.sort_by(|a, b| {
            a.artist
                .to_ascii_lowercase()
                .cmp(&b.artist.to_ascii_lowercase())
                .then_with(|| a.album.to_ascii_lowercase().cmp(&b.album.to_ascii_lowercase()))
                .then_with(|| a.disc.cmp(&b.disc))
                .then_with(|| a.track.cmp(&b.track))
        });
        Ok(results
            .into_iter()
            .map(|r| (r.id, r.album_id, r.file_path, r.title, r.artist, r.album, r.file_size))
            .collect())
    })
    .await
}

pub async fn batch_trash_library(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<BatchTrashBody>,
) -> Result<Response, ApiError> {
    let (server_port, lib_root) = {
        let cfg = st.cfg.read();
        (cfg.server_port, PathBuf::from(&cfg.library_path))
    };
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Batch trash is only available on desktop" })),
        )
            .into_response());
    }

    let targets = resolve_batch_target_tracks(&st.db, body.track_ids, body.album_ids).await?;
    let track_count = targets.len();
    let sample_titles: Vec<String> = targets
        .iter()
        .take(8)
        .map(|(_, _, _, title, artist, _, _)| format!("{} — {}", artist, title))
        .collect();

    if body.dry_run || targets.is_empty() {
        let total_bytes: i64 = targets.iter().map(|t| t.6.max(0)).sum();
        return Ok(Json(BatchTrashResponse {
            dry_run: body.dry_run,
            undo_id: None,
            track_count,
            moved_count: 0,
            freed_bytes: total_bytes,
            sample_titles,
            errors: Vec::new(),
        })
        .into_response());
    }

    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let lib_root_move = lib_root.clone();

    let (moved_entries, errors) =
        tokio::task::spawn_blocking(move || -> (Vec<UndoMovedFileEntry>, Vec<String>) {
            let mut moved = Vec::new();
            let mut errs = Vec::new();
            for (tid, _alb_id, file_path, title, artist, album, file_size) in targets {
                let src = PathBuf::from(&file_path);
                if !src.exists() {
                    errs.push(format!("Missing on disk: {}", title));
                    continue;
                }
                match move_file_to_trash(&src, &lib_root_move) {
                    Ok(trash_path) => {
                        moved.push(UndoMovedFileEntry {
                            track_id: tid,
                            title,
                            artist_name: artist,
                            album_title: album,
                            original_path: file_path,
                            trash_path: trash_path.to_string_lossy().to_string(),
                            file_size,
                            copied_sidecars: Vec::new(),
                        });
                    }
                    Err(e) => errs.push(format!("Failed to trash {}: {}", title, e)),
                }
            }
            (moved, errs)
        })
        .await
        .map_err(|e| ApiError(anyhow::anyhow!("batch trash task panicked: {}", e)))?;

    let moved_count = moved_entries.len();
    let freed_bytes: i64 = moved_entries.iter().map(|e| e.file_size.max(0)).sum();
    let removed_ids: Vec<i64> = moved_entries.iter().map(|e| e.track_id).collect();

    let undo_id = if !moved_entries.is_empty() {
        let summary = format!(
            "Moved {} {} to Trash",
            moved_count,
            if moved_count == 1 { "track" } else { "tracks" }
        );
        let entries_db = moved_entries.clone();
        let id = st
            .db
            .run(move |conn| {
                remove_tracks_from_db(conn, &removed_ids)?;
                record_undo_entry(conn, "batch_trash", &summary, &entries_db)
            })
            .await?;
        st.catalog.invalidate_local_lookup();
        let _ = st.events.send(serde_json::json!({
            "type": "library_updated",
            "data": { "reason": "batch_trash", "moved_count": moved_count }
        }));
        Some(id)
    } else {
        None
    };

    Ok(Json(BatchTrashResponse {
        dry_run: false,
        undo_id,
        track_count,
        moved_count,
        freed_bytes,
        sample_titles,
        errors,
    })
    .into_response())
}

#[derive(Deserialize)]
pub struct BatchTagsBody {
    #[serde(default)]
    pub track_ids: Vec<i64>,
    #[serde(default)]
    pub album_ids: Vec<i64>,
    pub genre: Option<String>,
    pub year: Option<u32>,
    pub album_artist: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Serialize)]
pub struct BatchTagFileResult {
    pub track_id: i64,
    pub title: String,
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct BatchTagsResponse {
    pub dry_run: bool,
    pub track_count: usize,
    pub updated_count: usize,
    pub failed_count: usize,
    pub fields: Vec<String>,
    pub sample_titles: Vec<String>,
    pub results: Vec<BatchTagFileResult>,
}

/// Safely updates `genre`, `year`, and/or `album_artist` on an audio file inside
/// `library_root` using `lofty`, preserving embedded cover art, audio frames, and any
/// `.lrc`/`.elrc` sidecar files untouched. Returns `(new_mtime, new_file_size)`.
pub fn apply_batch_tag_edit_to_file(
    file_path: &FsPath,
    library_root: &FsPath,
    genre: Option<&str>,
    year: Option<u32>,
    album_artist: Option<&str>,
) -> anyhow::Result<(i64, i64)> {
    let canon_root = std::fs::canonicalize(library_root)?;
    let canon_file = std::fs::canonicalize(file_path)?;
    if !canon_file.starts_with(&canon_root) {
        anyhow::bail!("Refusing to edit tags outside library root");
    }
    if !canon_file.is_file() {
        anyhow::bail!("Target audio path is not a file");
    }

    let mut tagged = Probe::open(&canon_file)?.read()?;
    let tag_type = tagged.primary_tag_type();
    if tagged.primary_tag().is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    if let Some(tag) = tagged.primary_tag_mut() {
        if let Some(g) = genre {
            let trimmed = g.trim();
            if !trimmed.is_empty() {
                tag.set_genre(trimmed.to_string());
            }
        }
        if let Some(y) = year {
            if (1000..=2999).contains(&y) {
                tag.set_year(y);
            }
        }
        if let Some(aa) = album_artist {
            let trimmed = aa.trim();
            if !trimmed.is_empty() {
                tag.insert_text(ItemKey::AlbumArtist, trimmed.to_string());
            }
        }
        tag.save_to_path(&canon_file, WriteOptions::default())?;
    }

    let meta = std::fs::metadata(&canon_file)?;
    let file_size = meta.len() as i64;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or_else(|| Utc::now().timestamp());
    Ok((mtime, file_size))
}

pub async fn batch_edit_tags(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<BatchTagsBody>,
) -> Result<Response, ApiError> {
    let (server_port, lib_root) = {
        let cfg = st.cfg.read();
        (cfg.server_port, PathBuf::from(&cfg.library_path))
    };
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Batch tag editing is only available on desktop" })),
        )
            .into_response());
    }

    let genre_clean = body
        .genre
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let album_artist_clean = body
        .album_artist
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let year_clean = body.year.filter(|&y| (1000..=2999).contains(&y));

    let mut fields = Vec::new();
    if let Some(ref g) = genre_clean {
        fields.push(format!("Genre: {}", g));
    }
    if let Some(y) = year_clean {
        fields.push(format!("Year: {}", y));
    }
    if let Some(ref aa) = album_artist_clean {
        fields.push(format!("Album Artist: {}", aa));
    }

    if fields.is_empty() {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Provide at least one field (genre, year, or album_artist)" })),
        )
            .into_response());
    }

    let targets = resolve_batch_target_tracks(&st.db, body.track_ids, body.album_ids).await?;
    let track_count = targets.len();
    let sample_titles: Vec<String> = targets
        .iter()
        .take(8)
        .map(|(_, _, _, title, artist, _, _)| format!("{} — {}", artist, title))
        .collect();

    if body.dry_run || targets.is_empty() {
        return Ok(Json(BatchTagsResponse {
            dry_run: body.dry_run,
            track_count,
            updated_count: 0,
            failed_count: 0,
            fields,
            sample_titles,
            results: Vec::new(),
        })
        .into_response());
    }

    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let genre_bg = genre_clean.clone();
    let aa_bg = album_artist_clean.clone();
    let lib_root_bg = lib_root.clone();

    let per_file = tokio::task::spawn_blocking(
        move || -> Vec<(i64, i64, String, anyhow::Result<(i64, i64)>)> {
            let mut out = Vec::with_capacity(targets.len());
            for (tid, alb_id, file_path, title, _artist, _album, _size) in targets {
                let res = apply_batch_tag_edit_to_file(
                    FsPath::new(&file_path),
                    &lib_root_bg,
                    genre_bg.as_deref(),
                    year_clean,
                    aa_bg.as_deref(),
                );
                out.push((tid, alb_id, title, res));
            }
            out
        },
    )
    .await
    .map_err(|e| ApiError(anyhow::anyhow!("batch tag task panicked: {}", e)))?;

    let mut results = Vec::with_capacity(per_file.len());
    let mut succeeded_updates: Vec<(i64, i64, i64, i64)> = Vec::new(); // (tid, alb_id, mtime, file_size)
    let mut updated_count = 0usize;
    let mut failed_count = 0usize;

    for (tid, alb_id, title, res) in per_file {
        match res {
            Ok((new_mtime, new_size)) => {
                updated_count += 1;
                succeeded_updates.push((tid, alb_id, new_mtime, new_size));
                results.push(BatchTagFileResult {
                    track_id: tid,
                    title,
                    ok: true,
                    error: None,
                });
            }
            Err(e) => {
                failed_count += 1;
                results.push(BatchTagFileResult {
                    track_id: tid,
                    title,
                    ok: false,
                    error: Some(e.to_string()),
                });
            }
        }
    }

    if !succeeded_updates.is_empty() {
        let aa_db = album_artist_clean.clone();
        let genre_db = genre_clean.clone();
        st.db
            .run(move |conn| {
                let tx = conn.transaction()?;
                let now = Utc::now().timestamp();
                let mut touched_albums: HashSet<i64> = HashSet::new();
                for (tid, alb_id, new_mtime, new_size) in succeeded_updates {
                    tx.execute(
                        "UPDATE local_tracks
                         SET mtime = ?1,
                             file_size = ?2,
                             genre = COALESCE(?3, genre),
                             updated_at = ?4
                         WHERE id = ?5",
                        params![new_mtime, new_size, genre_db, now, tid],
                    )?;
                    let _ = sync_local_track_fts(&tx, tid);
                    touched_albums.insert(alb_id);
                }
                for alb_id in touched_albums {
                    if let Some(y) = year_clean {
                        tx.execute(
                            "UPDATE local_albums SET release_year = ?1, updated_at = ?2 WHERE id = ?3",
                            params![y as i64, now, alb_id],
                        )?;
                    }
                    if let Some(ref aa) = aa_db {
                        tx.execute(
                            "UPDATE local_albums SET album_artist = ?1, updated_at = ?2 WHERE id = ?3",
                            params![aa, now, alb_id],
                        )?;
                    }
                    let _ = sync_local_album_fts(&tx, alb_id);
                }
                tx.commit()?;
                Ok(())
            })
            .await?;

        st.catalog.invalidate_local_lookup();
        let _ = st.events.send(serde_json::json!({
            "type": "library_updated",
            "data": { "reason": "batch_tags", "updated_count": updated_count }
        }));
    }

    Ok(Json(BatchTagsResponse {
        dry_run: false,
        track_count,
        updated_count,
        failed_count,
        fields,
        sample_titles,
        results,
    })
    .into_response())
}

#[cfg(test)]
mod tests {
    #[test]
    fn batch_lofty_tag_update_preserves_audio_and_lyrics() {
        use lofty::file::{AudioFile, TaggedFileExt};
        use lofty::probe::Probe;
        use lofty::tag::{Accessor, ItemKey};
        use std::io::Write;

        let tmp = tempfile::tempdir().unwrap();
        let album_dir = tmp.path().join("Daft Punk").join("Discovery");
        std::fs::create_dir_all(&album_dir).unwrap();

        let wav_path = album_dir.join("01 - One More Time.wav");
        let lrc_path = album_dir.join("01 - One More Time.lrc");
        let lrc_content = b"[00:02.00] One more time, we're gonna celebrate";
        std::fs::write(&lrc_path, lrc_content).unwrap();

        // Create a valid 1-second 44.1kHz mono PCM WAV file
        let pcm_samples = vec![1024i16; 4410];
        let data_bytes = (pcm_samples.len() * 2) as u32;
        let riff_size = 36 + data_bytes;
        {
            let mut f = std::fs::File::create(&wav_path).unwrap();
            f.write_all(b"RIFF").unwrap();
            f.write_all(&riff_size.to_le_bytes()).unwrap();
            f.write_all(b"WAVEfmt ").unwrap();
            f.write_all(&16u32.to_le_bytes()).unwrap();
            f.write_all(&1u16.to_le_bytes()).unwrap();
            f.write_all(&1u16.to_le_bytes()).unwrap();
            f.write_all(&44100u32.to_le_bytes()).unwrap();
            f.write_all(&88200u32.to_le_bytes()).unwrap();
            f.write_all(&2u16.to_le_bytes()).unwrap();
            f.write_all(&16u16.to_le_bytes()).unwrap();
            f.write_all(b"data").unwrap();
            f.write_all(&data_bytes.to_le_bytes()).unwrap();
            for s in &pcm_samples {
                f.write_all(&s.to_le_bytes()).unwrap();
            }
            f.flush().unwrap();
        }

        let (_mtime, new_size) = super::apply_batch_tag_edit_to_file(
            &wav_path,
            tmp.path(),
            Some("French House"),
            Some(2001),
            Some("Daft Punk"),
        )
        .unwrap();
        assert!(new_size >= (44 + data_bytes) as i64);

        // Verify metadata persisted cleanly and audio duration stayed intact
        let reread = Probe::open(&wav_path).unwrap().read().unwrap();
        assert!(reread.properties().duration().as_millis() >= 90);
        let tag = reread.primary_tag().expect("expected primary tag written");
        assert_eq!(tag.genre().as_deref(), Some("French House"));
        assert_eq!(tag.year(), Some(2001));
        assert_eq!(tag.get_string(&ItemKey::AlbumArtist), Some("Daft Punk"));

        // Verify .lrc sidecar is completely untouched
        assert_eq!(std::fs::read(&lrc_path).unwrap(), lrc_content);
    }

    #[test]
    fn windows_explorer_raw_arg_strips_extended_prefix_normalizes_slashes_and_rejects_quotes() {
        let with_prefix = r"\\?\C:\Users\demo\Music\Pz’\Heaven knows\13 - Boy's a liar [Pt. 2].flac";
        assert_eq!(
            super::format_windows_explorer_select_arg(with_prefix).unwrap(),
            r#"/select,"C:\Users\demo\Music\Pz’\Heaven knows\13 - Boy's a liar [Pt. 2].flac""#
        );

        let forward = "C:/Users/demo/Music/PinkPantheress/Heaven knows/01 - Another life.flac";
        assert_eq!(
            super::format_windows_explorer_select_arg(forward).unwrap(),
            r#"/select,"C:\Users\demo\Music\PinkPantheress\Heaven knows\01 - Another life.flac""#
        );

        let unc = r"\\?\UNC\nas\Music\Track.flac";
        assert_eq!(
            super::format_windows_explorer_select_arg(unc).unwrap(),
            r#"/select,"\\nas\Music\Track.flac""#
        );

        assert!(super::format_windows_explorer_select_arg(r#"C:\Music\bad"quote.flac"#).is_err());
        assert!(super::format_windows_explorer_select_arg("").is_err());
    }
}
