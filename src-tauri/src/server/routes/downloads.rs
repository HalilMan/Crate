use crate::config::slskd_bin_path;
use crate::db::DownloadJob;
use crate::forensics::ForensicsReport;
use crate::importer::lyrics::fetch_and_save_lyrics_if_missing;
use crate::importer::tagger::{
    move_file_to_trash, resolve_catalog_album_import_hints, tag_and_import_file, ImportMetadata,
};
use crate::library::scanner::{scan_library, upsert_single_local_file};
use crate::missing::diff::remove_imported_track_from_missing_cache;
use crate::server::state::{ApiError, AppState};
use crate::soulseek::client::SlskdClient;
use crate::soulseek::daemon::SlskdStatus;
use crate::soulseek::orchestrator::{search_candidates_for_job, PEER_COOLDOWN_SECS};
use crate::soulseek::query::sanitize_soulseek_query;
use crate::soulseek::ranker::{rank_search_responses, PeerReputation, RankedCandidate};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Deserialize)]
pub struct EnqueueItem {
    pub target_artist: String,
    pub target_album: String,
    pub target_track: String,
    pub target_track_number: Option<i64>,
    pub target_disc_number: Option<i64>,
    pub target_duration_ms: Option<i64>,
    pub target_isrc: Option<String>,
    pub catalog_album_id: Option<String>,
    pub catalog_track_id: Option<String>,
    pub cover_url: Option<String>,
    pub replace_local_track_id: Option<i64>,
    #[serde(default)]
    pub replace_reason: Option<String>,
    pub preferred_peer: Option<String>,
    pub preferred_remote_path: Option<String>,
    pub preferred_size: Option<i64>,
    #[serde(default)]
    pub require_selection: bool,
}

#[derive(Deserialize)]
pub struct EnqueueBody {
    pub items: Vec<EnqueueItem>,
}

fn row_to_download_job(r: &rusqlite::Row<'_>) -> rusqlite::Result<DownloadJob> {
    Ok(DownloadJob {
        id: r.get(0)?,
        target_artist: r.get(1)?,
        target_album: r.get(2)?,
        target_track: r.get(3)?,
        target_track_number: r.get(4)?,
        target_disc_number: r.get(5)?,
        target_duration_ms: r.get(6)?,
        target_isrc: r.get(7)?,
        catalog_album_id: r.get(8)?,
        catalog_track_id: r.get(9)?,
        cover_url: r.get(10)?,
        replace_local_track_id: r.get(11)?,
        quality_ceiling_json: r.get(12)?,
        status: r.get(13)?,
        progress: r.get(14)?,
        speed_bps: r.get(15)?,
        chosen_peer: r.get(16)?,
        chosen_remote_path: r.get(17)?,
        staging_path: r.get(18)?,
        forensics_json: r.get(19)?,
        candidates_json: r.get(20)?,
        attempts: r.get(21)?,
        error_msg: r.get(22)?,
        imported_path: r.get(23)?,
        explicit_pick: r.get::<_, i64>(24).unwrap_or(0) != 0,
        created_at: r.get(25)?,
        updated_at: r.get(26)?,
    })
}

pub async fn list_jobs(State(st): State<AppState>) -> Result<Json<Vec<DownloadJob>>, ApiError> {
    let jobs = st
        .db
        .run_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, target_artist, target_album, target_track, target_track_number, target_disc_number,
                        target_duration_ms, target_isrc, catalog_album_id, catalog_track_id, cover_url,
                        replace_local_track_id, quality_ceiling_json, status, progress, speed_bps,
                        chosen_peer, chosen_remote_path, staging_path, forensics_json, candidates_json,
                        attempts, error_msg, imported_path, explicit_pick, created_at, updated_at
                 FROM download_jobs
                 ORDER BY created_at DESC
                 LIMIT 200",
            )?;
            let rows = stmt.query_map([], row_to_download_job)?;
            Ok(rows.flatten().collect::<Vec<_>>())
        })
        .await?;
    Ok(Json(jobs))
}

pub async fn enqueue_downloads(
    State(st): State<AppState>,
    Json(body): Json<EnqueueBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let now = Utc::now().timestamp();
    let jobs: Vec<DownloadJob> = st
        .db
        .run(move |conn| {
            let tx = conn.transaction()?;
            let mut created = Vec::new();
            for item in body.items {
                let id = uuid::Uuid::new_v4().to_string();
                let explicit_pick = item.preferred_peer.is_some() && item.preferred_remote_path.is_some();
                let initial_status = if item.require_selection {
                    "awaiting_selection"
                } else {
                    "queued"
                };
                let initial_candidates_json = match (
                    item.preferred_peer.as_deref(),
                    item.preferred_remote_path.as_deref(),
                    item.preferred_size,
                ) {
                    (Some(peer), Some(rpath), Some(sz)) if sz > 0 => {
                        let codec = rpath.rsplit('.').next().unwrap_or("flac").to_ascii_lowercase();
                        let is_lossy = !matches!(codec.as_str(), "flac" | "wav" | "alac" | "aiff");
                        let seeded = vec![RankedCandidate {
                            username: peer.to_string(),
                            filename: rpath.to_string(),
                            directory: rpath
                                .rsplit_once(['\\', '/'])
                                .map(|(d, _)| d.to_string())
                                .unwrap_or_default(),
                            size: sz,
                            codec,
                            bit_depth: None,
                            sample_rate: None,
                            bitrate_kbps: None,
                            duration_sec: item.target_duration_ms.map(|m| m / 1000),
                            has_free_slot: true,
                            queue_length: 0,
                            upload_speed_bps: 0,
                            score: 100.0,
                            is_outlier_suspect: false,
                            is_lossy,
                            title_similarity: 1.0,
                            duration_diff_sec: Some(0),
                            is_fallback_match: false,
                            quality_tier: 0,
                            peer_fake_count: 0,
                            artist_match: true,
                            peer_reject_count: 0,
                            peer_on_cooldown: false,
                            peer_unreliable: false,
                            peer_shadow_banned: false,
                            is_rejected_hash: false,
                        }];
                        serde_json::to_string(&seeded).ok()
                    }
                    _ => None,
                };
                let replace_reason: Option<String> = if let Some(tid) = item.replace_local_track_id {
                    match item.replace_reason.as_deref().map(str::trim) {
                        Some("corrupt_heal") => Some("corrupt_heal".to_string()),
                        Some("lossy_upgrade") => Some("lossy_upgrade".to_string()),
                        _ => {
                            let integrity: Option<String> = tx
                                .query_row(
                                    "SELECT integrity_status FROM local_tracks WHERE id = ?1",
                                    params![tid],
                                    |r| r.get(0),
                                )
                                .ok()
                                .flatten();
                            if matches!(
                                integrity.as_deref(),
                                Some("corrupt" | "md5_mismatch" | "truncated")
                            ) {
                                Some("corrupt_heal".to_string())
                            } else {
                                Some("lossy_upgrade".to_string())
                            }
                        }
                    }
                } else {
                    None
                };
                tx.execute(
                    "INSERT INTO download_jobs (
                        id, target_artist, target_album, target_track, target_track_number, target_disc_number,
                        target_duration_ms, target_isrc, catalog_album_id, catalog_track_id, cover_url,
                        replace_local_track_id, replace_reason, status, progress, speed_bps, chosen_peer, chosen_remote_path,
                        candidates_json, attempts, explicit_pick, created_at, updated_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0.0, 0, ?15, ?16, ?17, 0, ?18, ?19, ?19)",
                    params![
                        id,
                        item.target_artist,
                        item.target_album,
                        item.target_track,
                        item.target_track_number,
                        item.target_disc_number,
                        item.target_duration_ms,
                        item.target_isrc,
                        item.catalog_album_id,
                        item.catalog_track_id,
                        item.cover_url,
                        item.replace_local_track_id,
                        replace_reason,
                        initial_status,
                        item.preferred_peer,
                        item.preferred_remote_path,
                        initial_candidates_json,
                        if explicit_pick { 1 } else { 0 },
                        now
                    ],
                )?;
                created.push(DownloadJob {
                    id,
                    target_artist: item.target_artist,
                    target_album: item.target_album,
                    target_track: item.target_track,
                    target_track_number: item.target_track_number,
                    target_disc_number: item.target_disc_number,
                    target_duration_ms: item.target_duration_ms,
                    target_isrc: item.target_isrc,
                    catalog_album_id: item.catalog_album_id,
                    catalog_track_id: item.catalog_track_id,
                    cover_url: item.cover_url,
                    replace_local_track_id: item.replace_local_track_id,
                    quality_ceiling_json: None,
                    status: initial_status.to_string(),
                    progress: 0.0,
                    speed_bps: 0,
                    chosen_peer: item.preferred_peer,
                    chosen_remote_path: item.preferred_remote_path,
                    staging_path: None,
                    forensics_json: None,
                    candidates_json: initial_candidates_json,
                    attempts: 0,
                    error_msg: None,
                    imported_path: None,
                    explicit_pick,
                    created_at: now,
                    updated_at: now,
                });
            }
            tx.commit()?;
            Ok(created)
        })
        .await?;

    let _ = st
        .events
        .send(serde_json::json!({ "type": "job_updated", "data": { "queued": jobs.len() } }));
    Ok(Json(serde_json::json!({ "queued": jobs.len(), "jobs": jobs })))
}

async fn is_slskd_live(st: &AppState, cfg: &crate::config::AppConfig) -> bool {
    if st.slskd.is_paused() {
        return false;
    }
    let client = SlskdClient::with_limiter(
        cfg.slskd_port,
        cfg.slskd_api_key.clone(),
        st.slskd_limiter.clone(),
    );
    client.get_application().await.is_ok()
}

pub async fn delete_job(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if let Ok(job) = load_job_by_id(&st.db, &id).await {
        if let Some(sp) = job.staging_path.as_deref() {
            if job.imported_path.as_deref() != Some(sp) {
                let p = std::path::Path::new(sp);
                if tokio::fs::metadata(p).await.map(|m| m.is_file()).unwrap_or(false) {
                    let _ = tokio::fs::remove_file(p).await;
                }
            }
        }
        if let (Some(peer), Some(path)) =
            (job.chosen_peer.as_deref(), job.chosen_remote_path.as_deref())
        {
            if !st.slskd.is_paused() {
                let cfg = st.cfg.read().unwrap().clone();
                let client = SlskdClient::with_limiter(
                    cfg.slskd_port,
                    cfg.slskd_api_key,
                    st.slskd_limiter.clone(),
                );
                if let Ok(list) = client.get_downloads().await {
                    for u in list {
                        if u.username == peer {
                            for d in u.directories {
                                for f in d.files {
                                    if f.filename == path {
                                        client.cancel_download(peer, &f.id).await;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    st.db
        .run(move |conn| {
            conn.execute("DELETE FROM download_jobs WHERE id = ?1", params![id])?;
            Ok(())
        })
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn retry_job(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let now = Utc::now().timestamp();
    st.db
        .run(move |conn| {
            conn.execute(
                "UPDATE download_jobs
                 SET status = 'queued', chosen_peer = NULL, chosen_remote_path = NULL,
                     candidates_json = NULL, quality_ceiling_json = NULL,
                     explicit_pick = 0, error_msg = NULL, progress = 0.0, speed_bps = 0,
                     attempts = attempts + 1, updated_at = ?2
                 WHERE id = ?1",
                params![id, now],
            )?;
            Ok(())
        })
        .await?;
    let _ = st
        .events
        .send(serde_json::json!({ "type": "job_updated", "data": {} }));
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn retry_failed_jobs(
    State(st): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let now = Utc::now().timestamp();
    let count = st
        .db
        .run(move |conn| {
            let n = conn.execute(
                "UPDATE download_jobs
                 SET status = 'queued', chosen_peer = NULL, chosen_remote_path = NULL,
                     candidates_json = NULL, quality_ceiling_json = NULL,
                     explicit_pick = 0, error_msg = NULL, progress = 0.0, speed_bps = 0,
                     attempts = attempts + 1, updated_at = ?1
                 WHERE status = 'failed'",
                params![now],
            )?;
            Ok(n)
        })
        .await?;
    let _ = st
        .events
        .send(serde_json::json!({ "type": "job_updated", "data": {} }));
    Ok(Json(serde_json::json!({ "retried": count })))
}

#[derive(Deserialize)]
pub struct CandidatesQuery {
    pub q: Option<String>,
    pub refresh: Option<bool>,
}

#[derive(Serialize)]
pub struct JobCandidatesResponse {
    pub job_id: String,
    pub query_used: String,
    pub swarm_ceiling_label: String,
    pub candidates: Vec<RankedCandidate>,
    pub from_cache: bool,
}

async fn load_job_by_id(db: &crate::db::Database, id: &str) -> Result<DownloadJob, ApiError> {
    let id_c = id.to_string();
    let job = db
        .run_read(move |conn| {
            Ok(conn.query_row(
                "SELECT id, target_artist, target_album, target_track, target_track_number, target_disc_number,
                        target_duration_ms, target_isrc, catalog_album_id, catalog_track_id, cover_url,
                        replace_local_track_id, quality_ceiling_json, status, progress, speed_bps,
                        chosen_peer, chosen_remote_path, staging_path, forensics_json, candidates_json,
                        attempts, error_msg, imported_path, explicit_pick, created_at, updated_at
                 FROM download_jobs WHERE id = ?1",
                params![id_c],
                row_to_download_job,
            )?)
        })
        .await?;
    Ok(job)
}

pub async fn get_job_candidates(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<CandidatesQuery>,
) -> Result<Json<JobCandidatesResponse>, ApiError> {
    let job = load_job_by_id(&st.db, &id).await?;
    let custom_q = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let force_refresh = query.refresh.unwrap_or(false);

    if custom_q.is_none() && !force_refresh {
        if let Some(raw) = job.candidates_json.as_deref() {
            if let Ok(saved) = serde_json::from_str::<Vec<RankedCandidate>>(raw) {
                if !saved.is_empty() {
                    let ceiling = job
                        .quality_ceiling_json
                        .as_deref()
                        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
                        .and_then(|v| v.get("label").and_then(|l| l.as_str()).map(str::to_string))
                        .unwrap_or_else(|| "Saved search results".to_string());
                    return Ok(Json(JobCandidatesResponse {
                        job_id: job.id,
                        query_used: format!("{} {}", job.target_artist, job.target_track)
                            .trim()
                            .to_string(),
                        swarm_ceiling_label: ceiling,
                        candidates: saved,
                        from_cache: true,
                    }));
                }
            }
        }
    }

    let cfg = st.cfg.read().unwrap().clone();
    if !is_slskd_live(&st, &cfg).await {
        return Err(anyhow::anyhow!(
            "Soulseek engine (slskd) is not running or unreachable. Check Settings."
        )
        .into());
    }

    let (query_used, swarm_ceiling_label, candidates) =
        search_candidates_for_job(&st.db, &cfg, &st.slskd_limiter, &job, custom_q).await?;

    Ok(Json(JobCandidatesResponse {
        job_id: job.id,
        query_used,
        swarm_ceiling_label,
        candidates,
        from_cache: false,
    }))
}

#[derive(Deserialize)]
pub struct SelectCandidateBody {
    pub username: Option<String>,
    pub filename: Option<String>,
    pub size: Option<i64>,
    #[serde(default)]
    pub next_best: bool,
}

pub async fn select_job_candidate(
    State(st): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<SelectCandidateBody>,
) -> Result<axum::response::Response, ApiError> {
    let job = load_job_by_id(&st.db, &id).await?;
    let cfg = st.cfg.read().unwrap().clone();

    // Cancel any active slskd transfer for the old peer/path
    if let (Some(old_peer), Some(old_path)) =
        (job.chosen_peer.as_deref(), job.chosen_remote_path.as_deref())
    {
        if !st.slskd.is_paused() {
            let client = SlskdClient::with_limiter(
                cfg.slskd_port,
                cfg.slskd_api_key.clone(),
                st.slskd_limiter.clone(),
            );
            if let Ok(list) = client.get_downloads().await {
                for u in list {
                    if u.username == old_peer {
                        for d in u.directories {
                            for f in d.files {
                                if f.filename == old_path {
                                    client.cancel_download(old_peer, &f.id).await;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut saved: Vec<RankedCandidate> = job
        .candidates_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<RankedCandidate>>(s).ok())
        .unwrap_or_default();

    let (chosen_user, chosen_file, explicit_pick_flag) = if body.next_best {
        if let (Some(cur_u), Some(cur_f)) =
            (job.chosen_peer.as_deref(), job.chosen_remote_path.as_deref())
        {
            saved.retain(|c| !(c.username == cur_u && c.filename == cur_f));
        }
        let next = saved
            .iter()
            .find(|c| !c.peer_on_cooldown && !c.is_fallback_match)
            .or_else(|| saved.iter().find(|c| !c.peer_on_cooldown))
            .or_else(|| saved.first())
            .cloned();
        let Some(next) = next else {
            return Ok((
                StatusCode::BAD_REQUEST,
                "No more saved candidates, click Pick Source to run a new search",
            )
                .into_response());
        };
        (next.username, next.filename, 0i64)
    } else {
        let Some(u) = body.username.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok((StatusCode::BAD_REQUEST, "Missing username").into_response());
        };
        let Some(f) = body.filename.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok((StatusCode::BAD_REQUEST, "Missing filename").into_response());
        };
        let existing_idx = saved
            .iter()
            .position(|c| c.username == u && c.filename == f);
        if let Some(idx) = existing_idx {
            let mut picked = saved.remove(idx);
            if let Some(sz) = body.size {
                if picked.size == 0 {
                    picked.size = sz;
                }
            }
            saved.insert(0, picked);
        } else {
            saved.insert(
                0,
                RankedCandidate {
                    username: u.to_string(),
                    filename: f.to_string(),
                    directory: String::new(),
                    size: body.size.unwrap_or(0),
                    codec: f.rsplit('.').next().unwrap_or("flac").to_ascii_lowercase(),
                    bit_depth: None,
                    sample_rate: None,
                    bitrate_kbps: None,
                    duration_sec: job.target_duration_ms.map(|m| m / 1000),
                    has_free_slot: true,
                    queue_length: 0,
                    upload_speed_bps: 0,
                    score: 100.0,
                    is_outlier_suspect: false,
                    is_lossy: false,
                    title_similarity: 1.0,
                    duration_diff_sec: Some(0),
                    is_fallback_match: false,
                    quality_tier: 0,
                    peer_fake_count: 0,
                    artist_match: true,
                    peer_reject_count: 0,
                    peer_on_cooldown: false,
                    peer_unreliable: false,
                    peer_shadow_banned: false,
                    is_rejected_hash: false,
                },
            );
        }
        (u.to_string(), f.to_string(), 1i64)
    };

    let updated_candidates_json = serde_json::to_string(&saved).ok();
    let now = Utc::now().timestamp();
    let id_c = id.clone();
    st.db
        .run(move |conn| {
            conn.execute(
                "UPDATE download_jobs
                 SET chosen_peer = ?2, chosen_remote_path = ?3, candidates_json = ?4,
                     status = 'queued', progress = 0.0, speed_bps = 0, attempts = 0,
                     explicit_pick = ?5, error_msg = NULL, updated_at = ?6
                 WHERE id = ?1",
                params![id_c, chosen_user, chosen_file, updated_candidates_json, explicit_pick_flag, now],
            )?;
            Ok(())
        })
        .await?;

    let updated = load_job_by_id(&st.db, &id).await?;
    let _ = st
        .events
        .send(serde_json::json!({ "type": "job_updated", "data": { "id": id } }));
    Ok(Json(updated).into_response())
}

async fn import_single_suspect_job(
    st: &AppState,
    cfg: &crate::config::AppConfig,
    job: &DownloadJob,
) -> anyhow::Result<PathBuf> {
    let staging = job
        .staging_path
        .as_deref()
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("Staging file missing"))?;
    let report: ForensicsReport = serde_json::from_str(
        job.forensics_json
            .as_deref()
            .ok_or_else(|| anyhow::anyhow!("Forensics report missing"))?,
    )?;
    let album_hints = resolve_catalog_album_import_hints(&st.db, job).await;
    let imported_dest = tag_and_import_file(
        cfg,
        &st.db,
        &staging,
        ImportMetadata {
            artist: job.target_artist.clone(),
            album_artist: album_hints.album_artist,
            album: job.target_album.clone(),
            title: job.target_track.clone(),
            track_number: job.target_track_number.map(|n| n as u32),
            track_total: album_hints.track_total,
            disc_number: job.target_disc_number.map(|n| n as u32),
            disc_total: album_hints.disc_total,
            release_year: album_hints.release_year,
            isrc: job.target_isrc.clone(),
            cover_url: job.cover_url.clone(),
            replace_local_track_id: job.replace_local_track_id,
        },
        &report,
    )
    .await?;

    if cfg.fetch_lyrics_on_import {
        let _ = fetch_and_save_lyrics_if_missing(
            &imported_dest,
            &job.target_artist,
            &job.target_track,
            &job.target_album,
            job.target_duration_ms,
        )
        .await;
    }

    let imported_path_str = imported_dest.to_string_lossy().to_string();
    let now = Utc::now().timestamp();
    let id_for_db = job.id.clone();
    let peer = job.chosen_peer.clone();
    let rpath = job.chosen_remote_path.clone();
    let art = job.target_artist.clone();
    let alb = job.target_album.clone();
    let trk = job.target_track.clone();
    st.db
        .run(move |conn| {
            conn.execute(
                "UPDATE download_jobs SET status = 'completed', imported_path = ?2, error_msg = NULL, updated_at = ?3 WHERE id = ?1",
                params![id_for_db, imported_path_str, now],
            )?;
            conn.execute(
                "INSERT INTO import_history (job_id, imported_path, source_peer, source_remote_path, target_artist, target_album, target_track, imported_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![id_for_db, imported_path_str, peer, rpath, art, alb, trk, now],
            )?;
            Ok(())
        })
        .await?;

    remove_imported_track_from_missing_cache(
        &st.db,
        job.catalog_track_id.as_deref(),
        job.catalog_album_id.as_deref(),
        &job.target_artist,
        &job.target_album,
        &job.target_track,
    )
    .await;

    Ok(imported_dest)
}

pub async fn approve_suspect_job(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    let id_guard = id.clone();
    let now_guard = Utc::now().timestamp();
    let claimed: usize = st
        .db
        .run(move |conn| {
            let changed = conn.execute(
                "UPDATE download_jobs SET status = 'importing', updated_at = ?2
                 WHERE id = ?1 AND status = 'needs_review'",
                params![id_guard, now_guard],
            )?;
            Ok(changed)
        })
        .await?;
    if claimed == 0 {
        return Ok((
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "ok": false,
                "error": "Job is not awaiting review or is already importing"
            })),
        )
            .into_response());
    }

    let job = load_job_by_id(&st.db, &id).await?;
    let cfg = st.cfg.read().unwrap().clone();
    let dest = match import_single_suspect_job(&st, &cfg, &job).await {
        Ok(dest) => dest,
        Err(e) => {
            let id_restore = id.clone();
            let now_restore = Utc::now().timestamp();
            let _ = st
                .db
                .run(move |conn| {
                    conn.execute(
                        "UPDATE download_jobs SET status = 'needs_review', updated_at = ?2
                         WHERE id = ?1 AND status = 'importing'",
                        params![id_restore, now_restore],
                    )?;
                    Ok(())
                })
                .await;
            return Err(ApiError(e));
        }
    };
    let dest_str = dest.to_string_lossy().to_string();
    let parsed_report = job
        .forensics_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<ForensicsReport>(s).ok());
    let dest_for_fp = dest.clone();
    let fp_opt = tokio::task::spawn_blocking(move || {
        crate::forensics::compute_file_fingerprint(&dest_for_fp).ok()
    })
    .await
    .ok()
    .flatten();
    let forensics_pair = parsed_report.as_ref().zip(fp_opt.as_ref());
    if upsert_single_local_file(
        st.db.clone(),
        cfg.clone(),
        dest,
        job.replace_local_track_id,
        forensics_pair,
        st.events.clone(),
    )
    .await
    .ok()
    .flatten()
    .is_none()
    {
        let _ = scan_library(st.db.clone(), cfg, st.events.clone()).await;
    }
    let _ = st
        .events
        .send(serde_json::json!({ "type": "import_complete", "data": { "id": id } }));
    let _ = st
        .events
        .send(crate::server::routes::bridge::build_track_imported_event(
            &job.id,
            &dest_str,
            &job.target_artist,
            &job.target_track,
            &job.target_album,
            parsed_report.as_ref(),
            job.replace_local_track_id,
        ));
    Ok(Json(serde_json::json!({ "ok": true })).into_response())
}

pub async fn approve_all_suspect_jobs(
    State(st): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let jobs: Vec<DownloadJob> = st
        .db
        .run_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, target_artist, target_album, target_track, target_track_number, target_disc_number,
                        target_duration_ms, target_isrc, catalog_album_id, catalog_track_id, cover_url,
                        replace_local_track_id, quality_ceiling_json, status, progress, speed_bps,
                        chosen_peer, chosen_remote_path, staging_path, forensics_json, candidates_json,
                        attempts, error_msg, imported_path, explicit_pick, created_at, updated_at
                 FROM download_jobs WHERE status = 'needs_review'
                 ORDER BY updated_at ASC",
            )?;
            let rows = stmt.query_map([], row_to_download_job)?;
            Ok(rows.flatten().collect::<Vec<_>>())
        })
        .await?;

    let cfg = st.cfg.read().unwrap().clone();
    let mut approved = 0usize;
    let mut errors: Vec<String> = Vec::new();
    let mut fallback_full_scan = false;
    for job in jobs {
        let jid_guard = job.id.clone();
        let now_guard = Utc::now().timestamp();
        let claimed: usize = st
            .db
            .run(move |conn| {
                let changed = conn.execute(
                    "UPDATE download_jobs SET status = 'importing', updated_at = ?2
                     WHERE id = ?1 AND status = 'needs_review'",
                    params![jid_guard, now_guard],
                )?;
                Ok(changed)
            })
            .await
            .unwrap_or(0);
        if claimed == 0 {
            continue;
        }
        match import_single_suspect_job(&st, &cfg, &job).await {
            Ok(dest) => {
                approved += 1;
                let dest_str = dest.to_string_lossy().to_string();
                let parsed_report = job
                    .forensics_json
                    .as_deref()
                    .and_then(|s| serde_json::from_str::<ForensicsReport>(s).ok());
                let dest_for_fp = dest.clone();
                let fp_opt = tokio::task::spawn_blocking(move || {
                    crate::forensics::compute_file_fingerprint(&dest_for_fp).ok()
                })
                .await
                .ok()
                .flatten();
                let forensics_pair = parsed_report.as_ref().zip(fp_opt.as_ref());
                if upsert_single_local_file(
                    st.db.clone(),
                    cfg.clone(),
                    dest,
                    job.replace_local_track_id,
                    forensics_pair,
                    st.events.clone(),
                )
                .await
                .ok()
                .flatten()
                .is_none()
                {
                    fallback_full_scan = true;
                }
                let _ = st
                    .events
                    .send(crate::server::routes::bridge::build_track_imported_event(
                        &job.id,
                        &dest_str,
                        &job.target_artist,
                        &job.target_track,
                        &job.target_album,
                        parsed_report.as_ref(),
                        job.replace_local_track_id,
                    ));
            }
            Err(e) => {
                let jid_restore = job.id.clone();
                let now_restore = Utc::now().timestamp();
                let _ = st
                    .db
                    .run(move |conn| {
                        conn.execute(
                            "UPDATE download_jobs SET status = 'needs_review', updated_at = ?2
                             WHERE id = ?1 AND status = 'importing'",
                            params![jid_restore, now_restore],
                        )?;
                        Ok(())
                    })
                    .await;
                errors.push(format!("{}: {}", job.target_track, e));
            }
        }
    }

    if approved > 0 {
        if fallback_full_scan {
            let _ = scan_library(st.db.clone(), cfg, st.events.clone()).await;
        }
        let _ = st
            .events
            .send(serde_json::json!({ "type": "import_complete", "data": { "approved": approved } }));
    }

    Ok(Json(serde_json::json!({ "approved": approved, "failed": errors })))
}

pub async fn trash_and_repick_job(
    State(st): State<AppState>,
    Path(id): Path<String>,
) -> Result<axum::response::Response, ApiError> {
    let job = load_job_by_id(&st.db, &id).await?;
    let cfg = st.cfg.read().unwrap().clone();

    let id_lookup = id.clone();
    let hist_entry: Option<(String, Option<String>, Option<String>)> = st
        .db
        .run_read(move |conn| {
            let row = conn.query_row(
                "SELECT imported_path, source_peer, source_remote_path
                 FROM import_history
                 WHERE job_id = ?1
                 ORDER BY imported_at DESC
                 LIMIT 1",
                params![id_lookup],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            );
            Ok(row.ok())
        })
        .await?;

    let target_file_str = hist_entry
        .as_ref()
        .map(|h| h.0.clone())
        .or_else(|| job.imported_path.clone());
    let bad_peer = hist_entry
        .as_ref()
        .and_then(|h| h.1.clone())
        .or_else(|| job.chosen_peer.clone());
    let bad_remote = hist_entry
        .as_ref()
        .and_then(|h| h.2.clone())
        .or_else(|| job.chosen_remote_path.clone());

    if let Some(fp_str) = target_file_str {
        let fp = PathBuf::from(&fp_str);
        if tokio::fs::try_exists(&fp).await.unwrap_or(false) {
            let lib_root = PathBuf::from(&cfg.library_path);
            let fp_clone = fp.clone();
            let res = tokio::task::spawn_blocking(move || move_file_to_trash(&fp_clone, &lib_root))
                .await
                .map_err(|e| ApiError(e.into()))?;
            if let Err(e) = res {
                tracing::warn!("Failed to move {:?} to trash: {}", fp, e);
                return Err(ApiError(anyhow::anyhow!(
                    "Failed to move imported file to .trash: {}",
                    e
                )));
            }
        }
        let fp_db = fp_str.clone();
        let _ = st
            .db
            .run(move |conn| {
                let tid_opt: Option<i64> = conn
                    .query_row(
                        "SELECT id FROM local_tracks WHERE file_path = ?1",
                        params![fp_db],
                        |r| r.get(0),
                    )
                    .ok();
                if let Some(tid) = tid_opt {
                    crate::library::duplicates::remove_tracks_from_db(conn, &[tid])?;
                }
                Ok(())
            })
            .await;
    }

    let mut saved: Vec<RankedCandidate> = job
        .candidates_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<RankedCandidate>>(s).ok())
        .unwrap_or_default();
    if let (Some(ref bp), Some(ref br)) = (&bad_peer, &bad_remote) {
        saved.retain(|c| !(c.username == *bp && c.filename == *br));
    }
    let updated_candidates_json = serde_json::to_string(&saved).ok();

    let now = Utc::now().timestamp();
    let id_upd = id.clone();
    st.db
        .run(move |conn| {
            if let Some(peer) = bad_peer {
                let cd = now + PEER_COOLDOWN_SECS;
                let _ = conn.execute(
                    "INSERT INTO peer_reputation (username, reject_count, cooldown_until, last_seen)
                     VALUES (?1, 1, ?2, ?3)
                     ON CONFLICT(username) DO UPDATE SET
                        reject_count = peer_reputation.reject_count + 1,
                        cooldown_until = MAX(peer_reputation.cooldown_until, ?2),
                        last_seen = ?3",
                    params![peer, cd, now],
                );
            }
            conn.execute(
                "UPDATE download_jobs
                 SET status = 'awaiting_selection',
                     progress = 0.0,
                     speed_bps = 0,
                     chosen_peer = NULL,
                     chosen_remote_path = NULL,
                     imported_path = NULL,
                     explicit_pick = 0,
                     candidates_json = ?2,
                     error_msg = 'Previous import trashed, pick another Soulseek source',
                     updated_at = ?3
                 WHERE id = ?1",
                params![id_upd, updated_candidates_json, now],
            )?;
            Ok(())
        })
        .await?;

    st.catalog.invalidate_local_lookup();
    let updated = load_job_by_id(&st.db, &id).await?;
    let _ = st
        .events
        .send(serde_json::json!({ "type": "library_updated", "data": { "source": "trash_and_repick" } }));
    let _ = st
        .events
        .send(serde_json::json!({ "type": "job_updated", "data": { "id": id } }));
    Ok(Json(updated).into_response())
}

pub async fn clear_completed_jobs(
    State(st): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    st.db
        .run(|conn| {
            conn.execute("DELETE FROM download_jobs WHERE status = 'completed'", [])?;
            Ok(())
        })
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn clear_failed_jobs(
    State(st): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    st.db
        .run(|conn| {
            conn.execute("DELETE FROM download_jobs WHERE status = 'failed'", [])?;
            Ok(())
        })
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct SlskSearchQ {
    pub q: String,
}

#[derive(Serialize)]
pub struct SoulseekSearchResponse {
    pub query: String,
    pub swarm_ceiling_label: String,
    pub total_results: usize,
    pub candidates: Vec<RankedCandidate>,
}

pub async fn direct_soulseek_search(
    State(st): State<AppState>,
    Query(query): Query<SlskSearchQ>,
) -> Result<Json<SoulseekSearchResponse>, ApiError> {
    let cfg = st.cfg.read().unwrap().clone();
    if !is_slskd_live(&st, &cfg).await {
        return Err(anyhow::anyhow!(
            "Soulseek engine (slskd) is not running or unreachable. Check Settings."
        )
        .into());
    }
    let client = SlskdClient::with_limiter(
        cfg.slskd_port,
        cfg.slskd_api_key.clone(),
        st.slskd_limiter.clone(),
    );
    let clean_q = sanitize_soulseek_query(&query.q);
    let search_q = if clean_q.len() >= 2 { clean_q } else { query.q.clone() };
    let mut resps = client
        .search_and_wait(&search_q, Duration::from_secs(15), 15)
        .await?;
    if resps.is_empty() {
        if let Ok(broad) = client
            .search_and_wait_opts(&search_q, Duration::from_secs(15), 15, false)
            .await
        {
            resps = broad;
        }
    }

    let reps: HashMap<String, PeerReputation> = st
        .db
        .run_read(|conn| {
            let mut m = HashMap::new();
            let mut st_rep = conn.prepare(
                "SELECT username, avg_speed_bps, completed_count, failed_count, stall_count, fake_count, fake_strikes, reject_count, shadow_banned, cooldown_until
                 FROM peer_reputation",
            )?;
            let rows = st_rep.query_map([], |r| {
                Ok(PeerReputation {
                    username: r.get(0)?,
                    avg_speed_bps: r.get(1)?,
                    completed_count: r.get(2)?,
                    failed_count: r.get(3)?,
                    stall_count: r.get(4)?,
                    fake_count: r.get(5)?,
                    fake_strikes: r.get(6)?,
                    reject_count: r.get(7)?,
                    shadow_banned: r.get::<_, i64>(8).unwrap_or(0) != 0,
                    cooldown_until: r.get(9)?,
                })
            })?;
            for rep in rows.flatten() {
                m.insert(rep.username.clone(), rep);
            }
            Ok(m)
        })
        .await?;

    let ranked = rank_search_responses(
        &resps,
        None,
        None,
        None,
        None,
        cfg.prefer_hires_24bit,
        cfg.allow_lossy_fallback,
        &reps,
    );

    Ok(Json(SoulseekSearchResponse {
        query: search_q,
        swarm_ceiling_label: ranked.swarm_ceiling_label,
        total_results: ranked.candidates.len(),
        candidates: ranked.candidates,
    }))
}

pub async fn get_slskd_status(State(st): State<AppState>) -> Json<SlskdStatus> {
    let cfg = st.cfg.read().unwrap().clone();
    let installed = tokio::fs::try_exists(slskd_bin_path()).await.unwrap_or(false);
    let paused = st.slskd.is_paused();
    let mut running = st.slskd.is_process_running();
    let mut connected = false;
    let mut logged_in = false;
    let mut err = st.slskd.last_error();

    if !paused {
        let client = SlskdClient::with_limiter(
            cfg.slskd_port,
            cfg.slskd_api_key.clone(),
            st.slskd_limiter.clone(),
        );
        match client.get_application().await {
            Ok(app) => {
                running = true;
                err = None;
                if let Some(srv) = app.server {
                    connected = srv.is_connected.unwrap_or(false);
                    logged_in = srv.is_logged_in.unwrap_or(false);
                }
            }
            Err(e) => {
                if running && err.is_none() {
                    err = Some(e.to_string());
                }
            }
        }
    }

    let (upnp_mapped, upnp_error) = st.slskd.upnp_status();

    Json(SlskdStatus {
        installed,
        running,
        paused_by_user: paused,
        connected,
        logged_in,
        username_configured: !cfg.soulseek_username.is_empty() && !cfg.soulseek_password.is_empty(),
        listen_port: cfg.listen_port,
        upnp_enabled: cfg.upnp_enabled,
        upnp_mapped,
        upnp_error,
        shared_directories: vec![cfg.library_path],
        error: err,
    })
}

pub async fn pause_slskd(State(st): State<AppState>) -> Json<SlskdStatus> {
    let slskd = st.slskd.clone();
    let _ = tokio::task::spawn_blocking(move || slskd.pause()).await;
    let _ = st.events.send(serde_json::json!({ "type": "slskd_status", "data": {} }));
    get_slskd_status(State(st)).await
}

pub async fn resume_slskd(State(st): State<AppState>) -> Json<SlskdStatus> {
    let cfg = st.cfg.read().unwrap().clone();
    let slskd = st.slskd.clone();
    let _ = tokio::task::spawn_blocking(move || {
        let _ = slskd.resume(&cfg);
    })
    .await;
    let _ = st.events.send(serde_json::json!({ "type": "slskd_status", "data": {} }));
    get_slskd_status(State(st)).await
}

#[derive(Debug, Clone, Serialize)]
pub struct ShareHealthResponse {
    pub uploading_slots: usize,
    pub upload_slots_limit: usize,
    pub upload_speed_bps: i64,
    pub upload_speed_limit_kib: u32,
    pub shared_dirs_count: i64,
    pub shared_files_count: i64,
    pub files_uploaded_session: i64,
    pub listen_port: u16,
    pub upnp_ok: bool,
    pub port_status: String,
    pub status_label: String,
    pub hint: Option<String>,
}

pub fn build_share_health(
    running: bool,
    logged_in: bool,
    listen_port: u16,
    upnp_enabled: bool,
    upnp_mapped: bool,
    upnp_error: Option<&str>,
    upload_slots_limit: usize,
    upload_speed_limit_kib: u32,
    uploading_slots: usize,
    upload_speed_bps: i64,
    shared_dirs_count: i64,
    shared_files_count: i64,
    files_uploaded_session: i64,
) -> ShareHealthResponse {
    let (port_status, upnp_ok) = if !running {
        ("offline".to_string(), false)
    } else if !upnp_enabled {
        ("manual".to_string(), false)
    } else if upnp_mapped {
        ("open".to_string(), true)
    } else {
        ("closed".to_string(), false)
    };

    let (status_label, hint) = if !running || !logged_in {
        (
            "Offline".to_string(),
            Some("Connect to Soulseek in Settings to share and check port health.".to_string()),
        )
    } else if shared_dirs_count == 0 || shared_files_count == 0 {
        (
            "Not Sharing".to_string(),
            Some("Add a music library folder in Settings so peers can download from you too.".to_string()),
        )
    } else if upnp_enabled && !upnp_mapped {
        let _ = upnp_error;
        (
            "Port Closed".to_string(),
            Some(format!(
                "Forward TCP port {} on your router or enable UPnP so more peers can connect.",
                listen_port
            )),
        )
    } else {
        ("Healthy".to_string(), None)
    };

    ShareHealthResponse {
        uploading_slots,
        upload_slots_limit,
        upload_speed_bps,
        upload_speed_limit_kib,
        shared_dirs_count,
        shared_files_count,
        files_uploaded_session,
        listen_port,
        upnp_ok,
        port_status,
        status_label,
        hint,
    }
}

pub async fn get_soulseek_health(State(st): State<AppState>) -> Json<ShareHealthResponse> {
    let cfg = st.cfg.read().unwrap().clone();
    let paused = st.slskd.is_paused();
    let mut running = st.slskd.is_process_running();
    let mut logged_in = false;
    let mut uploading_slots = 0usize;
    let mut upload_speed_bps = 0i64;
    let mut files_uploaded_session = 0i64;
    let mut shared_dirs_count = 0i64;
    let mut shared_files_count = 0i64;

    if !paused {
        let client = SlskdClient::with_limiter(
            cfg.slskd_port,
            cfg.slskd_api_key.clone(),
            st.slskd_limiter.clone(),
        );
        if let Ok(app) = client.get_application().await {
            running = true;
            if let Some(srv) = app.server {
                logged_in = srv.is_logged_in.unwrap_or(false);
            }
            if let Ok(shares) = client.get_shares().await {
                for s in shares {
                    if !s.is_excluded {
                        shared_dirs_count += s.directories.max(1);
                        shared_files_count += s.files.max(0);
                    }
                }
            }
            if let Ok(uploads) = client.get_uploads().await {
                for u in uploads {
                    for d in u.directories {
                        for f in d.files {
                            let lower = f.state.to_ascii_lowercase();
                            if lower.contains("inprogress") || lower.contains("initializing") {
                                uploading_slots += 1;
                                upload_speed_bps += f.average_speed.max(0.0) as i64;
                            } else if lower.contains("succeeded") {
                                files_uploaded_session += 1;
                            }
                        }
                    }
                }
            }
        }
    }

    let (upnp_mapped, upnp_error) = st.slskd.upnp_status();
    Json(build_share_health(
        running,
        logged_in,
        cfg.listen_port,
        cfg.upnp_enabled,
        upnp_mapped,
        upnp_error.as_deref(),
        cfg.upload_slots.clamp(1, 20),
        cfg.upload_speed_limit_kib,
        uploading_slots,
        upload_speed_bps,
        shared_dirs_count,
        shared_files_count,
        files_uploaded_session,
    ))
}

#[derive(Serialize)]
pub struct PeerReputationRow {
    pub username: String,
    pub avg_speed_bps: i64,
    pub completed_count: i64,
    pub failed_count: i64,
    pub stall_count: i64,
    pub fake_count: i64,
    pub fake_strikes: i64,
    pub reject_count: i64,
    pub shadow_banned: bool,
    pub cooldown_until: i64,
    pub is_cooled_down: bool,
    pub last_seen: i64,
}

pub async fn list_peer_reputations(
    State(st): State<AppState>,
) -> Result<Json<Vec<PeerReputationRow>>, ApiError> {
    let now = Utc::now().timestamp();
    let rows = st
        .db
        .run_read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT username, avg_speed_bps, completed_count, failed_count, stall_count, fake_count, fake_strikes, reject_count, shadow_banned, cooldown_until, last_seen
                 FROM peer_reputation
                 ORDER BY shadow_banned DESC, cooldown_until DESC, (reject_count + fake_strikes + fake_count + stall_count) DESC, completed_count DESC, username ASC
                 LIMIT 200",
            )?;
            let mapped = stmt.query_map([], |r| {
                let cu: i64 = r.get(9)?;
                Ok(PeerReputationRow {
                    username: r.get(0)?,
                    avg_speed_bps: r.get(1)?,
                    completed_count: r.get(2)?,
                    failed_count: r.get(3)?,
                    stall_count: r.get(4)?,
                    fake_count: r.get(5)?,
                    fake_strikes: r.get(6)?,
                    reject_count: r.get(7)?,
                    shadow_banned: r.get::<_, i64>(8).unwrap_or(0) != 0,
                    cooldown_until: cu,
                    is_cooled_down: cu > now,
                    last_seen: r.get(10)?,
                })
            })?;
            Ok(mapped.flatten().collect::<Vec<_>>())
        })
        .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
pub struct ResetPeersQuery {
    pub scope: Option<String>,
}

pub async fn reset_peer_reputation(
    State(st): State<AppState>,
    Path(username): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    st.db
        .run(move |conn| {
            conn.execute("DELETE FROM peer_reputation WHERE username = ?1", params![username])?;
            Ok(())
        })
        .await?;
    Ok(Json(serde_json::json!({ "ok": true })))
}

pub async fn reset_all_peer_reputations(
    State(st): State<AppState>,
    Query(q): Query<ResetPeersQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let only_cooldown = q.scope.as_deref() == Some("cooldown");
    let now = Utc::now().timestamp();
    let removed = st
        .db
        .run(move |conn| {
            let n = if only_cooldown {
                conn.execute(
                    "DELETE FROM peer_reputation WHERE cooldown_until > ?1",
                    params![now],
                )?
            } else {
                conn.execute("DELETE FROM peer_reputation", [])?
            };
            Ok(n)
        })
        .await?;
    Ok(Json(serde_json::json!({ "ok": true, "removed": removed })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn move_file_to_trash_rejects_outside_root_and_moves_safely() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("music");
        let outside = tmp.path().join("outside");
        let trash = tmp.path().join("appdata").join("trash");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let outside_file = outside.join("secret.flac");
        std::fs::write(&outside_file, b"keep-me").unwrap();
        assert!(crate::importer::tagger::move_file_to_trash_in(&outside_file, &root, &trash).is_err());
        assert!(
            outside_file.exists(),
            "file outside library root must never be moved or deleted"
        );

        let inside_a = root.join("song.flac");
        let inside_b = root.join("sub").join("song.flac");
        std::fs::create_dir_all(inside_b.parent().unwrap()).unwrap();
        std::fs::write(&inside_a, b"track-a").unwrap();
        std::fs::write(&inside_b, b"track-b").unwrap();

        let trashed_a = crate::importer::tagger::move_file_to_trash_in(&inside_a, &root, &trash).unwrap();
        let trashed_b = crate::importer::tagger::move_file_to_trash_in(&inside_b, &root, &trash).unwrap();
        assert!(!inside_a.exists());
        assert!(!inside_b.exists());
        assert!(trashed_a.exists());
        assert!(trashed_b.exists());
        assert_ne!(trashed_a, trashed_b, "trash names must be collision-free");
        assert!(!root.join(".trash").exists(), "library root must stay free of .trash");
    }

    #[test]
    fn share_health_reports_healthy_port_closed_and_not_sharing() {
        let healthy = build_share_health(true, true, 50300, true, true, None, 3, 50, 1, 250_000, 10, 120, 4);
        assert_eq!(healthy.status_label, "Healthy");
        assert_eq!(healthy.port_status, "open");
        assert!(healthy.upnp_ok);
        assert!(healthy.hint.is_none());

        let port_closed = build_share_health(true, true, 50300, true, false, Some("no gateway"), 3, 50, 0, 0, 5, 50, 0);
        assert_eq!(port_closed.status_label, "Port Closed");
        assert_eq!(port_closed.port_status, "closed");
        assert!(!port_closed.upnp_ok);
        let hint = port_closed.hint.unwrap();
        assert!(hint.contains("50300"));
        assert!(!hint.contains("no gateway"));

        let not_sharing = build_share_health(true, true, 50300, true, true, None, 3, 50, 0, 0, 0, 0, 0);
        assert_eq!(not_sharing.status_label, "Not Sharing");
        assert!(not_sharing.hint.is_some());
    }
}
