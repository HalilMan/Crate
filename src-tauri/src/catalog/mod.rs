pub mod deezer;
pub mod itunes;
pub mod musicbrainz;
pub mod playlist;
pub mod preview;

use crate::db::provider_map::{
    find_artist_mapping_by_deezer_id, find_artist_mapping_by_itunes_id,
    get_artist_provider_mapping, upsert_artist_provider_mapping, ArtistProviderMapping,
};
use crate::db::Database;
use crate::library::pairs::{load_all_album_pairs, strip_edition_suffix};
use crate::missing::diff::{
    album_titles_compatible, fuzzy_similarity, is_likely_same_title, normalize_title,
    strip_album_scoped_variants,
};
use anyhow::Result;
use chrono::{NaiveDate, Utc};
use deezer::DeezerClient;
use futures_util::future::join_all;
use itunes::{upscale_itunes_artwork, upscale_itunes_artwork_600, ItunesClient};
use musicbrainz::MusicBrainzClient;
use regex::Regex;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::broadcast;

const CATALOG_HTTP_TIMEOUT: Duration = Duration::from_secs(5);
const CATALOG_HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const CATALOG_REQ_TIMEOUT: Duration = Duration::from_secs(4);
const CATALOG_DEEZER_PARALLEL_TIMEOUT: Duration = Duration::from_millis(2500);
const CATALOG_MB_TIMEOUT: Duration = Duration::from_secs(3);
const CATALOG_ARTIST_BG_HYDRATE_LIMIT: usize = 12;

pub const ALBUM_DETAIL_TTL_SECS: i64 = 7 * 24 * 3600;
pub const ALBUM_DETAIL_RECENT_TTL_SECS: i64 = 24 * 3600;
pub const ARTIST_DETAIL_TTL_SECS: i64 = 24 * 3600;
pub const ARTIST_RESOLVE_TTL_SECS: i64 = 7 * 24 * 3600;
pub const SEARCH_CACHE_TTL_SECS: i64 = 6 * 3600;
pub const EXPLORE_CACHE_KEY: &str = "catalog:explore_v1";
const EXPLORE_TTL_SECS: i64 = 6 * 3600;
const DEEZER_CHART_FALLBACK_KEY: &str = "catalog:deezer_chart_fallback_v1";
const DEEZER_CHART_FALLBACK_TTL_SECS: i64 = 6 * 3600;

fn norm_cache_segment(s: &str) -> String {
    s.trim().to_ascii_lowercase()
}

pub(crate) fn album_detail_cache_key(provider: &str, id: &str) -> String {
    format!(
        "album_detail:{}:{}",
        norm_cache_segment(provider),
        norm_cache_segment(id)
    )
}

pub(crate) fn artist_detail_cache_key(provider: &str, id: &str) -> String {
    format!(
        "artist_detail_v2:{}:{}",
        norm_cache_segment(provider),
        norm_cache_segment(id)
    )
}

pub(crate) fn artist_resolve_cache_key(name: &str) -> String {
    format!("artist_resolve:{}", normalize_title(name))
}

pub(crate) fn search_cache_key(query: &str) -> String {
    let norm = query
        .trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    format!("search_v1:{}", norm)
}

fn album_detail_ttl_secs(release_date: Option<&str>) -> i64 {
    if let Some(raw) = release_date {
        let prefix = raw.trim().get(..10).unwrap_or(raw.trim());
        if let Ok(d) = chrono::NaiveDate::parse_from_str(prefix, "%Y-%m-%d") {
            let age_days = (Utc::now().date_naive() - d).num_days();
            if (0..=60).contains(&age_days) {
                return ALBUM_DETAIL_RECENT_TTL_SECS;
            }
        }
    }
    ALBUM_DETAIL_TTL_SECS
}

struct CachedEntry {
    payload_json: String,
    is_stale: bool,
}

async fn fetch_with_timeout<T>(dur: Duration, fut: impl Future<Output = Result<T>>) -> Option<T> {
    tokio::time::timeout(dur, fut).await.ok()?.ok()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogArtistResult {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub image_url: Option<String>,
    pub local_artist_id: Option<i64>,
    pub in_library: bool,
    pub track_discography: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogAlbumResult {
    pub provider: String,
    pub id: String,
    pub title: String,
    pub artist_id: String,
    pub artist_name: String,
    pub cover_url: Option<String>,
    pub release_type: String,
    pub release_date: Option<String>,
    pub track_count: Option<i64>,
    pub explicit: bool,
    pub local_album_id: Option<i64>,
    pub owned_tracks: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub itunes_collection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apple_music_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deezer_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogTrackResult {
    pub provider: String,
    pub id: String,
    pub title: String,
    pub artist_name: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artists: Vec<String>,
    pub album_id: String,
    pub album_title: String,
    pub cover_url: Option<String>,
    pub duration_ms: i64,
    pub track_number: i64,
    pub disc_number: i64,
    pub isrc: Option<String>,
    pub preview_url: Option<String>,
    pub explicit: bool,
    pub local_track_id: Option<i64>,
    pub local_quality_tier: Option<String>,
    pub local_codec: Option<String>,
    #[serde(default)]
    pub shared_from_album_id: Option<i64>,
    #[serde(default)]
    pub shared_from_album_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogSearchResponse {
    pub query: String,
    pub corrected_query: Option<String>,
    pub artists: Vec<CatalogArtistResult>,
    pub albums: Vec<CatalogAlbumResult>,
    pub tracks: Vec<CatalogTrackResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogArtistDetail {
    pub artist: CatalogArtistResult,
    pub albums: Vec<CatalogAlbumResult>,
    pub eps: Vec<CatalogAlbumResult>,
    pub singles: Vec<CatalogAlbumResult>,
    pub extras: Vec<CatalogAlbumResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogAlbumDetail {
    pub album: CatalogAlbumResult,
    pub tracks: Vec<CatalogTrackResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HomeRecommendationItem {
    pub provider: String,
    pub id: String,
    pub title: String,
    pub artist_id: String,
    pub artist_name: String,
    pub cover_url: Option<String>,
    pub release_type: String,
    pub release_date: Option<String>,
    pub track_count: Option<i64>,
    pub explicit: bool,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HomeRecommendationsResponse {
    pub generated_at: i64,
    pub recommended: Vec<HomeRecommendationItem>,
    pub discography_gaps: Vec<HomeRecommendationItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExploreArtistItem {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub image_url: Option<String>,
    pub reason: String,
    pub local_artist_id: Option<i64>,
    pub in_library: bool,
    pub track_discography: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExploreResponse {
    pub generated_at: i64,
    pub albums_for_you: Vec<HomeRecommendationItem>,
    pub artists_to_explore: Vec<ExploreArtistItem>,
    pub new_releases: Vec<HomeRecommendationItem>,
    pub heavy_rotation: Vec<HomeRecommendationItem>,
    pub discography_gaps: Vec<HomeRecommendationItem>,
    #[serde(default)]
    pub seed_artists: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ScoredRecommendation {
    pub item: HomeRecommendationItem,
    pub score: f64,
    pub from_heavy_rotation: bool,
    pub seed_key: Option<String>,
}

/// Canonical `(artist, base_album_title)` key used for edition-aware ownership
/// and deduplication across Explore and Radar.
pub fn canonical_album_key(artist: &str, title: &str) -> String {
    format!("{}::{}", normalize_title(artist), strip_edition_suffix(title))
}

/// Dynamic New Releases cutoff date (`today - 180 days`, formatted `YYYY-MM-DD`).
pub fn new_releases_cutoff_date(today: NaiveDate) -> String {
    (today - chrono::Duration::days(180))
        .format("%Y-%m-%d")
        .to_string()
}

/// Rank scored recommendation candidates with greedy diversity reranking:
/// - Applies `+6.0` bonus for full albums (`release_type == "album"`) over EPs
/// - Excludes already-owned albums (by catalog ID, exact key, or edition-stripped base key)
/// - Deduplicates by catalog ID and edition-stripped base key
/// - Enforces caps: `<= 2` per artist and `<= 4` per seed
/// - Avoids consecutive cards from the same artist when alternatives exist
pub fn rank_explore_candidates(
    candidates: Vec<ScoredRecommendation>,
    owned_album_keys: &HashSet<String>,
    owned_catalog_ids: &HashSet<String>,
    limit: usize,
) -> Vec<HomeRecommendationItem> {
    if limit == 0 || candidates.is_empty() {
        return Vec::new();
    }

    let mut prepared: Vec<(HomeRecommendationItem, f64, String, Option<String>)> = candidates
        .into_iter()
        .map(|c| {
            let format_bonus = if c.item.release_type.eq_ignore_ascii_case("album") {
                6.0
            } else {
                0.0
            };
            let eff_score = c.score + format_bonus;
            let artist_key = normalize_title(&c.item.artist_name);
            (c.item, eff_score, artist_key, c.seed_key)
        })
        .collect();

    prepared.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.0.release_date.cmp(&a.0.release_date))
            .then_with(|| a.0.title.to_lowercase().cmp(&b.0.title.to_lowercase()))
    });

    // Deduplicate and filter owned before greedy diversity selection
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut pool: Vec<(HomeRecommendationItem, f64, String, Option<String>)> = Vec::new();
    for entry in prepared {
        let item = &entry.0;
        if owned_catalog_ids.contains(&item.id) {
            continue;
        }
        let exact_key = format!(
            "{}::{}",
            normalize_title(&item.artist_name),
            normalize_title(&item.title)
        );
        let base_key = canonical_album_key(&item.artist_name, &item.title);
        if owned_album_keys.contains(&base_key) || owned_album_keys.contains(&exact_key) {
            continue;
        }
        if !seen_ids.insert(item.id.clone()) || !seen_keys.insert(base_key) {
            continue;
        }
        pool.push(entry);
    }

    let mut out: Vec<HomeRecommendationItem> = Vec::with_capacity(limit.min(pool.len()));
    let mut artist_counts: HashMap<String, usize> = HashMap::new();
    let mut seed_counts: HashMap<String, usize> = HashMap::new();
    let mut last_artist: Option<String> = None;

    while out.len() < limit && !pool.is_empty() {
        let mut chosen_idx: Option<usize> = None;
        let mut fallback_idx: Option<usize> = None;

        for (idx, (_, _, artist_key, seed_key)) in pool.iter().enumerate() {
            if artist_counts.get(artist_key).copied().unwrap_or(0) >= 2 {
                continue;
            }
            if let Some(sk) = seed_key {
                if seed_counts.get(sk).copied().unwrap_or(0) >= 4 {
                    continue;
                }
            }
            if fallback_idx.is_none() {
                fallback_idx = Some(idx);
            }
            if last_artist.as_deref() != Some(artist_key.as_str()) {
                chosen_idx = Some(idx);
                break;
            }
        }

        let Some(pick) = chosen_idx.or(fallback_idx) else {
            break;
        };
        let (item, _, artist_key, seed_key) = pool.remove(pick);
        *artist_counts.entry(artist_key.clone()).or_insert(0) += 1;
        if let Some(sk) = seed_key {
            *seed_counts.entry(sk).or_insert(0) += 1;
        }
        last_artist = Some(artist_key);
        out.push(item);
    }

    out
}

/// Deduplicate album IDs and edition-stripped base keys across Explore sections
/// in strict priority order:
/// `new_releases` -> `heavy_rotation` -> `albums_for_you` -> `discography_gaps`.
pub fn dedupe_explore_sections(
    new_releases: &mut Vec<HomeRecommendationItem>,
    heavy_rotation: &mut Vec<HomeRecommendationItem>,
    albums_for_you: &mut Vec<HomeRecommendationItem>,
    discography_gaps: &mut Vec<HomeRecommendationItem>,
) {
    let mut used_ids: HashSet<String> = HashSet::new();
    let mut used_keys: HashSet<String> = HashSet::new();

    let mut retain_unique = |list: &mut Vec<HomeRecommendationItem>| {
        list.retain(|item| {
            let base_key = canonical_album_key(&item.artist_name, &item.title);
            let id_new = !used_ids.contains(&item.id);
            let key_new = !used_keys.contains(&base_key);
            if id_new && key_new {
                used_ids.insert(item.id.clone());
                used_keys.insert(base_key);
                true
            } else {
                false
            }
        });
    };

    retain_unique(new_releases);
    retain_unique(heavy_rotation);
    retain_unique(albums_for_you);
    retain_unique(discography_gaps);
}

static RECOMMENDATION_ROTATION_COUNTER: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// Interleave recommendations across distinct artists so adjacent cards feature
/// different artists, then rotate by `seed` so each new session or refresh surfaces
/// fresh records rather than locking on the same first two covers.
pub fn rotate_recommendations(
    items: Vec<HomeRecommendationItem>,
    seed: u64,
) -> Vec<HomeRecommendationItem> {
    if items.len() <= 1 {
        return items;
    }

    let mut artist_order: Vec<String> = Vec::new();
    let mut buckets: HashMap<String, Vec<HomeRecommendationItem>> = HashMap::new();
    for item in items {
        let key = normalize_title(&item.artist_name);
        if !buckets.contains_key(&key) {
            artist_order.push(key.clone());
        }
        buckets.entry(key).or_default().push(item);
    }

    let mut interleaved: Vec<HomeRecommendationItem> = Vec::new();
    let mut round = 0usize;
    loop {
        let mut pushed = false;
        for key in &artist_order {
            if let Some(list) = buckets.get(key) {
                if round < list.len() {
                    interleaved.push(list[round].clone());
                    pushed = true;
                }
            }
        }
        if !pushed {
            break;
        }
        round += 1;
    }

    let len = interleaved.len();
    if len > 1 && seed > 0 {
        let mut shift = ((seed as usize) * 5) % len;
        if shift == 0 {
            shift = (seed as usize) % len;
            if shift == 0 {
                shift = 1;
            }
        }
        interleaved.rotate_left(shift);
    }
    interleaved
}

pub fn filter_unowned_recommendations(
    items: Vec<HomeRecommendationItem>,
    owned_album_keys: &HashSet<String>,
    owned_catalog_ids: &HashSet<String>,
    limit: usize,
) -> Vec<HomeRecommendationItem> {
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if owned_catalog_ids.contains(&item.id) {
            continue;
        }
        let exact_key = format!(
            "{}::{}",
            normalize_title(&item.artist_name),
            normalize_title(&item.title)
        );
        let base_key = canonical_album_key(&item.artist_name, &item.title);
        if owned_album_keys.contains(&base_key) || owned_album_keys.contains(&exact_key) {
            continue;
        }
        if !seen_ids.insert(item.id.clone()) || !seen_keys.insert(base_key) {
            continue;
        }
        out.push(item);
        if out.len() >= limit {
            break;
        }
    }
    out
}

#[derive(Clone)]
pub struct CatalogService {
    pub db: Database,
    pub deezer: DeezerClient,
    pub mb: MusicBrainzClient,
    pub itunes: ItunesClient,
    inflight_refreshes: Arc<Mutex<HashSet<String>>>,
    interactive_inflight: Arc<AtomicUsize>,
    events_tx: Option<broadcast::Sender<serde_json::Value>>,
}

pub struct InteractivePriorityGuard {
    counter: Arc<AtomicUsize>,
}

impl Drop for InteractivePriorityGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::Release);
    }
}

struct InflightGuard {
    set: Arc<Mutex<HashSet<String>>>,
    key: String,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.set.lock() {
            guard.remove(&self.key);
        }
    }
}

impl CatalogService {
    pub fn new(db: Database) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("Crate/2.3 (local-music-manager)")
            .connect_timeout(CATALOG_HTTP_CONNECT_TIMEOUT)
            .timeout(CATALOG_HTTP_TIMEOUT)
            .build()
            .unwrap_or_default();
        Self {
            db,
            deezer: DeezerClient::new(http.clone()),
            mb: MusicBrainzClient::new(http.clone()),
            itunes: ItunesClient::new(http),
            inflight_refreshes: Arc::new(Mutex::new(HashSet::new())),
            interactive_inflight: Arc::new(AtomicUsize::new(0)),
            events_tx: None,
        }
    }

    pub fn set_events_tx(&mut self, tx: broadcast::Sender<serde_json::Value>) {
        self.events_tx = Some(tx);
    }

    pub fn enter_interactive(&self) -> InteractivePriorityGuard {
        self.interactive_inflight.fetch_add(1, Ordering::AcqRel);
        InteractivePriorityGuard {
            counter: self.interactive_inflight.clone(),
        }
    }

    pub fn has_interactive_inflight(&self) -> bool {
        self.interactive_inflight.load(Ordering::Acquire) > 0
    }

    /// Politely yield background work while interactive artist/album detail requests are in flight.
    /// Caps waiting at ~5s so background tasks can never starve indefinitely.
    pub async fn yield_if_interactive(&self) {
        let mut waited_ms = 0u64;
        while self.has_interactive_inflight() && waited_ms < 5_000 {
            tokio::time::sleep(Duration::from_millis(80)).await;
            waited_ms += 80;
        }
    }

    fn emit_event(&self, payload: serde_json::Value) {
        if let Some(ref tx) = self.events_tx {
            let _ = tx.send(payload);
        }
    }

    pub async fn invalidate_artist_cache(&self, artist_name: &str, itunes_id: Option<&str>, deezer_id: Option<&str>) {
        let mut keys = Vec::new();
        let norm_name = artist_resolve_cache_key(artist_name);
        if !artist_name.trim().is_empty() {
            keys.push(norm_name);
        }
        if let Some(iid) = itunes_id.filter(|s| !s.trim().is_empty()) {
            keys.push(artist_detail_cache_key("itunes", iid));
        }
        if let Some(did) = deezer_id.filter(|s| !s.trim().is_empty()) {
            keys.push(artist_detail_cache_key("deezer", did));
        }
        if keys.is_empty() {
            return;
        }
        let _ = self
            .db
            .run(move |conn| {
                for key in keys {
                    let _ = conn.execute(
                        "DELETE FROM catalog_cache WHERE cache_key = ?1",
                        params![key],
                    );
                }
                Ok(())
            })
            .await;
    }

    pub async fn invalidate_album_cache(&self, itunes_id: Option<&str>, deezer_id: Option<&str>) {
        let mut keys = Vec::new();
        if let Some(iid) = itunes_id.filter(|s| !s.trim().is_empty()) {
            keys.push(album_detail_cache_key("itunes", iid));
        }
        if let Some(did) = deezer_id.filter(|s| !s.trim().is_empty()) {
            keys.push(album_detail_cache_key("deezer", did));
        }
        if keys.is_empty() {
            return;
        }
        let _ = self
            .db
            .run(move |conn| {
                for key in keys {
                    let _ = conn.execute(
                        "DELETE FROM catalog_cache WHERE cache_key = ?1",
                        params![key],
                    );
                }
                Ok(())
            })
            .await;
    }

    fn begin_refresh_guard(&self, key: &str) -> Option<InflightGuard> {
        let mut guard = self.inflight_refreshes.lock().ok()?;
        if guard.insert(key.to_string()) {
            Some(InflightGuard {
                set: self.inflight_refreshes.clone(),
                key: key.to_string(),
            })
        } else {
            None
        }
    }

    async fn load_cached_album_details(
        &self,
        album_keys: Vec<String>,
    ) -> HashMap<String, CatalogAlbumDetail> {
        if album_keys.is_empty() {
            return HashMap::new();
        }
        let raw_entries: Vec<(String, String)> = self
            .db
            .run(move |conn| {
                let mut rows_out = Vec::new();
                for chunk in album_keys.chunks(900) {
                    let placeholders = chunk
                        .iter()
                        .enumerate()
                        .map(|(i, _)| format!("?{}", i + 1))
                        .collect::<Vec<_>>()
                        .join(",");
                    let sql = format!(
                        "SELECT cache_key, payload_json FROM catalog_cache WHERE cache_key IN ({})",
                        placeholders
                    );
                    let mut st = conn.prepare(&sql)?;
                    let params_ref: Vec<&dyn rusqlite::ToSql> =
                        chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
                    let rows = st.query_map(params_ref.as_slice(), |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?;
                    for row in rows.flatten() {
                        rows_out.push(row);
                    }
                }
                Ok(rows_out)
            })
            .await
            .unwrap_or_default();

        // Deserialize JSON outside the SQLite mutex so concurrent DB calls never stall.
        let mut map = HashMap::with_capacity(raw_entries.len());
        for (k, json) in raw_entries {
            if let Ok(parsed) = serde_json::from_str::<CatalogAlbumDetail>(&json) {
                map.insert(k, parsed);
            }
        }
        map
    }

    async fn get_cached_entry(&self, key: &str) -> Option<CachedEntry> {
        let key = key.to_string();
        let now = Utc::now().timestamp();
        self.db
            .run(move |conn| {
                let res = conn.query_row(
                    "SELECT payload_json, expires_at FROM catalog_cache WHERE cache_key = ?1",
                    params![key],
                    |r| {
                        let payload_json: String = r.get(0)?;
                        let expires_at: i64 = r.get(1)?;
                        Ok(CachedEntry {
                            payload_json,
                            is_stale: expires_at <= now,
                        })
                    },
                );
                Ok(res.ok())
            })
            .await
            .ok()
            .flatten()
    }

    async fn get_cached(&self, key: &str) -> Option<String> {
        let entry = self.get_cached_entry(key).await?;
        if entry.is_stale {
            None
        } else {
            Some(entry.payload_json)
        }
    }

    async fn set_cached(&self, key: &str, provider: &str, payload_json: &str, ttl_secs: i64) {
        let key = key.to_string();
        let provider = provider.to_string();
        let payload = payload_json.to_string();
        let exp = Utc::now().timestamp() + ttl_secs;
        let _ = self
            .db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, expires_at = excluded.expires_at",
                    params![key, provider, payload, exp],
                )?;
                Ok(())
            })
            .await;
    }

    #[allow(dead_code)]
    pub async fn search(&self, raw_query: &str) -> Result<CatalogSearchResponse> {
        self.search_with_refresh(raw_query, false).await
    }

    pub async fn search_with_refresh(
        &self,
        raw_query: &str,
        force_refresh: bool,
    ) -> Result<CatalogSearchResponse> {
        let q = raw_query.trim().to_string();
        let cache_key = search_cache_key(&q);
        if !force_refresh {
            if let Some(entry) = self.get_cached_entry(&cache_key).await {
                if let Ok(mut parsed) = serde_json::from_str::<CatalogSearchResponse>(&entry.payload_json) {
                    if entry.is_stale {
                        if let Some(guard) = self.begin_refresh_guard(&cache_key) {
                            let svc = self.clone();
                            let q_bg = q.clone();
                            let k_bg = cache_key.clone();
                            tokio::spawn(async move {
                                let _guard = guard;
                                let _ = svc.fetch_and_cache_search(&q_bg, &k_bg).await;
                            });
                        }
                    }
                    parsed.query = q;
                    self.overlay_local_on_search_response(&mut parsed).await?;
                    return Ok(parsed);
                }
            }
        }

        let mut res = self.fetch_and_cache_search(&q, &cache_key).await?;
        self.overlay_local_on_search_response(&mut res).await?;
        Ok(res)
    }

    async fn fetch_and_cache_search(
        &self,
        q: &str,
        cache_key: &str,
    ) -> Result<CatalogSearchResponse> {
        let (dz_artists_res, dz_albums_res, dz_tracks_res) = tokio::join!(
            tokio::time::timeout(CATALOG_REQ_TIMEOUT, self.deezer.search_artists(q)),
            tokio::time::timeout(CATALOG_REQ_TIMEOUT, self.deezer.search_albums(q)),
            tokio::time::timeout(CATALOG_REQ_TIMEOUT, self.deezer.search_tracks(q))
        );

        let mut artists_raw = match dz_artists_res {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => {
                tracing::warn!(query = %q, error = %e, "deezer search_artists failed");
                Vec::new()
            }
            Err(_) => {
                tracing::warn!(query = %q, "deezer search_artists timed out");
                Vec::new()
            }
        };
        let mut albums_raw = match dz_albums_res {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => {
                tracing::warn!(query = %q, error = %e, "deezer search_albums failed");
                Vec::new()
            }
            Err(_) => {
                tracing::warn!(query = %q, "deezer search_albums timed out");
                Vec::new()
            }
        };
        let tracks_raw = match dz_tracks_res {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => {
                tracing::warn!(query = %q, error = %e, "deezer search_tracks failed");
                Vec::new()
            }
            Err(_) => {
                tracing::warn!(query = %q, "deezer search_tracks timed out");
                Vec::new()
            }
        };

        // Fallback to iTunes if Deezer returned empty (e.g. underground or very fresh drop)
        let mut fallback_albums: Vec<CatalogAlbumResult> = Vec::new();
        let mut provider_tag = "deezer";
        if artists_raw.is_empty() && albums_raw.is_empty() && tracks_raw.is_empty() {
            if let Some(it) =
                fetch_with_timeout(CATALOG_REQ_TIMEOUT, self.itunes.search_albums(q)).await
            {
                provider_tag = "itunes";
                for item in it {
                    if let (Some(cid), Some(title), Some(artist)) =
                        (item.collection_id, item.collection_name, item.artist_name)
                    {
                        fallback_albums.push(CatalogAlbumResult {
                            provider: "itunes".to_string(),
                            id: cid.to_string(),
                            title,
                            artist_id: item.artist_id.unwrap_or(0).to_string(),
                            artist_name: artist,
                            cover_url: upscale_itunes_artwork(item.artwork_url100.as_deref()),
                            release_type: "album".to_string(),
                            release_date: item.release_date,
                            track_count: item.track_count,
                            explicit: item.collection_explicitness.as_deref() == Some("explicit"),
                            local_album_id: None,
                            owned_tracks: 0,
                            itunes_collection_id: Some(cid.to_string()),
                            apple_music_url: item.collection_view_url,
                            deezer_id: None,
                        });
                    }
                }
            }
        }

        let artists: Vec<CatalogArtistResult> = artists_raw
            .drain(..)
            .map(|a| CatalogArtistResult {
                provider: "deezer".to_string(),
                id: a.id.to_string(),
                name: a.name,
                image_url: a.picture_xl.or(a.picture_big).or(a.picture_medium),
                local_artist_id: None,
                in_library: false,
                track_discography: false,
            })
            .collect();

        let mut albums: Vec<CatalogAlbumResult> = albums_raw
            .drain(..)
            .map(|alb| {
                let art_name = alb
                    .artist
                    .as_ref()
                    .map(|a| a.name.clone())
                    .unwrap_or_default();
                let art_id = alb
                    .artist
                    .as_ref()
                    .map(|a| a.id.to_string())
                    .unwrap_or_default();
                CatalogAlbumResult {
                    provider: "deezer".to_string(),
                    id: alb.id.to_string(),
                    title: alb.title,
                    artist_id: art_id,
                    artist_name: art_name,
                    cover_url: alb.cover_xl.or(alb.cover_big).or(alb.cover_medium),
                    release_type: normalize_record_type(alb.record_type.as_deref(), alb.nb_tracks),
                    release_date: alb.release_date,
                    track_count: alb.nb_tracks,
                    explicit: alb.explicit_lyrics.unwrap_or(false),
                    local_album_id: None,
                    owned_tracks: 0,
                    itunes_collection_id: None,
                    apple_music_url: None,
                    deezer_id: Some(alb.id.to_string()),
                }
            })
            .collect();
        albums.extend(fallback_albums);

        let tracks: Vec<CatalogTrackResult> = tracks_raw
            .into_iter()
            .map(|tr| {
                let art_name = tr.artist.as_ref().map(|a| a.name.clone()).unwrap_or_default();
                let artists: Vec<String> = if tr.contributors.len() > 1 {
                    tr.contributors.into_iter().map(|c| c.name).collect()
                } else {
                    Vec::new()
                };
                let (alb_id, alb_title, cover_url) = tr
                    .album
                    .map(|a| (a.id.to_string(), a.title, a.cover_xl.or(a.cover_big)))
                    .unwrap_or_else(|| (String::new(), String::new(), None));
                CatalogTrackResult {
                    provider: "deezer".to_string(),
                    id: tr.id.to_string(),
                    title: tr.title,
                    artist_name: art_name,
                    artists,
                    album_id: alb_id,
                    album_title: alb_title,
                    cover_url,
                    duration_ms: tr.duration.unwrap_or(0) * 1000,
                    track_number: tr.track_position.unwrap_or(1),
                    disc_number: tr.disk_number.unwrap_or(1),
                    isrc: tr.isrc,
                    preview_url: tr.preview,
                    explicit: tr.explicit_lyrics.unwrap_or(false),
                    local_track_id: None,
                    local_quality_tier: None,
                    local_codec: None,
                    shared_from_album_id: None,
                    shared_from_album_title: None,
                }
            })
            .collect();

        let res = CatalogSearchResponse {
            query: q.to_string(),
            corrected_query: None,
            artists,
            albums,
            tracks,
        };

        if !res.artists.is_empty() || !res.albums.is_empty() || !res.tracks.is_empty() {
            if let Ok(json) = serde_json::to_string(&res) {
                self.set_cached(cache_key, provider_tag, &json, SEARCH_CACHE_TTL_SECS)
                    .await;
            }
        }

        Ok(res)
    }

    async fn overlay_local_on_search_response(
        &self,
        res: &mut CatalogSearchResponse,
    ) -> Result<()> {
        let bundle = self.load_local_lookup().await?;
        for art in &mut res.artists {
            let norm = normalize_title(&art.name);
            let found = bundle.artists.get(&norm);
            art.local_artist_id = found.map(|f| f.0);
            art.in_library = found.is_some();
            art.track_discography = found.map(|f| f.1).unwrap_or(false);
        }
        for alb in &mut res.albums {
            let key = format!(
                "{}::{}",
                normalize_title(&alb.artist_name),
                normalize_title(&alb.title)
            );
            let local_hit = bundle
                .album_by_catalog_id
                .get(&alb.id)
                .and_then(|id_v| bundle.albums.values().find(|(aid, _)| aid == id_v))
                .or_else(|| bundle.albums.get(&key));
            alb.local_album_id = local_hit.map(|h| h.0);
            alb.owned_tracks = local_hit.map(|h| h.1).unwrap_or(0);
        }
        for tr in &mut res.tracks {
            let matched = match_local_track(
                &bundle.tracks,
                None,
                &[],
                &tr.artist_name,
                None,
                if tr.album_title.is_empty() {
                    None
                } else {
                    Some(tr.album_title.as_str())
                },
                Some(tr.track_number),
                &tr.title,
                tr.isrc.as_deref(),
                tr.duration_ms,
            );
            tr.local_track_id = matched.as_ref().map(|m| m.id);
            tr.local_quality_tier = matched.as_ref().map(|m| m.quality_tier.clone());
            tr.local_codec = matched.as_ref().map(|m| m.codec.clone());
            tr.shared_from_album_id = None;
            tr.shared_from_album_title = None;
        }
        Ok(())
    }

    pub async fn resolve_artists_by_name(
        &self,
        raw_name: &str,
        force_refresh: bool,
    ) -> Result<Vec<CatalogArtistResult>> {
        let name = raw_name.trim().to_string();
        if name.is_empty() {
            return Ok(Vec::new());
        }
        let cache_key = artist_resolve_cache_key(&name);
        if !force_refresh {
            if let Some(entry) = self.get_cached_entry(&cache_key).await {
                if let Ok(mut parsed) =
                    serde_json::from_str::<Vec<CatalogArtistResult>>(&entry.payload_json)
                {
                    if entry.is_stale {
                        if let Some(guard) = self.begin_refresh_guard(&cache_key) {
                            let svc = self.clone();
                            let name_bg = name.clone();
                            let k_bg = cache_key.clone();
                            tokio::spawn(async move {
                                let _guard = guard;
                                let _ = svc.fetch_and_cache_artist_resolve(&name_bg, &k_bg).await;
                            });
                        }
                    }
                    let bundle = self.load_local_lookup().await?;
                    for art in &mut parsed {
                        let norm = normalize_title(&art.name);
                        let found = bundle.artists.get(&norm);
                        art.local_artist_id = found.map(|f| f.0);
                        art.in_library = found.is_some();
                        art.track_discography = found.map(|f| f.1).unwrap_or(false);
                    }
                    return Ok(parsed);
                }
            }
        }

        let mut list = self
            .fetch_and_cache_artist_resolve(&name, &cache_key)
            .await?;
        let bundle = self.load_local_lookup().await?;
        for art in &mut list {
            let norm = normalize_title(&art.name);
            let found = bundle.artists.get(&norm);
            art.local_artist_id = found.map(|f| f.0);
            art.in_library = found.is_some();
            art.track_discography = found.map(|f| f.1).unwrap_or(false);
        }
        Ok(list)
    }

    async fn fetch_and_cache_artist_resolve(
        &self,
        name: &str,
        cache_key: &str,
    ) -> Result<Vec<CatalogArtistResult>> {
        let hits = fetch_with_timeout(CATALOG_REQ_TIMEOUT, self.deezer.search_artists(name))
            .await
            .unwrap_or_default();
        let list: Vec<CatalogArtistResult> = hits
            .into_iter()
            .map(|a| CatalogArtistResult {
                provider: "deezer".to_string(),
                id: a.id.to_string(),
                name: a.name,
                image_url: a.picture_xl.or(a.picture_big).or(a.picture_medium),
                local_artist_id: None,
                in_library: false,
                track_discography: false,
            })
            .collect();
        if !list.is_empty() {
            if let Ok(json) = serde_json::to_string(&list) {
                self.set_cached(cache_key, "deezer", &json, ARTIST_RESOLVE_TTL_SECS)
                    .await;
            }
        }
        Ok(list)
    }

    #[allow(dead_code)]
    pub async fn artist_detail(&self, provider: &str, id: &str) -> Result<CatalogArtistDetail> {
        self.artist_detail_with_refresh(provider, id, false).await
    }

    pub async fn artist_detail_with_refresh(
        &self,
        provider: &str,
        id: &str,
        force_refresh: bool,
    ) -> Result<CatalogArtistDetail> {
        let _priority = self.enter_interactive();
        let norm_provider = norm_cache_segment(provider);
        let norm_id = norm_cache_segment(id);
        let cache_key = artist_detail_cache_key(&norm_provider, &norm_id);
        if !force_refresh {
            let (entry_opt, bundle_res) = tokio::join!(
                self.get_cached_entry(&cache_key),
                self.load_local_lookup()
            );
            if let Some(entry) = entry_opt {
                if let Ok(mut parsed) =
                    serde_json::from_str::<CatalogArtistDetail>(&entry.payload_json)
                {
                    if entry.is_stale {
                        if let Some(guard) = self.begin_refresh_guard(&cache_key) {
                            let svc = self.clone();
                            let p_bg = norm_provider.clone();
                            let id_bg = norm_id.clone();
                            let k_bg = cache_key.clone();
                            let prev_count = parsed.albums.len()
                                + parsed.eps.len()
                                + parsed.singles.len()
                                + parsed.extras.len();
                            tokio::spawn(async move {
                                let _guard = guard;
                                svc.yield_if_interactive().await;
                                if let Ok(updated) =
                                    svc.fetch_and_cache_artist_detail(&p_bg, &id_bg, &k_bg).await
                                {
                                    let new_count = updated.albums.len()
                                        + updated.eps.len()
                                        + updated.singles.len()
                                        + updated.extras.len();
                                    if new_count > prev_count {
                                        svc.emit_event(serde_json::json!({
                                            "type": "catalog_artist_refreshed",
                                            "data": {
                                                "provider": p_bg,
                                                "id": id_bg,
                                                "artist_name": updated.artist.name,
                                                "added_count": new_count - prev_count,
                                            }
                                        }));
                                    }
                                }
                            });
                        }
                    }
                    let bundle = bundle_res?;
                    self.overlay_local_on_artist_detail_with_bundle(&mut parsed, &bundle)
                        .await?;
                    return Ok(parsed);
                }
            }
            let mut detail = self
                .fetch_and_cache_artist_detail(&norm_provider, &norm_id, &cache_key)
                .await?;
            let bundle = bundle_res?;
            self.overlay_local_on_artist_detail_with_bundle(&mut detail, &bundle)
                .await?;
            return Ok(detail);
        }

        let (detail_res, bundle_res) = tokio::join!(
            self.fetch_and_cache_artist_detail(&norm_provider, &norm_id, &cache_key),
            self.load_local_lookup()
        );
        let mut detail = detail_res?;
        let bundle = bundle_res?;
        self.overlay_local_on_artist_detail_with_bundle(&mut detail, &bundle)
            .await?;
        Ok(detail)
    }

    async fn fetch_and_cache_artist_detail(
        &self,
        provider: &str,
        id: &str,
        cache_key: &str,
    ) -> Result<CatalogArtistDetail> {
        if provider != "deezer" && provider != "itunes" {
            return Err(anyhow::anyhow!(
                "Artist detail is currently supported for Deezer and iTunes (got '{}')",
                provider
            ));
        }

        // 1. Check persistent artist_provider_map for saved cross-provider IDs.
        let id_owned = id.to_string();
        let prov_owned = provider.to_string();
        let mapped = self
            .db
            .run(move |conn| {
                if prov_owned == "deezer" {
                    find_artist_mapping_by_deezer_id(conn, &id_owned)
                } else {
                    find_artist_mapping_by_itunes_id(conn, &id_owned)
                }
            })
            .await
            .ok()
            .flatten();

        let mut known_deezer_id: Option<String> = if provider == "deezer" {
            Some(id.to_string())
        } else {
            mapped.as_ref().and_then(|m| m.deezer_artist_id.clone())
        };
        let mut known_itunes_id: Option<String> = if provider == "itunes" {
            Some(id.to_string())
        } else {
            mapped.as_ref().and_then(|m| m.itunes_artist_id.clone())
        };
        let mut known_apple_url: Option<String> =
            mapped.as_ref().and_then(|m| m.apple_music_url.clone());

        // 2. Fetch primary provider artist info + parallel iTunes/Deezer discographies.
        let (dz_info_opt, dz_albums_vec, it_items_vec) = if provider == "deezer" {
            if let Some(ref iid) = known_itunes_id {
                let (info_res, dz_albs_res, it_res) = tokio::join!(
                    tokio::time::timeout(CATALOG_DEEZER_PARALLEL_TIMEOUT, self.deezer.artist_info(id)),
                    tokio::time::timeout(CATALOG_DEEZER_PARALLEL_TIMEOUT, self.deezer.artist_albums(id)),
                    tokio::time::timeout(CATALOG_REQ_TIMEOUT, self.itunes.lookup_artist_albums(iid)),
                );
                (
                    info_res.ok().and_then(|r| r.ok()),
                    dz_albs_res.ok().and_then(|r| r.ok()).unwrap_or_default(),
                    it_res.ok().and_then(|r| r.ok()).unwrap_or_default(),
                )
            } else {
                let (info_res, dz_albs_res) = tokio::join!(
                    tokio::time::timeout(CATALOG_DEEZER_PARALLEL_TIMEOUT, self.deezer.artist_info(id)),
                    tokio::time::timeout(CATALOG_DEEZER_PARALLEL_TIMEOUT, self.deezer.artist_albums(id)),
                );
                let dz_info = info_res.ok().and_then(|r| r.ok());
                let dz_albs = dz_albs_res.ok().and_then(|r| r.ok()).unwrap_or_default();
                let mut it_items = Vec::new();
                if let Some(ref info) = dz_info {
                    // Check name-keyed mapping first before doing an artist search
                    let name_lookup = info.name.clone();
                    let name_mapped = self
                        .db
                        .run(move |conn| get_artist_provider_mapping(conn, &name_lookup))
                        .await
                        .ok()
                        .flatten();
                    if let Some(nm) = name_mapped {
                        if known_itunes_id.is_none() {
                            known_itunes_id = nm.itunes_artist_id;
                        }
                        if known_apple_url.is_none() {
                            known_apple_url = nm.apple_music_url;
                        }
                    }
                    if known_itunes_id.is_none() {
                        if let Some(found) = fetch_with_timeout(
                            CATALOG_REQ_TIMEOUT,
                            self.itunes.search_artists(&info.name, 5),
                        )
                        .await
                        {
                            let norm_target = normalize_title(&info.name);
                            let best = found
                                .iter()
                                .find(|a| {
                                    a.artist_name
                                        .as_deref()
                                        .map(|n| normalize_title(n) == norm_target)
                                        .unwrap_or(false)
                                })
                                .or_else(|| found.first());
                            if let Some(b) = best {
                                known_itunes_id = b.artist_id.map(|v| v.to_string());
                                if known_apple_url.is_none() {
                                    known_apple_url = b.artist_link_url.clone();
                                }
                            }
                        }
                    }
                    if let Some(ref iid) = known_itunes_id {
                        it_items = fetch_with_timeout(
                            CATALOG_REQ_TIMEOUT,
                            self.itunes.lookup_artist_albums(iid),
                        )
                        .await
                        .unwrap_or_default();
                    }
                }
                (dz_info, dz_albs, it_items)
            }
        } else {
            // Primary is iTunes: single-shot lookup?id={id}&entity=album&limit=200
            // Run Deezer in parallel with a tight 2.5s timeout if we already know deezer_id.
            if let Some(ref did) = known_deezer_id {
                let (it_res, dz_info_res, dz_albs_res) = tokio::join!(
                    tokio::time::timeout(CATALOG_REQ_TIMEOUT, self.itunes.lookup_artist_albums(id)),
                    tokio::time::timeout(CATALOG_DEEZER_PARALLEL_TIMEOUT, self.deezer.artist_info(did)),
                    tokio::time::timeout(CATALOG_DEEZER_PARALLEL_TIMEOUT, self.deezer.artist_albums(did)),
                );
                (
                    dz_info_res.ok().and_then(|r| r.ok()),
                    dz_albs_res.ok().and_then(|r| r.ok()).unwrap_or_default(),
                    it_res
                        .map_err(|_| anyhow::anyhow!("Timed out fetching artist albums from iTunes"))??,
                )
            } else {
                let it_items = tokio::time::timeout(
                    CATALOG_REQ_TIMEOUT,
                    self.itunes.lookup_artist_albums(id),
                )
                .await
                .map_err(|_| anyhow::anyhow!("Timed out fetching artist albums from iTunes"))??;
                let artist_name_opt = it_items
                    .iter()
                    .find(|i| i.wrapper_type.as_deref() == Some("artist"))
                    .and_then(|i| i.artist_name.clone())
                    .or_else(|| it_items.first().and_then(|i| i.artist_name.clone()));
                let mut dz_info = None;
                let mut dz_albs = Vec::new();
                if let Some(ref aname) = artist_name_opt {
                    let norm_target = normalize_title(aname);
                    if let Ok(Ok(hits)) = tokio::time::timeout(
                        CATALOG_DEEZER_PARALLEL_TIMEOUT,
                        self.deezer.search_artists(aname),
                    )
                    .await
                    {
                        if let Some(best) = hits
                            .iter()
                            .find(|h| normalize_title(&h.name) == norm_target)
                            .or_else(|| hits.first())
                        {
                            let did = best.id.to_string();
                            known_deezer_id = Some(did.clone());
                            dz_info = Some(best.clone());
                            dz_albs = tokio::time::timeout(
                                CATALOG_DEEZER_PARALLEL_TIMEOUT,
                                self.deezer.artist_albums(&did),
                            )
                            .await
                            .ok()
                            .and_then(|r| r.ok())
                            .unwrap_or_default();
                        }
                    }
                }
                (dz_info, dz_albs, it_items)
            }
        };

        let it_artist_item = it_items_vec
            .iter()
            .find(|i| i.wrapper_type.as_deref() == Some("artist"));
        if known_apple_url.is_none() {
            known_apple_url = it_artist_item.and_then(|i| i.artist_link_url.clone());
        }

        let artist_name = dz_info_opt
            .as_ref()
            .map(|d| d.name.clone())
            .or_else(|| it_artist_item.and_then(|i| i.artist_name.clone()))
            .or_else(|| it_items_vec.first().and_then(|i| i.artist_name.clone()))
            .ok_or_else(|| anyhow::anyhow!("Artist '{}' not found on {}", id, provider))?;

        let artist_image = dz_info_opt
            .as_ref()
            .and_then(|d| d.picture_xl.clone().or(d.picture_big.clone()).or(d.picture_medium.clone()));

        // Persist resolved cross-provider IDs to artist_provider_map (never clobbers manual_override).
        if known_itunes_id.is_some() || known_deezer_id.is_some() || known_apple_url.is_some() {
            let mapping = ArtistProviderMapping {
                artist_key: artist_name.clone(),
                itunes_artist_id: known_itunes_id.clone(),
                deezer_artist_id: known_deezer_id.clone(),
                apple_music_url: known_apple_url.clone(),
                mbid: None,
                manual_override: false,
                updated_at: 0,
            };
            let _ = self
                .db
                .run(move |conn| upsert_artist_provider_mapping(conn, &mapping))
                .await;
        }

        // Convert iTunes single-shot lookup items to CatalogAlbumResult (600x600bb artwork).
        let it_releases: Vec<CatalogAlbumResult> = it_items_vec
            .into_iter()
            .filter(|i| i.wrapper_type.as_deref() == Some("collection"))
            .filter_map(|col| {
                let cid = col.collection_id?.to_string();
                let title = col.collection_name?;
                let rtype = classify_itunes_collection_type(
                    &title,
                    col.collection_type.as_deref(),
                    col.track_count,
                );
                let art_id = col
                    .artist_id
                    .map(|v| v.to_string())
                    .or_else(|| known_itunes_id.clone())
                    .unwrap_or_else(|| id.to_string());
                Some(CatalogAlbumResult {
                    provider: "itunes".to_string(),
                    id: cid.clone(),
                    title,
                    artist_id: art_id,
                    artist_name: col.artist_name.unwrap_or_else(|| artist_name.clone()),
                    cover_url: upscale_itunes_artwork_600(col.artwork_url100.as_deref()),
                    release_type: rtype,
                    release_date: col
                        .release_date
                        .map(|d| d.get(..10).unwrap_or(&d).to_string()),
                    track_count: col.track_count.filter(|&n| n > 0),
                    explicit: col.collection_explicitness.as_deref() == Some("explicit"),
                    local_album_id: None,
                    owned_tracks: 0,
                    itunes_collection_id: Some(cid),
                    apple_music_url: col.collection_view_url,
                    deezer_id: None,
                })
            })
            .collect();

        let dz_artist_id_str = known_deezer_id.clone().unwrap_or_else(|| id.to_string());
        let dz_releases: Vec<CatalogAlbumResult> = dz_albums_vec
            .into_iter()
            .map(|alb| {
                let mut rtype = normalize_record_type(alb.record_type.as_deref(), alb.nb_tracks);
                if rtype == "compilation" || is_extra_release_title(&alb.title) {
                    rtype = "compilation".to_string();
                }
                let did = alb.id.to_string();
                CatalogAlbumResult {
                    provider: "deezer".to_string(),
                    id: did.clone(),
                    title: alb.title,
                    artist_id: dz_artist_id_str.clone(),
                    artist_name: artist_name.clone(),
                    cover_url: alb.cover_xl.or(alb.cover_big).or(alb.cover_medium),
                    release_type: rtype,
                    release_date: alb.release_date,
                    track_count: alb.nb_tracks.filter(|&n| n > 0),
                    explicit: alb.explicit_lyrics.unwrap_or(false),
                    local_album_id: None,
                    owned_tracks: 0,
                    itunes_collection_id: None,
                    apple_music_url: None,
                    deezer_id: Some(did),
                }
            })
            .collect();

        let mut all_albums = merge_artist_releases(it_releases, dz_releases);

        // Hydrate track_count immediately from already-cached album details (zero network stall).
        let cached_keys: Vec<String> = all_albums
            .iter()
            .map(|m| album_detail_cache_key(&m.provider, &m.id))
            .collect();
        let cached_details = self.load_cached_album_details(cached_keys).await;

        let mut uncached_targets: Vec<(String, String)> = Vec::new();
        for alb in &mut all_albums {
            let k = album_detail_cache_key(&alb.provider, &alb.id);
            if let Some(full) = cached_details.get(&k) {
                let tc = full
                    .album
                    .track_count
                    .filter(|&n| n > 0)
                    .or_else(|| {
                        if !full.tracks.is_empty() {
                            Some(full.tracks.len() as i64)
                        } else {
                            None
                        }
                    });
                if tc.is_some() {
                    alb.track_count = tc;
                }
            } else if uncached_targets.len() < CATALOG_ARTIST_BG_HYDRATE_LIMIT {
                uncached_targets.push((alb.provider.clone(), alb.id.clone()));
            }
        }

        // Warm uncached album details gently in the background, yielding politely
        // whenever an interactive artist/album detail request is in flight.
        if !uncached_targets.is_empty() {
            let hydrate_key = format!("artist_hydrate:{}:{}", provider, id);
            if let Some(guard) = self.begin_refresh_guard(&hydrate_key) {
                let svc = self.clone();
                tokio::spawn(async move {
                    let _guard = guard;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    for chunk in uncached_targets.chunks(2) {
                        svc.yield_if_interactive().await;
                        let futs = chunk.iter().map(|(prov, aid)| {
                            let p = prov.clone();
                            let id_s = aid.clone();
                            let svc_ref = svc.clone();
                            async move {
                                let _ = fetch_with_timeout(
                                    CATALOG_REQ_TIMEOUT,
                                    svc_ref.get_or_fetch_album_detail_cached(&p, &id_s),
                                )
                                .await;
                            }
                        });
                        join_all(futs).await;
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                });
            }
        }

        let mut albums = Vec::new();
        let mut eps = Vec::new();
        let mut singles = Vec::new();
        let mut extras = Vec::new();
        for alb in all_albums {
            if alb.release_type == "compilation" || is_extra_release_title(&alb.title) {
                extras.push(alb);
                continue;
            }
            match alb.release_type.as_str() {
                "album" => albums.push(alb),
                "ep" => eps.push(alb),
                "single" => singles.push(alb),
                _ => extras.push(alb),
            }
        }
        let sort_desc = |v: &mut Vec<CatalogAlbumResult>| {
            v.sort_by(|a, b| b.release_date.cmp(&a.release_date));
        };
        sort_desc(&mut albums);
        sort_desc(&mut eps);
        sort_desc(&mut singles);
        sort_desc(&mut extras);

        let detail = CatalogArtistDetail {
            artist: CatalogArtistResult {
                provider: provider.to_string(),
                id: id.to_string(),
                name: artist_name,
                image_url: artist_image,
                local_artist_id: None,
                in_library: false,
                track_discography: false,
            },
            albums,
            eps,
            singles,
            extras,
        };

        if let Ok(json) = serde_json::to_string(&detail) {
            self.set_cached(cache_key, provider, &json, ARTIST_DETAIL_TTL_SECS)
                .await;
        }

        // Refine release_type buckets asynchronously via MusicBrainz without blocking initial render
        let mb_key = format!("artist_mb:{}:{}", provider, id);
        if let Some(guard) = self.begin_refresh_guard(&mb_key) {
            let svc = self.clone();
            let artist_name_bg = detail.artist.name.clone();
            let cache_key_bg = cache_key.to_string();
            let provider_bg = provider.to_string();
            let mut detail_bg = detail.clone();
            tokio::spawn(async move {
                let _guard = guard;
                svc.yield_if_interactive().await;
                let mb_fut = async {
                    let mb_art = svc.mb.search_artist(&artist_name_bg).await.ok().flatten()?;
                    svc.mb.release_groups(&mb_art.id).await.ok()
                };
                let Ok(Some(rgs)) = tokio::time::timeout(CATALOG_MB_TIMEOUT, mb_fut).await else {
                    return;
                };
                let mut mb_map: HashMap<String, (String, Vec<String>)> = HashMap::new();
                for rg in rgs {
                    if let Some(pt) = rg.primary_type {
                        mb_map.insert(
                            normalize_title(&rg.title),
                            (pt.to_ascii_lowercase(), rg.secondary_types),
                        );
                    }
                }
                if mb_map.is_empty() {
                    return;
                }
                let mut combined = Vec::new();
                combined.append(&mut detail_bg.albums);
                combined.append(&mut detail_bg.eps);
                combined.append(&mut detail_bg.singles);
                combined.append(&mut detail_bg.extras);
                let mut changed = false;
                for mut alb in combined {
                    let norm_t = normalize_title(&alb.title);
                    let mut is_extra = alb.release_type == "compilation"
                        || is_extra_release_title(&alb.title);
                    if let Some((mb_primary, mb_sec)) = mb_map.get(&norm_t) {
                        if s_is_non_studio(mb_sec) {
                            is_extra = true;
                            if alb.release_type != "compilation" {
                                alb.release_type = "compilation".to_string();
                                changed = true;
                            }
                        } else if !is_extra
                            && matches!(mb_primary.as_str(), "album" | "ep" | "single")
                            && alb.release_type != *mb_primary
                        {
                            alb.release_type = mb_primary.clone();
                            changed = true;
                        }
                    }
                    if is_extra {
                        detail_bg.extras.push(alb);
                    } else {
                        match alb.release_type.as_str() {
                            "album" => detail_bg.albums.push(alb),
                            "ep" => detail_bg.eps.push(alb),
                            "single" => detail_bg.singles.push(alb),
                            _ => detail_bg.extras.push(alb),
                        }
                    }
                }
                if changed {
                    let sort_desc = |v: &mut Vec<CatalogAlbumResult>| {
                        v.sort_by(|a, b| b.release_date.cmp(&a.release_date));
                    };
                    sort_desc(&mut detail_bg.albums);
                    sort_desc(&mut detail_bg.eps);
                    sort_desc(&mut detail_bg.singles);
                    sort_desc(&mut detail_bg.extras);
                    if let Ok(json) = serde_json::to_string(&detail_bg) {
                        svc.set_cached(&cache_key_bg, &provider_bg, &json, ARTIST_DETAIL_TTL_SECS)
                            .await;
                    }
                }
            });
        }

        Ok(detail)
    }

    pub async fn get_or_fetch_album_detail_cached(
        &self,
        provider: &str,
        id: &str,
    ) -> Result<CatalogAlbumDetail> {
        self.get_or_fetch_album_detail_with_refresh(provider, id, false)
            .await
    }

    pub async fn get_or_fetch_album_detail_with_refresh(
        &self,
        provider: &str,
        id: &str,
        force_refresh: bool,
    ) -> Result<CatalogAlbumDetail> {
        let norm_provider = norm_cache_segment(provider);
        let norm_id = norm_cache_segment(id);
        let cache_key = album_detail_cache_key(&norm_provider, &norm_id);
        if !force_refresh {
            if let Some(entry) = self.get_cached_entry(&cache_key).await {
                if let Ok(mut parsed) =
                    serde_json::from_str::<CatalogAlbumDetail>(&entry.payload_json)
                {
                    if parsed.album.track_count.unwrap_or(0) <= 0 && !parsed.tracks.is_empty() {
                        parsed.album.track_count = Some(parsed.tracks.len() as i64);
                    }
                    // Auto-invalidate truncated Deezer cache entries from before track pagination
                    let truncated_deezer_cache = parsed.album.provider == "deezer"
                        && parsed.album.track_count.unwrap_or(0) > parsed.tracks.len() as i64;
                    if !truncated_deezer_cache {
                        if entry.is_stale {
                            if let Some(guard) = self.begin_refresh_guard(&cache_key) {
                                let svc = self.clone();
                                let p_bg = norm_provider.clone();
                                let id_bg = norm_id.clone();
                                let k_bg = cache_key.clone();
                                tokio::spawn(async move {
                                    let _guard = guard;
                                    let _ = svc.fetch_and_cache_album_detail(&p_bg, &id_bg, &k_bg).await;
                                });
                            }
                        }
                        return Ok(parsed);
                    }
                }
            }
        }
        self.fetch_and_cache_album_detail(&norm_provider, &norm_id, &cache_key)
            .await
    }

    async fn fetch_and_cache_album_detail(
        &self,
        provider: &str,
        id: &str,
        cache_key: &str,
    ) -> Result<CatalogAlbumDetail> {
        let mut fetched = tokio::time::timeout(
            Duration::from_secs(15),
            self.fetch_album_detail_uncached(provider, id),
        )
        .await
        .map_err(|_| anyhow::anyhow!("Timed out fetching album details from {}", provider))??;
        if fetched.album.track_count.unwrap_or(0) <= 0 && !fetched.tracks.is_empty() {
            fetched.album.track_count = Some(fetched.tracks.len() as i64);
        }
        let ttl = album_detail_ttl_secs(fetched.album.release_date.as_deref());
        if let Ok(json) = serde_json::to_string(&fetched) {
            self.set_cached(cache_key, provider, &json, ttl).await;
        }
        Ok(fetched)
    }

    #[allow(dead_code)]
    pub async fn album_detail(&self, provider: &str, id: &str) -> Result<CatalogAlbumDetail> {
        self.album_detail_with_options(provider, id, None, false)
            .await
    }

    #[allow(dead_code)]
    pub async fn album_detail_with_local_scope(
        &self,
        provider: &str,
        id: &str,
        scoped_local_album_id: Option<i64>,
    ) -> Result<CatalogAlbumDetail> {
        self.album_detail_with_options(provider, id, scoped_local_album_id, false)
            .await
    }

    pub async fn album_detail_with_options(
        &self,
        provider: &str,
        id: &str,
        scoped_local_album_id: Option<i64>,
        force_refresh: bool,
    ) -> Result<CatalogAlbumDetail> {
        let _priority = self.enter_interactive();
        let norm_id = norm_cache_segment(id);
        let (detail_res, bundle_res) = tokio::join!(
            self.get_or_fetch_album_detail_with_refresh(provider, &norm_id, force_refresh),
            self.load_local_lookup()
        );
        let mut detail = detail_res?;
        let bundle = bundle_res?;
        self.overlay_local_on_album_detail_with_bundle(
            &mut detail,
            &norm_id,
            scoped_local_album_id,
            &bundle,
        );
        Ok(detail)
    }

    fn overlay_local_on_album_detail_with_bundle(
        &self,
        detail: &mut CatalogAlbumDetail,
        id: &str,
        scoped_local_album_id: Option<i64>,
        bundle: &LocalLookupBundle,
    ) {

        // Reset ownership fields before re-applying live local DB state
        detail.album.local_album_id = None;
        detail.album.owned_tracks = 0;
        for tr in &mut detail.tracks {
            tr.local_track_id = None;
            tr.local_quality_tier = None;
            tr.local_codec = None;
            tr.shared_from_album_id = None;
            tr.shared_from_album_title = None;
        }

        let key = format!(
            "{}::{}",
            normalize_title(&detail.album.artist_name),
            normalize_title(&detail.album.title)
        );
        let mut effective_local_album_id = scoped_local_album_id
            .or_else(|| bundle.album_by_catalog_id.get(id).copied())
            .or_else(|| bundle.albums.get(&key).map(|h| h.0));

        // Fallback for collab / alias / soundtrack folders (e.g. MFDOOM/Madvillainy, Kanye West/Watch The Throne Deluxe)
        if effective_local_album_id.is_none() {
            let mut title_hits: Vec<i64> = bundle
                .album_meta
                .iter()
                .filter(|(_, (_, title))| album_titles_compatible(title, &detail.album.title))
                .map(|(lid, _)| *lid)
                .collect();
            title_hits.sort_unstable();
            title_hits.dedup();
            if title_hits.len() == 1 {
                effective_local_album_id = Some(title_hits[0]);
            }
        }

        if let Some(lid) = effective_local_album_id {
            detail.album.local_album_id = Some(lid);
            if let Some((_, owned)) = bundle.albums.values().find(|(id_v, _)| *id_v == lid) {
                detail.album.owned_tracks = *owned;
            }
        } else if let Some((lid, owned)) = bundle.albums.get(&key) {
            detail.album.local_album_id = Some(*lid);
            detail.album.owned_tracks = *owned;
        }

        let paired_ids: Vec<i64> = effective_local_album_id
            .and_then(|lid| bundle.pair_map.get(&lid))
            .map(|v| v.iter().map(|(pid, _)| *pid).collect())
            .unwrap_or_default();

        let mut matched_owned = 0i64;
        for tr in &mut detail.tracks {
            if let Some(m) = match_local_track(
                &bundle.tracks,
                effective_local_album_id,
                &paired_ids,
                &tr.artist_name,
                Some(&detail.album.artist_name),
                Some(&detail.album.title),
                Some(tr.track_number),
                &tr.title,
                tr.isrc.as_deref(),
                tr.duration_ms,
            ) {
                tr.local_track_id = Some(m.id);
                tr.local_quality_tier = Some(m.quality_tier);
                tr.local_codec = Some(m.codec);
                if m.is_shared {
                    tr.shared_from_album_id = Some(m.album_id);
                    tr.shared_from_album_title = Some(m.album_title);
                }
                matched_owned += 1;
            }
        }
        let total = detail.album.track_count.unwrap_or(detail.tracks.len() as i64);
        if effective_local_album_id.is_some() {
            detail.album.owned_tracks = if total > 0 {
                matched_owned.min(total)
            } else {
                matched_owned
            };
        } else {
            detail.album.owned_tracks = detail.album.owned_tracks.max(matched_owned);
            if total > 0 {
                detail.album.owned_tracks = detail.album.owned_tracks.min(total);
            }
        }
    }

    async fn fetch_album_detail_uncached(
        &self,
        provider: &str,
        id: &str,
    ) -> Result<CatalogAlbumDetail> {
        if provider == "itunes" {
            let items = self.itunes.lookup_album(id).await?;
            let col = items
                .iter()
                .find(|i| i.wrapper_type.as_deref() == Some("collection"))
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("iTunes album not found"))?;
            let art_name = col.artist_name.unwrap_or_default();
            let alb_title = col.collection_name.unwrap_or_default();
            let cover = upscale_itunes_artwork(col.artwork_url100.as_deref());
            let tracks = items
                .into_iter()
                .filter(|i| i.wrapper_type.as_deref() == Some("track"))
                .map(|t| CatalogTrackResult {
                    provider: "itunes".to_string(),
                    id: t.track_id.unwrap_or(0).to_string(),
                    title: t.track_name.unwrap_or_default(),
                    artist_name: t.artist_name.unwrap_or_else(|| art_name.clone()),
                    artists: Vec::new(),
                    album_id: id.to_string(),
                    album_title: alb_title.clone(),
                    cover_url: cover.clone(),
                    duration_ms: t.track_time_millis.unwrap_or(0),
                    track_number: t.track_number.unwrap_or(1),
                    disc_number: t.disc_number.unwrap_or(1),
                    isrc: None,
                    preview_url: t.preview_url,
                    explicit: t.track_explicitness.as_deref() == Some("explicit"),
                    local_track_id: None,
                    local_quality_tier: None,
                    local_codec: None,
                    shared_from_album_id: None,
                    shared_from_album_title: None,
                })
                .collect::<Vec<_>>();
            return Ok(CatalogAlbumDetail {
                album: CatalogAlbumResult {
                    provider: "itunes".to_string(),
                    id: id.to_string(),
                    title: alb_title,
                    artist_id: col.artist_id.unwrap_or(0).to_string(),
                    artist_name: art_name,
                    cover_url: cover,
                    release_type: "album".to_string(),
                    release_date: col.release_date,
                    track_count: col.track_count.or(Some(tracks.len() as i64)),
                    explicit: col.collection_explicitness.as_deref() == Some("explicit"),
                    local_album_id: None,
                    owned_tracks: 0,
                    itunes_collection_id: Some(id.to_string()),
                    apple_music_url: col.collection_view_url,
                    deezer_id: None,
                },
                tracks,
            });
        }

        let full = self.deezer.album_detail(id).await?;
        let art_name = full
            .artist
            .as_ref()
            .map(|a| a.name.clone())
            .unwrap_or_default();
        let art_id = full
            .artist
            .as_ref()
            .map(|a| a.id.to_string())
            .unwrap_or_default();
        let cover = full.cover_xl.clone().or(full.cover_big.clone());
        let tracks_raw = full.tracks.map(|l| l.data).unwrap_or_default();
        let tracks = tracks_raw
            .into_iter()
            .enumerate()
            .map(|(idx, t)| {
                let track_artists: Vec<String> = if t.contributors.len() > 1 {
                    t.contributors.into_iter().map(|c| c.name).collect()
                } else {
                    Vec::new()
                };
                CatalogTrackResult {
                    provider: "deezer".to_string(),
                    id: t.id.to_string(),
                    title: t.title,
                    artist_name: t.artist.map(|a| a.name).unwrap_or_else(|| art_name.clone()),
                    artists: track_artists,
                    album_id: id.to_string(),
                    album_title: full.title.clone(),
                    cover_url: cover.clone(),
                    duration_ms: t.duration.unwrap_or(0) * 1000,
                    track_number: t.track_position.unwrap_or((idx + 1) as i64),
                    disc_number: t.disk_number.unwrap_or(1),
                    isrc: t.isrc,
                    preview_url: t.preview,
                    explicit: t.explicit_lyrics.unwrap_or(false),
                    local_track_id: None,
                    local_quality_tier: None,
                    local_codec: None,
                    shared_from_album_id: None,
                    shared_from_album_title: None,
                }
            })
            .collect();

        Ok(CatalogAlbumDetail {
            album: CatalogAlbumResult {
                provider: "deezer".to_string(),
                id: id.to_string(),
                title: full.title,
                artist_id: art_id,
                artist_name: art_name,
                cover_url: cover,
                release_type: normalize_record_type(full.record_type.as_deref(), full.nb_tracks),
                release_date: full.release_date,
                track_count: full.nb_tracks,
                explicit: full.explicit_lyrics.unwrap_or(false),
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: None,
                apple_music_url: None,
                deezer_id: Some(id.to_string()),
            },
            tracks,
        })
    }

    async fn overlay_local_on_artist_detail_with_bundle(
        &self,
        detail: &mut CatalogArtistDetail,
        bundle: &LocalLookupBundle,
    ) -> Result<()> {
        detail.artist.local_artist_id = None;
        detail.artist.in_library = false;
        detail.artist.track_discography = false;
        let norm_art = normalize_title(&detail.artist.name);
        if let Some((lid, td)) = bundle.artists.get(&norm_art) {
            detail.artist.local_artist_id = Some(*lid);
            detail.artist.in_library = true;
            detail.artist.track_discography = *td;
        } else {
            let collapsed = norm_art.replace(' ', "");
            if let Some((_, (lid, td))) = bundle
                .artists
                .iter()
                .find(|(k, _)| k.replace(' ', "") == collapsed && !collapsed.is_empty())
            {
                detail.artist.local_artist_id = Some(*lid);
                detail.artist.in_library = true;
                detail.artist.track_discography = *td;
            }
        }

        // Batch-load all cached album tracklists from SQLite and deserialize outside the DB mutex
        let album_keys: Vec<String> = detail
            .albums
            .iter()
            .chain(detail.eps.iter())
            .chain(detail.singles.iter())
            .chain(detail.extras.iter())
            .map(|a| album_detail_cache_key(&a.provider, &a.id))
            .collect();

        let cached_details = self.load_cached_album_details(album_keys).await;

        let apply_alb = |list: &mut Vec<CatalogAlbumResult>| {
            for alb in list {
                alb.local_album_id = None;
                alb.owned_tracks = 0;
                let key = format!("{}::{}", norm_art, normalize_title(&alb.title));
                let mut folder_owned = 0i64;
                if let Some((lid, owned)) = bundle
                    .album_by_catalog_id
                    .get(&alb.id)
                    .and_then(|id_v| {
                        bundle
                            .albums
                            .values()
                            .find(|(aid, _)| aid == id_v)
                            .copied()
                    })
                    .or_else(|| bundle.albums.get(&key).copied())
                {
                    alb.local_album_id = Some(lid);
                    folder_owned = owned;
                }

                let paired_ids: Vec<i64> = alb
                    .local_album_id
                    .and_then(|lid| bundle.pair_map.get(&lid))
                    .map(|v| v.iter().map(|(pid, _)| *pid).collect())
                    .unwrap_or_default();

                let cache_k = album_detail_cache_key(&alb.provider, &alb.id);
                let mut track_matched = 0i64;
                if let Some(full) = cached_details.get(&cache_k) {
                    if alb.track_count.unwrap_or(0) <= 0 {
                        alb.track_count = full.album.track_count.filter(|&n| n > 0).or_else(|| {
                            if !full.tracks.is_empty() {
                                Some(full.tracks.len() as i64)
                            } else {
                                None
                            }
                        });
                    }
                    for tr in &full.tracks {
                        if match_local_track(
                            &bundle.tracks,
                            alb.local_album_id,
                            &paired_ids,
                            &tr.artist_name,
                            Some(&full.album.artist_name),
                            Some(&full.album.title),
                            Some(tr.track_number),
                            &tr.title,
                            tr.isrc.as_deref(),
                            tr.duration_ms,
                        )
                        .is_some()
                        {
                            track_matched += 1;
                        }
                    }
                }

                let total = alb.track_count.unwrap_or(0);
                let combined = track_matched.max(folder_owned);
                alb.owned_tracks = if total > 0 { combined.min(total) } else { combined };
            }
        };
        apply_alb(&mut detail.albums);
        apply_alb(&mut detail.eps);
        apply_alb(&mut detail.singles);
        apply_alb(&mut detail.extras);
        Ok(())
    }

    pub fn refresh_explore_in_background(&self) {
        if let Some(guard) = self.begin_refresh_guard(EXPLORE_CACHE_KEY) {
            let svc = self.clone();
            tokio::spawn(async move {
                let _guard = guard;
                if let Ok(bundle) = svc.load_local_lookup().await {
                    let _ = svc.compute_and_cache_explore_with_bundle(&bundle).await;
                }
            });
        }
    }

    fn postprocess_explore_response(
        bundle: &LocalLookupBundle,
        mut res: ExploreResponse,
    ) -> ExploreResponse {
        let owned_catalog_ids: HashSet<String> =
            bundle.album_by_catalog_id.keys().cloned().collect();

        res.new_releases = filter_unowned_recommendations(
            res.new_releases,
            &bundle.owned_base_keys,
            &owned_catalog_ids,
            16,
        );
        res.heavy_rotation = filter_unowned_recommendations(
            res.heavy_rotation,
            &bundle.owned_base_keys,
            &owned_catalog_ids,
            16,
        );
        res.albums_for_you = filter_unowned_recommendations(
            res.albums_for_you,
            &bundle.owned_base_keys,
            &owned_catalog_ids,
            20,
        );
        res.discography_gaps = filter_unowned_recommendations(
            res.discography_gaps,
            &bundle.owned_base_keys,
            &owned_catalog_ids,
            16,
        );

        dedupe_explore_sections(
            &mut res.new_releases,
            &mut res.heavy_rotation,
            &mut res.albums_for_you,
            &mut res.discography_gaps,
        );

        // Overlay live library & follow state onto cached artists_to_explore
        for art in &mut res.artists_to_explore {
            let norm = normalize_title(&art.name);
            if let Some(&(local_id, td)) = bundle.artists.get(&norm) {
                art.local_artist_id = Some(local_id);
                art.in_library = true;
                art.track_discography = td;
            } else {
                art.local_artist_id = None;
                art.in_library = false;
                art.track_discography = false;
            }
        }
        // Keep unowned discovery artists ahead of already-owned artists
        res.artists_to_explore.sort_by_key(|a| a.in_library);

        res
    }

    async fn chart_explore_fallback(
        &self,
        bundle: &LocalLookupBundle,
        now: i64,
        seed_names: Vec<String>,
    ) -> ExploreResponse {
        #[derive(Serialize, Deserialize)]
        struct ChartCachePayload {
            albums_for_you: Vec<HomeRecommendationItem>,
            new_releases: Vec<HomeRecommendationItem>,
            artists_to_explore: Vec<ExploreArtistItem>,
        }

        if let Some(raw) = self.get_cached(DEEZER_CHART_FALLBACK_KEY).await {
            if let Ok(cached) = serde_json::from_str::<ChartCachePayload>(&raw) {
                return Self::postprocess_explore_response(
                    bundle,
                    ExploreResponse {
                        generated_at: now,
                        albums_for_you: cached.albums_for_you,
                        artists_to_explore: cached.artists_to_explore,
                        new_releases: cached.new_releases,
                        heavy_rotation: Vec::new(),
                        discography_gaps: Vec::new(),
                        seed_artists: seed_names,
                    },
                );
            }
        }

        let cutoff = new_releases_cutoff_date(Utc::now().date_naive());
        let (albums_res, artists_res) = tokio::join!(
            fetch_with_timeout(CATALOG_REQ_TIMEOUT, self.deezer.chart_albums(20)),
            fetch_with_timeout(CATALOG_REQ_TIMEOUT, self.deezer.chart_artists(16)),
        );

        let mut albums_for_you: Vec<HomeRecommendationItem> = Vec::new();
        let mut new_releases: Vec<HomeRecommendationItem> = Vec::new();
        for alb in albums_res.unwrap_or_default() {
            if is_extra_release_title(&alb.title) {
                continue;
            }
            let rt = normalize_record_type(alb.record_type.as_deref(), alb.nb_tracks);
            let artist_id = alb
                .artist
                .as_ref()
                .map(|a| a.id.to_string())
                .unwrap_or_default();
            let artist_name = alb
                .artist
                .as_ref()
                .map(|a| a.name.clone())
                .unwrap_or_default();
            if artist_name.is_empty() {
                continue;
            }
            let item = HomeRecommendationItem {
                provider: "deezer".to_string(),
                id: alb.id.to_string(),
                title: alb.title,
                artist_id,
                artist_name,
                cover_url: alb.cover_xl.or(alb.cover_big).or(alb.cover_medium),
                release_type: rt,
                release_date: alb.release_date.clone(),
                track_count: alb.nb_tracks.filter(|&n| n > 0),
                explicit: alb.explicit_lyrics.unwrap_or(false),
                reason: "Popular on Deezer".to_string(),
            };
            if item.release_date.as_deref().unwrap_or("") >= cutoff.as_str() {
                let mut nr = item.clone();
                nr.reason = "Trending new release".to_string();
                new_releases.push(nr);
            }
            albums_for_you.push(item);
        }

        let mut artists_to_explore: Vec<ExploreArtistItem> = Vec::new();
        for art in artists_res.unwrap_or_default() {
            let norm = normalize_title(&art.name);
            let local_artist = bundle.artists.get(&norm);
            artists_to_explore.push(ExploreArtistItem {
                provider: "deezer".to_string(),
                id: art.id.to_string(),
                name: art.name,
                image_url: art.picture_xl.or(art.picture_big).or(art.picture_medium),
                reason: "Trending artist".to_string(),
                local_artist_id: local_artist.map(|a| a.0),
                in_library: local_artist.is_some(),
                track_discography: local_artist.map(|a| a.1).unwrap_or(false),
            });
        }

        if !albums_for_you.is_empty() || !artists_to_explore.is_empty() {
            let payload = ChartCachePayload {
                albums_for_you: albums_for_you.clone(),
                new_releases: new_releases.clone(),
                artists_to_explore: artists_to_explore.clone(),
            };
            if let Ok(json) = serde_json::to_string(&payload) {
                self.set_cached(
                    DEEZER_CHART_FALLBACK_KEY,
                    "deezer",
                    &json,
                    DEEZER_CHART_FALLBACK_TTL_SECS,
                )
                .await;
            }
        }

        Self::postprocess_explore_response(
            bundle,
            ExploreResponse {
                generated_at: now,
                albums_for_you,
                artists_to_explore,
                new_releases,
                heavy_rotation: Vec::new(),
                discography_gaps: Vec::new(),
                seed_artists: seed_names,
            },
        )
    }

    pub async fn catalog_explore(&self, force_refresh: bool) -> Result<ExploreResponse> {
        let bundle = self.load_local_lookup().await?;

        if !force_refresh {
            if let Some(entry) = self.get_cached_entry(EXPLORE_CACHE_KEY).await {
                if let Ok(parsed) = serde_json::from_str::<ExploreResponse>(&entry.payload_json) {
                    if entry.is_stale {
                        self.refresh_explore_in_background();
                    }
                    return Ok(Self::postprocess_explore_response(&bundle, parsed));
                }
            }
        }

        self.compute_and_cache_explore_with_bundle(&bundle).await
    }

    async fn compute_and_cache_explore_with_bundle(
        &self,
        bundle: &LocalLookupBundle,
    ) -> Result<ExploreResponse> {
        let now = Utc::now().timestamp();
        let cutoff = new_releases_cutoff_date(Utc::now().date_naive());
        let rot_seed = RECOMMENDATION_ROTATION_COUNTER
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);

        let owned_album_keys = &bundle.owned_base_keys;
        let owned_catalog_ids: HashSet<String> =
            bundle.album_by_catalog_id.keys().cloned().collect();

        // Score artists using recent listening + all-time heavy rotation + collection depth
        let mut affinity_seeds = self
            .db
            .run(move |conn| crate::db::telemetry::compute_artist_affinity_scores(conn, now, 10))
            .await?;

        // Keep top 2 highest-affinity artists anchored, rotate the rest for freshness
        if affinity_seeds.len() > 5 {
            let tail = affinity_seeds.split_off(2);
            let mut rotated_tail = tail;
            let shift = (rot_seed as usize) % rotated_tail.len();
            rotated_tail.rotate_left(shift);
            rotated_tail.truncate(3);
            affinity_seeds.extend(rotated_tail);
        }

        if affinity_seeds.is_empty() {
            return Ok(self.chart_explore_fallback(bundle, now, Vec::new()).await);
        }

        let seed_names: Vec<String> = affinity_seeds
            .iter()
            .map(|s| s.artist_name.clone())
            .collect();

        // Resolve any missing deezer_ids concurrently
        let seed_futs = affinity_seeds.into_iter().map(|seed| async move {
            let resolved_id = match seed.deezer_id.clone() {
                Some(did) if !did.is_empty() => Some(did),
                _ => {
                    let hits = self
                        .resolve_artists_by_name(&seed.artist_name, false)
                        .await
                        .ok();
                    if let Some(best) = hits.and_then(|v| v.into_iter().next()) {
                        let did = best.id;
                        if let Some(local_id) = seed.local_artist_id {
                            let did_save = did.clone();
                            let _ = self
                                .db
                                .run(move |conn| {
                                    conn.execute(
                                        "UPDATE local_artists SET deezer_id = ?1 WHERE id = ?2",
                                        params![did_save, local_id],
                                    )?;
                                    Ok(())
                                })
                                .await;
                        }
                        Some(did)
                    } else {
                        None
                    }
                }
            };
            (seed, resolved_id)
        });

        let mut resolved_seeds: Vec<(crate::db::telemetry::ArtistAffinityScore, String)> =
            Vec::new();
        let mut seed_deezer_ids: HashSet<String> = HashSet::new();
        let mut seed_norm_names: HashSet<String> = HashSet::new();
        for (seed, maybe_did) in join_all(seed_futs).await {
            seed_norm_names.insert(normalize_title(&seed.artist_name));
            if let Some(did) = maybe_did {
                seed_deezer_ids.insert(did.clone());
                resolved_seeds.push((seed, did));
            }
        }

        if resolved_seeds.is_empty() {
            return Ok(self.chart_explore_fallback(bundle, now, seed_names).await);
        }

        // Concurrently fetch seed discographies + related artists across ALL 5 seeds
        let gap_futs = resolved_seeds.iter().take(5).map(|(seed, did)| {
            let seed = seed.clone();
            let did = did.clone();
            async move {
                let cache_key = artist_detail_cache_key("deezer", &did);
                if let Some(cached) = self.get_cached(&cache_key).await {
                    if let Ok(detail) = serde_json::from_str::<CatalogArtistDetail>(&cached) {
                        let mut cands = Vec::new();
                        cands.extend(detail.albums);
                        cands.extend(detail.eps);
                        cands.sort_by(|a, b| b.release_date.cmp(&a.release_date));
                        return (seed, did, cands);
                    }
                }
                let raw = fetch_with_timeout(CATALOG_REQ_TIMEOUT, self.deezer.artist_albums(&did))
                    .await
                    .unwrap_or_default();
                let mut cands: Vec<CatalogAlbumResult> = raw
                    .into_iter()
                    .filter(|a| !is_extra_release_title(&a.title))
                    .filter_map(|alb| {
                        let rt = normalize_record_type(alb.record_type.as_deref(), alb.nb_tracks);
                        if rt != "album" && rt != "ep" {
                            return None;
                        }
                        Some(CatalogAlbumResult {
                            provider: "deezer".to_string(),
                            id: alb.id.to_string(),
                            title: alb.title,
                            artist_id: did.clone(),
                            artist_name: alb
                                .artist
                                .map(|ar| ar.name)
                                .unwrap_or_else(|| seed.artist_name.clone()),
                            cover_url: alb.cover_xl.or(alb.cover_big).or(alb.cover_medium),
                            release_type: rt,
                            release_date: alb.release_date,
                            track_count: alb.nb_tracks.filter(|&n| n > 0),
                            explicit: alb.explicit_lyrics.unwrap_or(false),
                            local_album_id: None,
                            owned_tracks: 0,
                            itunes_collection_id: None,
                            apple_music_url: None,
                            deezer_id: Some(alb.id.to_string()),
                        })
                    })
                    .collect();
                cands.sort_by(|a, b| b.release_date.cmp(&a.release_date));
                (seed, did, cands)
            }
        });

        let related_futs = resolved_seeds.iter().take(5).map(|(seed, did)| {
            let seed = seed.clone();
            let did = did.clone();
            async move {
                let list =
                    fetch_with_timeout(CATALOG_REQ_TIMEOUT, self.deezer.artist_related(&did))
                        .await
                        .unwrap_or_default();
                (seed, list)
            }
        });

        let (gap_results, related_results) = tokio::join!(join_all(gap_futs), join_all(related_futs));

        let mut scored_gaps: Vec<ScoredRecommendation> = Vec::new();
        let mut new_release_candidates: Vec<HomeRecommendationItem> = Vec::new();
        let mut scored_heavy: Vec<ScoredRecommendation> = Vec::new();

        for (seed, _did, candidates) in gap_results {
            let mut added_for_artist = 0usize;
            let is_heavy = seed.all_time_plays > 0 || seed.recent_plays > 0;
            for (idx, alb) in candidates.into_iter().enumerate() {
                let base_key = canonical_album_key(&alb.artist_name, &alb.title);
                if owned_album_keys.contains(&base_key) || owned_catalog_ids.contains(&alb.id) {
                    continue;
                }
                let artist_name = if alb.artist_name.is_empty() {
                    seed.artist_name.clone()
                } else {
                    alb.artist_name
                };
                let item = HomeRecommendationItem {
                    provider: alb.provider,
                    id: alb.id,
                    title: alb.title,
                    artist_id: alb.artist_id,
                    artist_name,
                    cover_url: alb.cover_url,
                    release_type: alb.release_type,
                    release_date: alb.release_date.clone(),
                    track_count: alb.track_count,
                    explicit: alb.explicit,
                    reason: format!("Complete {}'s discography", seed.artist_name),
                };

                if idx < 2 && item.release_date.as_deref().unwrap_or("") >= cutoff.as_str() {
                    let mut nr = item.clone();
                    nr.reason = format!("Recent release from {}", seed.artist_name);
                    new_release_candidates.push(nr);
                }

                if is_heavy && added_for_artist < 2 {
                    let mut hr = item.clone();
                    hr.reason = if seed.recent_plays > 0 {
                        format!("Because you've been playing {}", seed.artist_name)
                    } else {
                        format!("From your heavy rotation: {}", seed.artist_name)
                    };
                    scored_heavy.push(ScoredRecommendation {
                        item: hr,
                        score: seed.total_score + seed.recent_score * 0.5 - (idx as f64) * 2.0,
                        from_heavy_rotation: true,
                        seed_key: Some(seed.artist_key.clone()),
                    });
                }

                scored_gaps.push(ScoredRecommendation {
                    item,
                    score: seed.total_score - (idx as f64) * 3.0,
                    from_heavy_rotation: is_heavy,
                    seed_key: Some(seed.artist_key.clone()),
                });
                added_for_artist += 1;
                if added_for_artist >= 3 {
                    break;
                }
            }
        }

        // Aggregate related artists across all 5 seeds with overlap reinforcement:
        // multiplier = 1.0 + 0.45 * (hits - 1)
        struct RelatedAgg {
            id: String,
            name: String,
            image_url: Option<String>,
            hits: usize,
            best_seed: crate::db::telemetry::ArtistAffinityScore,
            seed_names: Vec<String>,
            in_library: bool,
            local_artist_id: Option<i64>,
            track_discography: bool,
        }
        let mut rel_map: HashMap<String, RelatedAgg> = HashMap::new();

        for (seed, rel_list) in related_results {
            for rel in rel_list {
                let rel_id = rel.id.to_string();
                let rel_norm = normalize_title(&rel.name);
                if seed_deezer_ids.contains(&rel_id) || seed_norm_names.contains(&rel_norm) {
                    continue;
                }
                let image_url = rel
                    .picture_xl
                    .or(rel.picture_big)
                    .or(rel.picture_medium);
                let local_artist = bundle.artists.get(&rel_norm);

                let entry = rel_map.entry(rel_id.clone()).or_insert_with(|| RelatedAgg {
                    id: rel_id,
                    name: rel.name.clone(),
                    image_url: image_url.clone(),
                    hits: 0,
                    best_seed: seed.clone(),
                    seed_names: Vec::new(),
                    in_library: local_artist.is_some(),
                    local_artist_id: local_artist.map(|a| a.0),
                    track_discography: local_artist.map(|a| a.1).unwrap_or(false),
                });
                entry.hits += 1;
                if entry.image_url.is_none() {
                    entry.image_url = image_url;
                }
                if !entry.seed_names.iter().any(|n| n == &seed.artist_name) {
                    entry.seed_names.push(seed.artist_name.clone());
                }
                if seed.total_score > entry.best_seed.total_score {
                    entry.best_seed = seed.clone();
                }
            }
        }

        let mut ranked_related: Vec<(RelatedAgg, f64)> = rel_map
            .into_values()
            .map(|agg| {
                let overlap_mult = 1.0 + 0.45 * (agg.hits.saturating_sub(1) as f64);
                let base_score = agg.best_seed.total_score.max(10.0) * overlap_mult;
                (agg, base_score)
            })
            .collect();

        // Demote already-owned artists in artists_to_explore while preserving overlap reinforcement
        ranked_related.sort_by(|a, b| {
            a.0.in_library
                .cmp(&b.0.in_library)
                .then_with(|| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal))
                .then_with(|| a.0.name.to_lowercase().cmp(&b.0.name.to_lowercase()))
        });

        let mut artists_to_explore: Vec<ExploreArtistItem> = Vec::new();
        let mut related_queue: Vec<(
            String,
            String,
            crate::db::telemetry::ArtistAffinityScore,
            f64,
            String,
        )> = Vec::new();

        for (agg, reinforced_score) in ranked_related {
            let reason = if agg.seed_names.len() >= 2 {
                format!("Similar to {} & {}", agg.seed_names[0], agg.seed_names[1])
            } else if agg.best_seed.recent_plays > 0 {
                format!("Because you play {}", agg.best_seed.artist_name)
            } else {
                format!("Similar to {}", agg.best_seed.artist_name)
            };

            if artists_to_explore.len() < 16 {
                artists_to_explore.push(ExploreArtistItem {
                    provider: "deezer".to_string(),
                    id: agg.id.clone(),
                    name: agg.name.clone(),
                    image_url: agg.image_url.clone(),
                    reason: reason.clone(),
                    local_artist_id: agg.local_artist_id,
                    in_library: agg.in_library,
                    track_discography: agg.track_discography,
                });
            }
            if related_queue.len() < 10 {
                related_queue.push((
                    agg.id,
                    agg.name,
                    agg.best_seed,
                    reinforced_score,
                    reason,
                ));
            }
        }

        // Fetch related artists' albums concurrently
        let rel_album_futs = related_queue.into_iter().map(
            |(rel_id, rel_name, seed, reinforced_score, rel_reason)| async move {
                let albums =
                    fetch_with_timeout(CATALOG_REQ_TIMEOUT, self.deezer.artist_albums(&rel_id))
                        .await
                        .unwrap_or_default();
                (rel_id, rel_name, seed, reinforced_score, rel_reason, albums)
            },
        );

        let mut scored_albums: Vec<ScoredRecommendation> = Vec::new();
        for (rel_id, rel_name, seed, reinforced_score, rel_reason, mut albums) in
            join_all(rel_album_futs).await
        {
            albums.retain(|a| {
                !is_extra_release_title(&a.title) && {
                    let rt = normalize_record_type(a.record_type.as_deref(), a.nb_tracks);
                    rt == "album" || rt == "ep"
                }
            });
            albums.sort_by(|a, b| b.release_date.cmp(&a.release_date));

            let is_heavy = seed.all_time_plays > 0 || seed.recent_plays > 0;
            let mut added = 0usize;
            for alb in albums {
                let alb_id = alb.id.to_string();
                let base_key = canonical_album_key(&rel_name, &alb.title);
                if owned_album_keys.contains(&base_key) || owned_catalog_ids.contains(&alb_id) {
                    continue;
                }
                let reason = if rel_reason.contains('&') {
                    rel_reason.clone()
                } else if seed.recent_plays > 0 {
                    format!("Because you've been playing {}", seed.artist_name)
                } else {
                    format!("Inspired by {}", seed.artist_name)
                };
                let item = HomeRecommendationItem {
                    provider: "deezer".to_string(),
                    id: alb_id,
                    title: alb.title,
                    artist_id: rel_id.clone(),
                    artist_name: rel_name.clone(),
                    cover_url: alb.cover_xl.or(alb.cover_big).or(alb.cover_medium),
                    release_type: normalize_record_type(alb.record_type.as_deref(), alb.nb_tracks),
                    release_date: alb.release_date.clone(),
                    track_count: alb.nb_tracks,
                    explicit: alb.explicit_lyrics.unwrap_or(false),
                    reason,
                };

                if added == 0 && item.release_date.as_deref().unwrap_or("") >= cutoff.as_str() {
                    let mut nr = item.clone();
                    nr.reason = format!("New from {} · similar to {}", rel_name, seed.artist_name);
                    new_release_candidates.push(nr);
                }

                let score = reinforced_score - (added as f64) * 4.0;
                if is_heavy || scored_heavy.len() < 8 {
                    let mut hr = item.clone();
                    if !is_heavy {
                        hr.reason = format!("Based on your collection: {}", seed.artist_name);
                    }
                    scored_heavy.push(ScoredRecommendation {
                        item: hr,
                        score: score + if is_heavy { 15.0 } else { 0.0 },
                        from_heavy_rotation: is_heavy,
                        seed_key: Some(seed.artist_key.clone()),
                    });
                }

                scored_albums.push(ScoredRecommendation {
                    item,
                    score,
                    from_heavy_rotation: is_heavy,
                    seed_key: Some(seed.artist_key.clone()),
                });
                added += 1;
                if added >= 2 {
                    break;
                }
            }
        }

        let mut albums_pool =
            rank_explore_candidates(scored_albums, owned_album_keys, &owned_catalog_ids, 20);
        let mut gaps_pool =
            rank_explore_candidates(scored_gaps, owned_album_keys, &owned_catalog_ids, 16);
        let mut heavy_pool =
            rank_explore_candidates(scored_heavy, owned_album_keys, &owned_catalog_ids, 16);

        new_release_candidates.sort_by(|a, b| b.release_date.cmp(&a.release_date));
        let mut new_releases = filter_unowned_recommendations(
            new_release_candidates,
            owned_album_keys,
            &owned_catalog_ids,
            16,
        );

        dedupe_explore_sections(
            &mut new_releases,
            &mut heavy_pool,
            &mut albums_pool,
            &mut gaps_pool,
        );

        let result = ExploreResponse {
            generated_at: now,
            albums_for_you: albums_pool,
            artists_to_explore,
            new_releases,
            heavy_rotation: heavy_pool,
            discography_gaps: gaps_pool,
            seed_artists: seed_names,
        };

        if !result.albums_for_you.is_empty()
            || !result.discography_gaps.is_empty()
            || !result.artists_to_explore.is_empty()
        {
            if let Ok(json) = serde_json::to_string(&result) {
                self.set_cached(EXPLORE_CACHE_KEY, "deezer", &json, EXPLORE_TTL_SECS)
                    .await;
            }
        }

        Ok(result)
    }

    pub async fn home_recommendations(
        &self,
        force_refresh: bool,
    ) -> Result<HomeRecommendationsResponse> {
        let explore = self.catalog_explore(force_refresh).await?;
        let mut recommended = explore.albums_for_you;
        recommended.truncate(12);
        let mut discography_gaps = explore.discography_gaps;
        discography_gaps.truncate(12);
        Ok(HomeRecommendationsResponse {
            generated_at: explore.generated_at,
            recommended,
            discography_gaps,
        })
    }

    pub async fn load_local_lookup(&self) -> Result<LocalLookupBundle> {
        self.db
            .run(|conn| {
                let mut artists = HashMap::new();
                {
                    let mut st = conn.prepare(
                        "SELECT id, display_name, folder_name, track_discography FROM local_artists",
                    )?;
                    let rows = st.query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)? != 0,
                        ))
                    })?;
                    for (id, disp, fold, td) in rows.flatten() {
                        artists.insert(normalize_title(&disp), (id, td));
                        artists.insert(normalize_title(&fold), (id, td));
                    }
                }

                let mut albums = HashMap::new();
                let mut owned_base_keys = HashSet::new();
                let mut album_by_catalog_id = HashMap::new();
                let mut album_meta = HashMap::new();
                let mut album_artist_names: HashMap<i64, Vec<String>> = HashMap::new();
                {
                    let mut st = conn.prepare(
                        "SELECT al.id, ar.id, ar.display_name, al.title, al.owned_tracks, al.catalog_id, al.album_artist
                         FROM local_albums al JOIN local_artists ar ON ar.id = al.artist_id",
                    )?;
                    let rows = st.query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, i64>(4)?,
                            r.get::<_, Option<String>>(5)?,
                            r.get::<_, Option<String>>(6)?,
                        ))
                    })?;
                    for (id, art_id, ar, al, owned, cid, album_artist) in rows.flatten() {
                        let exact = format!("{}::{}", normalize_title(&ar), normalize_title(&al));
                        albums.insert(exact.clone(), (id, owned));
                        owned_base_keys.insert(exact);
                        owned_base_keys.insert(canonical_album_key(&ar, &al));

                        let mut names = vec![ar];
                        if let Some(aa) = album_artist
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                        {
                            owned_base_keys.insert(format!(
                                "{}::{}",
                                normalize_title(&aa),
                                normalize_title(&al)
                            ));
                            owned_base_keys.insert(canonical_album_key(&aa, &al));
                            names.push(aa);
                        }
                        album_artist_names.insert(id, names);
                        album_meta.insert(id, (art_id, al));
                        if let Some(c) = cid.filter(|s| !s.is_empty()) {
                            album_by_catalog_id.insert(c, id);
                        }
                    }
                }

                let mut tracks = Vec::new();
                {
                    let mut st = conn.prepare(
                        "SELECT t.id, t.album_id, t.artist_id, ar.display_name, al.title, t.track_number, t.title, t.isrc, t.duration_ms, t.quality_tier, t.codec
                         FROM local_tracks t
                         JOIN local_artists ar ON ar.id = t.artist_id
                         JOIN local_albums al ON al.id = t.album_id",
                    )?;
                    let rows = st.query_map([], |r| {
                        let raw_title: String = r.get(6)?;
                        let album_title: String = r.get(4)?;
                        Ok(LocalTrackLookup {
                            id: r.get(0)?,
                            album_id: r.get(1)?,
                            artist_id: r.get(2)?,
                            norm_artist: normalize_title(&r.get::<_, String>(3)?),
                            norm_album: normalize_title(&album_title),
                            album_title,
                            track_number: r.get(5)?,
                            norm_title: normalize_title(&raw_title),
                            raw_title,
                            isrc: r.get(7)?,
                            duration_ms: r.get(8)?,
                            quality_tier: r.get(9)?,
                            codec: r.get(10)?,
                        })
                    })?;
                    for r in rows.flatten() {
                        tracks.push(r);
                    }
                }

                let (pair_map, _) = load_all_album_pairs(conn).unwrap_or_default();

                // Propagate canonical ownership keys across paired album editions
                for (&alb_id, peers) in &pair_map {
                    let Some(names_a) = album_artist_names.get(&alb_id) else {
                        continue;
                    };
                    for &(peer_id, _) in peers {
                        if let Some((_, peer_title)) = album_meta.get(&peer_id) {
                            for ar_a in names_a {
                                owned_base_keys.insert(canonical_album_key(ar_a, peer_title));
                            }
                        }
                    }
                }

                Ok(LocalLookupBundle {
                    artists,
                    albums,
                    owned_base_keys,
                    album_by_catalog_id,
                    album_meta,
                    pair_map,
                    tracks,
                })
            })
            .await
    }
}

#[derive(Debug, Clone)]
pub struct LocalLookupBundle {
    pub artists: HashMap<String, (i64, bool)>,
    pub albums: HashMap<String, (i64, i64)>,
    pub owned_base_keys: HashSet<String>,
    pub album_by_catalog_id: HashMap<String, i64>,
    pub album_meta: HashMap<i64, (i64, String)>,
    pub pair_map: HashMap<i64, Vec<(i64, bool)>>,
    pub tracks: Vec<LocalTrackLookup>,
}

#[derive(Debug, Clone)]
pub struct LocalTrackLookup {
    pub id: i64,
    pub album_id: i64,
    #[allow(dead_code)]
    pub artist_id: i64,
    pub norm_artist: String,
    pub album_title: String,
    pub norm_album: String,
    pub track_number: Option<i64>,
    pub raw_title: String,
    pub norm_title: String,
    pub isrc: Option<String>,
    pub duration_ms: Option<i64>,
    pub quality_tier: String,
    pub codec: String,
}

#[derive(Debug, Clone)]
pub struct LocalTrackMatch {
    pub id: i64,
    pub album_id: i64,
    pub album_title: String,
    pub quality_tier: String,
    pub codec: String,
    pub is_shared: bool,
}

fn artists_match(local_norm_artist: &str, target_norm_artist: &str) -> bool {
    if local_norm_artist.is_empty() || target_norm_artist.is_empty() {
        return false;
    }
    let lc = local_norm_artist.replace(' ', "");
    let tc = target_norm_artist.replace(' ', "");
    (!lc.is_empty() && lc == tc)
        || is_likely_same_title(local_norm_artist, target_norm_artist)
        || target_norm_artist.contains(local_norm_artist)
        || local_norm_artist.contains(target_norm_artist)
}

fn variant_keyword_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b(remix(es)?|instrumental(s)?|acapella|a cappella|sped up|slowed|live|acoustic|demo)\b").unwrap()
    })
}

pub(crate) fn is_extra_release_title(title: &str) -> bool {
    static PAREN_RE: OnceLock<Regex> = OnceLock::new();
    static PHRASE_RE: OnceLock<Regex> = OnceLock::new();
    let paren = PAREN_RE.get_or_init(|| {
        Regex::new(r"(?i)(\(\s*[^)]*\b(remix(es)?|instrumental(s)?|live|acapella|a cappella|karaoke|sped up|slowed|commentary)\b[^)]*\)|\[\s*[^\]]*\b(remix(es)?|instrumental(s)?|live|acapella|a cappella|karaoke|sped up|slowed|commentary)\b[^\]]*\])").unwrap()
    });
    let phrase = PHRASE_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(remixes|remix album|instrumentals|live at|live from|live in)\b").unwrap()
    });
    paren.is_match(title) || phrase.is_match(title)
}

fn match_within_album_tracks(
    album_tracks: &[&LocalTrackLookup],
    track_number: Option<i64>,
    title: &str,
    n_title: &str,
    b_title: &str,
    isrc: Option<&str>,
    duration_ms: i64,
    is_shared: bool,
) -> Option<LocalTrackMatch> {
    let to_match = |l: &LocalTrackLookup| LocalTrackMatch {
        id: l.id,
        album_id: l.album_id,
        album_title: l.album_title.clone(),
        quality_tier: l.quality_tier.clone(),
        codec: l.codec.clone(),
        is_shared,
    };

    // 1. Exact ISRC
    if let Some(code) = isrc.filter(|s| !s.is_empty()) {
        if let Some(hit) = album_tracks
            .iter()
            .find(|l| l.isrc.as_deref().map(|s| s.eq_ignore_ascii_case(code)).unwrap_or(false))
        {
            return Some(to_match(hit));
        }
    }

    // 2. Exact normalized title match — NO duration rejection (handles CD/vinyl vs streaming drift!)
    if !n_title.is_empty() {
        if let Some(hit) = album_tracks.iter().find(|l| l.norm_title == n_title) {
            return Some(to_match(hit));
        }
    }

    // 3. Exact raw trimmed case-insensitive match when normalized title is empty (e.g. "?????" or "?") — NO duration rejection
    if n_title.is_empty() && !title.trim().is_empty() {
        let trimmed = title.trim();
        if let Some(hit) = album_tracks
            .iter()
            .find(|l| l.raw_title.trim().eq_ignore_ascii_case(trimmed))
        {
            return Some(to_match(hit));
        }
    }

    // 4. Relaxed stripped base-title match (ignores (Live ...), (Remix), + Artist, feat.) without duration gate if exact base title + same track_number
    if !b_title.is_empty() {
        if let Some(tn) = track_number.filter(|&n| n > 0) {
            if let Some(hit) = album_tracks.iter().find(|l| {
                l.track_number == Some(tn) && strip_album_scoped_variants(&l.raw_title) == b_title
            }) {
                return Some(to_match(hit));
            }
        }
        // Stripped base title exact match within ±6s (when duration available)
        if let Some(hit) = album_tracks.iter().find(|l| {
            let b_local = strip_album_scoped_variants(&l.raw_title);
            if b_local != b_title {
                return false;
            }
            match (l.duration_ms.filter(|&d| d > 0), duration_ms > 0) {
                (Some(ldur), true) => (ldur - duration_ms).abs() <= 6000,
                _ => true,
            }
        }) {
            return Some(to_match(hit));
        }
    }

    // 5. Same track_number + duration within ±5s (fixes symbol-only tracks like ????? vs _____, censored tracks, localized titles)
    if let Some(tn) = track_number.filter(|&n| n > 0) {
        if duration_ms > 0 {
            if let Some(hit) = album_tracks.iter().find(|l| {
                l.track_number == Some(tn)
                    && l.duration_ms
                        .map(|ldur| ldur > 0 && (ldur - duration_ms).abs() <= 5000)
                        .unwrap_or(false)
            }) {
                return Some(to_match(hit));
            }
        }
    }

    // 6. Prefix match + duration within ±2s
    if duration_ms > 0 && !b_title.is_empty() && b_title.len() >= 3 {
        if let Some(hit) = album_tracks.iter().find(|l| {
            let b_local = strip_album_scoped_variants(&l.raw_title);
            if b_local.len() < 3 {
                return false;
            }
            let prefix_ok = b_local.starts_with(b_title) || b_title.starts_with(&b_local);
            prefix_ok
                && l.duration_ms
                    .map(|ldur| ldur > 0 && (ldur - duration_ms).abs() <= 2000)
                    .unwrap_or(false)
        }) {
            return Some(to_match(hit));
        }
    }

    // 7. Fuzzy normalized / stripped title + duration within ±6s
    if !b_title.is_empty() {
        if let Some(hit) = album_tracks.iter().find(|l| {
            let b_local = strip_album_scoped_variants(&l.raw_title);
            let title_ok = is_likely_same_title(&l.norm_title, n_title)
                || (!b_local.is_empty() && fuzzy_similarity(&b_local, b_title) >= 0.84);
            if !title_ok {
                return false;
            }
            match (l.duration_ms.filter(|&d| d > 0), duration_ms > 0) {
                (Some(ldur), true) => (ldur - duration_ms).abs() <= 6000,
                _ => true,
            }
        }) {
            return Some(to_match(hit));
        }
    }

    None
}

pub fn match_local_track(
    locals: &[LocalTrackLookup],
    scoped_local_album_id: Option<i64>,
    paired_album_ids: &[i64],
    artist: &str,
    album_artist: Option<&str>,
    album_title: Option<&str>,
    track_number: Option<i64>,
    title: &str,
    isrc: Option<&str>,
    duration_ms: i64,
) -> Option<LocalTrackMatch> {
    let n_title = normalize_title(title);
    let b_title = strip_album_scoped_variants(title);

    // Phase 1: Album-scoped match (NO artist name equality required — fixes collab/alias/soundtrack folders!)
    if let Some(aid) = scoped_local_album_id {
        let scoped: Vec<&LocalTrackLookup> =
            locals.iter().filter(|l| l.album_id == aid).collect();
        if let Some(hit) = match_within_album_tracks(
            &scoped,
            track_number,
            title,
            &n_title,
            &b_title,
            isrc,
            duration_ms,
            false,
        ) {
            return Some(hit);
        }
    }

    // Phase 2: Noctis Paired-Album Shared Ownership (NO artist name equality required!)
    if !paired_album_ids.is_empty() {
        let paired: Vec<&LocalTrackLookup> = locals
            .iter()
            .filter(|l| paired_album_ids.contains(&l.album_id))
            .collect();
        if let Some(hit) = match_within_album_tracks(
            &paired,
            track_number,
            title,
            &n_title,
            &b_title,
            isrc,
            duration_ms,
            true,
        ) {
            return Some(hit);
        }
    }

    // Phase 3: Global artist-scoped cross-release fallback (e.g. Fancy That inside Fancy Some More)
    // (a) Exact ISRC
    if let Some(code) = isrc.filter(|s| !s.is_empty()) {
        if let Some(hit) = locals
            .iter()
            .find(|l| l.isrc.as_deref().map(|s| s.eq_ignore_ascii_case(code)).unwrap_or(false))
        {
            return Some(LocalTrackMatch {
                id: hit.id,
                album_id: hit.album_id,
                album_title: hit.album_title.clone(),
                quality_tier: hit.quality_tier.clone(),
                codec: hit.codec.clone(),
                is_shared: false,
            });
        }
    }

    let n_art = normalize_title(artist);
    let n_alb_art = album_artist.map(normalize_title).unwrap_or_default();
    let artist_ok = |l: &LocalTrackLookup| {
        artists_match(&l.norm_artist, &n_art)
            || (!n_alb_art.is_empty() && artists_match(&l.norm_artist, &n_alb_art))
    };
    let n_alb = album_title.map(normalize_title).unwrap_or_default();
    let target_is_variant = variant_keyword_regex().is_match(&n_title);
    let target_alb_is_variant = variant_keyword_regex().is_match(&n_alb);

    // (b) Same artist + same normalized album + exact track_number + duration within ±5s
    if let Some(tn) = track_number.filter(|&n| n > 0) {
        if !n_alb.is_empty() && duration_ms > 0 {
            for l in locals {
                if !artist_ok(l) || l.track_number != Some(tn) {
                    continue;
                }
                if l.norm_album.is_empty()
                    || !is_likely_same_title(&l.norm_album, &n_alb)
                    || variant_keyword_regex().is_match(&l.norm_album) != target_alb_is_variant
                {
                    continue;
                }
                if !n_title.is_empty()
                    && !l.norm_title.is_empty()
                    && variant_keyword_regex().is_match(&l.norm_title) != target_is_variant
                {
                    continue;
                }
                if let Some(ldur) = l.duration_ms.filter(|&d| d > 0) {
                    if (ldur - duration_ms).abs() <= 5000 {
                        return Some(LocalTrackMatch {
                            id: l.id,
                            album_id: l.album_id,
                            album_title: l.album_title.clone(),
                            quality_tier: l.quality_tier.clone(),
                            codec: l.codec.clone(),
                            is_shared: false,
                        });
                    }
                }
            }
        }
    }

    // (c) Raw trimmed case-insensitive match when normalize_title is empty
    if n_title.is_empty() && !title.trim().is_empty() {
        let trimmed_target = title.trim();
        for l in locals {
            if !artist_ok(l) {
                continue;
            }
            if !n_alb.is_empty()
                && !l.norm_album.is_empty()
                && variant_keyword_regex().is_match(&l.norm_album) != target_alb_is_variant
            {
                continue;
            }
            if l.raw_title.trim().eq_ignore_ascii_case(trimmed_target) {
                if let Some(ldur) = l.duration_ms.filter(|&d| d > 0) {
                    if duration_ms > 0 && (ldur - duration_ms).abs() > 6000 {
                        continue;
                    }
                }
                return Some(LocalTrackMatch {
                    id: l.id,
                    album_id: l.album_id,
                    album_title: l.album_title.clone(),
                    quality_tier: l.quality_tier.clone(),
                    codec: l.codec.clone(),
                    is_shared: false,
                });
            }
        }
    }

    // (d) Normalized / fuzzy title + duration within ±6s
    if n_title.is_empty() {
        return None;
    }
    for l in locals {
        if !artist_ok(l) {
            continue;
        }
        if variant_keyword_regex().is_match(&l.norm_title) != target_is_variant {
            continue;
        }
        if is_likely_same_title(&l.norm_title, &n_title) {
            if let Some(ldur) = l.duration_ms {
                if duration_ms > 0 && (ldur - duration_ms).abs() > 6000 {
                    continue;
                }
            }
            return Some(LocalTrackMatch {
                id: l.id,
                album_id: l.album_id,
                album_title: l.album_title.clone(),
                quality_tier: l.quality_tier.clone(),
                codec: l.codec.clone(),
                is_shared: false,
            });
        }
    }
    None
}

fn normalize_record_type(raw: Option<&str>, nb_tracks: Option<i64>) -> String {
    match raw.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("ep") => "ep".to_string(),
        Some("single") => "single".to_string(),
        Some("compile") | Some("compilation") => "compilation".to_string(),
        Some("album") => {
            if nb_tracks.unwrap_or(10) <= 2 {
                "single".to_string()
            } else if nb_tracks.unwrap_or(10) <= 6 {
                "ep".to_string()
            } else {
                "album".to_string()
            }
        }
        _ => "album".to_string(),
    }
}

fn s_is_non_studio(sec: &[String]) -> bool {
    let set: HashSet<String> = sec.iter().map(|s| s.to_ascii_lowercase()).collect();
    set.contains("compilation") || set.contains("live") || set.contains("remix")
}

/// Classify an iTunes collection result into `"album" | "ep" | "single" | "compilation"`.
pub fn classify_itunes_collection_type(
    title: &str,
    collection_type: Option<&str>,
    track_count: Option<i64>,
) -> String {
    let lower = title.trim().to_ascii_lowercase();
    if is_extra_release_title(title)
        || collection_type
            .map(|c| c.eq_ignore_ascii_case("compilation"))
            .unwrap_or(false)
    {
        return "compilation".to_string();
    }
    if lower.ends_with("- ep") || lower.ends_with("(ep)") {
        return "ep".to_string();
    }
    if lower.ends_with("- single") || lower.ends_with("(single)") {
        return "single".to_string();
    }
    match track_count {
        Some(n) if n <= 2 => "single".to_string(),
        Some(n) if n <= 6 => "ep".to_string(),
        _ => "album".to_string(),
    }
}

fn release_dedupe_key(title: &str) -> String {
    let cleaned = title
        .trim()
        .trim_end_matches(" - Single")
        .trim_end_matches(" - EP")
        .trim_end_matches(" - single")
        .trim_end_matches(" - ep");
    normalize_title(cleaned)
}

/// Deduplicate and merge releases across iTunes (primary) and Deezer (parallel supplemental).
/// Preserves BOTH `itunes_collection_id`/`apple_music_url` and `deezer_id` on merged items,
/// prefers explicit over clean editions, and retains Deezer-only underground drops.
pub fn merge_artist_releases(
    itunes_releases: Vec<CatalogAlbumResult>,
    deezer_releases: Vec<CatalogAlbumResult>,
) -> Vec<CatalogAlbumResult> {
    let mut merged: HashMap<String, CatalogAlbumResult> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for alb in itunes_releases {
        let key = release_dedupe_key(&alb.title);
        if key.is_empty() {
            continue;
        }
        match merged.get_mut(&key) {
            None => {
                order.push(key.clone());
                merged.insert(key, alb);
            }
            Some(existing) => {
                // Prefer explicit edition over clean duplicate
                if !existing.explicit && alb.explicit {
                    *existing = alb;
                } else {
                    if existing.track_count.is_none() {
                        existing.track_count = alb.track_count;
                    }
                    if existing.cover_url.is_none() {
                        existing.cover_url = alb.cover_url;
                    }
                    if existing.apple_music_url.is_none() {
                        existing.apple_music_url = alb.apple_music_url;
                    }
                }
            }
        }
    }

    for dz in deezer_releases {
        let key = release_dedupe_key(&dz.title);
        if key.is_empty() {
            continue;
        }
        match merged.get_mut(&key) {
            None => {
                order.push(key.clone());
                merged.insert(key, dz);
            }
            Some(existing) => {
                // Retain BOTH iTunes and Deezer identifiers on merged releases
                if existing.deezer_id.is_none() {
                    existing.deezer_id = dz.deezer_id.clone().or_else(|| Some(dz.id.clone()));
                }
                if existing.itunes_collection_id.is_none() {
                    existing.itunes_collection_id = dz.itunes_collection_id.clone();
                }
                if existing.apple_music_url.is_none() {
                    existing.apple_music_url = dz.apple_music_url.clone();
                }
                if existing.track_count.is_none() {
                    existing.track_count = dz.track_count;
                }
                if existing.release_date.is_none() {
                    existing.release_date = dz.release_date;
                }
                if existing.cover_url.is_none() {
                    existing.cover_url = dz.cover_url;
                }
                if !existing.explicit && dz.explicit {
                    existing.explicit = true;
                }
            }
        }
    }

    order
        .into_iter()
        .filter_map(|k| merged.remove(&k))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_remix_instrumental_and_live_titles_as_extras() {
        assert!(is_extra_release_title("to hell with it (Remixes)"));
        assert!(is_extra_release_title("Heaven Knows (Remix)"));
        assert!(is_extra_release_title("Fancy That [Instrumental]"));
        assert!(is_extra_release_title("Live at Royal Albert Hall"));
        assert!(is_extra_release_title("Concert (Live)"));

        assert!(!is_extra_release_title("to hell with it"));
        assert!(!is_extra_release_title("Fancy That"));
        assert!(!is_extra_release_title("Fancy Some More"));
        assert!(!is_extra_release_title("Live Forever"));
    }

    #[test]
    fn matches_fancy_that_tracks_from_fancy_some_more_without_matching_remixes() {
        let locals = vec![
            LocalTrackLookup {
                id: 1,
                album_id: 10,
                artist_id: 1,
                norm_artist: "pinkpantheress".to_string(),
                album_title: "Fancy Some More".to_string(),
                norm_album: "fancy some more".to_string(),
                track_number: Some(2),
                raw_title: "Illegal".to_string(),
                norm_title: "illegal".to_string(),
                isrc: None,
                duration_ms: Some(150_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            LocalTrackLookup {
                id: 2,
                album_id: 10,
                artist_id: 1,
                norm_artist: "pinkpantheress".to_string(),
                album_title: "Fancy Some More".to_string(),
                norm_album: "fancy some more".to_string(),
                track_number: Some(12),
                raw_title: "Illegal (Nia Archives Remix)".to_string(),
                norm_title: "illegal nia archives remix".to_string(),
                isrc: None,
                duration_ms: Some(180_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
        ];

        assert!(match_local_track(
            &locals,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("Fancy That"),
            Some(2),
            "Illegal",
            None,
            150_000
        )
        .is_some());
        assert!(match_local_track(
            &locals,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("Fancy Some More"),
            Some(12),
            "Illegal (Nia Archives Remix)",
            None,
            180_000
        )
        .is_some());
        assert!(match_local_track(
            &locals,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("Fancy Some More"),
            Some(9),
            "Girl Like Me (Remix)",
            None,
            160_000
        )
        .is_none());
        // Original track not in locals must NOT match a remix
        let remix_only = vec![locals[1].clone()];
        assert!(match_local_track(
            &remix_only,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("Fancy That"),
            Some(2),
            "Illegal",
            None,
            180_000
        )
        .is_none());
    }

    #[test]
    fn matches_symbol_and_censored_tracks_via_album_track_number_and_raw_fallback() {
        let locals = vec![
            LocalTrackLookup {
                id: 42,
                album_id: 7,
                artist_id: 2,
                norm_artist: "che".to_string(),
                album_title: "closed captions".to_string(),
                norm_album: "closed captions".to_string(),
                track_number: Some(4),
                raw_title: "_____".to_string(),
                norm_title: "".to_string(),
                isrc: None,
                duration_ms: Some(142_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            LocalTrackLookup {
                id: 43,
                album_id: 8,
                artist_id: 2,
                norm_artist: "che".to_string(),
                album_title: "Sayso Says".to_string(),
                norm_album: "sayso says".to_string(),
                track_number: Some(6),
                raw_title: "i <3 seals".to_string(),
                norm_title: "i 3 seals".to_string(),
                isrc: None,
                duration_ms: Some(128_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            LocalTrackLookup {
                id: 44,
                album_id: 9,
                artist_id: 2,
                norm_artist: "che".to_string(),
                album_title: "single q".to_string(),
                norm_album: "single q".to_string(),
                track_number: Some(1),
                raw_title: "?????".to_string(),
                norm_title: "".to_string(),
                isrc: None,
                duration_ms: Some(115_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
        ];

        // (b) Catalog "?????" matches local "_____" via same album + track_number + ±5s duration
        let hit = match_local_track(
            &locals,
            Some(7),
            &[],
            "Che",
            Some("Che"),
            Some("closed captions"),
            Some(4),
            "?????",
            None,
            144_500,
        );
        assert_eq!(hit.as_ref().map(|m| m.id), Some(42));

        // Censored title / symbol title on same album+track matches when within ±5s
        let hit2 = match_local_track(
            &locals,
            Some(8),
            &[],
            "Che",
            Some("Che"),
            Some("Sayso Says"),
            Some(6),
            "i love seals",
            None,
            130_000,
        );
        assert_eq!(hit2.as_ref().map(|m| m.id), Some(43));

        // Different track_number or >5s duration mismatch must NOT match via rule (b)
        assert!(match_local_track(
            &locals,
            None,
            &[],
            "Che",
            Some("Che"),
            Some("closed captions"),
            Some(5),
            "?????",
            None,
            142_000
        )
        .is_none());
        assert!(match_local_track(
            &locals,
            Some(7),
            &[],
            "Che",
            Some("Che"),
            Some("closed captions"),
            Some(4),
            "?????",
            None,
            150_000
        )
        .is_none());

        // (c) Raw trimmed case-insensitive match when normalize_title is empty ("?????" == "?????")
        let hit3 = match_local_track(&locals, None, &[], "Che", None, None, None, " ????? ", None, 116_000);
        assert_eq!(hit3.as_ref().map(|m| m.id), Some(44));

        // Remix album must NOT match original album via rule (b)
        let remix_locals = vec![LocalTrackLookup {
            id: 99,
            album_id: 20,
            artist_id: 1,
            norm_artist: "pinkpantheress".to_string(),
            album_title: "to hell with it (Remixes)".to_string(),
            norm_album: "to hell with it remixes".to_string(),
            track_number: Some(4),
            raw_title: "?????".to_string(),
            norm_title: "".to_string(),
            isrc: None,
            duration_ms: Some(142_000),
            quality_tier: "cd_verified".to_string(),
            codec: "flac".to_string(),
        }];
        assert!(match_local_track(
            &remix_locals,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("to hell with it"),
            Some(4),
            "?????",
            None,
            142_000
        )
        .is_none());
    }

    #[test]
    fn album_scoped_collab_duration_drift_live_variants_and_paired_ownership_work() {
        let mut locals = vec![
            // Collab/alias track under MFDOOM folder for Madvillain
            LocalTrackLookup {
                id: 100,
                album_id: 50,
                artist_id: 10,
                norm_artist: "mfdoom".to_string(),
                album_title: "Madvillainy".to_string(),
                norm_album: "madvillainy".to_string(),
                track_number: Some(3),
                raw_title: "Accordion".to_string(),
                norm_title: "accordion".to_string(),
                isrc: None,
                duration_ms: Some(118_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            // Exact title inside same album with 35s vinyl/CD vs streaming duration drift (MBDTF/WLR)
            LocalTrackLookup {
                id: 101,
                album_id: 51,
                artist_id: 11,
                norm_artist: "kanye west".to_string(),
                album_title: "My Beautiful Dark Twisted Fantasy".to_string(),
                norm_album: "my beautiful dark twisted fantasy".to_string(),
                track_number: Some(9),
                raw_title: "Runaway".to_string(),
                norm_title: "runaway".to_string(),
                isrc: None,
                duration_ms: Some(547_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            // Same-album (Live ...) + feat. variant difference
            LocalTrackLookup {
                id: 102,
                album_id: 52,
                artist_id: 11,
                norm_artist: "kanye west".to_string(),
                album_title: "Late Orchestration".to_string(),
                norm_album: "late orchestration".to_string(),
                track_number: Some(1),
                raw_title: "Diamonds from Sierra Leone".to_string(),
                norm_title: "diamonds from sierra leone".to_string(),
                isrc: None,
                duration_ms: Some(248_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
        ];
        // Paired Jump Out (1-18) + Jump Out (Bonus Tracks) (19-20)
        for tn in 1..=18 {
            locals.push(LocalTrackLookup {
                id: 200 + tn,
                album_id: 60,
                artist_id: 12,
                norm_artist: "osamason".to_string(),
                album_title: "Jump Out".to_string(),
                norm_album: "jump out".to_string(),
                track_number: Some(tn),
                raw_title: format!("Track {}", tn),
                norm_title: format!("track {}", tn),
                isrc: None,
                duration_ms: Some(140_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            });
        }
        locals.push(LocalTrackLookup {
            id: 219,
            album_id: 61,
            artist_id: 12,
            norm_artist: "osamason".to_string(),
            album_title: "Jump Out (Bonus Tracks)".to_string(),
            norm_album: "jump out".to_string(),
            track_number: Some(19),
            raw_title: "Logo".to_string(),
            norm_title: "logo".to_string(),
            isrc: None,
            duration_ms: Some(145_000),
            quality_tier: "cd_verified".to_string(),
            codec: "flac".to_string(),
        });

        // 1. Collab/alias inside scoped album matches even when catalog artist differs ("Madvillain" vs "MFDOOM")
        let m1 = match_local_track(
            &locals,
            Some(50),
            &[],
            "Madvillain",
            Some("Madlib"),
            Some("Madvillainy"),
            Some(3),
            "Accordion",
            None,
            118_000,
        );
        assert_eq!(m1.as_ref().map(|m| m.id), Some(100));

        // 2. Exact title inside scoped album ignores >30s duration difference
        let m2 = match_local_track(
            &locals,
            Some(51),
            &[],
            "Kanye West",
            Some("Kanye West"),
            Some("My Beautiful Dark Twisted Fantasy"),
            Some(9),
            "Runaway",
            None,
            512_000, // 35s drift
        );
        assert_eq!(m2.as_ref().map(|m| m.id), Some(101));

        // 3. Relaxed same-album (Live ...) variant matches
        let m3 = match_local_track(
            &locals,
            Some(52),
            &[],
            "Kanye West",
            Some("Kanye West"),
            Some("Late Orchestration"),
            Some(1),
            "Diamonds from Sierra Leone (Live at Abbey Road Studios)",
            None,
            248_000,
        );
        assert_eq!(m3.as_ref().map(|m| m.id), Some(102));

        // 4. Noctis paired-album shared ownership: catalog Jump Out (Bonus Tracks) track 5 matches Jump Out track 5 with is_shared = true
        let m4 = match_local_track(
            &locals,
            Some(61),
            &[60],
            "OsamaSon",
            Some("OsamaSon"),
            Some("Jump Out (Bonus Tracks)"),
            Some(5),
            "Track 5",
            None,
            140_000,
        )
        .unwrap();
        assert_eq!(m4.id, 205);
        assert!(m4.is_shared);
        assert_eq!(m4.album_title, "Jump Out");
    }

    #[test]
    fn test_filter_unowned_recommendations_excludes_owned_and_duplicates() {
        let mut owned_keys = HashSet::new();
        owned_keys.insert("pinkpantheress::heaven knows".to_string());
        let mut owned_ids = HashSet::new();
        owned_ids.insert("999".to_string());

        let mk = |id: &str, artist: &str, title: &str| HomeRecommendationItem {
            provider: "deezer".to_string(),
            id: id.to_string(),
            title: title.to_string(),
            artist_id: "1".to_string(),
            artist_name: artist.to_string(),
            cover_url: None,
            release_type: "album".to_string(),
            release_date: Some("2024-01-01".to_string()),
            track_count: Some(10),
            explicit: false,
            reason: "Inspired by Test".to_string(),
        };

        let items = vec![
            mk("101", "PinkPantheress", "Heaven knows"), // owned by key
            mk("999", "Nia Archives", "Silence Is Loud"), // owned by catalog id
            mk("201", "Nia Archives", "Sunrise Bang Ur Head Against Tha Wall"), // keep
            mk("201", "Nia Archives", "Sunrise Bang Ur Head Against Tha Wall"), // dup id
            mk("202", "Nia Archives", "Sunrise Bang Ur Head Against Tha Wall"), // dup key
            mk("203", "Oklou", "choke enough"), // keep
        ];

        let filtered = filter_unowned_recommendations(items, &owned_keys, &owned_ids, 10);
        assert_eq!(filtered.len(), 2);
        assert_eq!(filtered[0].id, "201");
        assert_eq!(filtered[1].id, "203");
    }

    #[test]
    fn test_rotate_recommendations_spreads_artists_and_rotates_by_seed() {
        let mk = |id: &str, artist: &str, title: &str| HomeRecommendationItem {
            provider: "deezer".to_string(),
            id: id.to_string(),
            title: title.to_string(),
            artist_id: artist.to_string(),
            artist_name: artist.to_string(),
            cover_url: None,
            release_type: "album".to_string(),
            release_date: Some("2024-01-01".to_string()),
            track_count: Some(10),
            explicit: false,
            reason: "Inspired by Test".to_string(),
        };

        let items = vec![
            mk("1", "Artist A", "Album A1"),
            mk("2", "Artist A", "Album A2"),
            mk("3", "Artist B", "Album B1"),
            mk("4", "Artist C", "Album C1"),
        ];

        let r0 = rotate_recommendations(items.clone(), 0);
        assert_eq!(r0.len(), 4);
        assert_eq!(r0[0].artist_name, "Artist A");
        assert_eq!(r0[1].artist_name, "Artist B");
        assert_eq!(r0[2].artist_name, "Artist C");

        let r1 = rotate_recommendations(items, 1);
        assert_eq!(r1[0].id, r0[1].id);
        assert_ne!(r1[0].id, r0[0].id);
    }

    #[tokio::test]
    async fn test_fetch_with_timeout_returns_none_on_slow_future() {
        let slow = fetch_with_timeout(Duration::from_millis(25), async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            Ok::<_, anyhow::Error>(42)
        })
        .await;
        assert_eq!(slow, None);

        let fast = fetch_with_timeout(Duration::from_millis(200), async {
            Ok::<_, anyhow::Error>(7)
        })
        .await;
        assert_eq!(fast, Some(7));
    }

    #[test]
    fn normalizes_cache_keys_and_recent_album_ttl() {
        assert_eq!(album_detail_cache_key("  Deezer ", " 12345 "), "album_detail:deezer:12345");
        assert_eq!(
            artist_detail_cache_key("DEEZER", " 999 "),
            "artist_detail_v2:deezer:999"
        );
        assert_eq!(
            artist_resolve_cache_key("  PinkPantheress  "),
            artist_resolve_cache_key("pinkpantheress")
        );
        assert_eq!(
            search_cache_key("  Frank   Ocean "),
            "search_v1:frank ocean"
        );

        let today = Utc::now().date_naive().format("%Y-%m-%d").to_string();
        assert_eq!(album_detail_ttl_secs(Some(&today)), ALBUM_DETAIL_RECENT_TTL_SECS);
        assert_eq!(album_detail_ttl_secs(Some("2016-08-20")), ALBUM_DETAIL_TTL_SECS);
        assert_eq!(album_detail_ttl_secs(None), ALBUM_DETAIL_TTL_SECS);
    }

    #[tokio::test]
    async fn cached_album_detail_serves_from_sqlite_and_overlays_live_ownership() {
        let db = Database::open_in_memory().expect("in-memory db");
        let svc = CatalogService::new(db.clone());

        let cached_album = CatalogAlbumDetail {
            album: CatalogAlbumResult {
                provider: "deezer".to_string(),
                id: "55501".to_string(),
                title: "Blonde".to_string(),
                artist_id: "777".to_string(),
                artist_name: "Frank Ocean".to_string(),
                cover_url: Some("https://example.com/cover.jpg".to_string()),
                release_type: "album".to_string(),
                release_date: Some("2016-08-20".to_string()),
                track_count: Some(2),
                explicit: false,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: None,
                apple_music_url: None,
                deezer_id: Some("55501".to_string()),
            },
            tracks: vec![
                CatalogTrackResult {
                    provider: "deezer".to_string(),
                    id: "t1".to_string(),
                    title: "Nikes".to_string(),
                    artist_name: "Frank Ocean".to_string(),
                    artists: Vec::new(),
                    album_id: "55501".to_string(),
                    album_title: "Blonde".to_string(),
                    cover_url: None,
                    duration_ms: 314_000,
                    track_number: 1,
                    disc_number: 1,
                    isrc: Some("USUM71600001".to_string()),
                    preview_url: None,
                    explicit: false,
                    local_track_id: None,
                    local_quality_tier: None,
                    local_codec: None,
                    shared_from_album_id: None,
                    shared_from_album_title: None,
                },
                CatalogTrackResult {
                    provider: "deezer".to_string(),
                    id: "t2".to_string(),
                    title: "Ivy".to_string(),
                    artist_name: "Frank Ocean".to_string(),
                    artists: Vec::new(),
                    album_id: "55501".to_string(),
                    album_title: "Blonde".to_string(),
                    cover_url: None,
                    duration_ms: 249_000,
                    track_number: 2,
                    disc_number: 1,
                    isrc: Some("USUM71600002".to_string()),
                    preview_url: None,
                    explicit: false,
                    local_track_id: None,
                    local_quality_tier: None,
                    local_codec: None,
                    shared_from_album_id: None,
                    shared_from_album_title: None,
                },
            ],
        };

        let key = album_detail_cache_key("deezer", "55501");
        let payload = serde_json::to_string(&cached_album).unwrap();
        svc.set_cached(&key, "deezer", &payload, ALBUM_DETAIL_TTL_SECS)
            .await;

        // First read with non-normalized provider/id hits SQLite cache directly (no network)
        let first = svc
            .album_detail_with_options(" Deezer ", " 55501 ", None, false)
            .await
            .expect("served from sqlite cache");
        assert_eq!(first.album.title, "Blonde");
        assert_eq!(first.album.local_album_id, None);
        assert_eq!(first.album.owned_tracks, 0);
        assert!(first.tracks.iter().all(|t| t.local_track_id.is_none()));

        // Insert a local track in SQLite without touching catalog_cache
        db.run(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, display_name, folder_name, updated_at) VALUES (1, 'Frank Ocean', 'Frank Ocean', 0)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, title, folder_path, catalog_provider, catalog_id, owned_tracks, expected_tracks, updated_at)
                 VALUES (10, 1, 'Blonde', 'C:/Music/Frank Ocean/Blonde', 'deezer', '55501', 1, 2, 0)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, duration_ms, title, track_number, disc_number, isrc, quality_tier, updated_at)
                 VALUES (100, 10, 1, 'C:/Music/Frank Ocean/Blonde/01 Nikes.flac', '01 Nikes.flac', 0, 1000, 'flac', 314000, 'Nikes', 1, 1, 'USUM71600001', 'cd_verified', 0)",
                [],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        // Repeat lookup still serves from SQLite cache AND overlays live ownership immediately
        let second = svc
            .album_detail_with_options("deezer", "55501", None, false)
            .await
            .expect("served from sqlite cache with overlay");
        assert_eq!(second.album.local_album_id, Some(10));
        assert_eq!(second.album.owned_tracks, 1);
        assert_eq!(second.tracks[0].local_track_id, Some(100));
        assert_eq!(second.tracks[0].local_codec.as_deref(), Some("flac"));
        assert_eq!(second.tracks[0].local_quality_tier.as_deref(), Some("cd_verified"));
        assert_eq!(second.tracks[1].local_track_id, None);
    }

    #[test]
    fn inflight_guard_releases_key_on_drop_and_prevents_duplicates() {
        let db = Database::open_in_memory().expect("in-memory db");
        let svc = CatalogService::new(db);

        let g1 = svc.begin_refresh_guard("artist_detail_v2:deezer:42");
        assert!(g1.is_some());
        assert!(svc.begin_refresh_guard("artist_detail_v2:deezer:42").is_none());

        drop(g1);
        let g2 = svc.begin_refresh_guard("artist_detail_v2:deezer:42");
        assert!(g2.is_some());
    }

    #[tokio::test]
    async fn artist_detail_rejects_unsupported_provider_cleanly() {
        let db = Database::open_in_memory().expect("in-memory db");
        let svc = CatalogService::new(db);

        let err = svc
            .artist_detail_with_refresh("spotify", "12345", true)
            .await
            .expect_err("spotify artist detail should return clean error");
        assert!(err.to_string().contains("Deezer") && err.to_string().contains("iTunes"));
    }

    #[test]
    fn rank_explore_candidates_orders_by_affinity_score_and_excludes_owned() {
        let mk = |id: &str, artist: &str, title: &str, date: &str| HomeRecommendationItem {
            provider: "deezer".to_string(),
            id: id.to_string(),
            title: title.to_string(),
            artist_id: "1".to_string(),
            artist_name: artist.to_string(),
            cover_url: None,
            release_type: "album".to_string(),
            release_date: Some(date.to_string()),
            track_count: Some(10),
            explicit: false,
            reason: "test".to_string(),
        };
        let candidates = vec![
            ScoredRecommendation {
                item: mk("1", "Low Seed", "Alpha", "2024-01-01"),
                score: 20.0,
                from_heavy_rotation: false,
                seed_key: None,
            },
            ScoredRecommendation {
                item: mk("2", "Owned Artist", "Owned Album", "2025-01-01"),
                score: 99.0,
                from_heavy_rotation: true,
                seed_key: None,
            },
            ScoredRecommendation {
                item: mk("3", "High Seed", "Beta", "2023-05-01"),
                score: 82.5,
                from_heavy_rotation: true,
                seed_key: None,
            },
            ScoredRecommendation {
                item: mk("4", "Mid Seed", "Gamma", "2025-06-01"),
                score: 55.0,
                from_heavy_rotation: false,
                seed_key: None,
            },
        ];
        let mut owned_keys = HashSet::new();
        owned_keys.insert("owned artist::owned album".to_string());
        let owned_ids = HashSet::new();

        let ranked = rank_explore_candidates(candidates, &owned_keys, &owned_ids, 10);
        let ids: Vec<&str> = ranked.iter().map(|i| i.id.as_str()).collect();
        assert_eq!(ids, vec!["3", "4", "1"]);
    }

    #[test]
    fn edition_suffix_ownership_dedupe_excludes_deluxe_and_duplicate_editions() {
        let mut owned_keys = HashSet::new();
        owned_keys.insert(canonical_album_key("Frank Ocean", "Blonde"));
        let owned_ids = HashSet::new();

        let mk = |id: &str, artist: &str, title: &str| HomeRecommendationItem {
            provider: "deezer".to_string(),
            id: id.to_string(),
            title: title.to_string(),
            artist_id: "1".to_string(),
            artist_name: artist.to_string(),
            cover_url: None,
            release_type: "album".to_string(),
            release_date: Some("2025-01-01".to_string()),
            track_count: Some(12),
            explicit: false,
            reason: "test".to_string(),
        };

        let items = vec![
            mk("1", "Frank Ocean", "Blonde (Deluxe Edition)"),
            mk("2", "SZA", "SOS"),
            mk("3", "SZA", "SOS (Deluxe)"),
            mk("4", "SZA", "SOS - Expanded Edition"),
        ];

        let filtered = filter_unowned_recommendations(items, &owned_keys, &owned_ids, 10);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].id, "2");
    }

    #[test]
    fn cross_section_explore_dedupe_respects_priority_order() {
        let mk = |id: &str, artist: &str, title: &str| HomeRecommendationItem {
            provider: "deezer".to_string(),
            id: id.to_string(),
            title: title.to_string(),
            artist_id: "1".to_string(),
            artist_name: artist.to_string(),
            cover_url: None,
            release_type: "album".to_string(),
            release_date: Some("2026-10-01".to_string()),
            track_count: Some(10),
            explicit: false,
            reason: "test".to_string(),
        };

        let mut new_releases = vec![mk("a1", "Artist One", "Fresh Drop")];
        let mut heavy_rotation = vec![
            mk("a1_deluxe", "Artist One", "Fresh Drop (Deluxe)"),
            mk("b1", "Artist Two", "Heavy LP"),
        ];
        let mut albums_for_you = vec![
            mk("b1", "Artist Two", "Heavy LP"),
            mk("c1", "Artist Three", "Discovery LP"),
        ];
        let mut discography_gaps = vec![
            mk("c1_ext", "Artist Three", "Discovery LP (Extended Edition)"),
            mk("d1", "Artist Four", "Classic Gap"),
        ];

        dedupe_explore_sections(
            &mut new_releases,
            &mut heavy_rotation,
            &mut albums_for_you,
            &mut discography_gaps,
        );

        assert_eq!(new_releases.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), vec!["a1"]);
        assert_eq!(heavy_rotation.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), vec!["b1"]);
        assert_eq!(albums_for_you.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), vec!["c1"]);
        assert_eq!(discography_gaps.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(), vec!["d1"]);
    }

    #[test]
    fn dynamic_new_releases_cutoff_is_180_days() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 27).unwrap();
        let cutoff = new_releases_cutoff_date(today);
        assert_eq!(cutoff, "2026-06-30");
    }

    #[test]
    fn greedy_diversity_reranking_caps_artist_seed_and_prefers_full_albums() {
        let mk = |id: &str, artist: &str, title: &str, rt: &str| HomeRecommendationItem {
            provider: "deezer".to_string(),
            id: id.to_string(),
            title: title.to_string(),
            artist_id: artist.to_string(),
            artist_name: artist.to_string(),
            cover_url: None,
            release_type: rt.to_string(),
            release_date: Some("2025-05-01".to_string()),
            track_count: Some(10),
            explicit: false,
            reason: "test".to_string(),
        };

        let candidates = vec![
            // Same score (50), EP vs full Album -> full Album gets +6 bonus and wins
            ScoredRecommendation {
                item: mk("ep1", "Artist A", "Short EP", "ep"),
                score: 50.0,
                from_heavy_rotation: false,
                seed_key: Some("seed1".to_string()),
            },
            ScoredRecommendation {
                item: mk("lp1", "Artist A", "Full LP", "album"),
                score: 50.0,
                from_heavy_rotation: false,
                seed_key: Some("seed1".to_string()),
            },
            // Third album from Artist A must be capped (<= 2 per artist)
            ScoredRecommendation {
                item: mk("lp2", "Artist A", "Third LP", "album"),
                score: 49.0,
                from_heavy_rotation: false,
                seed_key: Some("seed1".to_string()),
            },
            // Seed1 cap (<= 4 per seed): add 3 more from seed1 on distinct artists
            ScoredRecommendation {
                item: mk("b1", "Artist B", "B LP", "album"),
                score: 48.0,
                from_heavy_rotation: false,
                seed_key: Some("seed1".to_string()),
            },
            ScoredRecommendation {
                item: mk("c1", "Artist C", "C LP", "album"),
                score: 47.0,
                from_heavy_rotation: false,
                seed_key: Some("seed1".to_string()),
            },
            ScoredRecommendation {
                item: mk("d1", "Artist D", "D LP (5th from seed1)", "album"),
                score: 46.0,
                from_heavy_rotation: false,
                seed_key: Some("seed1".to_string()),
            },
            ScoredRecommendation {
                item: mk("e1", "Artist E", "E LP (seed2)", "album"),
                score: 40.0,
                from_heavy_rotation: false,
                seed_key: Some("seed2".to_string()),
            },
        ];

        let ranked = rank_explore_candidates(candidates, &HashSet::new(), &HashSet::new(), 10);
        let ids: Vec<&str> = ranked.iter().map(|i| i.id.as_str()).collect();
        // lp1 (50+6=56) beats ep1 (50+0=50) thanks to +6 full-album bonus;
        // next avoids consecutive Artist A so b1 (54) comes before lp2 (55);
        // then lp2 (55) and c1 (53) fill seed1's cap of 4 (dropping ep1 and d1);
        // e1 from seed2 is included.
        assert_eq!(ids, vec!["lp1", "b1", "lp2", "c1", "e1"]);
        let artist_a_count = ranked.iter().filter(|i| i.artist_name == "Artist A").count();
        assert!(artist_a_count <= 2);
        assert!(!ids.contains(&"d1")); // seed1 cap <= 4
        assert!(ids.contains(&"e1")); // seed2 included
    }

    #[test]
    fn itunes_lookup_parser_and_deezer_merge_retain_both_provider_ids() {
        let sample = r#"{
            "resultCount": 3,
            "results": [
                {
                    "wrapperType": "artist",
                    "artistId": 442122051,
                    "artistName": "Frank Ocean",
                    "artistLinkUrl": "https://music.apple.com/us/artist/frank-ocean/442122051"
                },
                {
                    "wrapperType": "collection",
                    "artistId": 442122051,
                    "collectionId": 1146195596,
                    "artistName": "Frank Ocean",
                    "collectionName": "Blonde",
                    "collectionType": "Album",
                    "collectionViewUrl": "https://music.apple.com/us/album/blonde/1146195596",
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/a/100x100bb.jpg",
                    "releaseDate": "2016-08-20T07:00:00Z",
                    "trackCount": 17,
                    "collectionExplicitness": "explicit"
                },
                {
                    "wrapperType": "collection",
                    "artistId": 442122051,
                    "collectionId": 1146195999,
                    "artistName": "Frank Ocean",
                    "collectionName": "Blonde",
                    "collectionType": "Album",
                    "collectionViewUrl": "https://music.apple.com/us/album/blonde-clean/1146195999",
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/b/100x100bb.jpg",
                    "releaseDate": "2016-08-20T07:00:00Z",
                    "trackCount": 17,
                    "collectionExplicitness": "cleaned"
                }
            ]
        }"#;

        let (artist, collections) =
            itunes::parse_itunes_artist_lookup(sample).expect("parse itunes lookup");
        assert_eq!(artist.unwrap().artist_id, Some(442122051));
        assert_eq!(collections.len(), 2);

        let it_releases: Vec<CatalogAlbumResult> = collections
            .into_iter()
            .map(|c| CatalogAlbumResult {
                provider: "itunes".to_string(),
                id: c.collection_id.unwrap().to_string(),
                title: c.collection_name.unwrap(),
                artist_id: c.artist_id.unwrap().to_string(),
                artist_name: c.artist_name.unwrap(),
                cover_url: upscale_itunes_artwork_600(c.artwork_url100.as_deref()),
                release_type: classify_itunes_collection_type(
                    "Blonde",
                    c.collection_type.as_deref(),
                    c.track_count,
                ),
                release_date: c.release_date.map(|d| d[..10].to_string()),
                track_count: c.track_count,
                explicit: c.collection_explicitness.as_deref() == Some("explicit"),
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: c.collection_id.map(|v| v.to_string()),
                apple_music_url: c.collection_view_url,
                deezer_id: None,
            })
            .collect();

        let dz_releases = vec![
            CatalogAlbumResult {
                provider: "deezer".to_string(),
                id: "13825210".to_string(),
                title: "Blonde".to_string(),
                artist_id: "4495513".to_string(),
                artist_name: "Frank Ocean".to_string(),
                cover_url: Some("https://cdn-images.dzcdn.net/blonde.jpg".to_string()),
                release_type: "album".to_string(),
                release_date: Some("2016-08-20".to_string()),
                track_count: Some(17),
                explicit: true,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: None,
                apple_music_url: None,
                deezer_id: Some("13825210".to_string()),
            },
            CatalogAlbumResult {
                provider: "deezer".to_string(),
                id: "99988877".to_string(),
                title: "Endless (Underground Drop)".to_string(),
                artist_id: "4495513".to_string(),
                artist_name: "Frank Ocean".to_string(),
                cover_url: Some("https://cdn-images.dzcdn.net/endless.jpg".to_string()),
                release_type: "album".to_string(),
                release_date: Some("2016-08-19".to_string()),
                track_count: Some(18),
                explicit: false,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: None,
                apple_music_url: None,
                deezer_id: Some("99988877".to_string()),
            },
        ];

        let merged = merge_artist_releases(it_releases, dz_releases);
        assert_eq!(merged.len(), 2);

        let blonde = &merged[0];
        assert!(blonde.explicit, "explicit edition must win over clean");
        assert_eq!(blonde.itunes_collection_id.as_deref(), Some("1146195596"));
        assert_eq!(
            blonde.apple_music_url.as_deref(),
            Some("https://music.apple.com/us/album/blonde/1146195596")
        );
        assert_eq!(blonde.deezer_id.as_deref(), Some("13825210"));
        assert_eq!(
            blonde.cover_url.as_deref(),
            Some("https://is1-ssl.mzstatic.com/image/thumb/a/600x600bb.jpg")
        );

        let endless = &merged[1];
        assert_eq!(endless.provider, "deezer");
        assert_eq!(endless.deezer_id.as_deref(), Some("99988877"));
    }

    #[tokio::test]
    async fn swr_serves_stale_artist_detail_immediately_and_priority_guard_tracks_inflight() {
        let db = Database::open_in_memory().expect("in-memory db");
        let svc = CatalogService::new(db.clone());

        assert!(!svc.has_interactive_inflight());
        {
            let _g = svc.enter_interactive();
            assert!(svc.has_interactive_inflight());
        }
        assert!(!svc.has_interactive_inflight());

        let stale_artist = CatalogArtistDetail {
            artist: CatalogArtistResult {
                provider: "itunes".to_string(),
                id: "442122051".to_string(),
                name: "Frank Ocean".to_string(),
                image_url: None,
                local_artist_id: None,
                in_library: false,
                track_discography: false,
            },
            albums: vec![CatalogAlbumResult {
                provider: "itunes".to_string(),
                id: "1146195596".to_string(),
                title: "Blonde".to_string(),
                artist_id: "442122051".to_string(),
                artist_name: "Frank Ocean".to_string(),
                cover_url: Some("https://is1-ssl.mzstatic.com/blonde/600x600bb.jpg".to_string()),
                release_type: "album".to_string(),
                release_date: Some("2016-08-20".to_string()),
                track_count: Some(17),
                explicit: true,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: Some("1146195596".to_string()),
                apple_music_url: Some("https://music.apple.com/us/album/blonde/1146195596".to_string()),
                deezer_id: None,
            }],
            eps: Vec::new(),
            singles: Vec::new(),
            extras: Vec::new(),
        };

        let key = artist_detail_cache_key("itunes", "442122051");
        let payload = serde_json::to_string(&stale_artist).unwrap();
        // Store with negative TTL so it is already expired (stale)
        svc.set_cached(&key, "itunes", &payload, -3600).await;

        let start = std::time::Instant::now();
        let res = svc
            .artist_detail_with_refresh("itunes", "442122051", false)
            .await
            .expect("stale SWR entry should return immediately without blocking on network");
        assert!(start.elapsed() < Duration::from_millis(250));
        assert_eq!(res.artist.name, "Frank Ocean");
        assert_eq!(res.albums.len(), 1);
    }
}
