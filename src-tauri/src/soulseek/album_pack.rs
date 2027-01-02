use crate::config::AppConfig;
use crate::db::{Database, DownloadJob};
use crate::forensics::ForensicsReport;
use crate::soulseek::client::{SharedSearchLimiter, SlskdClient, SlskdSearchResponse};
use crate::soulseek::concurrency::{DynamicWorkerPool, PeerCoordinator, TransferSnapshotHub};
use crate::soulseek::orchestrator::{
    filter_auto_download_candidates, is_auto_download_eligible, load_rejected_peer_paths,
    load_reputations, mark_non_terminal_jobs_failed, process_single_job, save_job_candidates,
    update_job_status, SHADOW_BAN_STRIKE_THRESHOLD,
};
use crate::soulseek::query::build_album_pack_queries;
use crate::soulseek::ranker::{
    rank_search_responses, truncate_candidates_preserving_artist, PeerReputation, RankedCandidate,
};
use crate::soulseek::timeouts::TransferFailureScope;
use crate::soulseek::transfer::{
    execute_job_with_candidates, execute_job_with_candidates_and_suspect,
    postprocess_downloaded_file, run_single_candidate_transfer, PostProcessOutcome,
    TransferPhaseOutcome,
};
use chrono::Utc;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::sync::{broadcast, Mutex};

pub const PACK_DURATION_TOLERANCE_SECS: i64 = 3;

fn disc_subdir_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^(?:cd|disc|disk|d|lp|vinyl|side)\s*[-_.]?\s*(?:\d{1,2}|[a-d])(?:\s*[-_.:].*)?$")
            .unwrap()
    })
}

/// Normalizes multi-disc subdirectories (`CD1`, `CD2`, `Disc 1`, `Disk 2`, etc.) under their
/// parent album directory so multi-disc albums from the same peer group into a single pack.
pub fn normalize_album_pack_directory(dir: &str) -> String {
    let trimmed = dir.trim_end_matches(['\\', '/']);
    if let Some((parent, last)) = trimmed.rsplit_once(['\\', '/']) {
        if !parent.is_empty() && disc_subdir_regex().is_match(last.trim()) {
            return parent.to_string();
        }
    }
    trimmed.to_string()
}

#[derive(Debug, Clone)]
pub struct AlbumPackAssignment {
    pub username: String,
    #[allow(dead_code)]
    pub directory: String,
    pub matched_jobs: HashMap<String, RankedCandidate>,
    pub quality_tier: u8,
    pub peer_fake_count: i64,
    pub has_free_slot: bool,
    pub queue_length: i64,
    pub upload_speed_bps: i64,
    #[allow(dead_code)]
    pub ceiling_label: String,
    pub uniform_format: bool,
    pub uniform_specs: bool,
    pub duration_matched_count: usize,
    #[allow(dead_code)]
    pub duration_checked_count: usize,
    pub all_durations_within_3s: bool,
    pub is_coherent: bool,
}

pub fn select_best_album_pack_peers(
    jobs: &[DownloadJob],
    responses: &[SlskdSearchResponse],
    prefer_hires_24bit: bool,
    allow_lossy_fallback: bool,
    reputations: &HashMap<String, PeerReputation>,
) -> (Vec<AlbumPackAssignment>, HashMap<String, (String, Vec<RankedCandidate>)>) {
    let mut per_job_ranked: HashMap<String, (String, Vec<RankedCandidate>)> = HashMap::new();
    // (username, normalized_album_directory) -> job_id -> best candidate in that folder
    struct FolderAcc {
        matched_jobs: HashMap<String, RankedCandidate>,
        used_filenames: HashSet<String>,
        worst_tier: u8,
        fake_count: i64,
        has_free_slot: bool,
        queue_length: i64,
        upload_speed_bps: i64,
        ceiling_label: String,
    }
    let mut packs: HashMap<(String, String), FolderAcc> = HashMap::new();

    for job in jobs {
        let ranked = rank_search_responses(
            responses,
            Some(&job.target_artist),
            Some(&job.target_track),
            if job.target_album.is_empty() {
                None
            } else {
                Some(&job.target_album)
            },
            job.target_duration_ms,
            prefer_hires_24bit,
            allow_lossy_fallback,
            reputations,
        );

        for cand in &ranked.candidates {
            if !is_auto_download_eligible(cand, &job.target_artist) {
                continue;
            }
            let norm_dir = normalize_album_pack_directory(&cand.directory);
            let key = (cand.username.clone(), norm_dir);
            let entry = packs.entry(key).or_insert_with(|| FolderAcc {
                matched_jobs: HashMap::new(),
                used_filenames: HashSet::new(),
                worst_tier: cand.quality_tier,
                fake_count: cand.peer_fake_count,
                has_free_slot: cand.has_free_slot,
                queue_length: cand.queue_length,
                upload_speed_bps: cand.upload_speed_bps,
                ceiling_label: ranked.swarm_ceiling_label.clone(),
            });
            // Enforce strict 1:1 filename binding inside a pack
            let already_bound_to_other_job = entry.used_filenames.contains(&cand.filename)
                && entry
                    .matched_jobs
                    .get(&job.id)
                    .map(|existing| existing.filename != cand.filename)
                    .unwrap_or(true);
            if already_bound_to_other_job {
                continue;
            }
            match entry.matched_jobs.get(&job.id) {
                Some(existing) if existing.quality_tier <= cand.quality_tier => {}
                existing_opt => {
                    if let Some(prev) = existing_opt {
                        entry.used_filenames.remove(&prev.filename);
                    }
                    entry.worst_tier = entry.worst_tier.max(cand.quality_tier);
                    entry.used_filenames.insert(cand.filename.clone());
                    entry.matched_jobs.insert(job.id.clone(), cand.clone());
                }
            }
        }

        let mut cands = ranked.candidates;
        truncate_candidates_preserving_artist(&mut cands, 60);
        per_job_ranked.insert(job.id.clone(), (ranked.swarm_ceiling_label, cands));
    }

    let mut assignments: Vec<AlbumPackAssignment> = packs
        .into_iter()
        .filter(|(_, acc)| acc.matched_jobs.len() >= 2)
        .map(|((username, directory), acc)| {
            let codecs: HashSet<String> = acc
                .matched_jobs
                .values()
                .map(|c| c.codec.trim().to_ascii_lowercase())
                .collect();
            let uniform_format = codecs.len() == 1;

            let specs: HashSet<(Option<i64>, Option<i64>)> = acc
                .matched_jobs
                .values()
                .filter(|c| c.bit_depth.is_some() || c.sample_rate.is_some())
                .map(|c| (c.bit_depth, c.sample_rate))
                .collect();
            let uniform_specs = specs.len() <= 1;

            let mut duration_checked_count = 0usize;
            let mut duration_matched_count = 0usize;
            for c in acc.matched_jobs.values() {
                if let Some(diff) = c.duration_diff_sec {
                    duration_checked_count += 1;
                    if diff <= PACK_DURATION_TOLERANCE_SECS {
                        duration_matched_count += 1;
                    }
                }
            }
            let all_durations_within_3s = duration_matched_count == duration_checked_count;
            let is_coherent = uniform_format && all_durations_within_3s;

            AlbumPackAssignment {
                username,
                directory,
                matched_jobs: acc.matched_jobs,
                quality_tier: acc.worst_tier,
                peer_fake_count: acc.fake_count,
                has_free_slot: acc.has_free_slot,
                queue_length: acc.queue_length,
                upload_speed_bps: acc.upload_speed_bps,
                ceiling_label: acc.ceiling_label,
                uniform_format,
                uniform_specs,
                duration_matched_count,
                duration_checked_count,
                all_durations_within_3s,
                is_coherent,
            }
        })
        .collect();

    assignments.sort_by(|a, b| {
        (a.peer_fake_count > 0)
            .cmp(&(b.peer_fake_count > 0))
            .then_with(|| (!a.is_coherent).cmp(&(!b.is_coherent)))
            .then_with(|| (!a.uniform_format).cmp(&(!b.uniform_format)))
            .then_with(|| (!a.all_durations_within_3s).cmp(&(!b.all_durations_within_3s)))
            .then_with(|| (!a.uniform_specs).cmp(&(!b.uniform_specs)))
            .then_with(|| a.quality_tier.cmp(&b.quality_tier))
            .then_with(|| b.matched_jobs.len().cmp(&a.matched_jobs.len()))
            .then_with(|| (a.queue_length >= 500).cmp(&(b.queue_length >= 500)))
            .then_with(|| b.has_free_slot.cmp(&a.has_free_slot))
            .then_with(|| (a.queue_length == 0).cmp(&(b.queue_length == 0)).reverse())
            .then_with(|| {
                if a.has_free_slot {
                    b.upload_speed_bps.cmp(&a.upload_speed_bps)
                } else {
                    a.queue_length
                        .cmp(&b.queue_length)
                        .then_with(|| b.upload_speed_bps.cmp(&a.upload_speed_bps))
                }
            })
            .then_with(|| b.duration_matched_count.cmp(&a.duration_matched_count))
    });

    (assignments, per_job_ranked)
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn process_album_batch(
    db: &Database,
    cfg: &AppConfig,
    limiter: &SharedSearchLimiter,
    events: &broadcast::Sender<serde_json::Value>,
    mut jobs: Vec<DownloadJob>,
    pool: DynamicWorkerPool,
    peers: PeerCoordinator,
    hub: TransferSnapshotHub,
) -> anyhow::Result<()> {
    // Ensure deterministic (disc, track, created_at) draining order
    jobs.sort_by_key(|j| {
        (
            j.target_disc_number.unwrap_or(1),
            j.target_track_number.unwrap_or(999),
            j.created_at,
        )
    });

    let client = SlskdClient::with_limiter(cfg.slskd_port, cfg.slskd_api_key.clone(), limiter.clone());
    let reps = load_reputations(db).await;

    for j in &jobs {
        update_job_status(db, events, &j.id, "searching", 0.0, 0, None, None, None).await;
    }

    let artist = &jobs[0].target_artist;
    let album = &jobs[0].target_album;
    let queries = build_album_pack_queries(artist, album);

    let mut all_responses: Vec<SlskdSearchResponse> = Vec::new();
    for (q, filter_responses) in queries {
        if let Ok(resps) = client
            .search_and_wait_opts(&q, Duration::from_secs(15), 20, filter_responses)
            .await
        {
            all_responses.extend(resps);
            let (packs, _) = select_best_album_pack_peers(
                &jobs,
                &all_responses,
                cfg.prefer_hires_24bit,
                cfg.allow_lossy_fallback && jobs.iter().all(|j| j.replace_local_track_id.is_none()),
                &reps,
            );
            if let Some(best) = packs.first() {
                let coverage_ok = best.matched_jobs.len() * 5 >= jobs.len() * 4;
                if best.peer_fake_count == 0
                    && best.quality_tier <= 1
                    && best.has_free_slot
                    && coverage_ok
                {
                    break;
                }
            }
        }
    }

    let (packs, mut per_job_ranked) = select_best_album_pack_peers(
        &jobs,
        &all_responses,
        cfg.prefer_hires_24bit,
        cfg.allow_lossy_fallback && jobs.iter().all(|j| j.replace_local_track_id.is_none()),
        &reps,
    );

    // Retain top 3 album packs for pack-level failover (packs[0] -> packs[1] -> packs[2])
    let top_packs: Vec<AlbumPackAssignment> = packs.into_iter().take(3).collect();
    let bad_pack_peers: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let mut bg_handles = Vec::new();
    let mut unmatched_jobs = Vec::new();

    // Acquire 1 worker lane permit for the entire album pack drain so a 12-track album pinned
    // to Peer A consumes 1 lane and drains Track 1 -> 2 -> ... -> N locally in order.
    let lane_permit = pool.acquire().await;

    for job in jobs {
        let mut cands = Vec::new();
        let mut ceiling_label = "No matching peers".to_string();

        if let Some((lbl, list)) = per_job_ranked.remove(&job.id) {
            ceiling_label = lbl;
            cands = list;
        }

        // Insert top healthy pack candidates at the front in pack priority order
        {
            let bad = bad_pack_peers.lock().await;
            for pack in top_packs.iter().rev() {
                if !bad.contains(&pack.username) {
                    if let Some(pack_cand) = pack.matched_jobs.get(&job.id) {
                        cands.retain(|c| {
                            !(c.username == pack_cand.username && c.filename == pack_cand.filename)
                        });
                        cands.insert(0, pack_cand.clone());
                    }
                }
            }
        }

        truncate_candidates_preserving_artist(&mut cands, 60);
        if !cands.is_empty() {
            save_job_candidates(db, &job.id, &cands, &ceiling_label).await;
        }

        // Try draining this track from the currently active healthy album pack (packs[0..3])
        let mut drained_via_pack = false;
        for pack in &top_packs {
            if bad_pack_peers.lock().await.contains(&pack.username) {
                continue;
            }
            let Some(pack_cand) = pack.matched_jobs.get(&job.id).cloned() else {
                continue;
            };
            if job.replace_local_track_id.is_some() && pack_cand.is_lossy {
                continue;
            }
            if cfg.min_peer_speed_kbps > 0 {
                let min_bps = (cfg.min_peer_speed_kbps * 1024) as i64;
                if pack_cand.upload_speed_bps > 0 && pack_cand.upload_speed_bps < min_bps {
                    continue;
                }
            }
            // Re-evaluate live cooldown, shadow-ban & rejected hashes before starting pack transfer
            let live_reps = load_reputations(db).await;
            let live_rejected = load_rejected_peer_paths(db).await;
            let now_ts = Utc::now().timestamp();
            if live_reps
                .get(&pack_cand.username)
                .map(|r| {
                    r.cooldown_until > now_ts
                        || r.shadow_banned
                        || r.fake_strikes >= SHADOW_BAN_STRIKE_THRESHOLD
                })
                .unwrap_or(false)
            {
                bad_pack_peers.lock().await.insert(pack.username.clone());
                continue;
            }
            if live_rejected.contains(&(pack_cand.username.clone(), pack_cand.filename.clone())) {
                continue;
            }

            let has_more_pack_or_cands = cands.len() > 1;
            let has_later_free = cands
                .iter()
                .any(|c| c.username != pack_cand.username && c.has_free_slot && c.quality_tier <= 2);

            let transfer_res = run_single_candidate_transfer(
                db,
                cfg,
                events,
                &client,
                &job,
                &pack_cand,
                false,
                has_more_pack_or_cands,
                has_later_free,
                &peers,
                Some(&hub),
            )
            .await;

            match transfer_res {
                TransferPhaseOutcome::Downloaded(dl) => {
                    // Peer lane is ALREADY released! Spawn DSP forensics/tagging/lyrics/DB import
                    // in background and immediately advance to Track i+1 on the peer lane.
                    drained_via_pack = true;
                    let db_bg = db.clone();
                    let cfg_bg = cfg.clone();
                    let ev_bg = events.clone();
                    let cl_bg = client.clone();
                    let peers_bg = peers.clone();
                    let hub_bg = hub.clone();
                    let pool_bg = pool.clone();
                    let bad_bg = bad_pack_peers.clone();
                    let job_bg = job.clone();
                    let mut remaining_cands = filter_auto_download_candidates(&cands, &job.target_artist);
                    remaining_cands.retain(|c| {
                        !(c.username == pack_cand.username && c.filename == pack_cand.filename)
                    });
                    let pack_peer = pack.username.clone();

                    bg_handles.push(tokio::spawn(async move {
                        let mut cutoff_19_8_peers: HashSet<String> = HashSet::new();
                        let mut deferred_19_8_suspect: Option<(
                            RankedCandidate,
                            PathBuf,
                            ForensicsReport,
                            Option<String>,
                        )> = None;
                        let post_res = postprocess_downloaded_file(
                            &db_bg,
                            &cfg_bg,
                            &ev_bg,
                            &job_bg,
                            &dl,
                            false,
                            !remaining_cands.is_empty(),
                            &mut cutoff_19_8_peers,
                            &mut deferred_19_8_suspect,
                        )
                        .await;

                        match post_res {
                            Ok(PostProcessOutcome::Completed)
                            | Ok(PostProcessOutcome::NeedsReview) => {
                                if let Some((_, s_path, _, _)) = deferred_19_8_suspect {
                                    let _ = tokio::fs::remove_file(s_path).await;
                                }
                            }
                            Ok(PostProcessOutcome::RetryCandidate { scope, reason }) => {
                                if scope == TransferFailureScope::PeerWide {
                                    // Confirmed fake lossless -> fail over remaining album tracks to packs[1]
                                    bad_bg.lock().await.insert(pack_peer.clone());
                                }
                                let bad_snap = bad_bg.lock().await.clone();
                                remaining_cands.retain(|c| !bad_snap.contains(&c.username));
                                if !remaining_cands.is_empty() {
                                    let _permit = pool_bg.acquire().await;
                                    if let Err(e) = execute_job_with_candidates_and_suspect(
                                        &db_bg,
                                        &cfg_bg,
                                        &ev_bg,
                                        &cl_bg,
                                        &job_bg,
                                        remaining_cands,
                                        false,
                                        &peers_bg,
                                        Some(&hub_bg),
                                        cutoff_19_8_peers,
                                        deferred_19_8_suspect,
                                    )
                                    .await
                                    {
                                        let msg = format!("Track failover error: {}", e);
                                        mark_non_terminal_jobs_failed(
                                            &db_bg,
                                            &ev_bg,
                                            &[job_bg.id.clone()],
                                            &msg,
                                        )
                                        .await;
                                    }
                                } else {
                                    if let Some((_, s_path, _, _)) = deferred_19_8_suspect {
                                        let _ = tokio::fs::remove_file(s_path).await;
                                    }
                                    mark_non_terminal_jobs_failed(
                                        &db_bg,
                                        &ev_bg,
                                        &[job_bg.id.clone()],
                                        &reason,
                                    )
                                    .await;
                                }
                            }
                            Err(e) => {
                                if let Some((_, s_path, _, _)) = deferred_19_8_suspect {
                                    let _ = tokio::fs::remove_file(s_path).await;
                                }
                                let msg = format!("Post-processing error: {}", e);
                                mark_non_terminal_jobs_failed(
                                    &db_bg,
                                    &ev_bg,
                                    &[job_bg.id.clone()],
                                    &msg,
                                )
                                .await;
                            }
                        }
                    }));
                    break;
                }
                TransferPhaseOutcome::AbortedByUser => {
                    drained_via_pack = true;
                    break;
                }
                TransferPhaseOutcome::RateLimitedExhausted(_) => {
                    // Local slskd 429 contention: NEVER mark peer bad or poison reputation
                    break;
                }
                TransferPhaseOutcome::Failed { scope, .. } => {
                    if scope == TransferFailureScope::PeerWide {
                        // Move this track and all remaining album tracks together to packs[1]
                        bad_pack_peers.lock().await.insert(pack.username.clone());
                        continue;
                    } else {
                        // Single-track failure: do NOT poison the pack peer; fall back per-track
                        break;
                    }
                }
            }
        }

        if !drained_via_pack {
            unmatched_jobs.push((job, cands));
        }
    }

    // Release the album's transfer lane permit before waiting on stragglers/post-processing
    drop(lane_permit);

    for (job, cands) in unmatched_jobs {
        let permit = pool.acquire().await;
        let db_j = db.clone();
        let cfg_j = cfg.clone();
        let lim_j = limiter.clone();
        let ev_j = events.clone();
        let cl_j = client.clone();
        let bad_j = bad_pack_peers.clone();
        let peers_j = peers.clone();
        let hub_j = hub.clone();

        bg_handles.push(tokio::spawn(async move {
            let _permit = permit;
            let jid = job.id.clone();
            let res: anyhow::Result<()> = async {
                if !cands.is_empty() {
                    let mut strong = filter_auto_download_candidates(&cands, &job.target_artist);
                    {
                        let bad = bad_j.lock().await;
                        strong.retain(|c| !bad.contains(&c.username));
                    }
                    if !strong.is_empty() {
                        let _ = execute_job_with_candidates(
                            &db_j,
                            &cfg_j,
                            &ev_j,
                            &cl_j,
                            &job,
                            strong,
                            false,
                            &peers_j,
                            Some(&hub_j),
                        )
                        .await?;
                        return Ok(());
                    }
                }
                process_single_job(&db_j, &cfg_j, &lim_j, &ev_j, job, &peers_j, Some(&hub_j)).await
            }
            .await;

            if let Err(e) = res {
                let msg = format!("Album track error: {}", e);
                tracing::error!("Job {} failed: {}", jid, msg);
                mark_non_terminal_jobs_failed(&db_j, &ev_j, &[jid], &msg).await;
            }
        }));
    }

    for h in bg_handles {
        let _ = h.await;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::soulseek::client::SlskdFileEntry;
    use crate::soulseek::orchestrator::tests::mk_job;
    #[test]
    fn whole_album_single_peer_grouping_prefers_fastest_complete_pack_peer() {
        let jobs = vec![
            mk_job("j1", "Me and Your Mama", 379),
            mk_job("j2", "Have Some Love", 158),
            mk_job("j3", "Redbone", 326),
        ];

        let responses = vec![
            // Peer holding only 1 track very fast
            SlskdSearchResponse {
                username: "single_track_fast".to_string(),
                has_free_upload_slot: true,
                queue_length: 0,
                upload_speed: 25_000_000,
                files: vec![SlskdFileEntry {
                    filename: "Music\\Childish Gambino\\Awaken, My Love!\\01 - Me and Your Mama.flac".to_string(),
                    size: 40_000_000,
                    bit_rate: None,
                    bit_depth: Some(24),
                    sample_rate: Some(96000),
                    length: Some(379),
                    extension: Some("flac".to_string()),
                    is_locked: false,
                }],
                locked_files: vec![],
            },
            // Complete pack peer with slower speed than single_track_fast, queued behind pack_fast_free
            SlskdSearchResponse {
                username: "pack_slow".to_string(),
                has_free_upload_slot: true,
                queue_length: 0,
                upload_speed: 1_500_000,
                files: vec![
                    SlskdFileEntry {
                        filename: "Music\\Childish Gambino\\Awaken, My Love!\\01 - Me and Your Mama.flac".to_string(),
                        size: 40_000_000,
                        bit_rate: None,
                        bit_depth: Some(24),
                        sample_rate: Some(96000),
                        length: Some(379),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                    SlskdFileEntry {
                        filename: "Music\\Childish Gambino\\Awaken, My Love!\\02 - Have Some Love.flac".to_string(),
                        size: 20_000_000,
                        bit_rate: None,
                        bit_depth: Some(24),
                        sample_rate: Some(96000),
                        length: Some(158),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                    SlskdFileEntry {
                        filename: "Music\\Childish Gambino\\Awaken, My Love!\\06 - Redbone.flac".to_string(),
                        size: 35_000_000,
                        bit_rate: None,
                        bit_depth: Some(24),
                        sample_rate: Some(96000),
                        length: Some(326),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                ],
                locked_files: vec![],
            },
            // Fastest clean free-slot complete pack peer
            SlskdSearchResponse {
                username: "pack_fast_free".to_string(),
                has_free_upload_slot: true,
                queue_length: 0,
                upload_speed: 13_500_000,
                files: vec![
                    SlskdFileEntry {
                        filename: "Lossless\\Childish Gambino\\Awaken, My Love!\\01 - Me and Your Mama.flac".to_string(),
                        size: 40_000_000,
                        bit_rate: None,
                        bit_depth: Some(24),
                        sample_rate: Some(96000),
                        length: Some(379),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                    SlskdFileEntry {
                        filename: "Lossless\\Childish Gambino\\Awaken, My Love!\\02 - Have Some Love.flac".to_string(),
                        size: 20_000_000,
                        bit_rate: None,
                        bit_depth: Some(24),
                        sample_rate: Some(96000),
                        length: Some(158),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                    SlskdFileEntry {
                        filename: "Lossless\\Childish Gambino\\Awaken, My Love!\\06 - Redbone.flac".to_string(),
                        size: 35_000_000,
                        bit_rate: None,
                        bit_depth: Some(24),
                        sample_rate: Some(96000),
                        length: Some(326),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                ],
                locked_files: vec![],
            },
        ];

        let (packs, per_job) = select_best_album_pack_peers(&jobs, &responses, true, true, &HashMap::new());
        assert_eq!(packs.len(), 2);
        assert_eq!(packs[0].username, "pack_fast_free");
        assert_eq!(packs[0].matched_jobs.len(), 3);
        assert_eq!(packs[0].quality_tier, 0);
        assert!(per_job.contains_key("j2"));
    }

    #[test]
    fn multi_disc_pack_normalization_groups_discs_and_enforces_one_to_one_binding() {
        assert_eq!(
            normalize_album_pack_directory("Music\\Artist\\Double Album\\CD1"),
            "Music\\Artist\\Double Album"
        );
        assert_eq!(
            normalize_album_pack_directory("Music\\Artist\\Double Album\\CD2"),
            "Music\\Artist\\Double Album"
        );
        assert_eq!(
            normalize_album_pack_directory("Music/Artist/Double Album/Disc 1"),
            "Music/Artist/Double Album"
        );
        assert_eq!(
            normalize_album_pack_directory("Music/Artist/Single Album"),
            "Music/Artist/Single Album"
        );

        let mut j1 = mk_job("d1t1", "Me and Your Mama", 379);
        j1.target_disc_number = Some(1);
        j1.target_track_number = Some(1);
        let mut j2 = mk_job("d2t1", "Redbone", 326);
        j2.target_disc_number = Some(2);
        j2.target_track_number = Some(1);

        let responses = vec![SlskdSearchResponse {
            username: "multidisc_peer".to_string(),
            has_free_upload_slot: true,
            queue_length: 0,
            upload_speed: 10_000_000,
            files: vec![
                SlskdFileEntry {
                    filename: "Music\\Childish Gambino\\Awaken, My Love!\\CD1\\01 - Me and Your Mama.flac"
                        .to_string(),
                    size: 40_000_000,
                    bit_rate: None,
                    bit_depth: Some(16),
                    sample_rate: Some(44100),
                    length: Some(379),
                    extension: Some("flac".to_string()),
                    is_locked: false,
                },
                SlskdFileEntry {
                    filename: "Music\\Childish Gambino\\Awaken, My Love!\\CD2\\01 - Redbone.flac"
                        .to_string(),
                    size: 35_000_000,
                    bit_rate: None,
                    bit_depth: Some(16),
                    sample_rate: Some(44100),
                    length: Some(326),
                    extension: Some("flac".to_string()),
                    is_locked: false,
                },
            ],
            locked_files: vec![],
        }];

        let (packs, _) =
            select_best_album_pack_peers(&[j1, j2], &responses, true, true, &HashMap::new());
        assert_eq!(packs.len(), 1);
        assert_eq!(packs[0].username, "multidisc_peer");
        assert_eq!(packs[0].directory, "Music\\Childish Gambino\\Awaken, My Love!");
        assert_eq!(packs[0].matched_jobs.len(), 2);

        // Verify 1:1 filename binding: two jobs with identical track title cannot bind to 1 file
        let dup1 = mk_job("dup1", "Redbone", 326);
        let dup2 = mk_job("dup2", "Redbone", 326);
        let single_file_resp = vec![SlskdSearchResponse {
            username: "one_file_peer".to_string(),
            has_free_upload_slot: true,
            queue_length: 0,
            upload_speed: 10_000_000,
            files: vec![SlskdFileEntry {
                filename: "Music\\Childish Gambino\\Awaken, My Love!\\06 - Redbone.flac".to_string(),
                size: 35_000_000,
                bit_rate: None,
                bit_depth: Some(16),
                sample_rate: Some(44100),
                length: Some(326),
                extension: Some("flac".to_string()),
                is_locked: false,
            }],
            locked_files: vec![],
        }];
        let (dup_packs, _) = select_best_album_pack_peers(
            &[dup1, dup2],
            &single_file_resp,
            true,
            true,
            &HashMap::new(),
        );
        assert!(
            dup_packs.is_empty(),
            "two jobs must not bind to the same filename inside a single pack"
        );
    }

    #[test]
    fn pack_coherence_prefers_uniform_format_duration_matched_pack_over_mixed_or_drifted() {
        let j1 = mk_job("p1", "Me and Your Mama", 379);
        let j2 = mk_job("p2", "Redbone", 326);

        let responses = vec![
            // Faster mixed-format folder (FLAC + MP3)
            SlskdSearchResponse {
                username: "mixed_fast_peer".to_string(),
                has_free_upload_slot: true,
                queue_length: 0,
                upload_speed: 30_000_000,
                files: vec![
                    SlskdFileEntry {
                        filename: "Music\\Childish Gambino\\Awaken, My Love!\\01 - Me and Your Mama.flac".to_string(),
                        size: 40_000_000,
                        bit_rate: None,
                        bit_depth: Some(16),
                        sample_rate: Some(44100),
                        length: Some(379),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                    SlskdFileEntry {
                        filename: "Music\\Childish Gambino\\Awaken, My Love!\\06 - Redbone.mp3".to_string(),
                        size: 10_000_000,
                        bit_rate: Some(320),
                        bit_depth: None,
                        sample_rate: Some(44100),
                        length: Some(326),
                        extension: Some("mp3".to_string()),
                        is_locked: false,
                    },
                ],
                locked_files: vec![],
            },
            // Duration-drifted uniform FLAC folder (8s off > ±3s tolerance)
            SlskdSearchResponse {
                username: "drifted_dur_peer".to_string(),
                has_free_upload_slot: true,
                queue_length: 0,
                upload_speed: 25_000_000,
                files: vec![
                    SlskdFileEntry {
                        filename: "Music\\Childish Gambino\\Awaken, My Love!\\01 - Me and Your Mama.flac".to_string(),
                        size: 40_000_000,
                        bit_rate: None,
                        bit_depth: Some(16),
                        sample_rate: Some(44100),
                        length: Some(387),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                    SlskdFileEntry {
                        filename: "Music\\Childish Gambino\\Awaken, My Love!\\06 - Redbone.flac".to_string(),
                        size: 35_000_000,
                        bit_rate: None,
                        bit_depth: Some(16),
                        sample_rate: Some(44100),
                        length: Some(326),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                ],
                locked_files: vec![],
            },
            // Coherent uniform-format, uniform-spec, duration-matched (±3s) pack
            SlskdSearchResponse {
                username: "coherent_peer".to_string(),
                has_free_upload_slot: true,
                queue_length: 0,
                upload_speed: 3_000_000,
                files: vec![
                    SlskdFileEntry {
                        filename: "Music\\Childish Gambino\\Awaken, My Love!\\01 - Me and Your Mama.flac".to_string(),
                        size: 40_000_000,
                        bit_rate: None,
                        bit_depth: Some(16),
                        sample_rate: Some(44100),
                        length: Some(381),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                    SlskdFileEntry {
                        filename: "Music\\Childish Gambino\\Awaken, My Love!\\06 - Redbone.flac".to_string(),
                        size: 35_000_000,
                        bit_rate: None,
                        bit_depth: Some(16),
                        sample_rate: Some(44100),
                        length: Some(324),
                        extension: Some("flac".to_string()),
                        is_locked: false,
                    },
                ],
                locked_files: vec![],
            },
        ];

        let (packs, _) =
            select_best_album_pack_peers(&[j1, j2], &responses, true, true, &HashMap::new());
        assert_eq!(packs.len(), 3);
        assert_eq!(packs[0].username, "coherent_peer");
        assert!(packs[0].is_coherent);
        assert!(packs[0].uniform_format);
        assert!(packs[0].uniform_specs);
        assert!(packs[0].all_durations_within_3s);
        let mixed = packs.iter().find(|p| p.username == "mixed_fast_peer").unwrap();
        assert!(!mixed.uniform_format);
        assert!(!mixed.is_coherent);
        let drifted = packs.iter().find(|p| p.username == "drifted_dur_peer").unwrap();
        assert!(!drifted.all_durations_within_3s);
        assert!(!drifted.is_coherent);
    }
}
