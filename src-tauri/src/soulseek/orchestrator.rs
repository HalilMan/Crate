use crate::config::{
    crate_staging_dir, crate_trash_dir, legacy_incoming_dir, slskd_staging_complete_dir, AppConfig,
};
use crate::db::{Database, DownloadJob};
use crate::forensics::identity::{read_embedded_identity, verify_embedded_identity, IdentityVerdict};
use crate::forensics::{audit_audio_file, compute_full_file_md5, ForensicsReport, VerdictKind};
use crate::importer::lyrics::fetch_and_save_lyrics_if_missing;
use crate::importer::tagger::{
    move_staging_file_to_trash_in, resolve_catalog_album_import_hints, tag_and_import_file,
    ImportMetadata,
};
use crate::library::scanner::{scan_library, upsert_single_local_file};
use crate::missing::diff::remove_imported_track_from_missing_cache;
use crate::soulseek::client::{
    SharedSearchLimiter, SlskdClient, SlskdEnqueueError, SlskdSearchResponse, SlskdTransferFile,
    SlskdUserTransfers,
};
use crate::soulseek::daemon::SlskdManager;
use crate::soulseek::query::{
    build_album_pack_queries, build_deduped_search_queries, sanitize_soulseek_query,
};
use crate::soulseek::ranker::{
    rank_search_responses, truncate_candidates_preserving_artist, PeerReputation, RankedCandidate,
};
use chrono::Utc;
use regex::Regex;
use rusqlite::params;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::{broadcast, watch, Mutex, Notify, OwnedMutexGuard, Semaphore};

pub const MAX_CONCURRENT_ALBUM_BATCHES: usize = 2;

pub const ABSOLUTE_TRANSFER_CAP_SECS: u64 = 15 * 60;
pub const HANDSHAKE_TIMEOUT_SECS: u64 = 45;
pub const QUEUED_TIMEOUT_AUTO_SECS: u64 = 90;
pub const QUEUED_TIMEOUT_EXPLICIT_SECS: u64 = 10 * 60;
pub const QUEUED_VS_FREE_TIMEOUT_SECS: u64 = 45;
pub const LOW_SPEED_TIMEOUT_SECS: u64 = 30;
pub const STALL_TIMEOUT_SECS: u64 = 30;

/// Serializes active `slskd` downloads per peer username (at most 1 active transfer per peer
/// across album packs, Pick Source, and Soulseek Direct).
#[derive(Clone, Default)]
pub struct PeerCoordinator {
    lanes: Arc<std::sync::Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    active_usernames: Arc<std::sync::Mutex<HashMap<String, usize>>>,
}

pub struct PeerLaneGuard {
    guard: Option<OwnedMutexGuard<()>>,
    key: String,
    lanes: Arc<std::sync::Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    active_usernames: Arc<std::sync::Mutex<HashMap<String, usize>>>,
}

impl Drop for PeerLaneGuard {
    fn drop(&mut self) {
        // Release OwnedMutexGuard first so its Arc<Mutex<()>> refcount drops before pruning idle lanes.
        self.guard.take();
        {
            let mut active = self.active_usernames.lock().unwrap();
            if let Some(cnt) = active.get_mut(&self.key) {
                if *cnt <= 1 {
                    active.remove(&self.key);
                } else {
                    *cnt -= 1;
                }
            }
        }
        let mut lanes = self.lanes.lock().unwrap();
        if let Some(lane_arc) = lanes.get(&self.key) {
            if Arc::strong_count(lane_arc) == 1 {
                lanes.remove(&self.key);
            }
        }
    }
}

impl PeerCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn acquire_lane(&self, username: &str) -> PeerLaneGuard {
        let key = username.to_ascii_lowercase();
        let lane = {
            let mut map = self.lanes.lock().unwrap();
            map.entry(key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let guard = lane.lock_owned().await;
        {
            let mut active = self.active_usernames.lock().unwrap();
            *active.entry(key.clone()).or_insert(0) += 1;
        }
        PeerLaneGuard {
            guard: Some(guard),
            key,
            lanes: self.lanes.clone(),
            active_usernames: self.active_usernames.clone(),
        }
    }

    pub fn busy_peers(&self) -> HashSet<String> {
        self.active_usernames
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect()
    }
}

#[derive(Clone)]
pub struct TransferSnapshotHub {
    tx: watch::Sender<Arc<Vec<SlskdUserTransfers>>>,
    rx: watch::Receiver<Arc<Vec<SlskdUserTransfers>>>,
    active_transfers: Arc<AtomicUsize>,
    wake: Arc<Notify>,
}

struct ActiveTransferGuard {
    active_transfers: Arc<AtomicUsize>,
    tx: watch::Sender<Arc<Vec<SlskdUserTransfers>>>,
}

impl Drop for ActiveTransferGuard {
    fn drop(&mut self) {
        if self.active_transfers.fetch_sub(1, Ordering::AcqRel) == 1 {
            // Clear stale transfer snapshot when last active transfer finishes
            let _ = self.tx.send(Arc::new(Vec::new()));
        }
    }
}

impl TransferSnapshotHub {
    pub fn spawn(
        cfg: Arc<RwLock<AppConfig>>,
        slskd_mgr: Arc<SlskdManager>,
        search_limiter: SharedSearchLimiter,
    ) -> Self {
        let (tx, rx) = watch::channel(Arc::new(Vec::new()));
        let active_transfers = Arc::new(AtomicUsize::new(0));
        let wake = Arc::new(Notify::new());

        let tx_bg = tx.clone();
        let active_bg = active_transfers.clone();
        let wake_bg = wake.clone();
        tokio::spawn(async move {
            loop {
                if active_bg.load(Ordering::Acquire) == 0 {
                    wake_bg.notified().await;
                    continue;
                }
                if !slskd_mgr.is_paused() {
                    let cfg_snap = cfg.read().unwrap().clone();
                    if !cfg_snap.soulseek_username.is_empty() && !cfg_snap.soulseek_password.is_empty() {
                        let client = SlskdClient::with_limiter(
                            cfg_snap.slskd_port,
                            cfg_snap.slskd_api_key,
                            search_limiter.clone(),
                        );
                        if let Ok(list) = client.get_downloads().await {
                            let _ = tx_bg.send(Arc::new(list));
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(1500)).await;
            }
        });

        Self {
            tx,
            rx,
            active_transfers,
            wake,
        }
    }

    fn register_active(&self) -> (ActiveTransferGuard, watch::Receiver<Arc<Vec<SlskdUserTransfers>>>) {
        let mut rx = self.rx.clone();
        let _ = rx.borrow_and_update();
        let prev = self.active_transfers.fetch_add(1, Ordering::AcqRel);
        if prev == 0 {
            self.wake.notify_one();
        }
        (
            ActiveTransferGuard {
                active_transfers: self.active_transfers.clone(),
                tx: self.tx.clone(),
            },
            rx,
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferTimeoutReason {
    AbsoluteCap,
    QueuedTooLong,
    HandshakeStuck,
    TooSlow,
    Stalled,
}

#[allow(clippy::too_many_arguments)]
pub fn evaluate_transfer_timeouts(
    is_queued: bool,
    bytes_transferred: i64,
    started_elapsed: Duration,
    active_since_elapsed: Option<Duration>,
    low_speed_elapsed: Option<Duration>,
    last_progress_elapsed: Duration,
    has_later_free_slot: bool,
    explicit_pick: bool,
) -> Option<TransferTimeoutReason> {
    if started_elapsed > Duration::from_secs(ABSOLUTE_TRANSFER_CAP_SECS) {
        return Some(TransferTimeoutReason::AbsoluteCap);
    }
    if is_queued {
        if !explicit_pick
            && has_later_free_slot
            && started_elapsed > Duration::from_secs(QUEUED_VS_FREE_TIMEOUT_SECS)
        {
            return Some(TransferTimeoutReason::QueuedTooLong);
        }
        let queued_limit = if explicit_pick {
            QUEUED_TIMEOUT_EXPLICIT_SECS
        } else {
            QUEUED_TIMEOUT_AUTO_SECS
        };
        if started_elapsed > Duration::from_secs(queued_limit) {
            return Some(TransferTimeoutReason::QueuedTooLong);
        }
        return None;
    }

    if bytes_transferred == 0 {
        if active_since_elapsed
            .map(|d| d > Duration::from_secs(HANDSHAKE_TIMEOUT_SECS))
            .unwrap_or(false)
        {
            return Some(TransferTimeoutReason::HandshakeStuck);
        }
    }
    if low_speed_elapsed
        .map(|d| d > Duration::from_secs(LOW_SPEED_TIMEOUT_SECS))
        .unwrap_or(false)
    {
        return Some(TransferTimeoutReason::TooSlow);
    }
    if bytes_transferred > 0 && last_progress_elapsed > Duration::from_secs(STALL_TIMEOUT_SECS) {
        return Some(TransferTimeoutReason::Stalled);
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferFailureScope {
    PeerWide,
    SingleTrack,
}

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

#[derive(Clone)]
struct DynamicWorkerPool {
    active: Arc<AtomicUsize>,
    notify: Arc<Notify>,
    cfg: Arc<RwLock<AppConfig>>,
}

struct WorkerPermit {
    active: Arc<AtomicUsize>,
    notify: Arc<Notify>,
}

impl Drop for WorkerPermit {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::Release);
        self.notify.notify_one();
    }
}

impl DynamicWorkerPool {
    fn new(cfg: Arc<RwLock<AppConfig>>) -> Self {
        Self {
            active: Arc::new(AtomicUsize::new(0)),
            notify: Arc::new(Notify::new()),
            cfg,
        }
    }

    fn limit(&self) -> usize {
        self.cfg
            .read()
            .unwrap()
            .max_concurrent_downloads
            .clamp(1, 4)
    }

    fn has_capacity(&self) -> bool {
        self.active.load(Ordering::Acquire) < self.limit()
    }

    async fn acquire(&self) -> WorkerPermit {
        loop {
            let notified = self.notify.notified();
            let limit = self.limit();
            let acquired = self
                .active
                .try_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
                    if cur < limit {
                        Some(cur + 1)
                    } else {
                        None
                    }
                })
                .is_ok();
            if acquired {
                return WorkerPermit {
                    active: self.active.clone(),
                    notify: self.notify.clone(),
                };
            }
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            }
        }
    }
}

pub fn filter_by_min_peer_speed(candidates: &mut Vec<RankedCandidate>, min_kbps: u64) {
    if min_kbps == 0 {
        return;
    }
    let min_bps = (min_kbps * 1024) as i64;
    candidates.retain(|c| c.upload_speed_bps == 0 || c.upload_speed_bps >= min_bps);
}

pub fn prefer_non_busy_peers(candidates: &mut Vec<RankedCandidate>, busy: &HashSet<String>) {
    if busy.is_empty() {
        return;
    }
    candidates.sort_by(|a, b| {
        let a_tier = if a.is_fallback_match { 99u8 } else { a.quality_tier };
        let b_tier = if b.is_fallback_match { 99u8 } else { b.quality_tier };
        let a_busy = u8::from(
            busy.contains(&a.username) || busy.contains(&a.username.to_ascii_lowercase()),
        );
        let b_busy = u8::from(
            busy.contains(&b.username) || busy.contains(&b.username.to_ascii_lowercase()),
        );
        a_tier.cmp(&b_tier).then(a_busy.cmp(&b_busy))
    });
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

pub const SHADOW_BAN_STRIKE_THRESHOLD: i64 = 3;
pub const SWARM_LOSSY_CONSENSUS_MIN_PEERS: usize = 15;
pub const PACK_DURATION_TOLERANCE_SECS: i64 = 3;
pub const DR_REGRESSION_EPSILON: f32 = 0.5;

#[derive(Debug, Clone, PartialEq)]
pub struct CandidateQualityScore {
    /// 2 = ok / no_md5_crc_ok (or clean pass without integrity failure)
    /// 1 = suspect without explicit integrity error
    /// 0 = corrupt / md5_mismatch / truncated
    pub integrity_rank: u8,
    /// 2 = verified Pass (including organic soft_high_end)
    /// 1 = Suspect
    /// 0 = Fail (fake transcode / MP3-in-FLAC / corrupt)
    pub authenticity_rank: u8,
    /// 4 = genuine 24-bit+ / >48kHz Hi-Res
    /// 3 = genuine 16-bit CD lossless
    /// 2 = lossless container flagged fake_24bit or upsampled
    /// 1 = lossy (MP3/AAC/OGG/Opus/M4A)
    pub format_tier: u8,
    pub dr_score: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SwapDecision {
    Accept { reason: String },
    Reject { reason: String, is_fake_strike: bool },
}

fn is_lossless_codec_name(codec: &str) -> bool {
    matches!(
        codec.trim().to_ascii_lowercase().as_str(),
        "flac" | "wav" | "alac" | "aiff"
    )
}

pub fn score_forensics_report(report: &ForensicsReport) -> CandidateQualityScore {
    let integrity_rank = match report.integrity_status.as_deref() {
        Some("corrupt") | Some("md5_mismatch") | Some("truncated") => 0,
        Some("ok") | Some("no_md5_crc_ok") => 2,
        _ => match report.verdict {
            VerdictKind::Pass => 2,
            VerdictKind::Suspect => 1,
            VerdictKind::Fail => 0,
        },
    };

    let authenticity_rank = match report.verdict {
        VerdictKind::Fail => 0,
        VerdictKind::Suspect => 1,
        VerdictKind::Pass => 2,
    };

    let is_lossless = is_lossless_codec_name(&report.codec);
    let format_tier = if !is_lossless {
        1
    } else if report.fake_24bit == Some(true) || report.upsampled == Some(true) {
        2
    } else if report.bit_depth.unwrap_or(16) >= 24 || report.sample_rate.unwrap_or(44100) > 48000 {
        4
    } else {
        3
    };

    CandidateQualityScore {
        integrity_rank,
        authenticity_rank,
        format_tier,
        dr_score: report.dr_score,
    }
}

/// Strictly compares existing `Candidate A` against newly downloaded `Candidate B`:
/// 1. Integrity (`ok` / `no_md5_crc_ok` > `corrupt` / `md5_mismatch` / `truncated`)
/// 2. Forensic Authenticity (clean Pass / `soft_high_end` > `suspect` / fake transcode)
/// 3. True Bit-Depth / Sample Rate / Format Tier (true 24-bit > fake 24-bit / upsampled; lossless > lossy)
/// 4. Dynamic Range (`dr_score` on equal tier)
pub fn evaluate_swap_matrix(
    existing_a: &ForensicsReport,
    incoming_b: &ForensicsReport,
) -> SwapDecision {
    let a = score_forensics_report(existing_a);
    let b = score_forensics_report(incoming_b);

    // 1. Integrity check
    if b.integrity_rank < a.integrity_rank {
        let status = incoming_b
            .integrity_status
            .as_deref()
            .unwrap_or("corrupt");
        return SwapDecision::Reject {
            reason: format!(
                "Swap rejected: incoming file failed integrity ({}) vs clean existing copy",
                status
            ),
            is_fake_strike: true,
        };
    }
    if b.integrity_rank > a.integrity_rank {
        return SwapDecision::Accept {
            reason: "Accepted: incoming file restores clean integrity over damaged existing copy"
                .to_string(),
        };
    }

    // 2. Forensic Authenticity check
    if b.authenticity_rank < a.authenticity_rank {
        let detail = incoming_b
            .reason
            .as_deref()
            .unwrap_or("suspect/fake transcode");
        let is_fake = incoming_b.verdict == VerdictKind::Fail;
        return SwapDecision::Reject {
            reason: format!(
                "Swap rejected: incoming candidate failed forensic authenticity ({}) vs clean existing copy",
                detail
            ),
            is_fake_strike: is_fake,
        };
    }
    if b.authenticity_rank > a.authenticity_rank {
        return SwapDecision::Accept {
            reason: "Accepted: incoming file has higher forensic authenticity than existing copy"
                .to_string(),
        };
    }

    // 3. True Bit-Depth / Sample Rate / Format Tier
    if b.format_tier < a.format_tier {
        let fake_hi_res = incoming_b.fake_24bit == Some(true) || incoming_b.upsampled == Some(true);
        let reason = if fake_hi_res {
            "Swap rejected: incoming candidate is zero-padded/upsampled fake hi-res vs genuine existing master".to_string()
        } else {
            format!(
                "Swap rejected: incoming format tier ({}) is strictly worse than existing copy ({})",
                incoming_b.codec.to_uppercase(),
                existing_a.codec.to_uppercase()
            )
        };
        return SwapDecision::Reject {
            reason,
            is_fake_strike: fake_hi_res,
        };
    }
    if b.format_tier > a.format_tier {
        return SwapDecision::Accept {
            reason: format!(
                "Accepted: genuine quality upgrade ({} -> {})",
                existing_a.codec.to_uppercase(),
                incoming_b.codec.to_uppercase()
            ),
        };
    }

    // 4. Dynamic Range preservation on equal tier
    if let (Some(dr_a), Some(dr_b)) = (a.dr_score, b.dr_score) {
        if dr_b + DR_REGRESSION_EPSILON < dr_a {
            return SwapDecision::Reject {
                reason: format!(
                    "Swap rejected: incoming master is more compressed (DR {:.1} vs existing DR {:.1}), preserving higher dynamic range",
                    dr_b, dr_a
                ),
                is_fake_strike: false,
            };
        }
        if dr_b > dr_a + DR_REGRESSION_EPSILON {
            return SwapDecision::Accept {
                reason: format!(
                    "Accepted: improved dynamic range on equal format tier (DR {:.1} -> DR {:.1})",
                    dr_a, dr_b
                ),
            };
        }
    }

    SwapDecision::Accept {
        reason: "Accepted: incoming candidate meets or exceeds existing track quality".to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn build_baseline_report_from_db_row(
    codec: &str,
    bit_depth: Option<i64>,
    sample_rate: Option<i64>,
    integrity_status: Option<&str>,
    dr_score: Option<f64>,
    fake_24bit: bool,
    upsampled: bool,
    soft_high_end: bool,
    quality_tier: &str,
) -> ForensicsReport {
    let verdict = match integrity_status {
        Some("corrupt") | Some("md5_mismatch") | Some("truncated") => VerdictKind::Fail,
        _ if quality_tier == "suspect" => VerdictKind::Suspect,
        _ => VerdictKind::Pass,
    };
    ForensicsReport {
        verdict,
        codec: codec.to_ascii_lowercase(),
        bit_depth: bit_depth.map(|v| v as u32),
        sample_rate: sample_rate.map(|v| v as u32),
        integrity_status: integrity_status.map(str::to_string),
        dr_score: dr_score.map(|v| v as f32),
        fake_24bit: Some(fake_24bit),
        upsampled: Some(upsampled),
        soft_high_end: Some(soft_high_end),
        ..Default::default()
    }
}

pub fn is_19_8khz_suspect_flac(report: &ForensicsReport) -> bool {
    report.verdict == VerdictKind::Suspect
        && report
            .reason
            .as_deref()
            .map(|r| r.contains("SUSPECT_19_8KHZ_CUTOFF"))
            .unwrap_or(false)
        && report.codec.eq_ignore_ascii_case("flac")
        && report.bit_depth.unwrap_or(16) == 16
        && report.sample_rate.unwrap_or(44100) <= 48_000
}

pub fn should_defer_19_8_suspect_for_consensus(
    report: &ForensicsReport,
    forensics_mode: &str,
    explicit_pick: bool,
    has_more_candidates: bool,
    same_cutoff_peers: usize,
) -> bool {
    forensics_mode.eq_ignore_ascii_case("smart")
        && !explicit_pick
        && has_more_candidates
        && is_19_8khz_suspect_flac(report)
        && same_cutoff_peers < 2
}

pub fn apply_smart_19_8_policy(
    report: &mut ForensicsReport,
    forensics_mode: &str,
    same_cutoff_peers: usize,
) -> bool {
    if !forensics_mode.eq_ignore_ascii_case("smart") || !is_19_8khz_suspect_flac(report) {
        return false;
    }
    if report.md5_valid == Some(true) || same_cutoff_peers >= 2 {
        report.verdict = VerdictKind::Pass;
        report.reason = Some("Master roll-off ~19.8 kHz (verified FLAC)".to_string());
        return true;
    }
    false
}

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

async fn mark_non_terminal_jobs_failed(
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
            let cfg_init = cfg.read().unwrap().clone();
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
                let mins = cfg.read().unwrap().auto_clear_completed_mins;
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
            let cfg_snap = cfg.read().unwrap().clone();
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

async fn update_job_status(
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferPollOutcome {
    InProgress,
    Succeeded,
    Failed,
}

pub fn classify_transfer_state(state: &str) -> TransferPollOutcome {
    let lower = state.to_ascii_lowercase();
    if lower.contains("succeeded") {
        return TransferPollOutcome::Succeeded;
    }
    if lower.contains("errored")
        || lower.contains("rejected")
        || lower.contains("cancelled")
        || lower.contains("canceled")
        || lower.contains("aborted")
        || lower.contains("timedout")
        || lower.contains("failed")
        || (lower.contains("completed") && !lower.contains("succeeded"))
    {
        return TransferPollOutcome::Failed;
    }
    TransferPollOutcome::InProgress
}

async fn save_job_candidates(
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
async fn process_album_batch(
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

async fn process_single_job(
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

struct DownloadedStagingFile {
    cand: RankedCandidate,
    local_path: PathBuf,
}

enum TransferPhaseOutcome {
    Downloaded(DownloadedStagingFile),
    Failed {
        scope: TransferFailureScope,
        reason: String,
    },
    AbortedByUser,
    RateLimitedExhausted(String),
}

enum PostProcessOutcome {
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
async fn run_single_candidate_transfer(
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
async fn postprocess_downloaded_file(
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
async fn execute_job_with_candidates(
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
async fn execute_job_with_candidates_and_suspect(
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

fn locate_downloaded_file(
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
    use crate::soulseek::client::SlskdFileEntry;

    fn mk_job(id: &str, track: &str, dur_sec: i64) -> DownloadJob {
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

    #[test]
    fn terminal_transfer_state_catches_completed_aborted_and_skips_cooled_down_peers() {
        assert_eq!(classify_transfer_state("Completed, Succeeded"), TransferPollOutcome::Succeeded);
        assert_eq!(classify_transfer_state("Completed, Aborted"), TransferPollOutcome::Failed);
        assert_eq!(classify_transfer_state("Completed, Rejected"), TransferPollOutcome::Failed);
        assert_eq!(classify_transfer_state("Completed, Errored"), TransferPollOutcome::Failed);
        assert_eq!(classify_transfer_state("Aborted"), TransferPollOutcome::Failed);
        assert_eq!(classify_transfer_state("InProgress"), TransferPollOutcome::InProgress);
        assert_eq!(classify_transfer_state("Queued, Remotely"), TransferPollOutcome::InProgress);

        let cooled_cand = RankedCandidate {
            username: "paradox1977".to_string(),
            filename: "Music\\Childish Gambino\\01 - Have Some Love.flac".to_string(),
            directory: "Music\\Childish Gambino".to_string(),
            size: 20_000_000,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            bitrate_kbps: None,
            duration_sec: Some(158),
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
            peer_fake_count: 0,
            artist_match: true,
            peer_reject_count: 1,
            peer_on_cooldown: true,
            peer_unreliable: false,
            peer_shadow_banned: false,
            is_rejected_hash: false,
        };
        assert!(!is_auto_download_eligible(&cooled_cand, "Childish Gambino"));
    }

    #[test]
    fn smart_19_8_policy_accepts_verified_or_consensus_and_strict_pauses() {
        let base_report = || ForensicsReport {
            verdict: VerdictKind::Suspect,
            reason: Some(
                "SUSPECT_19_8KHZ_CUTOFF: Sharp ~19.8kHz cutoff (possible 320k transcode or lossy-beat master, review or approve)"
                    .to_string(),
            ),
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            md5_valid: Some(true),
            zero_padded_ratio: None,
            detected_cutoff_hz: Some(19_800.0),
            cliff_drop_db: Some(30.0),
            upper_floor_db: Some(-78.0),
            spectrum_bins_db: vec![-90.0; 128],
            max_freq_hz: 22_050.0,
            ..Default::default()
        };

        // Smart mode + MD5 OK -> auto-imported with soft advisory note
        let mut r1 = base_report();
        assert!(apply_smart_19_8_policy(&mut r1, "smart", 1));
        assert_eq!(r1.verdict, VerdictKind::Pass);
        assert!(r1.reason.as_deref().unwrap_or("").contains("Master roll-off ~19.8 kHz"));

        // Smart mode + unverified MD5 + 2 agreeing peers -> auto-imported
        let mut r2 = base_report();
        r2.md5_valid = None;
        assert!(!apply_smart_19_8_policy(&mut r2, "smart", 1));
        assert!(apply_smart_19_8_policy(&mut r2, "smart", 2));
        assert_eq!(r2.verdict, VerdictKind::Pass);

        // Strict mode pauses ~19.8kHz as Suspect even with MD5 OK
        let mut r3 = base_report();
        assert!(!apply_smart_19_8_policy(&mut r3, "strict", 3));
        assert_eq!(r3.verdict, VerdictKind::Suspect);

        // Consensus deferral: Smart mode + 1st peer without MD5 + more candidates -> defer to check 2nd peer
        let mut r4 = base_report();
        r4.md5_valid = None;
        assert!(should_defer_19_8_suspect_for_consensus(&r4, "smart", false, true, 1));
        assert!(!should_defer_19_8_suspect_for_consensus(&r4, "smart", true, true, 1));
        assert!(!should_defer_19_8_suspect_for_consensus(&r4, "smart", false, false, 1));
        assert!(!should_defer_19_8_suspect_for_consensus(&r4, "strict", false, true, 1));
    }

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

    #[test]
    fn prefer_non_busy_peers_avoids_busy_peer_within_same_tier() {
        let mk_cand = |user: &str, tier: u8, fallback: bool| RankedCandidate {
            username: user.to_string(),
            filename: "01 - Track.flac".to_string(),
            directory: "Dir".to_string(),
            size: 20_000_000,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            bitrate_kbps: None,
            duration_sec: Some(180),
            has_free_slot: true,
            queue_length: 0,
            upload_speed_bps: 5_000_000,
            score: 100.0,
            is_outlier_suspect: false,
            is_lossy: false,
            title_similarity: 1.0,
            duration_diff_sec: Some(0),
            is_fallback_match: fallback,
            quality_tier: tier,
            peer_fake_count: 0,
            artist_match: true,
            peer_reject_count: 0,
            peer_on_cooldown: false,
            peer_unreliable: false,
            peer_shadow_banned: false,
            is_rejected_hash: false,
        };

        let mut cands = vec![
            mk_cand("busy_tier0", 0, false),
            mk_cand("idle_tier0", 0, false),
            mk_cand("idle_tier1", 1, false),
        ];
        let mut busy = HashSet::new();
        busy.insert("busy_tier0".to_string());

        prefer_non_busy_peers(&mut cands, &busy);
        assert_eq!(cands[0].username, "idle_tier0");
        assert_eq!(cands[1].username, "busy_tier0");
        assert_eq!(cands[2].username, "idle_tier1");
    }

    #[test]
    fn filter_by_min_peer_speed_keeps_fast_and_unknown_and_drops_slow_peers() {
        let mk_speed = |user: &str, bps: i64| RankedCandidate {
            username: user.to_string(),
            filename: "01 - Track.flac".to_string(),
            directory: "Dir".to_string(),
            size: 20_000_000,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            bitrate_kbps: None,
            duration_sec: Some(180),
            has_free_slot: true,
            queue_length: 0,
            upload_speed_bps: bps,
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
        };

        let mut list = vec![
            mk_speed("fast", 500 * 1024),
            mk_speed("slow", 80 * 1024),
            mk_speed("unknown", 0),
        ];
        filter_by_min_peer_speed(&mut list, 200);
        let names: Vec<_> = list.iter().map(|c| c.username.as_str()).collect();
        assert_eq!(names, vec!["fast", "unknown"]);
    }

    #[tokio::test]
    async fn peer_coordinator_serializes_same_peer_and_allows_distinct_peers_concurrently() {
        let coord = PeerCoordinator::new();
        let active_on_peer_a = Arc::new(AtomicUsize::new(0));
        let max_concurrent_on_peer_a = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..4 {
            let c = coord.clone();
            let cur = active_on_peer_a.clone();
            let max = max_concurrent_on_peer_a.clone();
            handles.push(tokio::spawn(async move {
                let _guard = c.acquire_lane("PeerA").await;
                let now_active = cur.fetch_add(1, Ordering::SeqCst) + 1;
                max.fetch_max(now_active, Ordering::SeqCst);
                assert!(c.busy_peers().contains("peera"));
                tokio::time::sleep(Duration::from_millis(15)).await;
                cur.fetch_sub(1, Ordering::SeqCst);
            }));
        }

        // Distinct peer B must acquire immediately even while peer A is busy
        let guard_b = tokio::time::timeout(
            Duration::from_millis(200),
            coord.acquire_lane("PeerB"),
        )
        .await
        .expect("PeerB lane should not be blocked by PeerA");
        assert!(coord.busy_peers().contains("peerb"));
        drop(guard_b);

        for h in handles {
            h.await.unwrap();
        }
        assert_eq!(
            max_concurrent_on_peer_a.load(Ordering::SeqCst),
            1,
            "at most 1 active transfer per peer username"
        );
        assert!(coord.busy_peers().is_empty());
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

    #[test]
    fn active_since_handshake_timer_and_explicit_pick_patience() {
        // Track waited 60s in remote queue, then slot just opened (active_since = 2s, 0 bytes):
        // MUST NOT be killed by handshake timeout!
        assert_eq!(
            evaluate_transfer_timeouts(
                false,
                0,
                Duration::from_secs(62),
                Some(Duration::from_secs(2)),
                None,
                Duration::from_secs(62),
                false,
                false,
            ),
            None
        );

        // Once active_since exceeds 45s with 0 bytes, handshake timeout fires
        assert_eq!(
            evaluate_transfer_timeouts(
                false,
                0,
                Duration::from_secs(106),
                Some(Duration::from_secs(46)),
                None,
                Duration::from_secs(106),
                false,
                false,
            ),
            Some(TransferTimeoutReason::HandshakeStuck)
        );

        // Explicit pick queued for 120s is NOT auto-killed (patience window = 600s)
        assert_eq!(
            evaluate_transfer_timeouts(
                true,
                0,
                Duration::from_secs(120),
                None,
                None,
                Duration::from_secs(120),
                true,
                true,
            ),
            None
        );

        // Auto-queued for 95s IS timed out
        assert_eq!(
            evaluate_transfer_timeouts(
                true,
                0,
                Duration::from_secs(95),
                None,
                None,
                Duration::from_secs(95),
                false,
                false,
            ),
            Some(TransferTimeoutReason::QueuedTooLong)
        );

        // Absolute 15-minute transfer cap always triggers
        assert_eq!(
            evaluate_transfer_timeouts(
                false,
                5_000_000,
                Duration::from_secs(ABSOLUTE_TRANSFER_CAP_SECS + 1),
                Some(Duration::from_secs(901)),
                None,
                Duration::from_secs(1),
                false,
                true,
            ),
            Some(TransferTimeoutReason::AbsoluteCap)
        );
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
    fn swap_matrix_rejects_corrupt_fake_transcode_fake_24bit_and_lower_dr() {
        // 1. Corrupt Candidate B rejected against clean Candidate A
        let clean_flac = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            dr_score: Some(9.0),
            ..Default::default()
        };
        let corrupt_flac = ForensicsReport {
            verdict: VerdictKind::Fail,
            codec: "flac".to_string(),
            bit_depth: Some(24),
            sample_rate: Some(96000),
            integrity_status: Some("corrupt".to_string()),
            ..Default::default()
        };
        match evaluate_swap_matrix(&clean_flac, &corrupt_flac) {
            SwapDecision::Reject { is_fake_strike, .. } => assert!(is_fake_strike),
            other => panic!("expected corrupt reject, got {:?}", other),
        }

        // 2. Fake MP3-in-FLAC rejected against clean 320k MP3
        let clean_mp3 = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "mp3".to_string(),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            ..Default::default()
        };
        let fake_flac = ForensicsReport {
            verdict: VerdictKind::Fail,
            reason: Some("FAKE_TRANSCODE: hard 16kHz shelf".to_string()),
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            ..Default::default()
        };
        match evaluate_swap_matrix(&clean_mp3, &fake_flac) {
            SwapDecision::Reject { is_fake_strike, .. } => assert!(is_fake_strike),
            other => panic!("expected fake transcode reject, got {:?}", other),
        }
        // Genuine soft_high_end FLAC beats clean MP3
        let soft_flac = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("no_md5_crc_ok".to_string()),
            soft_high_end: Some(true),
            ..Default::default()
        };
        assert!(matches!(
            evaluate_swap_matrix(&clean_mp3, &soft_flac),
            SwapDecision::Accept { .. }
        ));

        // 3. True 24-bit beats zero-padded fake 24-bit (even if verdict were Pass)
        let true_24 = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(24),
            sample_rate: Some(96000),
            integrity_status: Some("ok".to_string()),
            fake_24bit: Some(false),
            upsampled: Some(false),
            dr_score: Some(10.0),
            ..Default::default()
        };
        let padded_24 = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(24),
            sample_rate: Some(96000),
            integrity_status: Some("ok".to_string()),
            fake_24bit: Some(true),
            ..Default::default()
        };
        match evaluate_swap_matrix(&true_24, &padded_24) {
            SwapDecision::Reject { is_fake_strike, .. } => assert!(is_fake_strike),
            other => panic!("expected fake 24-bit reject, got {:?}", other),
        }

        // 4. Higher DR wins equal-tier tie (and lower DR is rejected without fake strike)
        let brickwalled_flac = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            dr_score: Some(5.0),
            ..Default::default()
        };
        let dynamic_flac = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            dr_score: Some(11.0),
            ..Default::default()
        };
        match evaluate_swap_matrix(&dynamic_flac, &brickwalled_flac) {
            SwapDecision::Reject {
                is_fake_strike,
                reason,
            } => {
                assert!(!is_fake_strike, "DR regression must not count as fake strike");
                assert!(reason.contains("dynamic range"));
            }
            other => panic!("expected brickwalled DR reject, got {:?}", other),
        }
        assert!(matches!(
            evaluate_swap_matrix(&brickwalled_flac, &dynamic_flac),
            SwapDecision::Accept { .. }
        ));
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
