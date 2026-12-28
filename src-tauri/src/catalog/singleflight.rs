use anyhow::{anyhow, Result};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

type InflightReceiver<V> = watch::Receiver<Option<std::result::Result<V, String>>>;

/// In-process async Singleflight request coalescer.
///
/// Concurrent callers requesting the same `key` share ONE underlying async execution
/// and receive a cloned result once it settles. Cancellation-safe: if the leader task
/// is cancelled or panics before producing a result, the entry is cleaned up on drop
/// and waiting followers automatically retry.
pub struct Singleflight<V> {
    inflight: Arc<Mutex<HashMap<String, InflightReceiver<V>>>>,
}

impl<V> Clone for Singleflight<V> {
    fn clone(&self) -> Self {
        Self {
            inflight: self.inflight.clone(),
        }
    }
}

impl<V> Default for Singleflight<V> {
    fn default() -> Self {
        Self::new()
    }
}

impl<V> Singleflight<V> {
    pub fn new() -> Self {
        Self {
            inflight: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

struct InflightCleanupGuard<V> {
    inflight: Arc<Mutex<HashMap<String, InflightReceiver<V>>>>,
    key: String,
    active: bool,
}

impl<V> InflightCleanupGuard<V> {
    fn remove_now(&mut self) {
        if self.active {
            self.active = false;
            if let Ok(mut map) = self.inflight.lock() {
                map.remove(&self.key);
            }
        }
    }
}

impl<V> Drop for InflightCleanupGuard<V> {
    fn drop(&mut self) {
        self.remove_now();
    }
}

impl<V: Clone + Send + Sync + 'static> Singleflight<V> {
    /// Execute `work` at most once concurrently for `key`.
    /// Any concurrent callers with the same `key` await the in-flight execution
    /// and receive a clone of its result.
    pub async fn do_work<F, Fut>(&self, key: &str, mut work: F) -> Result<V>
    where
        F: FnMut() -> Fut,
        Fut: Future<Output = Result<V>>,
    {
        loop {
            let role = {
                let mut map = self
                    .inflight
                    .lock()
                    .map_err(|_| anyhow!("singleflight mutex poisoned"))?;
                if let Some(rx) = map.get(key) {
                    Err(rx.clone())
                } else {
                    let (tx, rx) = watch::channel(None);
                    map.insert(key.to_string(), rx);
                    Ok(tx)
                }
            };

            match role {
                Ok(tx) => {
                    let mut cleanup = InflightCleanupGuard {
                        inflight: self.inflight.clone(),
                        key: key.to_string(),
                        active: true,
                    };
                    let outcome = work().await;
                    let shared: std::result::Result<V, String> = match &outcome {
                        Ok(val) => Ok(val.clone()),
                        Err(err) => Err(err.to_string()),
                    };
                    // Remove key before notifying followers so post-completion arrivals start fresh.
                    cleanup.remove_now();
                    let _ = tx.send(Some(shared));
                    return outcome;
                }
                Err(mut rx) => {
                    match rx.wait_for(|slot| slot.is_some()).await {
                        Ok(slot_ref) => {
                            if let Some(res) = slot_ref.as_ref() {
                                return match res {
                                    Ok(v) => Ok(v.clone()),
                                    Err(msg) => Err(anyhow!("{}", msg)),
                                };
                            }
                        }
                        Err(_) => {
                            // Leader dropped/cancelled without sending; loop to retry cleanly.
                            continue;
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[tokio::test]
    async fn singleflight_coalesces_concurrent_callers_into_one_execution() {
        let sf = Singleflight::<String>::new();
        let exec_count = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..10 {
            let sf_c = sf.clone();
            let count_c = exec_count.clone();
            handles.push(tokio::spawn(async move {
                sf_c.do_work("artist:playboi-carti", || {
                    let count = count_c.clone();
                    async move {
                        count.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        Ok("Playboi Carti".to_string())
                    }
                })
                .await
            }));
        }

        for h in handles {
            let val = h.await.unwrap().unwrap();
            assert_eq!(val, "Playboi Carti");
        }
        assert_eq!(
            exec_count.load(Ordering::SeqCst),
            1,
            "all 10 concurrent callers must collapse into exactly 1 execution"
        );

        // Subsequent call after settlement executes fresh rather than caching forever.
        let second = sf
            .do_work("artist:playboi-carti", || {
                let count = exec_count.clone();
                async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    Ok("Playboi Carti Refreshed".to_string())
                }
            })
            .await
            .unwrap();
        assert_eq!(second, "Playboi Carti Refreshed");
        assert_eq!(exec_count.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn singleflight_recovers_if_leader_is_aborted() {
        let sf = Singleflight::<u32>::new();
        let started = Arc::new(tokio::sync::Notify::new());
        let exec_count = Arc::new(AtomicUsize::new(0));

        let sf_leader = sf.clone();
        let started_leader = started.clone();
        let count_leader = exec_count.clone();
        let leader = tokio::spawn(async move {
            sf_leader
                .do_work("cancel-key", || {
                    let s = started_leader.clone();
                    let c = count_leader.clone();
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        s.notify_one();
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        Ok(1u32)
                    }
                })
                .await
        });

        started.notified().await;

        let sf_follower = sf.clone();
        let count_follower = exec_count.clone();
        let follower = tokio::spawn(async move {
            sf_follower
                .do_work("cancel-key", || {
                    let c = count_follower.clone();
                    async move {
                        c.fetch_add(1, Ordering::SeqCst);
                        Ok(2u32)
                    }
                })
                .await
        });

        tokio::time::sleep(Duration::from_millis(15)).await;
        leader.abort();

        let res = follower.await.unwrap().unwrap();
        assert_eq!(res, 2);
        assert_eq!(exec_count.load(Ordering::SeqCst), 2);
    }
}
