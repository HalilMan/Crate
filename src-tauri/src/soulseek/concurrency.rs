use crate::config::AppConfig;
use crate::soulseek::client::{SharedSearchLimiter, SlskdClient, SlskdUserTransfers};
use crate::soulseek::daemon::SlskdManager;
use crate::soulseek::ranker::RankedCandidate;
use parking_lot::RwLock;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{watch, Mutex, Notify, OwnedMutexGuard};

/// Serializes active `slskd` downloads per peer username (at most 1 active transfer per peer
/// across album packs, Pick Source, and Soulseek Direct).
#[derive(Clone, Default)]
pub struct PeerCoordinator {
    lanes: Arc<parking_lot::Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    active_usernames: Arc<parking_lot::Mutex<HashMap<String, usize>>>,
}

pub struct PeerLaneGuard {
    guard: Option<OwnedMutexGuard<()>>,
    key: String,
    lanes: Arc<parking_lot::Mutex<HashMap<String, Arc<Mutex<()>>>>>,
    active_usernames: Arc<parking_lot::Mutex<HashMap<String, usize>>>,
}

impl Drop for PeerLaneGuard {
    fn drop(&mut self) {
        // Release OwnedMutexGuard first so its Arc<Mutex<()>> refcount drops before pruning idle lanes.
        self.guard.take();
        {
            let mut active = self.active_usernames.lock();
            if let Some(cnt) = active.get_mut(&self.key) {
                if *cnt <= 1 {
                    active.remove(&self.key);
                } else {
                    *cnt -= 1;
                }
            }
        }
        let mut lanes = self.lanes.lock();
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
            let mut map = self.lanes.lock();
            map.entry(key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(())))
                .clone()
        };
        let guard = lane.lock_owned().await;
        {
            let mut active = self.active_usernames.lock();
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

pub(super) struct ActiveTransferGuard {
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
                    let cfg_snap = cfg.read().clone();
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

    pub(super) fn register_active(&self) -> (ActiveTransferGuard, watch::Receiver<Arc<Vec<SlskdUserTransfers>>>) {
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

#[derive(Clone)]
pub(super) struct DynamicWorkerPool {
    active: Arc<AtomicUsize>,
    notify: Arc<Notify>,
    cfg: Arc<RwLock<AppConfig>>,
}

pub(super) struct WorkerPermit {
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
    pub(super) fn new(cfg: Arc<RwLock<AppConfig>>) -> Self {
        Self {
            active: Arc::new(AtomicUsize::new(0)),
            notify: Arc::new(Notify::new()),
            cfg,
        }
    }

    pub(super) fn limit(&self) -> usize {
        self.cfg
            .read()
            .max_concurrent_downloads
            .clamp(1, 4)
    }

    pub(super) fn has_capacity(&self) -> bool {
        self.active.load(Ordering::Acquire) < self.limit()
    }

    pub(super) async fn acquire(&self) -> WorkerPermit {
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
