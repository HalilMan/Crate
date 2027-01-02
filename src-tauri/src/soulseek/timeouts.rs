use std::time::Duration;

pub const ABSOLUTE_TRANSFER_CAP_SECS: u64 = 15 * 60;
pub const HANDSHAKE_TIMEOUT_SECS: u64 = 45;
pub const QUEUED_TIMEOUT_AUTO_SECS: u64 = 90;
pub const QUEUED_TIMEOUT_EXPLICIT_SECS: u64 = 10 * 60;
pub const QUEUED_VS_FREE_TIMEOUT_SECS: u64 = 45;
pub const LOW_SPEED_TIMEOUT_SECS: u64 = 30;
pub const STALL_TIMEOUT_SECS: u64 = 30;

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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::soulseek::orchestrator::is_auto_download_eligible;
    use crate::soulseek::ranker::RankedCandidate;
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
}
