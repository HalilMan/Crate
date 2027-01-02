use crate::config::{
    crate_staging_dir, legacy_incoming_dir, slskd_staging_complete_dir, AppConfig,
};
use crate::db::{Database, DownloadJob};
use crate::forensics::identity::{read_embedded_identity, verify_embedded_identity, IdentityVerdict};
use crate::forensics::{audit_audio_file, compute_full_file_md5, ForensicsReport, VerdictKind};
use crate::importer::lyrics::fetch_and_save_lyrics_if_missing;
use crate::importer::tagger::{
    resolve_catalog_album_import_hints, tag_and_import_file, ImportMetadata,
};
use crate::library::scanner::{scan_library, upsert_single_local_file};
use crate::missing::diff::remove_imported_track_from_missing_cache;
use crate::soulseek::client::{
    SlskdClient, SlskdEnqueueError, SlskdTransferFile, SlskdUserTransfers,
};
use crate::soulseek::concurrency::{
    filter_by_min_peer_speed, prefer_non_busy_peers, PeerCoordinator, TransferSnapshotHub,
};
use crate::soulseek::orchestrator::{
    filter_auto_download_candidates, is_file_hash_rejected, load_rejected_peer_paths,
    load_reputations, record_peer_outcome, rollback_rejected_candidate, update_job_status,
    SHADOW_BAN_STRIKE_THRESHOLD,
};
use crate::soulseek::ranker::RankedCandidate;
use crate::soulseek::swap_matrix::{
    apply_smart_19_8_policy, build_baseline_report_from_db_row, evaluate_swap_matrix,
    is_19_8khz_suspect_flac, should_defer_19_8_suspect_for_consensus, SwapDecision,
};
use crate::soulseek::timeouts::{
    classify_transfer_state, evaluate_transfer_timeouts, TransferFailureScope, TransferPollOutcome,
    TransferTimeoutReason,
};
use chrono::Utc;
use rusqlite::params;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::broadcast;

pub(super) struct DownloadedStagingFile {
    pub(super) cand: RankedCandidate,
    pub(super) local_path: PathBuf,
}

pub(super) enum TransferPhaseOutcome {
    Downloaded(DownloadedStagingFile),
    Failed {
        scope: TransferFailureScope,
        reason: String,
    },
    AbortedByUser,
    RateLimitedExhausted(String),
}

pub(super) enum PostProcessOutcome {
    Completed,
    NeedsReview,
    RetryCandidate {
        scope: TransferFailureScope,
        reason: String,
    },
}

fn find_matching_transfer(
    list: &[SlskdUserTransfers],
    username: &str,
    filename: &str,
    active_transfer_id: Option<&str>,
    pre_existing_ids: &HashSet<String>,
) -> Option<SlskdTransferFile> {
    if let Some(target_id) = active_transfer_id {
        for u in list {
            if u.username == username {
                for d in &u.directories {
                    for f in &d.files {
                        if f.id == target_id {
                            return Some(f.clone());
                        }
                    }
                }
            }
        }
        return None;
    }

    let mut fallback_terminal: Option<SlskdTransferFile> = None;
    for u in list {
        if u.username == username {
            for d in &u.directories {
                for f in &d.files {
                    if f.filename == filename && !pre_existing_ids.contains(&f.id) {
                        if classify_transfer_state(&f.state) == TransferPollOutcome::InProgress {
                            return Some(f.clone());
                        }
                        fallback_terminal = Some(f.clone());
                    }
                }
            }
        }
    }
    fallback_terminal
}

/// Runs a single candidate's `slskd` download transfer while holding the per-peer serialized lane.
/// Releases the peer lane immediately on return (before DSP forensics/tagging/lyrics/DB import).
#[allow(clippy::too_many_arguments)]
pub(super) async fn run_single_candidate_transfer(
    db: &Database,
    cfg: &AppConfig,
    events: &broadcast::Sender<serde_json::Value>,
    client: &SlskdClient,
    job: &DownloadJob,
    cand: &RankedCandidate,
    explicit_pick: bool,
    has_more_candidates: bool,
    has_later_free_slot: bool,
    peers: &PeerCoordinator,
    hub: Option<&TransferSnapshotHub>,
) -> TransferPhaseOutcome {
    let _lane_guard = peers.acquire_lane(&cand.username).await;

    update_job_status(
        db,
        events,
        &job.id,
        "downloading",
        0.0,
        0,
        Some(&cand.username),
        Some(&cand.filename),
        None,
    )
    .await;

    // Clear any pre-existing terminal transfer for (username, filename) so we don't match
    // retained slskd history from earlier attempts.
    let pre_existing_ids = client
        .clear_terminal_transfers_for_file(&cand.username, &cand.filename)
        .await;

    let transfer_started_sys = SystemTime::now()
        .checked_sub(Duration::from_secs(2))
        .unwrap_or(SystemTime::UNIX_EPOCH);

    // Enqueue with bounded backoff on local slskd HTTP 429 (ZERO peer_reputation poisoning)
    let backoff_ms = [500u64, 1000, 2000, 3000, 4000];
    let mut active_transfer_id: Option<String> = None;
    let mut enqueue_ok = false;

    for attempt in 0..=backoff_ms.len() {
        match client
            .enqueue_download(&cand.username, &cand.filename, cand.size)
            .await
        {
            Ok(opt_id) => {
                active_transfer_id = opt_id;
                enqueue_ok = true;
                break;
            }
            Err(SlskdEnqueueError::RateLimited429(msg)) => {
                if attempt < backoff_ms.len() {
                    tracing::debug!(
                        "slskd 429 enqueueing {} from {} (attempt {}), backing off {}ms",
                        cand.filename,
                        cand.username,
                        attempt + 1,
                        backoff_ms[attempt]
                    );
                    tokio::time::sleep(Duration::from_millis(backoff_ms[attempt])).await;
                    continue;
                }
                tracing::warn!(
                    "slskd 429 persisted after retries for {} from {} — not poisoning peer reputation",
                    cand.filename,
                    cand.username
                );
                return TransferPhaseOutcome::RateLimitedExhausted(msg);
            }
            Err(SlskdEnqueueError::DaemonError(msg)) => {
                if attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(1000)).await;
                    continue;
                }
                tracing::warn!(
                    "slskd daemon error enqueueing {} from {}: {} — not poisoning peer reputation",
                    cand.filename,
                    cand.username,
                    msg
                );
                return TransferPhaseOutcome::RateLimitedExhausted(msg);
            }
            Err(SlskdEnqueueError::RemoteRejected(msg)) => {
                let reason = format!("Peer {} rejected: {}", cand.username, msg);
                record_peer_outcome(db, &cand.username, 0, false, false, true).await;
                if has_more_candidates && !explicit_pick {
                    update_job_status(
                        db,
                        events,
                        &job.id,
                        "searching",
                        0.0,
                        0,
                        Some(&cand.username),
                        Some(&cand.filename),
                        Some(&reason),
                    )
                    .await;
                }
                return TransferPhaseOutcome::Failed {
                    scope: TransferFailureScope::PeerWide,
                    reason,
                };
            }
        }
    }

    if !enqueue_ok {
        return TransferPhaseOutcome::RateLimitedExhausted("slskd busy".to_string());
    }

    let started = Instant::now();
    let mut active_since: Option<Instant> = None;
    let mut last_progress_time = Instant::now();
    let mut low_speed_since: Option<Instant> = None;
    let mut last_bytes = 0i64;
    let mut last_db_progress = -1.0_f64;
    let mut last_db_speed = -1_i64;
    let mut last_db_write = Instant::now() - Duration::from_secs(10);
    let completed_tf_size: i64;

    let mut hub_sub = hub.map(|h| h.register_active());

    loop {
        let list_arc: Arc<Vec<SlskdUserTransfers>> = if let Some((_, ref mut snap_rx)) = hub_sub {
            let _ = tokio::time::timeout(Duration::from_millis(2000), snap_rx.changed()).await;
            snap_rx.borrow_and_update().clone()
        } else {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            Arc::new(client.get_downloads().await.unwrap_or_default())
        };

        // Abort immediately if user clicked Pick Source, Next Peer, or Cancel
        let job_id_chk = job.id.clone();
        let current_db_state: Option<(String, Option<String>, Option<String>)> = db
            .run_read(move |conn| {
                let row = conn.query_row(
                    "SELECT status, chosen_peer, chosen_remote_path FROM download_jobs WHERE id = ?1",
                    params![job_id_chk],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                );
                Ok(row.ok())
            })
            .await
            .unwrap_or(None);

        let still_mine = match current_db_state {
            Some((st, cp, crp)) => {
                st == "downloading"
                    && cp.as_deref() == Some(cand.username.as_str())
                    && crp.as_deref() == Some(cand.filename.as_str())
            }
            None => false,
        };

        let matched_file = find_matching_transfer(
            &list_arc,
            &cand.username,
            &cand.filename,
            active_transfer_id.as_deref(),
            &pre_existing_ids,
        );

        if !still_mine {
            if let Some(tf) = matched_file {
                client.cancel_download(&cand.username, &tf.id).await;
            } else if let Some(ref tid) = active_transfer_id {
                client.cancel_download(&cand.username, tid).await;
            }
            return TransferPhaseOutcome::AbortedByUser;
        }

        let Some(tf) = matched_file else {
            if started.elapsed() > Duration::from_secs(30) {
                let reason = format!("Peer {} transfer disappeared / timed out", cand.username);
                record_peer_outcome(db, &cand.username, 0, false, false, true).await;
                if has_more_candidates && !explicit_pick {
                    update_job_status(
                        db,
                        events,
                        &job.id,
                        "searching",
                        0.0,
                        0,
                        Some(&cand.username),
                        Some(&cand.filename),
                        Some(&reason),
                    )
                    .await;
                }
                return TransferPhaseOutcome::Failed {
                    scope: TransferFailureScope::PeerWide,
                    reason,
                };
            }
            continue;
        };

        if active_transfer_id.is_none() {
            active_transfer_id = Some(tf.id.clone());
        }
        let transfer_id = tf.id.clone();

        let st_lower = tf.state.to_ascii_lowercase();
        let speed = tf.average_speed as i64;

        // Write SQLite progress only on meaningful deltas
        let meaningful_delta = (tf.percent_complete - last_db_progress).abs() >= 1.0
            || (speed - last_db_speed).abs() >= 50_000
            || last_db_write.elapsed() >= Duration::from_secs(5);
        if meaningful_delta {
            last_db_progress = tf.percent_complete;
            last_db_speed = speed;
            last_db_write = Instant::now();
            update_job_status(
                db,
                events,
                &job.id,
                "downloading",
                tf.percent_complete,
                speed,
                Some(&cand.username),
                Some(&cand.filename),
                None,
            )
            .await;
        }

        match classify_transfer_state(&tf.state) {
            TransferPollOutcome::Succeeded => {
                completed_tf_size = tf.size;
                break;
            }
            TransferPollOutcome::Failed => {
                let reason = format!("Peer {} failed ({})", cand.username, tf.state);
                record_peer_outcome(db, &cand.username, 0, false, false, true).await;
                if has_more_candidates && !explicit_pick {
                    update_job_status(
                        db,
                        events,
                        &job.id,
                        "searching",
                        0.0,
                        0,
                        Some(&cand.username),
                        Some(&cand.filename),
                        Some(&reason),
                    )
                    .await;
                }
                return TransferPhaseOutcome::Failed {
                    scope: TransferFailureScope::PeerWide,
                    reason,
                };
            }
            TransferPollOutcome::InProgress => {}
        }

        if tf.bytes_transferred > last_bytes {
            last_bytes = tf.bytes_transferred;
            last_progress_time = Instant::now();
        }

        let is_queued = st_lower.contains("queued");
        if is_queued {
            active_since = None;
            low_speed_since = None;
        } else {
            active_since.get_or_insert_with(Instant::now);
            if tf.bytes_transferred > 0 {
                if speed < 20_480 {
                    low_speed_since.get_or_insert_with(Instant::now);
                } else {
                    low_speed_since = None;
                }
            } else {
                low_speed_since = None;
            }
        }

        if let Some(timeout_reason) = evaluate_transfer_timeouts(
            is_queued,
            tf.bytes_transferred,
            started.elapsed(),
            active_since.map(|t| t.elapsed()),
            low_speed_since.map(|t| t.elapsed()),
            last_progress_time.elapsed(),
            has_later_free_slot,
            explicit_pick,
        ) {
            let reason = match timeout_reason {
                TransferTimeoutReason::AbsoluteCap => {
                    format!("Peer {} exceeded 15-minute transfer cap, switching peer", cand.username)
                }
                TransferTimeoutReason::QueuedTooLong => {
                    format!("Peer {} queued too long, switching peer", cand.username)
                }
                TransferTimeoutReason::HandshakeStuck => {
                    format!("Peer {} stuck at 0 bytes (no data), switching peer", cand.username)
                }
                TransferTimeoutReason::TooSlow => {
                    format!("Peer {} too slow (<20 KB/s), switching peer", cand.username)
                }
                TransferTimeoutReason::Stalled => {
                    format!("Peer {} stalled, switching peer", cand.username)
                }
            };
            client.cancel_download(&cand.username, &transfer_id).await;
            record_peer_outcome(db, &cand.username, speed, false, true, false).await;
            if has_more_candidates && !explicit_pick {
                update_job_status(
                    db,
                    events,
                    &job.id,
                    "searching",
                    0.0,
                    0,
                    Some(&cand.username),
                    Some(&cand.filename),
                    Some(&reason),
                )
                .await;
            }
            return TransferPhaseOutcome::Failed {
                scope: TransferFailureScope::PeerWide,
                reason,
            };
        }
    }

    // Transfer succeeded: locate staging file using tf.size + mtime >= started
    let expected_size = if completed_tf_size > 0 {
        completed_tf_size
    } else {
        cand.size
    };
    let staging_root = slskd_staging_complete_dir();
    let legacy_root = legacy_incoming_dir(Path::new(&cfg.library_path)).join("slskd");
    let cand_filename = cand.filename.clone();
    let local_dl_path = tokio::task::spawn_blocking(move || {
        locate_downloaded_file(
            &staging_root,
            &cand_filename,
            expected_size,
            Some(transfer_started_sys),
        )
        .or_else(|| {
            locate_downloaded_file(
                &legacy_root,
                &cand_filename,
                expected_size,
                Some(transfer_started_sys),
            )
        })
    })
    .await
    .ok()
    .flatten();

    match local_dl_path {
        Some(local_path) => TransferPhaseOutcome::Downloaded(DownloadedStagingFile {
            cand: cand.clone(),
            local_path,
        }),
        None => {
            let reason = format!("Downloaded file from {} missing on disk", cand.username);
            record_peer_outcome(db, &cand.username, 0, false, true, false).await;
            TransferPhaseOutcome::Failed {
                scope: TransferFailureScope::SingleTrack,
                reason,
            }
        }
    }
}

/// Runs DSP forensics, embedded identity check, tagging, lyrics, and library DB import
/// AFTER the peer transfer lane has already been released.
#[allow(clippy::too_many_arguments)]
pub(super) async fn postprocess_downloaded_file(
    db: &Database,
    cfg: &AppConfig,
    events: &broadcast::Sender<serde_json::Value>,
    job: &DownloadJob,
    dl: &DownloadedStagingFile,
    explicit_pick: bool,
    has_more_candidates: bool,
    cutoff_19_8_peers: &mut HashSet<String>,
    deferred_19_8_suspect: &mut Option<(RankedCandidate, PathBuf, ForensicsReport, Option<String>)>,
) -> anyhow::Result<PostProcessOutcome> {
    let cand = &dl.cand;
    let local_dl_path = &dl.local_path;

    update_job_status(
        db,
        events,
        &job.id,
        "verifying",
        100.0,
        0,
        Some(&cand.username),
        Some(&cand.filename),
        None,
    )
    .await;

    let path_for_dsp = local_dl_path.clone();
    let report_res = tokio::time::timeout(
        Duration::from_secs(20),
        tokio::task::spawn_blocking(move || audit_audio_file(&path_for_dsp)),
    )
    .await;
    let mut report = match report_res {
        Ok(Ok(Ok(rep))) => rep,
        Err(_elapsed) => {
            let reason = format!(
                "DSP verification timed out after 20s for {} ({}) — switching peer",
                cand.username, cand.codec
            );
            tracing::warn!("{}", reason);
            let _ = tokio::fs::remove_file(local_dl_path).await;
            record_peer_outcome(db, &cand.username, 0, false, true, false).await;
            if has_more_candidates && !explicit_pick {
                update_job_status(
                    db,
                    events,
                    &job.id,
                    "searching",
                    0.0,
                    0,
                    Some(&cand.username),
                    Some(&cand.filename),
                    Some(&reason),
                )
                .await;
            }
            return Ok(PostProcessOutcome::RetryCandidate {
                scope: TransferFailureScope::SingleTrack,
                reason,
            });
        }
        Ok(Ok(Err(e))) => {
            let reason = format!("Unsupported/corrupt audio decode ({}): {}", cand.codec, e);
            tracing::warn!(
                "DSP audit failed for {} ({}): {}",
                cand.username,
                cand.filename,
                reason
            );
            let _ = tokio::fs::remove_file(local_dl_path).await;
            if has_more_candidates && !explicit_pick {
                update_job_status(
                    db,
                    events,
                    &job.id,
                    "searching",
                    0.0,
                    0,
                    Some(&cand.username),
                    Some(&cand.filename),
                    Some(&reason),
                )
                .await;
            }
            return Ok(PostProcessOutcome::RetryCandidate {
                scope: TransferFailureScope::SingleTrack,
                reason,
            });
        }
        Ok(Err(e)) => {
            let reason = format!("DSP worker error: {}", e);
            let _ = tokio::fs::remove_file(local_dl_path).await;
            return Ok(PostProcessOutcome::RetryCandidate {
                scope: TransferFailureScope::SingleTrack,
                reason,
            });
        }
    };

    let lib_root = PathBuf::from(&cfg.library_path);
    let allowed_trash_roots = vec![
        lib_root.clone(),
        crate_staging_dir(),
        slskd_staging_complete_dir(),
        legacy_incoming_dir(&lib_root),
    ];

    // Check persistent content-hash blacklist BEFORE spending time on swap/import
    if let Ok(Ok(cand_hash)) = {
        let p = local_dl_path.clone();
        tokio::task::spawn_blocking(move || compute_full_file_md5(&p)).await
    } {
        if is_file_hash_rejected(db, &cand_hash).await {
            let reason = format!(
                "Previously rejected fake candidate (hash {}) — rolled back to .trash/",
                &cand_hash[..8.min(cand_hash.len())]
            );
            let _ = rollback_rejected_candidate(
                db,
                &lib_root,
                &allowed_trash_roots,
                events,
                job,
                &cand.username,
                &cand.filename,
                local_dl_path,
                &reason,
                false,
            )
            .await;
            return Ok(PostProcessOutcome::RetryCandidate {
                scope: TransferFailureScope::SingleTrack,
                reason,
            });
        }
    }

    // Enforce lossless replacement for lossy-upgrade hunt jobs
    if job.replace_local_track_id.is_some()
        && !matches!(
            report.codec.to_ascii_lowercase().as_str(),
            "flac" | "wav" | "alac" | "aiff"
        )
    {
        let reason = format!(
            "Lossy upgrade requires lossless audio (got {}) — rolled back to .trash/ & switching peer",
            report.codec.to_uppercase()
        );
        let _ = rollback_rejected_candidate(
            db,
            &lib_root,
            &allowed_trash_roots,
            events,
            job,
            &cand.username,
            &cand.filename,
            local_dl_path,
            &reason,
            true,
        )
        .await;
        return Ok(PostProcessOutcome::RetryCandidate {
            scope: TransferFailureScope::PeerWide,
            reason,
        });
    }

    if is_19_8khz_suspect_flac(&report) {
        cutoff_19_8_peers.insert(cand.username.clone());
        if !explicit_pick {
            apply_smart_19_8_policy(&mut report, &cfg.forensics_mode, cutoff_19_8_peers.len());
        }
    }

    let report_json = serde_json::to_string(&report).ok();

    db.run({
        let id = job.id.clone();
        let rj = report_json.clone();
        let sp = local_dl_path.to_string_lossy().to_string();
        move |conn| {
            conn.execute(
                "UPDATE download_jobs SET forensics_json = ?2, staging_path = ?3 WHERE id = ?1",
                params![id, rj, sp],
            )?;
            Ok(())
        }
    })
    .await?;

    match report.verdict {
        VerdictKind::Fail => {
            let reason = report
                .reason
                .clone()
                .unwrap_or_else(|| "DSP forensics failed (fake lossless)".to_string());
            let _ = rollback_rejected_candidate(
                db,
                &lib_root,
                &allowed_trash_roots,
                events,
                job,
                &cand.username,
                &cand.filename,
                local_dl_path,
                &reason,
                true,
            )
            .await;
            update_job_status(
                db,
                events,
                &job.id,
                "searching",
                0.0,
                0,
                Some(&cand.username),
                Some(&cand.filename),
                Some(&reason),
            )
            .await;
            return Ok(PostProcessOutcome::RetryCandidate {
                scope: TransferFailureScope::PeerWide,
                reason,
            });
        }
        VerdictKind::Suspect => {
            if should_defer_19_8_suspect_for_consensus(
                &report,
                &cfg.forensics_mode,
                explicit_pick,
                has_more_candidates,
                cutoff_19_8_peers.len(),
            ) {
                if deferred_19_8_suspect.is_none() {
                    *deferred_19_8_suspect = Some((
                        cand.clone(),
                        local_dl_path.clone(),
                        report.clone(),
                        report_json.clone(),
                    ));
                }
                update_job_status(
                    db,
                    events,
                    &job.id,
                    "searching",
                    0.0,
                    0,
                    Some(&cand.username),
                    Some(&cand.filename),
                    Some("19.8 kHz cutoff (no MD5), verifying against a 2nd peer"),
                )
                .await;
                return Ok(PostProcessOutcome::RetryCandidate {
                    scope: TransferFailureScope::SingleTrack,
                    reason: "19.8 kHz cutoff, checking 2nd peer".to_string(),
                });
            }
            if let Some((_, prev_path, _, _)) = deferred_19_8_suspect.take() {
                if prev_path != *local_dl_path {
                    let _ = tokio::fs::remove_file(prev_path).await;
                }
            }
            update_job_status(
                db,
                events,
                &job.id,
                "needs_review",
                100.0,
                0,
                Some(&cand.username),
                Some(&cand.filename),
                report.reason.as_deref(),
            )
            .await;
            return Ok(PostProcessOutcome::NeedsReview);
        }
        VerdictKind::Pass => {
            if let Some((_, prev_path, _, _)) = deferred_19_8_suspect.take() {
                if prev_path != *local_dl_path {
                    let _ = tokio::fs::remove_file(prev_path).await;
                }
            }
        }
    }

    // Post-download embedded tag identity gate (single-track scoped; does not poison peer pack)
    if !explicit_pick {
        let id_path = local_dl_path.clone();
        let embedded =
            tokio::task::spawn_blocking(move || read_embedded_identity(&id_path)).await?;
        if let IdentityVerdict::Mismatch(reason) = verify_embedded_identity(
            &embedded,
            &job.target_artist,
            &job.target_track,
            job.target_isrc.as_deref(),
        ) {
            tracing::warn!(
                "{} (peer={}, remote={})",
                reason,
                cand.username,
                cand.filename
            );
            let _ = tokio::fs::remove_file(local_dl_path).await;
            if has_more_candidates {
                update_job_status(
                    db,
                    events,
                    &job.id,
                    "searching",
                    0.0,
                    0,
                    Some(&cand.username),
                    Some(&cand.filename),
                    Some(&reason),
                )
                .await;
            }
            return Ok(PostProcessOutcome::RetryCandidate {
                scope: TransferFailureScope::SingleTrack,
                reason,
            });
        }
    }

    // Objective Swap Matrix: never overwrite Candidate A (or touch its .lrc/.elrc)
    // when newly downloaded Candidate B scores strictly worse.
    if let Some(existing_id) = job.replace_local_track_id {
        let existing_report_opt: Option<ForensicsReport> = db
            .run_read(move |conn| {
                let row = conn.query_row(
                    "SELECT codec, bit_depth, sample_rate, integrity_status, dr_score,
                            fake_24bit, upsampled, soft_high_end, quality_tier, audit_json
                     FROM local_tracks WHERE id = ?1",
                    params![existing_id],
                    |r| {
                        let codec: String = r.get(0)?;
                        let bit_depth: Option<i64> = r.get(1)?;
                        let sample_rate: Option<i64> = r.get(2)?;
                        let integrity_status: Option<String> = r.get(3)?;
                        let dr_score: Option<f64> = r.get(4)?;
                        let fake_24bit = r.get::<_, i64>(5).unwrap_or(0) != 0;
                        let upsampled = r.get::<_, i64>(6).unwrap_or(0) != 0;
                        let soft_high_end = r.get::<_, i64>(7).unwrap_or(0) != 0;
                        let quality_tier: String = r.get(8)?;
                        let audit_json: Option<String> = r.get(9)?;
                        Ok(audit_json
                            .as_deref()
                            .and_then(|s| serde_json::from_str::<ForensicsReport>(s).ok())
                            .unwrap_or_else(|| {
                                build_baseline_report_from_db_row(
                                    &codec,
                                    bit_depth,
                                    sample_rate,
                                    integrity_status.as_deref(),
                                    dr_score,
                                    fake_24bit,
                                    upsampled,
                                    soft_high_end,
                                    &quality_tier,
                                )
                            }))
                    },
                );
                Ok(row.ok())
            })
            .await
            .ok()
            .flatten();

        if let Some(existing_a) = existing_report_opt {
            if let SwapDecision::Reject {
                reason,
                is_fake_strike,
            } = evaluate_swap_matrix(&existing_a, &report)
            {
                tracing::warn!(
                    "Swap Matrix rejected replacement for track {} ({}): {}",
                    existing_id,
                    cand.username,
                    reason
                );
                let _ = rollback_rejected_candidate(
                    db,
                    &lib_root,
                    &allowed_trash_roots,
                    events,
                    job,
                    &cand.username,
                    &cand.filename,
                    local_dl_path,
                    &reason,
                    is_fake_strike,
                )
                .await;
                update_job_status(
                    db,
                    events,
                    &job.id,
                    "searching",
                    0.0,
                    0,
                    Some(&cand.username),
                    Some(&cand.filename),
                    Some(&reason),
                )
                .await;
                return Ok(PostProcessOutcome::RetryCandidate {
                    scope: if is_fake_strike {
                        TransferFailureScope::PeerWide
                    } else {
                        TransferFailureScope::SingleTrack
                    },
                    reason,
                });
            }
        }
    }

    update_job_status(
        db,
        events,
        &job.id,
        "importing",
        100.0,
        0,
        Some(&cand.username),
        Some(&cand.filename),
        None,
    )
    .await;

    let album_hints = resolve_catalog_album_import_hints(db, job).await;
    let imported_dest = match tag_and_import_file(
        cfg,
        db,
        local_dl_path,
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
    .await
    {
        Ok(p) => p,
        Err(e) => {
            let reason = format!("Import failed: {}", e);
            return Ok(PostProcessOutcome::RetryCandidate {
                scope: TransferFailureScope::SingleTrack,
                reason,
            });
        }
    };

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
    let _ = db
        .run({
            let jid = job.id.clone();
            let ip = imported_path_str.clone();
            let sp = cand.username.clone();
            let srp = cand.filename.clone();
            let art = job.target_artist.clone();
            let alb = job.target_album.clone();
            let trk = job.target_track.clone();
            let now = Utc::now().timestamp();
            move |conn| {
                conn.execute(
                    "UPDATE download_jobs SET imported_path = ?2, updated_at = ?3 WHERE id = ?1",
                    params![jid, ip, now],
                )?;
                conn.execute(
                    "INSERT INTO import_history (job_id, imported_path, source_peer, source_remote_path, target_artist, target_album, target_track, imported_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![jid, ip, sp, srp, art, alb, trk, now],
                )?;
                Ok(())
            }
        })
        .await;

    record_peer_outcome(db, &cand.username, cand.upload_speed_bps, false, false, false).await;
    update_job_status(
        db,
        events,
        &job.id,
        "completed",
        100.0,
        0,
        Some(&cand.username),
        Some(&cand.filename),
        None,
    )
    .await;
    let dest_for_fp = imported_dest.clone();
    let fp_opt = tokio::task::spawn_blocking(move || {
        crate::forensics::compute_file_fingerprint(&dest_for_fp).ok()
    })
    .await
    .ok()
    .flatten();
    if upsert_single_local_file(
        db.clone(),
        cfg.clone(),
        imported_dest,
        job.replace_local_track_id,
        fp_opt.as_ref().map(|fp| (&report, fp)),
        events.clone(),
    )
    .await
    .ok()
    .flatten()
    .is_none()
    {
        let _ = scan_library(db.clone(), cfg.clone(), events.clone()).await;
    }
    remove_imported_track_from_missing_cache(
        db,
        job.catalog_track_id.as_deref(),
        job.catalog_album_id.as_deref(),
        &job.target_artist,
        &job.target_album,
        &job.target_track,
    )
    .await;
    let _ = events.send(serde_json::json!({ "type": "import_complete", "data": { "id": job.id } }));
    let _ = events.send(crate::server::routes::bridge::build_track_imported_event(
        &job.id,
        &imported_path_str,
        &job.target_artist,
        &job.target_track,
        &job.target_album,
        Some(&report),
        job.replace_local_track_id,
    ));
    Ok(PostProcessOutcome::Completed)
}

/// Executes candidate failover + transfer + DSP forensics + import.
/// Returns `Ok(Some(first_failed_peer))` if candidate[0] failed with a peer-wide failure.
#[allow(clippy::too_many_arguments)]
pub(super) async fn execute_job_with_candidates(
    db: &Database,
    cfg: &AppConfig,
    events: &broadcast::Sender<serde_json::Value>,
    client: &SlskdClient,
    job: &DownloadJob,
    candidates: Vec<RankedCandidate>,
    explicit_pick: bool,
    peers: &PeerCoordinator,
    hub: Option<&TransferSnapshotHub>,
) -> anyhow::Result<Option<String>> {
    execute_job_with_candidates_and_suspect(
        db,
        cfg,
        events,
        client,
        job,
        candidates,
        explicit_pick,
        peers,
        hub,
        HashSet::new(),
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn execute_job_with_candidates_and_suspect(
    db: &Database,
    cfg: &AppConfig,
    events: &broadcast::Sender<serde_json::Value>,
    client: &SlskdClient,
    job: &DownloadJob,
    mut candidates: Vec<RankedCandidate>,
    explicit_pick: bool,
    peers: &PeerCoordinator,
    hub: Option<&TransferSnapshotHub>,
    mut cutoff_19_8_peers: HashSet<String>,
    mut deferred_19_8_suspect: Option<(RankedCandidate, PathBuf, ForensicsReport, Option<String>)>,
) -> anyhow::Result<Option<String>> {
    // Re-evaluate `peer_on_cooldown`, `peer_shadow_banned`, and `is_rejected_hash` live
    if !explicit_pick {
        let live_reps = load_reputations(db).await;
        let rejected_paths = load_rejected_peer_paths(db).await;
        let now_ts = Utc::now().timestamp();
        for c in &mut candidates {
            if let Some(rep) = live_reps.get(&c.username) {
                c.peer_on_cooldown = rep.cooldown_until > now_ts;
                c.peer_fake_count = rep.fake_count.max(rep.fake_strikes);
                c.peer_reject_count = rep.reject_count;
                c.peer_shadow_banned =
                    rep.shadow_banned || rep.fake_strikes >= SHADOW_BAN_STRIKE_THRESHOLD;
            } else {
                c.peer_on_cooldown = false;
                c.peer_shadow_banned = false;
            }
            if rejected_paths.contains(&(c.username.clone(), c.filename.clone())) {
                c.is_rejected_hash = true;
            }
        }
        candidates = filter_auto_download_candidates(&candidates, &job.target_artist);
    }

    if !explicit_pick && job.replace_local_track_id.is_some() {
        // Lossy upgrade hunt strictly requires verified lossless replacements
        candidates.retain(|c| !c.is_lossy);
    }
    if !explicit_pick && cfg.min_peer_speed_kbps > 0 {
        filter_by_min_peer_speed(&mut candidates, cfg.min_peer_speed_kbps);
    }
    if candidates.is_empty() {
        update_job_status(
            db,
            events,
            &job.id,
            "awaiting_selection",
            0.0,
            0,
            None,
            None,
            Some(if job.replace_local_track_id.is_some() {
                "No lossless upgrade candidate found, use Pick Source"
            } else {
                "No verified artist match found, use Pick Source to inspect candidates"
            }),
        )
        .await;
        return Ok(None);
    }

    if !explicit_pick {
        let busy = peers.busy_peers();
        prefer_non_busy_peers(&mut candidates, &busy);
    }

    let max_tries = if explicit_pick { 1 } else { candidates.len().min(10) };
    let mut last_error: Option<String> = None;
    let mut first_cand_failed_peer: Option<String> = None;

    for idx in 0..max_tries {
        let cand = candidates[idx].clone();
        // Re-check live cooldown & shadow-ban before each candidate attempt (non-explicit)
        if !explicit_pick {
            let live_reps = load_reputations(db).await;
            let now_ts = Utc::now().timestamp();
            if live_reps
                .get(&cand.username)
                .map(|r| {
                    r.cooldown_until > now_ts
                        || r.shadow_banned
                        || r.fake_strikes >= SHADOW_BAN_STRIKE_THRESHOLD
                })
                .unwrap_or(false)
            {
                continue;
            }
        }

        let has_more_candidates = idx + 1 < max_tries;
        let has_later_free_slot = candidates[idx + 1..max_tries]
            .iter()
            .any(|c| c.has_free_slot && c.quality_tier <= 2);

        let transfer_outcome = run_single_candidate_transfer(
            db,
            cfg,
            events,
            client,
            job,
            &cand,
            explicit_pick,
            has_more_candidates,
            has_later_free_slot,
            peers,
            hub,
        )
        .await;

        let dl = match transfer_outcome {
            TransferPhaseOutcome::Downloaded(dl) => dl,
            TransferPhaseOutcome::AbortedByUser => return Ok(first_cand_failed_peer),
            TransferPhaseOutcome::RateLimitedExhausted(msg) => {
                // Local slskd 429 contention: never mark peer bad, never poison reputation,
                // and for explicit_pick apply capped exponential backoff + max attempts so
                // persistent 429/daemon errors never trigger an infinite hot loop.
                if explicit_pick {
                    let next_attempts = job.attempts.saturating_add(1);
                    let job_id_inc = job.id.clone();
                    let now_inc = Utc::now().timestamp();
                    let _ = db
                        .run(move |conn| {
                            conn.execute(
                                "UPDATE download_jobs SET attempts = ?2, updated_at = ?3 WHERE id = ?1",
                                params![job_id_inc, next_attempts, now_inc],
                            )?;
                            Ok(())
                        })
                        .await;

                    if next_attempts >= 5 {
                        update_job_status(
                            db,
                            events,
                            &job.id,
                            "failed",
                            0.0,
                            0,
                            Some(&cand.username),
                            Some(&cand.filename),
                            Some(&format!(
                                "Soulseek engine busy after {} attempts: {}",
                                next_attempts, msg
                            )),
                        )
                        .await;
                        return Ok(None);
                    }

                    let exp_factor = 1u64
                        .checked_shl(next_attempts.min(10) as u32)
                        .unwrap_or(u64::MAX);
                    let backoff_secs = 5u64.saturating_mul(exp_factor).min(60);
                    tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
                    update_job_status(
                        db,
                        events,
                        &job.id,
                        "queued",
                        0.0,
                        0,
                        Some(&cand.username),
                        Some(&cand.filename),
                        Some(&format!(
                            "Soulseek engine busy (429), retry {}/5 in {}s",
                            next_attempts, backoff_secs
                        )),
                    )
                    .await;
                    return Ok(None);
                }
                last_error = Some(format!("Soulseek engine busy: {}", msg));
                continue;
            }
            TransferPhaseOutcome::Failed { scope, reason } => {
                if idx == 0 && scope == TransferFailureScope::PeerWide {
                    first_cand_failed_peer = Some(cand.username.clone());
                }
                last_error = Some(reason);
                continue;
            }
        };

        // Peer lane is ALREADY released here — run DSP forensics, tagging, lyrics, DB import
        match postprocess_downloaded_file(
            db,
            cfg,
            events,
            job,
            &dl,
            explicit_pick,
            has_more_candidates,
            &mut cutoff_19_8_peers,
            &mut deferred_19_8_suspect,
        )
        .await?
        {
            PostProcessOutcome::Completed | PostProcessOutcome::NeedsReview => {
                return Ok(first_cand_failed_peer);
            }
            PostProcessOutcome::RetryCandidate { scope, reason } => {
                if idx == 0 && scope == TransferFailureScope::PeerWide {
                    first_cand_failed_peer = Some(cand.username.clone());
                }
                last_error = Some(reason);
                if explicit_pick {
                    break;
                }
                continue;
            }
        }
    }

    if let Some((s_cand, s_path, s_report, s_json)) = deferred_19_8_suspect {
        let _ = db
            .run({
                let id = job.id.clone();
                let rj = s_json;
                let sp = s_path.to_string_lossy().to_string();
                move |conn| {
                    conn.execute(
                        "UPDATE download_jobs SET forensics_json = ?2, staging_path = ?3 WHERE id = ?1",
                        params![id, rj, sp],
                    )?;
                    Ok(())
                }
            })
            .await;
        update_job_status(
            db,
            events,
            &job.id,
            "needs_review",
            100.0,
            0,
            Some(&s_cand.username),
            Some(&s_cand.filename),
            s_report.reason.as_deref(),
        )
        .await;
        return Ok(first_cand_failed_peer);
    }

    update_job_status(
        db,
        events,
        &job.id,
        "failed",
        0.0,
        0,
        None,
        None,
        Some(
            last_error
                .as_deref()
                .unwrap_or("All candidate peers failed transfer or DSP forensics"),
        ),
    )
    .await;
    Ok(first_cand_failed_peer)
}

pub(super) fn locate_downloaded_file(
    dl_root: &Path,
    remote_path: &str,
    expected_size: i64,
    min_mtime: Option<SystemTime>,
) -> Option<PathBuf> {
    let mut parts = remote_path.rsplit(['\\', '/']);
    let fname = parts.next()?;
    let remote_parent = parts.next().filter(|s| !s.is_empty());

    let mut best: Option<(bool, bool, bool, Option<SystemTime>, PathBuf)> = None;
    for entry in walkdir::WalkDir::new(dl_root).into_iter().flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        if !entry.file_name().to_string_lossy().eq_ignore_ascii_case(fname) {
            continue;
        }
        let path = entry.into_path();
        let parent_match = remote_parent
            .and_then(|rp| {
                path.parent()
                    .and_then(|p| p.file_name())
                    .map(|n| n.to_string_lossy().eq_ignore_ascii_case(rp))
            })
            .unwrap_or(false);
        let meta = std::fs::metadata(&path).ok();
        let size_match = expected_size > 0
            && meta
                .as_ref()
                .map(|m| m.len() == expected_size as u64)
                .unwrap_or(false);
        let mtime = meta.and_then(|m| m.modified().ok());
        let fresh_mtime = match (min_mtime, mtime) {
            (Some(min_t), Some(mt)) => mt >= min_t,
            (None, _) => true,
            (Some(_), None) => false,
        };

        let is_better = match &best {
            None => true,
            Some((bf, bp, bs, bm, _)) => {
                (fresh_mtime, parent_match, size_match, mtime) > (*bf, *bp, *bs, *bm)
            }
        };
        if is_better {
            best = Some((fresh_mtime, parent_match, size_match, mtime, path));
        }
    }
    best.map(|(_, _, _, _, p)| p)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locate_downloaded_file_prefers_parent_dir_and_size() {
        let dir = std::env::temp_dir().join(format!("crate_loc_{}", uuid::Uuid::new_v4()));
        let wrong_dir = dir.join("Other Album");
        let right_dir = dir.join("Target Album");
        std::fs::create_dir_all(&wrong_dir).unwrap();
        std::fs::create_dir_all(&right_dir).unwrap();

        let wrong_file = wrong_dir.join("01 - Intro.flac");
        let right_file = right_dir.join("01 - Intro.flac");
        std::fs::write(&wrong_file, vec![0u8; 100]).unwrap();
        std::fs::write(&right_file, vec![0u8; 250]).unwrap();

        let found = locate_downloaded_file(
            &dir,
            "Music\\Artist\\Target Album\\01 - Intro.flac",
            250,
            None,
        )
        .unwrap();
        assert_eq!(found, right_file);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
