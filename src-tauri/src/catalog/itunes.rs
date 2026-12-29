use anyhow::Result;
use governor::{Quota, RateLimiter};
use serde::Deserialize;
use std::collections::VecDeque;
use std::num::NonZeroU32;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

type SharedLimiter = Arc<
    RateLimiter<
        governor::state::NotKeyed,
        governor::state::InMemoryState,
        governor::clock::DefaultClock,
    >,
>;

const ITUNES_MAX_REQ_PER_MIN: usize = 18;
const ITUNES_SOFT_RESERVE_HEADROOM: usize = 2;
const ITUNES_WINDOW: Duration = Duration::from_secs(60);

/// Sliding-window + `governor` rate guard strictly enforcing `<= 18 req/min` across all
/// iTunes Search/Lookup traffic so Crate never triggers Apple's silent `20/min` throttle.
#[derive(Clone)]
pub struct ItunesRateGuard {
    limiter: SharedLimiter,
    window: Arc<Mutex<VecDeque<Instant>>>,
}

impl ItunesRateGuard {
    pub fn new() -> Self {
        let quota = Quota::per_minute(NonZeroU32::new(ITUNES_MAX_REQ_PER_MIN as u32).unwrap())
            .allow_burst(NonZeroU32::new(6).unwrap());
        Self {
            limiter: Arc::new(RateLimiter::direct(quota)),
            window: Arc::new(Mutex::new(VecDeque::with_capacity(ITUNES_MAX_REQ_PER_MIN))),
        }
    }

    fn prune_expired(q: &mut VecDeque<Instant>, now: Instant) {
        while let Some(&front) = q.front() {
            if now.saturating_duration_since(front) >= ITUNES_WINDOW {
                q.pop_front();
            } else {
                break;
            }
        }
    }

    /// Wait until an iTunes request slot is safely available inside the `<= 18 req/min` window.
    pub async fn acquire(&self) {
        loop {
            let wait_dur = {
                let mut guard = self.window.lock().unwrap_or_else(|e| e.into_inner());
                let now = Instant::now();
                Self::prune_expired(&mut guard, now);
                if guard.len() < ITUNES_MAX_REQ_PER_MIN {
                    guard.push_back(now);
                    None
                } else {
                    let oldest = *guard.front().unwrap();
                    let elapsed = now.saturating_duration_since(oldest);
                    Some(
                        ITUNES_WINDOW
                            .saturating_sub(elapsed)
                            .saturating_add(Duration::from_millis(25)),
                    )
                }
            };
            match wait_dur {
                None => {
                    self.limiter.until_ready().await;
                    return;
                }
                Some(dur) => {
                    tokio::time::sleep(dur).await;
                }
            }
        }
    }

    /// Non-blocking peek that checks whether soft-enrichment budget is available
    /// without consuming a slot.
    pub fn has_soft_budget(&self) -> bool {
        let mut guard = self.window.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        Self::prune_expired(&mut guard, now);
        guard.len() < ITUNES_MAX_REQ_PER_MIN.saturating_sub(ITUNES_SOFT_RESERVE_HEADROOM)
    }

    /// Non-blocking soft check for optional/speculative iTunes enrichment (e.g. search Chunk 3).
    /// Returns `false` immediately when the rolling window is near capacity, leaving headroom
    /// for interactive artist/album lookups.
    pub fn try_acquire_soft(&self) -> bool {
        let mut guard = self.window.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        Self::prune_expired(&mut guard, now);
        if guard.len() >= ITUNES_MAX_REQ_PER_MIN.saturating_sub(ITUNES_SOFT_RESERVE_HEADROOM) {
            return false;
        }
        if self.limiter.check().is_err() {
            return false;
        }
        guard.push_back(now);
        true
    }
}

pub fn shared_itunes_guard() -> &'static ItunesRateGuard {
    static GUARD: OnceLock<ItunesRateGuard> = OnceLock::new();
    GUARD.get_or_init(ItunesRateGuard::new)
}

#[derive(Clone)]
pub struct ItunesClient {
    http: reqwest::Client,
    guard: ItunesRateGuard,
}

impl ItunesClient {
    pub fn new(http: reqwest::Client) -> Self {
        Self {
            http,
            guard: shared_itunes_guard().clone(),
        }
    }

    pub fn has_soft_budget(&self) -> bool {
        self.guard.has_soft_budget()
    }

    #[allow(dead_code)]
    pub async fn search_albums(&self, q: &str) -> Result<Vec<ItunesItem>> {
        self.guard.acquire().await;
        self.search_albums_without_guard(q).await
    }

    pub async fn search_albums_if_budget(&self, q: &str) -> Result<Option<Vec<ItunesItem>>> {
        if !self.guard.try_acquire_soft() {
            return Ok(None);
        }
        Ok(Some(self.search_albums_without_guard(q).await?))
    }

    async fn search_albums_without_guard(&self, q: &str) -> Result<Vec<ItunesItem>> {
        let url = format!(
            "https://itunes.apple.com/search?term={}&media=music&entity=album&limit=10",
            urlencoding::encode(q)
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }

    pub async fn search_songs(&self, q: &str, limit: usize) -> Result<Vec<ItunesItem>> {
        self.guard.acquire().await;
        let url = format!(
            "https://itunes.apple.com/search?term={}&media=music&entity=song&limit={}&country=us",
            urlencoding::encode(q),
            limit.clamp(1, 25)
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }

    pub async fn search_artists(&self, q: &str, limit: usize) -> Result<Vec<ItunesItem>> {
        self.guard.acquire().await;
        let url = format!(
            "https://itunes.apple.com/search?term={}&media=music&entity=musicArtist&limit={}&country=us",
            urlencoding::encode(q),
            limit.clamp(1, 25)
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }

    pub async fn lookup_artist_albums(&self, artist_id: &str) -> Result<Vec<ItunesItem>> {
        self.guard.acquire().await;
        let url = format!(
            "https://itunes.apple.com/lookup?id={}&entity=album&limit=200&country=us",
            urlencoding::encode(artist_id.trim())
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }

    pub async fn lookup_album(&self, id: &str) -> Result<Vec<ItunesItem>> {
        self.guard.acquire().await;
        let url = format!(
            "https://itunes.apple.com/lookup?id={}&entity=song",
            urlencoding::encode(id)
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }

    pub async fn lookup_track(&self, id: &str) -> Result<Vec<ItunesItem>> {
        self.guard.acquire().await;
        let url = format!(
            "https://itunes.apple.com/lookup?id={}&country=us",
            urlencoding::encode(id)
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }
}

#[derive(Debug, Deserialize)]
struct ItunesResponse {
    #[serde(default)]
    results: Vec<ItunesItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItunesItem {
    pub wrapper_type: Option<String>,
    pub artist_id: Option<u64>,
    pub collection_id: Option<u64>,
    pub track_id: Option<u64>,
    pub artist_name: Option<String>,
    pub artist_link_url: Option<String>,
    pub collection_name: Option<String>,
    pub collection_type: Option<String>,
    pub collection_view_url: Option<String>,
    #[allow(dead_code)]
    pub primary_genre_name: Option<String>,
    pub track_name: Option<String>,
    pub artwork_url100: Option<String>,
    pub release_date: Option<String>,
    pub track_count: Option<i64>,
    pub track_number: Option<i64>,
    pub disc_number: Option<i64>,
    pub track_time_millis: Option<i64>,
    pub preview_url: Option<String>,
    pub collection_explicitness: Option<String>,
    pub track_explicitness: Option<String>,
}

pub fn upscale_itunes_artwork(url: Option<&str>) -> Option<String> {
    url.map(|u| u.replace("100x100bb", "1000x1000bb"))
}

pub fn upscale_itunes_artwork_600(url: Option<&str>) -> Option<String> {
    url.map(|u| u.replace("100x100bb", "600x600bb"))
}

#[cfg(test)]
pub fn parse_itunes_artist_lookup(json_body: &str) -> Result<(Option<ItunesItem>, Vec<ItunesItem>)> {
    let parsed: ItunesResponse = serde_json::from_str(json_body)?;
    let mut artist: Option<ItunesItem> = None;
    let mut collections = Vec::new();
    for item in parsed.results {
        match item.wrapper_type.as_deref() {
            Some("artist") => {
                if artist.is_none() {
                    artist = Some(item);
                }
            }
            Some("collection") => {
                if item.collection_id.is_some() && item.collection_name.is_some() {
                    collections.push(item);
                }
            }
            _ => {}
        }
    }
    Ok((artist, collections))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn itunes_soft_guard_enforces_headroom_within_18_per_min_window() {
        let guard = ItunesRateGuard::new();
        let mut accepted = 0usize;
        for _ in 0..25 {
            if guard.try_acquire_soft() {
                accepted += 1;
            }
        }
        assert!(
            accepted > 0 && accepted <= ITUNES_MAX_REQ_PER_MIN - ITUNES_SOFT_RESERVE_HEADROOM,
            "soft guard must cap bursts strictly below 18/min (accepted={})",
            accepted
        );
    }
}
