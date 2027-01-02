#[allow(unused_imports)]
pub use crate::soulseek::album_pack::{
    normalize_album_pack_directory, select_best_album_pack_peers, AlbumPackAssignment,
    PACK_DURATION_TOLERANCE_SECS,
};
#[allow(unused_imports)]
pub use crate::soulseek::concurrency::{
    filter_by_min_peer_speed, prefer_non_busy_peers, PeerCoordinator, PeerLaneGuard,
    TransferSnapshotHub,
};
#[allow(unused_imports)]
pub use crate::soulseek::swap_matrix::{
    apply_smart_19_8_policy, build_baseline_report_from_db_row, evaluate_swap_matrix,
    is_19_8khz_suspect_flac, score_forensics_report, should_defer_19_8_suspect_for_consensus,
    CandidateQualityScore, SwapDecision, DR_REGRESSION_EPSILON,
};
#[allow(unused_imports)]
pub use crate::soulseek::timeouts::{
    classify_transfer_state, evaluate_transfer_timeouts, TransferFailureScope, TransferPollOutcome,
    TransferTimeoutReason, ABSOLUTE_TRANSFER_CAP_SECS, HANDSHAKE_TIMEOUT_SECS,
    LOW_SPEED_TIMEOUT_SECS, QUEUED_TIMEOUT_AUTO_SECS, QUEUED_TIMEOUT_EXPLICIT_SECS,
    QUEUED_VS_FREE_TIMEOUT_SECS, STALL_TIMEOUT_SECS,
};

use crate::config::{crate_trash_dir, AppConfig};
use crate::db::{Database, DownloadJob};
use crate::forensics::compute_full_file_md5;
use crate::importer::tagger::move_staging_file_to_trash_in;
use crate::soulseek::album_pack::process_album_batch;
use crate::soulseek::client::{SharedSearchLimiter, SlskdClient, SlskdSearchResponse};
use crate::soulseek::concurrency::DynamicWorkerPool;
use crate::soulseek::daemon::SlskdManager;
use crate::soulseek::query::{build_deduped_search_queries, sanitize_soulseek_query};
use crate::soulseek::ranker::{
    rank_search_responses, truncate_candidates_preserving_artist, PeerReputation, RankedCandidate,
};
use crate::soulseek::transfer::execute_job_with_candidates;
use chrono::Utc;
use parking_lot::RwLock;
use rusqlite::params;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, Semaphore};

pub const MAX_CONCURRENT_ALBUM_BATCHES: usize = 2;
pub const SHADOW_BAN_STRIKE_THRESHOLD: i64 = 3;
pub const SWARM_LOSSY_CONSENSUS_MIN_PEERS: usize = 15;

pub async fn recover_orphaned_jobs_on_startup(
    db: &Database,
    cfg: &AppConfig,
    slskd_mgr: &SlskdManager,
    search_limiter: &SharedSearchLimiter,
    events: &broadcast::Sender<serde_json::Value>,
) {
    // Cancel any leftover non-terminal slskd transfers so restarted albums don't collide
    if !slskd_mgr.is_paused()
        && !cfg.soulseek_username.is_empty()
        && !cfg.soulseek_password.is_empty()
    {
        let client = SlskdClient::with_limiter(
            cfg.slskd_port,
            cfg.slskd_api_key.clone(),
            search_limiter.clone(),
        );
        if let Ok(list) = client.get_downloads().await {
            let mut cancelled = 0usize;
            for u in list {
                for d in u.directories {
                    for f in d.files {
                        if classify_transfer_state(&f.state) == TransferPollOutcome::InProgress {
                            client.cancel_download(&u.username, &f.id).await;
                            cancelled += 1;
                        }
                    }
                }
            }
            if cancelled > 0 {
                tracing::info!(
                    "Startup recovery cancelled {} leftover non-terminal slskd transfer(s)",
                    cancelled
                );
            }
        }
    }

    let now = Utc::now().timestamp();
    let (requeued, failed_imports): (usize, usize) = db
        .run(move |conn| {
            // Reset interrupted searching/downloading rows back to queued so albums auto-resume
            let n_requeued = conn.execute(
                "UPDATE download_jobs
                 SET status = 'queued',
                     progress = 0.0,
                     speed_bps = 0,
                     chosen_peer = CASE WHEN explicit_pick = 1 THEN chosen_peer ELSE NULL END,
                     chosen_remote_path = CASE WHEN explicit_pick = 1 THEN chosen_remote_path ELSE NULL END,
                     error_msg = NULL,
                     updated_at = ?1
                 WHERE status IN ('downloading', 'searching')",
                params![now],
            )?;

            // Mid-import/verifying jobs stay failed so user can inspect or retry safely
            let n_failed = conn.execute(
                "UPDATE download_jobs
                 SET status = 'failed',
                     progress = 0.0,
                     speed_bps = 0,
                     error_msg = 'Interrupted during import, click Retry',
                     updated_at = ?1
                 WHERE status IN ('verifying', 'importing')",
                params![now],
            )?;

            // Clear any legacy .opus chosen_remote_path so retries pick supported codecs
            conn.execute(
                "UPDATE download_jobs
                 SET chosen_peer = NULL,
                     chosen_remote_path = NULL,
                     explicit_pick = 0,
                     updated_at = ?1
                 WHERE LOWER(COALESCE(chosen_remote_path, '')) LIKE '%.opus'
                   AND status NOT IN ('completed')",
                params![now],
            )?;

            Ok((n_requeued, n_failed))
        })
        .await
        .unwrap_or((0, 0));

    if requeued > 0 || failed_imports > 0 {
        tracing::warn!(
            "Startup recovery: requeued {} interrupted searching/downloading job(s), marked {} mid-import job(s) failed",
            requeued,
            failed_imports
        );
        let _ = events.send(serde_json::json!({
            "type": "job_updated",
            "data": { "recovered": requeued + failed_imports }
        }));
    }
}

pub(super) async fn mark_non_terminal_jobs_failed(
    db: &Database,
    events: &broadcast::Sender<serde_json::Value>,
    job_ids: &[String],
    reason: &str,
) {
    let ids = job_ids.to_vec();
    let msg = reason.to_string();
    let now = Utc::now().timestamp();
    let _ = db
        .run(move |conn| {
            for id in ids {
                conn.execute(
                    "UPDATE download_jobs
                     SET status = 'failed',
                         progress = 0.0,
                         speed_bps = 0,
                         error_msg = ?2,
                         updated_at = ?3
                     WHERE id = ?1
                       AND status NOT IN ('completed', 'failed', 'needs_review', 'awaiting_selection')",
                    params![id, msg, now],
                )?;
            }
            Ok(())
        })
        .await;
    let _ = events.send(serde_json::json!({
        "type": "job_updated",
        "data": { "error": reason }
    }));
}

pub fn spawn_download_orchestrator(
    db: Database,
    cfg: Arc<RwLock<AppConfig>>,
    slskd_mgr: Arc<SlskdManager>,
    search_limiter: SharedSearchLimiter,
    events: broadcast::Sender<serde_json::Value>,
) {
    tokio::spawn(async move {
        {
            let cfg_init = cfg.read().clone();
            recover_orphaned_jobs_on_startup(&db, &cfg_init, &slskd_mgr, &search_limiter, &events)
                .await;
        }
        let pool = DynamicWorkerPool::new(cfg.clone());
        let peers = PeerCoordinator::new();
        let album_batch_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_ALBUM_BATCHES));
        let snapshot_hub = TransferSnapshotHub::spawn(
            cfg.clone(),
            slskd_mgr.clone(),
            search_limiter.clone(),
        );
        let mut last_prune = Instant::now();

        loop {
            if last_prune.elapsed() >= Duration::from_secs(60) {
                last_prune = Instant::now();
                let mins = cfg.read().auto_clear_completed_mins;
                if mins > 0 {
                    let cutoff = Utc::now().timestamp() - (mins as i64) * 60;
                    let pruned = db
                        .run(move |conn| {
                            let n = conn.execute(
                                "DELETE FROM download_jobs WHERE status = 'completed' AND updated_at < ?1",
                                params![cutoff],
                            )?;
                            Ok(n)
                        })
                        .await
                        .unwrap_or(0);
                    if pruned > 0 {
                        let _ = events.send(serde_json::json!({
                            "type": "job_updated",
                            "data": { "pruned": pruned }
                        }));
                    }
                }
            }

            if !pool.has_capacity() {
                tokio::time::sleep(Duration::from_millis(400)).await;
                continue;
            }
            if slskd_mgr.is_paused() {
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
            let cfg_snap = cfg.read().clone();
            if cfg_snap.soulseek_username.is_empty() || cfg_snap.soulseek_password.is_empty() {
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }

            let batch = claim_next_queued_batch(&db).await;
            if batch.is_empty() {
                tokio::time::sleep(Duration::from_millis(900)).await;
                continue;
            }

            if batch.len() >= 2 && !cfg_snap.manual_source_selection {
                // Gate active album batches with an explicit semaphore permit
                let batch_permit = album_batch_sem
                    .clone()
                    .acquire_owned()
                    .await
                    .expect("album batch semaphore closed");
                let db_b = db.clone();
                let cfg_b = cfg_snap.clone();
                let lim_b = search_limiter.clone();
                let ev_b = events.clone();
                let pool_b = pool.clone();
                let peers_b = peers.clone();
                let hub_b = snapshot_hub.clone();
                tokio::spawn(async move {
                    let _batch_permit = batch_permit;
                    let batch_ids: Vec<String> = batch.iter().map(|j| j.id.clone()).collect();
                    if let Err(e) = process_album_batch(
                        &db_b, &cfg_b, &lim_b, &ev_b, batch, pool_b, peers_b, hub_b,
                    )
                    .await
                    {
                        let msg = format!("Album batch error: {}", e);
                        tracing::error!("{}", msg);
                        mark_non_terminal_jobs_failed(&db_b, &ev_b, &batch_ids, &msg).await;
                    }
                });
            } else {
                for job in batch {
                    let permit = pool.acquire().await;
                    let db_j = db.clone();
                    let cfg_j = cfg_snap.clone();
                    let lim_j = search_limiter.clone();
                    let ev_j = events.clone();
                    let peers_j = peers.clone();
                    let hub_j = snapshot_hub.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        let jid = job.id.clone();
                        if let Err(e) = process_single_job(
                            &db_j, &cfg_j, &lim_j, &ev_j, job, &peers_j, Some(&hub_j),
                        )
                        .await
                        {
                            let msg = format!("Download job error: {}", e);
                            tracing::error!("Job {} failed: {}", jid, msg);
                            mark_non_terminal_jobs_failed(&db_j, &ev_j, &[jid], &msg).await;
                        }
                    });
                }
            }
        }
    });
}

fn row_to_job(r: &rusqlite::Row<'_>) -> rusqlite::Result<DownloadJob> {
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

pub async fn claim_next_queued_batch(db: &Database) -> Vec<DownloadJob> {
    db.run(|conn| {
        let tx = conn.transaction()?;
        let first = {
            let mut stmt = tx.prepare(
                "SELECT id, target_artist, target_album, target_track, target_track_number, target_disc_number,
                        target_duration_ms, target_isrc, catalog_album_id, catalog_track_id, cover_url,
                        replace_local_track_id, quality_ceiling_json, status, progress, speed_bps,
                        chosen_peer, chosen_remote_path, staging_path, forensics_json, candidates_json,
                        attempts, error_msg, imported_path, explicit_pick, created_at, updated_at
                 FROM download_jobs
                 WHERE status = 'queued'
                 ORDER BY created_at ASC
                 LIMIT 1",
            )?;
            let res = stmt.query_map([], row_to_job)?.next().and_then(|r| r.ok());
            res
        };
        let Some(first_job) = first else {
            return Ok(vec![]);
        };

        let mut list = if first_job.chosen_peer.is_some()
            || first_job.explicit_pick
            || first_job.target_album.trim().is_empty()
            || first_job.target_artist.eq_ignore_ascii_case("Soulseek Direct")
        {
            vec![first_job]
        } else {
            let mut st_all = tx.prepare(
                "SELECT id, target_artist, target_album, target_track, target_track_number, target_disc_number,
                        target_duration_ms, target_isrc, catalog_album_id, catalog_track_id, cover_url,
                        replace_local_track_id, quality_ceiling_json, status, progress, speed_bps,
                        chosen_peer, chosen_remote_path, staging_path, forensics_json, candidates_json,
                        attempts, error_msg, imported_path, explicit_pick, created_at, updated_at
                 FROM download_jobs
                 WHERE status = 'queued'
                   AND chosen_peer IS NULL
                   AND explicit_pick = 0
                   AND (
                        (?3 IS NOT NULL AND catalog_album_id = ?3)
                        OR (
                            LOWER(TRIM(target_artist)) = LOWER(TRIM(?1))
                            AND LOWER(TRIM(target_album)) = LOWER(TRIM(?2))
                        )
                   )
                 ORDER BY COALESCE(target_disc_number, 1) ASC, COALESCE(target_track_number, 999) ASC, created_at ASC
                 LIMIT 50",
            )?;
            let rows = st_all.query_map(
                params![
                    first_job.target_artist,
                    first_job.target_album,
                    first_job.catalog_album_id
                ],
                row_to_job,
            )?;
            let collected: Vec<DownloadJob> = rows.flatten().collect();
            if collected.is_empty() {
                vec![first_job]
            } else {
                collected
            }
        };

        let now = Utc::now().timestamp();
        for job in &mut list {
            tx.execute(
                "UPDATE download_jobs
                 SET status = 'searching', progress = 0.0, speed_bps = 0, updated_at = ?2
                 WHERE id = ?1 AND status = 'queued'",
                params![job.id, now],
            )?;
            job.status = "searching".to_string();
        }
        tx.commit()?;
        Ok(list)
    })
    .await
    .unwrap_or_default()
}

pub(super) async fn update_job_status(
    db: &Database,
    events: &broadcast::Sender<serde_json::Value>,
    job_id: &str,
    status: &str,
    progress: f64,
    speed_bps: i64,
    peer: Option<&str>,
    remote_path: Option<&str>,
    error_msg: Option<&str>,
) {
    let id = job_id.to_string();
    let st = status.to_string();
    let p = peer.map(|s| s.to_string());
    let rp = remote_path.map(|s| s.to_string());
    let err = error_msg.map(|s| s.to_string());
    let now = Utc::now().timestamp();

    let _ = db
        .run(move |conn| {
            conn.execute(
                "UPDATE download_jobs
                 SET status = ?2, progress = ?3, speed_bps = ?4,
                     chosen_peer = COALESCE(?5, chosen_peer),
                     chosen_remote_path = COALESCE(?6, chosen_remote_path),
                     error_msg = ?7, updated_at = ?8
                 WHERE id = ?1",
                params![id, st, progress, speed_bps, p, rp, err, now],
            )?;
            Ok(())
        })
        .await;

    let _ = events.send(serde_json::json!({
        "type": "transfer_update",
        "data": {
            "id": job_id,
            "status": status,
            "progress": progress,
            "speed_bps": speed_bps,
            "chosen_peer": peer,
            "error_msg": error_msg
        }
    }));
}

pub async fn load_reputations(db: &Database) -> HashMap<String, PeerReputation> {
    db.run_read(|conn| {
        let mut map = HashMap::new();
        let mut st = conn.prepare(
            "SELECT username, avg_speed_bps, completed_count, failed_count, stall_count, fake_count, fake_strikes, reject_count, shadow_banned, cooldown_until
             FROM peer_reputation",
        )?;
        let rows = st.query_map([], |r| {
            let fake_strikes: i64 = r.get(6)?;
            let shadow_banned = r.get::<_, i64>(8).unwrap_or(0) != 0
                || fake_strikes >= SHADOW_BAN_STRIKE_THRESHOLD;
            Ok(PeerReputation {
                username: r.get(0)?,
                avg_speed_bps: r.get(1)?,
                completed_count: r.get(2)?,
                failed_count: r.get(3)?,
                stall_count: r.get(4)?,
                fake_count: r.get(5)?,
                fake_strikes,
                reject_count: r.get(7)?,
                shadow_banned,
                cooldown_until: r.get(9)?,
            })
        })?;
        for rep in rows.flatten() {
            map.insert(rep.username.clone(), rep);
        }
        Ok(map)
    })
    .await
    .unwrap_or_default()
}

pub async fn load_rejected_peer_paths(db: &Database) -> HashSet<(String, String)> {
    db.run_read(|conn| {
        let mut set = HashSet::new();
        let mut st = conn.prepare(
            "SELECT username, remote_path FROM rejected_file_hashes
             WHERE username IS NOT NULL AND remote_path IS NOT NULL",
        )?;
        let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for pair in rows.flatten() {
            set.insert(pair);
        }
        Ok(set)
    })
    .await
    .unwrap_or_default()
}

pub async fn is_file_hash_rejected(db: &Database, file_hash: &str) -> bool {
    let h = file_hash.to_string();
    db.run_read(move |conn| {
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM rejected_file_hashes WHERE file_hash = ?1",
                params![h],
                |r| r.get(0),
            )
            .unwrap_or(0);
        Ok(exists > 0)
    })
    .await
    .unwrap_or(false)
}

pub async fn record_rejected_file_hash(
    db: &Database,
    file_hash: &str,
    username: &str,
    remote_path: &str,
    reason: &str,
) {
    let h = file_hash.to_string();
    let u = username.to_string();
    let rp = remote_path.to_string();
    let r = reason.to_string();
    let now = Utc::now().timestamp();
    let _ = db
        .run(move |conn| {
            conn.execute(
                "INSERT INTO rejected_file_hashes (file_hash, username, remote_path, reason, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(file_hash) DO UPDATE SET
                    username = COALESCE(excluded.username, rejected_file_hashes.username),
                    remote_path = COALESCE(excluded.remote_path, rejected_file_hashes.remote_path),
                    reason = excluded.reason,
                    created_at = excluded.created_at",
                params![h, u, rp, r, now],
            )?;
            Ok(())
        })
        .await;
}

/// Atomically rolls back a rejected candidate file: hashes it, records the hash in
/// `rejected_file_hashes`, moves it safely to Crate's AppData trash (never permanently
/// unlinking it and never polluting the Music folder), increments `fake_strikes` on the
/// peer (`>= 3` -> `shadow_banned`), and emits a clear `swap_rolled_back` WS event.
#[allow(clippy::too_many_arguments)]
pub async fn rollback_rejected_candidate(
    db: &Database,
    library_root: &Path,
    allowed_roots: &[PathBuf],
    events: &broadcast::Sender<serde_json::Value>,
    job: &DownloadJob,
    username: &str,
    remote_path: &str,
    candidate_path: &Path,
    reason: &str,
    is_fake_strike: bool,
) -> anyhow::Result<Option<PathBuf>> {
    let tdir = crate_trash_dir();
    rollback_rejected_candidate_in(
        db,
        library_root,
        allowed_roots,
        &tdir,
        events,
        job,
        username,
        remote_path,
        candidate_path,
        reason,
        is_fake_strike,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn rollback_rejected_candidate_in(
    db: &Database,
    _library_root: &Path,
    allowed_roots: &[PathBuf],
    target_trash_dir: &Path,
    events: &broadcast::Sender<serde_json::Value>,
    job: &DownloadJob,
    username: &str,
    remote_path: &str,
    candidate_path: &Path,
    reason: &str,
    is_fake_strike: bool,
) -> anyhow::Result<Option<PathBuf>> {
    let mut file_hash = String::new();
    let mut trashed_path: Option<PathBuf> = None;

    if candidate_path.exists() {
        let p_hash = candidate_path.to_path_buf();
        if let Ok(Ok(h)) = tokio::task::spawn_blocking(move || compute_full_file_md5(&p_hash)).await
        {
            file_hash = h;
        }
        let p_move = candidate_path.to_path_buf();
        let trash_c = target_trash_dir.to_path_buf();
        let roots_c = allowed_roots.to_vec();
        let moved = tokio::task::spawn_blocking(move || {
            let root_refs: Vec<&Path> = roots_c.iter().map(|p| p.as_path()).collect();
            move_staging_file_to_trash_in(&p_move, &root_refs, &trash_c)
        })
        .await??;
        trashed_path = Some(moved);
    }

    if !file_hash.is_empty() {
        record_rejected_file_hash(db, &file_hash, username, remote_path, reason).await;
    } else {
        // Fallback deterministic key if file was already missing before hashing
        let fallback_key = format!("path:{}:{}", username, remote_path);
        record_rejected_file_hash(db, &fallback_key, username, remote_path, reason).await;
        file_hash = fallback_key;
    }

    let mut shadow_banned = false;
    if is_fake_strike {
        record_peer_outcome(db, username, 0, true, false, false).await;
        let u = username.to_string();
        shadow_banned = db
            .run(move |conn| {
                let sb: i64 = conn
                    .query_row(
                        "SELECT shadow_banned FROM peer_reputation WHERE username = ?1",
                        params![u],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                Ok(sb != 0)
            })
            .await
            .unwrap_or(false);
    }

    let _ = events.send(serde_json::json!({
        "type": "swap_rolled_back",
        "data": {
            "job_id": job.id,
            "replace_local_track_id": job.replace_local_track_id,
            "username": username,
            "filename": remote_path,
            "reason": reason,
            "trash_path": trashed_path.as_ref().map(|p| p.to_string_lossy().to_string()),
            "file_hash": file_hash,
            "is_fake_strike": is_fake_strike,
            "shadow_banned": shadow_banned,
        }
    }));

    Ok(trashed_path)
}

pub const PEER_COOLDOWN_SECS: i64 = 30 * 60;

/// Records peer transfer/forensics outcomes.
/// Requires `>= 2` real remote rejections (or confirmed fake) before writing a cooldown.
/// Auto-sets `shadow_banned = 1` when `fake_strikes >= 3`.
pub async fn record_peer_outcome(
    db: &Database,
    username: &str,
    speed_bps: i64,
    fake: bool,
    stall: bool,
    rejected: bool,
) {
    let user = username.to_string();
    let now = Utc::now().timestamp();
    let insert_cooldown_until = if fake {
        now + PEER_COOLDOWN_SECS
    } else {
        0
    };
    let candidate_cooldown_until = now + PEER_COOLDOWN_SECS;
    let success = !fake && !stall && !rejected;
    let failed_inc: i64 = if fake || stall || rejected { 1 } else { 0 };
    let fake_inc: i64 = if fake { 1 } else { 0 };
    let _ = db
        .run(move |conn| {
            conn.execute(
                "INSERT INTO peer_reputation (username, avg_speed_bps, completed_count, failed_count, stall_count, fake_count, fake_strikes, reject_count, shadow_banned, cooldown_until, last_seen)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, ?10)
                 ON CONFLICT(username) DO UPDATE SET
                    avg_speed_bps = CASE WHEN excluded.avg_speed_bps > 0 THEN (peer_reputation.avg_speed_bps + excluded.avg_speed_bps)/2 ELSE peer_reputation.avg_speed_bps END,
                    completed_count = peer_reputation.completed_count + excluded.completed_count,
                    failed_count = peer_reputation.failed_count + excluded.failed_count,
                    stall_count = peer_reputation.stall_count + excluded.stall_count,
                    fake_count = peer_reputation.fake_count + excluded.fake_count,
                    fake_strikes = peer_reputation.fake_strikes + excluded.fake_strikes,
                    reject_count = peer_reputation.reject_count + excluded.reject_count,
                    shadow_banned = CASE
                        WHEN (peer_reputation.fake_strikes + excluded.fake_strikes) >= ?12 THEN 1
                        ELSE peer_reputation.shadow_banned
                    END,
                    cooldown_until = CASE
                        WHEN excluded.completed_count > 0 THEN 0
                        WHEN excluded.fake_count > 0 THEN MAX(peer_reputation.cooldown_until, ?11)
                        WHEN excluded.reject_count > 0 AND (peer_reputation.reject_count + excluded.reject_count) >= 2
                            THEN MAX(peer_reputation.cooldown_until, ?11)
                        ELSE peer_reputation.cooldown_until
                    END,
                    last_seen = excluded.last_seen",
                params![
                    user,
                    speed_bps,
                    if success { 1 } else { 0 },
                    failed_inc,
                    if stall { 1 } else { 0 },
                    fake_inc,
                    fake_inc,
                    if rejected { 1 } else { 0 },
                    insert_cooldown_until,
                    now,
                    candidate_cooldown_until,
                    SHADOW_BAN_STRIKE_THRESHOLD
                ],
            )?;
            Ok(())
        })
        .await;
}

pub(super) async fn save_job_candidates(
    db: &Database,
    job_id: &str,
    candidates: &[RankedCandidate],
    ceiling_label: &str,
) {
    let candidates_json = serde_json::to_string(candidates).ok();
    let ceiling_json = serde_json::to_string(&serde_json::json!({ "label": ceiling_label })).ok();
    let now = Utc::now().timestamp();
    let id = job_id.to_string();
    let _ = db
        .run(move |conn| {
            conn.execute(
                "UPDATE download_jobs SET candidates_json = ?2, quality_ceiling_json = ?3, updated_at = ?4 WHERE id = ?1",
                params![id, candidates_json, ceiling_json, now],
            )?;
            Ok(())
        })
        .await;
}

pub async fn maybe_record_swarm_lossy_ceiling(
    db: &Database,
    local_track_id: i64,
    candidates: &[RankedCandidate],
) -> bool {
    let unique_matching_peers: HashSet<&str> = candidates
        .iter()
        .filter(|c| {
            c.artist_match
                && !c.is_fallback_match
                && c.title_similarity >= 0.60
                && !c.peer_shadow_banned
        })
        .map(|c| c.username.as_str())
        .collect();
    let genuine_lossless_count = candidates
        .iter()
        .filter(|c| {
            c.artist_match
                && !c.is_fallback_match
                && !c.is_lossy
                && !c.is_outlier_suspect
                && !c.peer_shadow_banned
                && !c.is_rejected_hash
        })
        .count();

    if unique_matching_peers.len() >= SWARM_LOSSY_CONSENSUS_MIN_PEERS && genuine_lossless_count == 0
    {
        let updated = db
            .run(move |conn| {
                let n = conn.execute(
                    "UPDATE local_tracks
                     SET master_ceiling = 'lossy_best', master_ceiling_source = 'swarm_consensus'
                     WHERE id = ?1 AND COALESCE(master_ceiling_source, '') != 'manual'",
                    params![local_track_id],
                )?;
                Ok(n > 0)
            })
            .await
            .unwrap_or(false);
        return updated;
    }
    false
}

pub async fn search_candidates_for_job(
    db: &Database,
    cfg: &AppConfig,
    limiter: &SharedSearchLimiter,
    job: &DownloadJob,
    custom_query: Option<&str>,
) -> anyhow::Result<(String, String, Vec<RankedCandidate>)> {
    let client = SlskdClient::with_limiter(cfg.slskd_port, cfg.slskd_api_key.clone(), limiter.clone());
    let reps = load_reputations(db).await;
    let rejected_paths = load_rejected_peer_paths(db).await;

    let custom = custom_query.map(|s| s.trim()).filter(|s| !s.is_empty());
    let queries: Vec<String> = if let Some(q) = custom {
        let sanitized = sanitize_soulseek_query(q);
        if !sanitized.is_empty() && !sanitized.eq_ignore_ascii_case(q) {
            // Try sanitized first so hostile punctuation like "Pz' First Date" immediately returns results
            vec![sanitized, q.to_string()]
        } else {
            vec![q.to_string()]
        }
    } else {
        build_deduped_search_queries(&job.target_artist, &job.target_album, &job.target_track)
    };

    let mut all_responses: Vec<SlskdSearchResponse> = Vec::new();
    let mut query_used = queries.first().cloned().unwrap_or_default();
    let mut best_rank = None;

    for (idx, q) in queries.into_iter().enumerate() {
        query_used = q.clone();
        // Stage 0 keeps slskd filterResponses=true for focus; broader relaxation stages pass filterResponses=false
        let filter_responses = idx == 0 && custom.is_none();
        if let Ok(resps) = client
            .search_and_wait_opts(&q, Duration::from_secs(15), 15, filter_responses)
            .await
        {
            if custom.is_some() && resps.is_empty() && idx == 0 {
                // Continue to next query if any
            }
            all_responses.extend(resps);
            let ranked = rank_search_responses(
                &all_responses,
                if custom.is_some() {
                    None
                } else {
                    Some(&job.target_artist)
                },
                if custom.is_some() {
                    None
                } else {
                    Some(&job.target_track)
                },
                if custom.is_some() || job.target_album.is_empty() {
                    None
                } else {
                    Some(&job.target_album)
                },
                if custom.is_some() {
                    None
                } else {
                    job.target_duration_ms
                },
                cfg.prefer_hires_24bit,
                cfg.allow_lossy_fallback,
                &reps,
            );
            let strong_count = ranked
                .candidates
                .iter()
                .filter(|c| {
                    if custom.is_some() {
                        !c.is_fallback_match && c.quality_tier <= 2 && !c.peer_on_cooldown
                    } else {
                        is_auto_download_eligible(c, &job.target_artist)
                    }
                })
                .count();
            best_rank = Some(ranked);
            if strong_count >= 5 {
                break;
            }
        }
    }

    let (mut ceiling_label, mut candidates) = match best_rank {
        Some(r) => (r.swarm_ceiling_label, r.candidates),
        None => ("No matching peers".to_string(), vec![]),
    };

    for c in &mut candidates {
        if rejected_paths.contains(&(c.username.clone(), c.filename.clone())) {
            c.is_rejected_hash = true;
        }
    }

    if custom.is_none() {
        if let Some(local_track_id) = job.replace_local_track_id {
            if maybe_record_swarm_lossy_ceiling(db, local_track_id, &candidates).await {
                ceiling_label = "Lossy best (swarm consensus)".to_string();
            }
        }
    }

    truncate_candidates_preserving_artist(&mut candidates, 60);

    save_job_candidates(db, &job.id, &candidates, &ceiling_label).await;

    Ok((query_used, ceiling_label, candidates))
}

pub fn is_auto_download_eligible(cand: &RankedCandidate, target_artist: &str) -> bool {
    if cand.peer_shadow_banned || cand.is_rejected_hash {
        return false;
    }
    if target_artist.eq_ignore_ascii_case("Soulseek Direct") {
        return !cand.peer_on_cooldown;
    }
    !cand.is_fallback_match
        && cand.artist_match
        && cand.title_similarity >= 0.60
        && cand.quality_tier <= 2
        && !cand.peer_on_cooldown
}

pub fn filter_auto_download_candidates(
    candidates: &[RankedCandidate],
    target_artist: &str,
) -> Vec<RankedCandidate> {
    candidates
        .iter()
        .filter(|c| is_auto_download_eligible(c, target_artist))
        .cloned()
        .collect()
}

pub(super) async fn process_single_job(
    db: &Database,
    cfg: &AppConfig,
    limiter: &SharedSearchLimiter,
    events: &broadcast::Sender<serde_json::Value>,
    job: DownloadJob,
    peers: &PeerCoordinator,
    hub: Option<&TransferSnapshotHub>,
) -> anyhow::Result<()> {
    let client = SlskdClient::with_limiter(cfg.slskd_port, cfg.slskd_api_key.clone(), limiter.clone());

    let saved_candidates: Vec<RankedCandidate> = job
        .candidates_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<Vec<RankedCandidate>>(s).ok())
        .unwrap_or_default();

    let explicit_pick = job.explicit_pick;
    let mut candidates: Vec<RankedCandidate> = if let (Some(p), Some(rp)) =
        (job.chosen_peer.as_deref(), job.chosen_remote_path.as_deref())
    {
        let mut picked_first: Vec<RankedCandidate> = if let Some(found) = saved_candidates
            .iter()
            .find(|c| c.username == p && c.filename == rp)
            .cloned()
        {
            vec![found]
        } else {
            vec![RankedCandidate {
                username: p.to_string(),
                filename: rp.to_string(),
                directory: String::new(),
                size: 0,
                codec: rp.rsplit('.').next().unwrap_or("flac").to_ascii_lowercase(),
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
            }]
        };
        if !explicit_pick {
            // Keep remaining auto-downloadable candidates alive behind Next Peer so failover works
            for c in &saved_candidates {
                if !(c.username == p && c.filename == rp)
                    && is_auto_download_eligible(c, &job.target_artist)
                {
                    picked_first.push(c.clone());
                }
            }
        }
        picked_first
    } else {
        vec![]
    };

    if candidates.is_empty() {
        update_job_status(db, events, &job.id, "searching", 0.0, 0, None, None, None).await;
        let allow_lossy = cfg.allow_lossy_fallback && job.replace_local_track_id.is_none();
        let effective_cfg = AppConfig {
            allow_lossy_fallback: allow_lossy,
            ..cfg.clone()
        };
        let (_q, _ceil, found) =
            search_candidates_for_job(db, &effective_cfg, limiter, &job, None).await?;
        candidates = found;

        if cfg.manual_source_selection && !candidates.is_empty() {
            update_job_status(
                db,
                events,
                &job.id,
                "awaiting_selection",
                0.0,
                0,
                None,
                None,
                None,
            )
            .await;
            return Ok(());
        }
    }

    if candidates.is_empty() {
        update_job_status(
            db,
            events,
            &job.id,
            "failed",
            0.0,
            0,
            None,
            None,
            Some("No matching Soulseek peers found, try Pick Source with a shorter query"),
        )
        .await;
        return Ok(());
    }

    let exec_candidates = if explicit_pick {
        candidates
    } else {
        let strong = filter_auto_download_candidates(&candidates, &job.target_artist);
        if strong.is_empty() {
            update_job_status(
                db,
                events,
                &job.id,
                "awaiting_selection",
                0.0,
                0,
                None,
                None,
                Some("No verified artist match found, use Pick Source to inspect candidates"),
            )
            .await;
            return Ok(());
        }
        strong
    };

    let _ = execute_job_with_candidates(
        db,
        cfg,
        events,
        &client,
        &job,
        exec_candidates,
        explicit_pick,
        peers,
        hub,
    )
    .await?;
    Ok(())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::soulseek::client::{SlskdEnqueueError, SlskdFileEntry};

    pub(crate) fn mk_job(id: &str, track: &str, dur_sec: i64) -> DownloadJob {
        DownloadJob {
            id: id.to_string(),
            target_artist: "Childish Gambino".to_string(),
            target_album: "Awaken, My Love!".to_string(),
            target_track: track.to_string(),
            target_track_number: Some(1),
            target_disc_number: Some(1),
            target_duration_ms: Some(dur_sec * 1000),
            target_isrc: None,
            catalog_album_id: None,
            catalog_track_id: None,
            cover_url: None,
            replace_local_track_id: None,
            quality_ceiling_json: None,
            status: "queued".to_string(),
            progress: 0.0,
            speed_bps: 0,
            chosen_peer: None,
            chosen_remote_path: None,
            staging_path: None,
            forensics_json: None,
            candidates_json: None,
            attempts: 0,
            error_msg: None,
            imported_path: None,
            explicit_pick: false,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn auto_download_filter_blocks_pz_wrong_song_fallbacks() {
        let pz_intercontinental = DownloadJob {
            target_artist: "Pz'".to_string(),
            target_album: "Intercontinental".to_string(),
            ..mk_job("pz-intercontinental", "Intercontinental", 180)
        };
        let pz_first_date = DownloadJob {
            target_artist: "Pz'".to_string(),
            target_album: "First Date".to_string(),
            ..mk_job("pz-first-date", "First Date", 171)
        };

        let responses = vec![
            SlskdSearchResponse {
                username: "luxury_peer".to_string(),
                has_free_upload_slot: true,
                queue_length: 0,
                upload_speed: 6_000_000,
                files: vec![SlskdFileEntry {
                    filename: "music\\luxury elite\\Intercontinental (2014)\\12 - after dark.flac"
                        .to_string(),
                    size: 20_000_000,
                    bit_rate: None,
                    bit_depth: Some(16),
                    sample_rate: Some(44100),
                    length: Some(180),
                    extension: Some("flac".to_string()),
                    is_locked: false,
                }],
                locked_files: vec![],
            },
            SlskdSearchResponse {
                username: "blink_peer".to_string(),
                has_free_upload_slot: true,
                queue_length: 0,
                upload_speed: 12_000_000,
                files: vec![SlskdFileEntry {
                    filename: "Music\\blink-182\\Take Off Your Pants and Jacket\\1-03 - First Date.mp3"
                        .to_string(),
                    size: 7_500_000,
                    bit_rate: Some(320),
                    bit_depth: None,
                    sample_rate: Some(44100),
                    length: Some(171),
                    extension: Some("mp3".to_string()),
                    is_locked: false,
                }],
                locked_files: vec![],
            },
        ];

        for job in [&pz_intercontinental, &pz_first_date] {
            let ranked = rank_search_responses(
                &responses,
                Some(&job.target_artist),
                Some(&job.target_track),
                Some(&job.target_album),
                job.target_duration_ms,
                true,
                true,
                &HashMap::new(),
            );
            assert!(
                !ranked.candidates.is_empty(),
                "candidates should still be retained for manual Pick Source"
            );
            let auto_eligible = filter_auto_download_candidates(&ranked.candidates, &job.target_artist);
            assert!(
                auto_eligible.is_empty(),
                "wrong-artist/wrong-song candidate must NEVER be auto-downloaded for {}",
                job.target_track
            );
        }

        let (packs, _) = select_best_album_pack_peers(
            &[pz_intercontinental, pz_first_date],
            &responses,
            true,
            true,
            &HashMap::new(),
        );
        assert!(packs.is_empty());
    }

    #[tokio::test]
    async fn claim_next_queued_batch_is_atomic_and_prevents_double_claim() {
        let db = Database::open_in_memory().unwrap();
        let mut a1 = mk_job("a1", "Track 1", 180);
        let mut a2 = mk_job("a2", "Track 2", 200);
        let mut b1 = mk_job("b1", "Other", 210);
        a1.target_track_number = Some(1);
        a2.target_track_number = Some(2);
        b1.target_artist = "Other Artist".to_string();
        b1.target_album = "Other Album".to_string();

        db.with_conn(|conn| {
            for (idx, j) in [&a1, &a2, &b1].into_iter().enumerate() {
                conn.execute(
                    "INSERT INTO download_jobs (id, target_artist, target_album, target_track, target_track_number, status, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 'queued', ?6, ?6)",
                    params![j.id, j.target_artist, j.target_album, j.target_track, j.target_track_number, idx as i64 + 1],
                )?;
            }
            Ok(())
        })
        .unwrap();

        let first_claim = claim_next_queued_batch(&db).await;
        assert_eq!(first_claim.len(), 2);
        assert_eq!(first_claim[0].id, "a1");
        assert_eq!(first_claim[1].id, "a2");

        // Second claim immediately sees only the remaining distinct album/job
        let second_claim = claim_next_queued_batch(&db).await;
        assert_eq!(second_claim.len(), 1);
        assert_eq!(second_claim[0].id, "b1");

        // Third claim returns empty
        let third_claim = claim_next_queued_batch(&db).await;
        assert!(third_claim.is_empty());
    }

    #[tokio::test]
    async fn rate_limited_429_classification_and_two_rejections_before_cooldown() {
        use crate::soulseek::client::classify_enqueue_http_error;

        assert!(matches!(
            classify_enqueue_http_error(429, "Only one concurrent operation is permitted"),
            SlskdEnqueueError::RateLimited429(_)
        ));
        assert!(matches!(
            classify_enqueue_http_error(500, "Only one concurrent operation is permitted for peer"),
            SlskdEnqueueError::RateLimited429(_)
        ));
        assert!(matches!(
            classify_enqueue_http_error(404, "File not found"),
            SlskdEnqueueError::RemoteRejected(_)
        ));
        assert!(matches!(
            classify_enqueue_http_error(500, "Internal server error"),
            SlskdEnqueueError::DaemonError(_)
        ));

        // Verify >= 2 real remote rejections are required before writing cooldown_until
        let db = Database::open_in_memory().unwrap();
        record_peer_outcome(&db, "flaky_peer", 0, false, false, true).await;
        let reps1 = load_reputations(&db).await;
        let r1 = reps1.get("flaky_peer").unwrap();
        assert_eq!(r1.reject_count, 1);
        assert_eq!(
            r1.cooldown_until, 0,
            "single rejection must NOT write a cooldown"
        );

        record_peer_outcome(&db, "flaky_peer", 0, false, false, true).await;
        let reps2 = load_reputations(&db).await;
        let r2 = reps2.get("flaky_peer").unwrap();
        assert_eq!(r2.reject_count, 2);
        assert!(
            r2.cooldown_until > Utc::now().timestamp(),
            "2nd real remote rejection must activate cooldown"
        );

        // Confirmed fake immediately writes cooldown
        record_peer_outcome(&db, "fake_peer", 0, true, false, false).await;
        let reps3 = load_reputations(&db).await;
        let r3 = reps3.get("fake_peer").unwrap();
        assert_eq!(r3.fake_count, 1);
        assert!(r3.cooldown_until > Utc::now().timestamp());
    }

    #[tokio::test]
    async fn rollback_moves_rejected_candidate_to_trash_preserves_lrc_records_hash_and_shadow_bans_at_3_strikes() {
        let tmp = tempfile::tempdir().unwrap();
        let lib_root = tmp.path().join("lib");
        let album_dir = lib_root.join("Artist").join("Album");
        let staging_dir = tmp.path().join("appdata").join("staging");
        let app_trash_dir = tmp.path().join("appdata").join("trash");
        std::fs::create_dir_all(&album_dir).unwrap();
        std::fs::create_dir_all(&staging_dir).unwrap();

        let cand_a = album_dir.join("01 - Song.mp3");
        let lrc_a = album_dir.join("01 - Song.lrc");
        std::fs::write(&cand_a, b"clean-320k-mp3").unwrap();
        std::fs::write(&lrc_a, b"[00:05.00] Keep me safe").unwrap();

        let db = Database::open_in_memory().unwrap();
        let (tx, mut rx) = broadcast::channel(16);
        let job = mk_job("swap-job-1", "Song", 180);

        for strike in 1..=3 {
            let fake_b = staging_dir.join(format!("fake_{}.flac", strike));
            std::fs::write(&fake_b, format!("fake-mp3-in-flac-{}", strike)).unwrap();
            let trashed = rollback_rejected_candidate_in(
                &db,
                &lib_root,
                &[lib_root.clone(), staging_dir.clone()],
                &app_trash_dir,
                &tx,
                &job,
                "bad_uploader",
                &format!("Music\\fake_{}.flac", strike),
                &fake_b,
                "FAKE_TRANSCODE: 16kHz cutoff",
                true,
            )
            .await
            .unwrap()
            .expect("candidate B must be moved to AppData trash");

            assert!(!fake_b.exists(), "staging candidate must be moved away");
            assert!(trashed.exists(), "rolled-back file must live in AppData trash");
            let canon_trash = std::fs::canonicalize(&app_trash_dir).unwrap();
            let canon_trashed = std::fs::canonicalize(&trashed).unwrap();
            assert!(
                canon_trashed.starts_with(&canon_trash),
                "expected {:?} inside {:?}",
                canon_trashed,
                canon_trash
            );
            assert!(
                !lib_root.join(".trash").exists(),
                "Music library must never accumulate a .trash folder"
            );

            let ev = rx.recv().await.unwrap();
            assert_eq!(ev["type"], "swap_rolled_back");
            assert_eq!(ev["data"]["shadow_banned"], strike >= 3);
        }

        // Candidate A and .lrc untouched
        assert_eq!(std::fs::read(&cand_a).unwrap(), b"clean-320k-mp3");
        assert_eq!(std::fs::read(&lrc_a).unwrap(), b"[00:05.00] Keep me safe");

        // All 3 fake hashes persisted in rejected_file_hashes
        let hash_count: i64 = db
            .run(|conn| {
                Ok(conn.query_row("SELECT COUNT(*) FROM rejected_file_hashes", [], |r| r.get(0))?)
            })
            .await
            .unwrap();
        assert_eq!(hash_count, 3);

        // Peer auto shadow-banned after 3 fake_strikes
        let reps = load_reputations(&db).await;
        let rep = reps.get("bad_uploader").expect("peer rep row");
        assert_eq!(rep.fake_strikes, 3);
        assert!(rep.shadow_banned);

        // Verify shadow-banned peer is excluded from auto-download
        let blocked_cand = RankedCandidate {
            username: "bad_uploader".to_string(),
            filename: "Music\\other.flac".to_string(),
            directory: "Music".to_string(),
            size: 1000,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            bitrate_kbps: None,
            duration_sec: Some(180),
            has_free_slot: true,
            queue_length: 0,
            upload_speed_bps: 10_000_000,
            score: 1000.0,
            is_outlier_suspect: false,
            is_lossy: false,
            title_similarity: 1.0,
            duration_diff_sec: Some(0),
            is_fallback_match: false,
            quality_tier: 0,
            peer_fake_count: 3,
            artist_match: true,
            peer_reject_count: 0,
            peer_on_cooldown: false,
            peer_unreliable: false,
            peer_shadow_banned: true,
            is_rejected_hash: false,
        };
        assert!(!is_auto_download_eligible(&blocked_cand, "Artist"));
    }

    #[tokio::test]
    async fn swarm_lossy_consensus_sets_lossy_best_and_respects_manual_confirmed_best() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        let track_id = db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Artist', 'Artist', ?1)",
                    params![now],
                )?;
                let ar_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_albums (artist_id, folder_path, title, updated_at) VALUES (?1, 'C:\\lib\\Artist\\Alb', 'Alb', ?2)",
                    params![ar_id, now],
                )?;
                let al_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, quality_tier, updated_at)
                     VALUES (?1, ?2, 'C:\\lib\\Artist\\Alb\\01.mp3', '01.mp3', ?3, 1000, 'mp3', 'Song', 'lossy_upgradeable', ?3)",
                    params![al_id, ar_id, now],
                )?;
                Ok(conn.last_insert_rowid())
            })
            .await
            .unwrap();

        let lossy_cands: Vec<RankedCandidate> = (0..15)
            .map(|i| RankedCandidate {
                username: format!("peer_{}", i),
                filename: format!("Music\\Artist\\01 - Song.mp3"),
                directory: "Music\\Artist".to_string(),
                size: 5_000_000,
                codec: "mp3".to_string(),
                bit_depth: None,
                sample_rate: Some(44100),
                bitrate_kbps: Some(320),
                duration_sec: Some(180),
                has_free_slot: true,
                queue_length: 0,
                upload_speed_bps: 1_000_000,
                score: 500.0,
                is_outlier_suspect: false,
                is_lossy: true,
                title_similarity: 1.0,
                duration_diff_sec: Some(0),
                is_fallback_match: false,
                quality_tier: 2,
                peer_fake_count: 0,
                artist_match: true,
                peer_reject_count: 0,
                peer_on_cooldown: false,
                peer_unreliable: false,
                peer_shadow_banned: false,
                is_rejected_hash: false,
            })
            .collect();

        assert!(maybe_record_swarm_lossy_ceiling(&db, track_id, &lossy_cands).await);

        let (ceiling, source): (Option<String>, Option<String>) = db
            .run(move |conn| {
                Ok(conn.query_row(
                    "SELECT master_ceiling, master_ceiling_source FROM local_tracks WHERE id = ?1",
                    params![track_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?)
            })
            .await
            .unwrap();
        assert_eq!(ceiling.as_deref(), Some("lossy_best"));
        assert_eq!(source.as_deref(), Some("swarm_consensus"));

        // Manual lock must not be overwritten by swarm consensus
        db.run(move |conn| {
            conn.execute(
                "UPDATE local_tracks SET master_ceiling = 'confirmed_best', master_ceiling_source = 'manual' WHERE id = ?1",
                params![track_id],
            )?;
            Ok(())
        })
        .await
        .unwrap();
        assert!(!maybe_record_swarm_lossy_ceiling(&db, track_id, &lossy_cands).await);
    }
}
