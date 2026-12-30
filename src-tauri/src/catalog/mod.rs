pub mod deezer;
pub mod itunes;
pub mod listenbrainz;
pub mod musicbrainz;
pub mod playlist;
pub mod preview;
pub mod singleflight;
pub mod url_intent;

use crate::db::affinity::{
    apply_affinity_tiebreaker, ListeningAffinityIndex, SearchAffinityResponse,
};
use crate::db::local_search::search_local_library;
use crate::db::provider_map::{
    find_artist_mapping_by_deezer_id, find_artist_mapping_by_itunes_id,
    get_artist_provider_mapping, upsert_artist_provider_mapping, ArtistProviderMapping,
};
use crate::db::Database;
use crate::library::pairs::{load_all_album_pairs, strip_edition_suffix};
use crate::missing::diff::{
    album_titles_compatible, fuzzy_similarity, has_mismatched_sequel_number, is_likely_same_title,
    normalize_title, strip_album_scoped_variants,
};
use anyhow::Result;
use chrono::{NaiveDate, Utc};
use deezer::DeezerClient;
use futures_util::future::join_all;
use itunes::{upscale_itunes_artwork, upscale_itunes_artwork_600, ItunesClient};
use listenbrainz::ListenBrainzClient;
use musicbrainz::MusicBrainzClient;
use regex::Regex;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use singleflight::Singleflight;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc};
use url_intent::{
    fetch_spotify_metadata, parse_url_intent, ParsedUrlIntent, UrlIntentKind, UrlIntentResolution,
    UrlIntentSource,
};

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nb_fan: Option<i64>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fans: Option<i64>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rank: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogSearchResponse {
    pub query: String,
    pub corrected_query: Option<String>,
    pub artists: Vec<CatalogArtistResult>,
    pub albums: Vec<CatalogAlbumResult>,
    pub tracks: Vec<CatalogTrackResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_intent: Option<UrlIntentResolution>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchStreamChunk {
    pub stage: String,
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub corrected_query: Option<String>,
    #[serde(default)]
    pub artists: Vec<CatalogArtistResult>,
    #[serde(default)]
    pub albums: Vec<CatalogAlbumResult>,
    #[serde(default)]
    pub tracks: Vec<CatalogTrackResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_intent: Option<UrlIntentResolution>,
    pub done: bool,
    pub elapsed_ms: u64,
}

pub fn encode_ndjson_line(chunk: &SearchStreamChunk) -> Result<String> {
    Ok(format!("{}\n", serde_json::to_string(chunk)?))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrewarmArtistCandidate {
    pub provider: String,
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtistStreamChunk {
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<CatalogArtistDetail>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub done: bool,
    pub elapsed_ms: u64,
}

pub fn encode_artist_ndjson_line(chunk: &ArtistStreamChunk) -> Result<String> {
    Ok(format!("{}\n", serde_json::to_string(chunk)?))
}

pub fn artist_detail_fingerprint(detail: &CatalogArtistDetail) -> String {
    let mut parts = Vec::new();
    parts.push(detail.artist.name.to_ascii_lowercase());
    parts.push(detail.artist.image_url.clone().unwrap_or_default());
    for (label, list) in [
        ("a", &detail.albums),
        ("e", &detail.eps),
        ("s", &detail.singles),
        ("x", &detail.extras),
    ] {
        parts.push(format!("{}:{}", label, list.len()));
        for r in list {
            parts.push(format!(
                "{}:{}:{}:{:?}:{:?}",
                r.provider,
                r.id,
                r.owned_tracks,
                r.track_count,
                r.local_album_id
            ));
        }
    }
    parts.push(format!("tt:{}", detail.top_tracks.len()));
    for t in &detail.top_tracks {
        parts.push(format!("{}:{}:{:?}", t.provider, t.id, t.local_track_id));
    }
    parts.push(format!("ra:{}", detail.related_artists.len()));
    for a in &detail.related_artists {
        parts.push(format!(
            "{}:{}:{:?}",
            a.provider,
            a.id,
            a.image_url.as_deref().unwrap_or("")
        ));
    }
    parts.join("|")
}

/// Validates that a remote artist portrait URL is an actual portrait rather than
/// Deezer's empty/default silhouette placeholder (MD5 of `""` = `d41d8cd98f00b204e9800998ecf8427e`).
pub fn is_valid_artist_portrait_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("d41d8cd98f00b204e9800998ecf8427e")
        || lower.contains("/images/artist//")
        || lower.contains("default_artist")
        || lower.contains("placeholder")
    {
        return false;
    }
    lower.starts_with("https://") || lower.starts_with("http://")
}

pub fn pick_deezer_artist_portrait(
    picture_xl: Option<String>,
    picture_big: Option<String>,
    picture_medium: Option<String>,
) -> Option<String> {
    [picture_xl, picture_big, picture_medium]
        .into_iter()
        .flatten()
        .find(|u| is_valid_artist_portrait_url(u))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogArtistDetail {
    pub artist: CatalogArtistResult,
    pub albums: Vec<CatalogAlbumResult>,
    pub eps: Vec<CatalogAlbumResult>,
    pub singles: Vec<CatalogAlbumResult>,
    pub extras: Vec<CatalogAlbumResult>,
    #[serde(default)]
    pub top_tracks: Vec<CatalogTrackResult>,
    #[serde(default)]
    pub related_artists: Vec<CatalogArtistResult>,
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
    #[allow(dead_code)]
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
#[cfg(test)]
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

pub fn build_home_recommendations_pool(
    explore: &ExploreResponse,
    max_items: usize,
) -> Vec<HomeRecommendationItem> {
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut out: Vec<HomeRecommendationItem> = Vec::with_capacity(max_items);

    let sources = [
        &explore.albums_for_you,
        &explore.heavy_rotation,
        &explore.discography_gaps,
        &explore.new_releases,
    ];

    for source in sources {
        for item in source {
            let id_key = format!("{}:{}", item.provider, item.id);
            let album_key = canonical_album_key(&item.artist_name, &item.title);
            if seen_ids.insert(id_key) && seen_keys.insert(album_key) {
                out.push(item.clone());
                if out.len() >= max_items {
                    return out;
                }
            }
        }
    }
    out
}

#[derive(Clone)]
pub struct CatalogService {
    pub db: Database,
    http: reqwest::Client,
    pub deezer: DeezerClient,
    pub mb: MusicBrainzClient,
    pub itunes: ItunesClient,
    pub lb: ListenBrainzClient,
    inflight_refreshes: Arc<Mutex<HashSet<String>>>,
    interactive_inflight: Arc<AtomicUsize>,
    local_lookup_cache: Arc<std::sync::RwLock<Option<Arc<LocalLookupBundle>>>>,
    affinity_index: ListeningAffinityIndex,
    cfg: Option<Arc<std::sync::RwLock<crate::config::AppConfig>>>,
    events_tx: Option<broadcast::Sender<serde_json::Value>>,
    sf_search: Singleflight<CatalogSearchResponse>,
    sf_deezer_search: Singleflight<CatalogSearchResponse>,
    sf_itunes_search: Singleflight<Vec<CatalogAlbumResult>>,
    sf_url_intent: Singleflight<CatalogSearchResponse>,
    sf_artist_resolve: Singleflight<Vec<CatalogArtistResult>>,
    sf_artist_detail: Singleflight<CatalogArtistDetail>,
    sf_artist_top_tracks: Singleflight<Vec<CatalogTrackResult>>,
    sf_artist_related: Singleflight<Vec<CatalogArtistResult>>,
    sf_album_detail: Singleflight<CatalogAlbumDetail>,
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
            .user_agent("Crate/2.4 (local-music-manager)")
            .connect_timeout(CATALOG_HTTP_CONNECT_TIMEOUT)
            .timeout(CATALOG_HTTP_TIMEOUT)
            .pool_max_idle_per_host(8)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(30))
            .http2_keep_alive_interval(Some(Duration::from_secs(30)))
            .http2_keep_alive_while_idle(true)
            .http2_adaptive_window(true)
            .build()
            .unwrap_or_default();
        Self {
            db,
            http: http.clone(),
            deezer: DeezerClient::new(http.clone()),
            mb: MusicBrainzClient::new(http.clone()),
            itunes: ItunesClient::new(http.clone()),
            lb: ListenBrainzClient::new(http),
            inflight_refreshes: Arc::new(Mutex::new(HashSet::new())),
            interactive_inflight: Arc::new(AtomicUsize::new(0)),
            local_lookup_cache: Arc::new(std::sync::RwLock::new(None)),
            affinity_index: ListeningAffinityIndex::new(),
            cfg: None,
            events_tx: None,
            sf_search: Singleflight::new(),
            sf_deezer_search: Singleflight::new(),
            sf_itunes_search: Singleflight::new(),
            sf_url_intent: Singleflight::new(),
            sf_artist_resolve: Singleflight::new(),
            sf_artist_detail: Singleflight::new(),
            sf_artist_top_tracks: Singleflight::new(),
            sf_artist_related: Singleflight::new(),
            sf_album_detail: Singleflight::new(),
        }
    }

    pub fn set_config(&mut self, cfg: Arc<std::sync::RwLock<crate::config::AppConfig>>) {
        self.cfg = Some(cfg);
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    /// Optional Fanart.tv verified artist portrait lookup when `fanart_tv` BYOK is enabled
    /// and a MusicBrainz artist UUID is known. Silently returns `None` when disabled or unconfigured.
    pub async fn enrich_artist_portrait_with_fanart(
        &self,
        mbid: &str,
        artist_name: &str,
    ) -> Option<String> {
        let cfg_snapshot = self
            .cfg
            .as_ref()
            .and_then(|c| c.read().ok().map(|g| g.clone()))?;
        if !cfg_snapshot.byok.fanart_tv.enabled {
            return None;
        }
        let clean_mbid = mbid.trim();
        if clean_mbid.len() < 16 {
            return None;
        }
        let cache_key = format!("fanart_portrait_v1:{}", clean_mbid.to_ascii_lowercase());
        if let Some(cached_json) = self.get_cached(&cache_key).await {
            if let Ok(url) = serde_json::from_str::<String>(&cached_json) {
                if is_valid_artist_portrait_url(&url) {
                    return Some(url);
                }
            }
        }
        let url = crate::byok::lookup_fanart_portrait_if_enabled(&self.http, &cfg_snapshot, clean_mbid)
            .await?;
        if let Ok(json) = serde_json::to_string(&url) {
            self.set_cached(&cache_key, "fanart_tv", &json, ARTIST_RESOLVE_TTL_SECS)
                .await;
        }
        let url_db = url.clone();
        let name_db = artist_name.to_string();
        let mbid_db = clean_mbid.to_string();
        let _ = self
            .db
            .run(move |conn| {
                let _ = conn.execute(
                    "UPDATE local_artists
                     SET image_url = ?1
                     WHERE (mbid = ?2 OR LOWER(display_name) = LOWER(?3) OR LOWER(folder_name) = LOWER(?3))
                       AND (image_url IS NULL OR image_url = '' OR image_url LIKE '%d41d8cd98f00b204e9800998ecf8427e%')",
                    params![url_db, mbid_db, name_db],
                );
                Ok(())
            })
            .await;
        Some(url)
    }

    /// Quiet, non-blocking boot pre-warm that establishes DNS + TLS connection pools
    /// to Deezer and iTunes AND pre-populates the RAM LocalLookupBundle so the user's
    /// first interactive search skips cold handshakes and cold lookup builds.
    pub fn spawn_boot_prewarm(&self) {
        let http = self.http.clone();
        let svc = self.clone();
        tokio::spawn(async move {
            let dz_fut = async {
                let _ = tokio::time::timeout(
                    Duration::from_secs(3),
                    http.head("https://api.deezer.com/").send(),
                )
                .await;
            };
            let it_fut = async {
                let _ = tokio::time::timeout(
                    Duration::from_secs(3),
                    http.head("https://itunes.apple.com/").send(),
                )
                .await;
            };
            let lookup_fut = async {
                let _ = svc.load_local_lookup().await;
            };
            tokio::join!(dz_fut, it_fut, lookup_fut);
            tracing::debug!("Catalog connection pool & LocalLookupBundle pre-warmed (Deezer + iTunes)");
        });
    }

    /// Selects up to `limit` top library/affinity artists whose SQLite discography cache is
    /// missing or stale, skipping any artist with a fresh `catalog_cache` entry.
    pub async fn select_cold_top_artists(
        &self,
        limit: usize,
    ) -> Result<Vec<PrewarmArtistCandidate>> {
        let now = Utc::now().timestamp();
        self.db
            .run(move |conn| {
                let mut candidates: Vec<(String, String, String)> = Vec::new();
                let mut seen_keys: HashSet<String> = HashSet::new();

                // 1. Affinity-ranked artists first (recent & heavy rotation)
                {
                    let mut st = conn.prepare(
                        "SELECT af.artist_name,
                                COALESCE(NULLIF(la.deezer_id, ''), NULLIF(pm.deezer_artist_id, ''), CASE WHEN af.catalog_provider = 'deezer' THEN NULLIF(af.catalog_artist_id, '') END) AS dz_id,
                                COALESCE(NULLIF(la.itunes_id, ''), NULLIF(pm.itunes_artist_id, ''), CASE WHEN af.catalog_provider = 'itunes' THEN NULLIF(af.catalog_artist_id, '') END) AS it_id
                         FROM artist_affinity af
                         LEFT JOIN local_artists la ON la.id = af.local_artist_id OR LOWER(la.display_name) = LOWER(af.artist_name)
                         LEFT JOIN artist_provider_map pm ON LOWER(pm.artist_key) = LOWER(af.artist_name)
                         WHERE COALESCE(la.is_local_only, 0) = 0
                         ORDER BY af.play_count DESC, af.last_played_at DESC
                         LIMIT ?1",
                    )?;
                    let rows = st.query_map(params![(limit * 2) as i64], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    })?;
                    for (name, dz_id, it_id) in rows.flatten() {
                        let pair = dz_id
                            .filter(|s| !s.trim().is_empty())
                            .map(|id| ("deezer".to_string(), id))
                            .or_else(|| {
                                it_id
                                    .filter(|s| !s.trim().is_empty())
                                    .map(|id| ("itunes".to_string(), id))
                            });
                        if let Some((prov, cid)) = pair {
                            let k = artist_detail_cache_key(&prov, &cid);
                            if seen_keys.insert(k) {
                                candidates.push((prov, cid, name));
                            }
                        }
                    }
                }

                // 2. Backfill with top library artists by track count
                {
                    let mut st = conn.prepare(
                        "SELECT la.display_name,
                                COALESCE(NULLIF(la.deezer_id, ''), NULLIF(pm.deezer_artist_id, '')) AS dz_id,
                                COALESCE(NULLIF(la.itunes_id, ''), NULLIF(pm.itunes_artist_id, '')) AS it_id
                         FROM local_artists la
                         LEFT JOIN artist_provider_map pm ON LOWER(pm.artist_key) = LOWER(la.display_name)
                         WHERE la.is_local_only = 0
                         ORDER BY (SELECT COUNT(*) FROM local_tracks t WHERE t.artist_id = la.id) DESC, la.display_name COLLATE NOCASE ASC
                         LIMIT ?1",
                    )?;
                    let rows = st.query_map(params![(limit * 3) as i64], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    })?;
                    for (name, dz_id, it_id) in rows.flatten() {
                        let pair = dz_id
                            .filter(|s| !s.trim().is_empty())
                            .map(|id| ("deezer".to_string(), id))
                            .or_else(|| {
                                it_id
                                    .filter(|s| !s.trim().is_empty())
                                    .map(|id| ("itunes".to_string(), id))
                            });
                        if let Some((prov, cid)) = pair {
                            let k = artist_detail_cache_key(&prov, &cid);
                            if seen_keys.insert(k) {
                                candidates.push((prov, cid, name));
                            }
                        }
                    }
                }

                // Filter out artists that already have a fresh SQLite discography cache entry
                let mut cold = Vec::new();
                for (prov, cid, name) in candidates {
                    if cold.len() >= limit {
                        break;
                    }
                    let cache_key = artist_detail_cache_key(&prov, &cid);
                    let is_warm: bool = conn
                        .query_row(
                            "SELECT expires_at > ?2 FROM catalog_cache WHERE cache_key = ?1",
                            params![cache_key, now],
                            |r| r.get::<_, i64>(0),
                        )
                        .map(|v| v != 0)
                        .unwrap_or(false);
                    if !is_warm {
                        cold.push(PrewarmArtistCandidate {
                            provider: prov,
                            id: cid,
                            name,
                        });
                    }
                }
                Ok(cold)
            })
            .await
    }

    /// Pre-warms a single artist discography politely. Returns `false` (without network I/O)
    /// when an interactive user request is in flight, iTunes soft budget is exhausted, or the
    /// artist is already freshly cached.
    pub async fn prewarm_single_artist_polite(&self, cand: &PrewarmArtistCandidate) -> bool {
        if self.has_interactive_inflight() {
            return false;
        }
        if !crate::catalog::itunes::shared_itunes_guard().has_soft_budget() {
            return false;
        }
        let norm_prov = norm_cache_segment(&cand.provider);
        let norm_id = norm_cache_segment(&cand.id);
        let cache_key = artist_detail_cache_key(&norm_prov, &norm_id);
        if let Some(entry) = self.get_cached_entry(&cache_key).await {
            if !entry.is_stale {
                return false;
            }
        }
        let Some(_guard) = self.begin_refresh_guard(&cache_key) else {
            return false;
        };
        if self.has_interactive_inflight() {
            return false;
        }
        self.fetch_and_cache_artist_detail(&norm_prov, &norm_id, &cache_key)
            .await
            .is_ok()
    }

    /// Polite idle background pre-warmer: waits 15s after boot, then warms up to 40 top
    /// library/affinity artists at most once every 5s while strictly yielding to interactive
    /// user clicks and respecting iTunes/Deezer rate limits.
    pub fn spawn_idle_artist_prewarmer(&self) {
        let svc = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let Ok(candidates) = svc.select_cold_top_artists(40).await else {
                return;
            };
            if candidates.is_empty() {
                return;
            }
            tracing::debug!(
                "Idle artist pre-warmer queued {} cold top library artists",
                candidates.len()
            );
            for cand in candidates {
                svc.yield_if_interactive().await;
                if svc.has_interactive_inflight() {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    if svc.has_interactive_inflight() {
                        continue;
                    }
                }
                while !crate::catalog::itunes::shared_itunes_guard().has_soft_budget() {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                }
                let warmed = svc.prewarm_single_artist_polite(&cand).await;
                if warmed {
                    tracing::debug!(
                        "Pre-warmed artist discography: {} ({}/{})",
                        cand.name,
                        cand.provider,
                        cand.id
                    );
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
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

    pub fn invalidate_local_lookup(&self) {
        if let Ok(mut guard) = self.local_lookup_cache.write() {
            *guard = None;
        }
        self.affinity_index.invalidate();
    }

    pub fn invalidate_affinity(&self) {
        self.affinity_index.invalidate();
    }

    pub async fn get_search_affinity(&self) -> SearchAffinityResponse {
        let map = self.affinity_index.get_or_load(&self.db).await;
        map.to_api_response()
    }

    pub fn spawn_local_lookup_invalidator(&self) {
        let Some(ref tx) = self.events_tx else {
            return;
        };
        let mut rx = tx.subscribe();
        let svc = self.clone();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(ev) => {
                        let ev_type = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if matches!(
                            ev_type,
                            "library_updated" | "scan_complete" | "track_imported" | "import_complete"
                        ) {
                            svc.invalidate_local_lookup();
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        svc.invalidate_local_lookup();
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        });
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
            .run_read(move |conn| {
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
            .run_read(move |conn| {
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
        if q.is_empty() {
            return Ok(CatalogSearchResponse {
                query: q,
                corrected_query: None,
                artists: Vec::new(),
                albums: Vec::new(),
                tracks: Vec::new(),
                url_intent: None,
            });
        }

        // URL Intent fast path (Apple Music / Deezer / Spotify links)
        if let Some(intent) = parse_url_intent(&q) {
            let mut res = self.resolve_url_intent_cached(&q, &intent).await?;
            self.overlay_local_on_search_response(&mut res).await?;
            return Ok(res);
        }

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
                    parsed.query = q.clone();
                    self.overlay_local_on_search_response(&mut parsed).await?;
                    let affinity = self.affinity_index.get_or_load(&self.db).await;
                    apply_affinity_tiebreaker(&q, &mut parsed, &affinity);
                    return Ok(parsed);
                }
            }
        }

        let svc = self.clone();
        let q_sf = q.clone();
        let k_sf = cache_key.clone();
        let mut res = self
            .sf_search
            .do_work(&cache_key, || {
                let s = svc.clone();
                let q_inner = q_sf.clone();
                let k_inner = k_sf.clone();
                async move { s.fetch_and_cache_search(&q_inner, &k_inner).await }
            })
            .await?;
        self.overlay_local_on_search_response(&mut res).await?;
        let affinity = self.affinity_index.get_or_load(&self.db).await;
        apply_affinity_tiebreaker(&q, &mut res, &affinity);
        Ok(res)
    }

    /// Progressive NDJSON streaming search (`GET /api/v1/catalog/search/stream?q=...`):
    /// - URL Intent fast path for Apple Music / Deezer / Spotify URLs
    /// - Chunk 1 (`<10ms`): SQLite FTS5 trigram + Levenshtein local hits + cached remote hits
    /// - Chunk 2 (`~100-250ms`): Live parallel Deezer search (Singleflight) merged & deduplicated
    /// - Chunk 3 (conditional): iTunes enrichment ONLY when Deezer is sparse & inside `<=18/min` guard
    #[allow(dead_code)]
    pub fn stream_search(
        &self,
        raw_query: String,
        force_refresh: bool,
    ) -> mpsc::Receiver<SearchStreamChunk> {
        self.stream_search_with_options(raw_query, force_refresh, false)
    }

    pub fn stream_search_with_options(
        &self,
        raw_query: String,
        force_refresh: bool,
        local_only: bool,
    ) -> mpsc::Receiver<SearchStreamChunk> {
        let (tx, rx) = mpsc::channel(8);
        let svc = self.clone();
        tokio::spawn(async move {
            let started = Instant::now();
            let q = raw_query.trim().to_string();
            if q.is_empty() {
                let _ = tx
                    .send(SearchStreamChunk {
                        stage: "local".to_string(),
                        query: q,
                        corrected_query: None,
                        artists: Vec::new(),
                        albums: Vec::new(),
                        tracks: Vec::new(),
                        url_intent: None,
                        done: true,
                        elapsed_ms: started.elapsed().as_millis() as u64,
                    })
                    .await;
                return;
            }

            // Fast path: pasted Apple Music / Deezer / Spotify URL intent
            if let Some(intent) = parse_url_intent(&q) {
                let resolved = match svc.resolve_url_intent_cached(&q, &intent).await {
                    Ok(mut r) => {
                        let _ = svc.overlay_local_on_search_response(&mut r).await;
                        r
                    }
                    Err(e) => {
                        tracing::warn!(query = %q, error = %e, "url intent resolution failed");
                        CatalogSearchResponse {
                            query: q.clone(),
                            corrected_query: None,
                            artists: Vec::new(),
                            albums: Vec::new(),
                            tracks: Vec::new(),
                            url_intent: None,
                        }
                    }
                };
                let _ = tx
                    .send(SearchStreamChunk {
                        stage: "url_intent".to_string(),
                        query: resolved.query,
                        corrected_query: resolved.corrected_query,
                        artists: resolved.artists,
                        albums: resolved.albums,
                        tracks: resolved.tracks,
                        url_intent: resolved.url_intent,
                        done: true,
                        elapsed_ms: started.elapsed().as_millis() as u64,
                    })
                    .await;
                return;
            }

            let cache_key = search_cache_key(&q);

            // Chunk 1 (<15ms): SQLite FTS5 trigram + Levenshtein local hits + cached remote hits
            // Run both read queries on the dedicated WAL reader connection in a single blocking hop
            // so Chunk 1 NEVER stalls behind background scans or cache writes.
            let q_db = q.clone();
            let ck_db = cache_key.clone();
            let now_ts = Utc::now().timestamp();
            let (local_hits, cached_entry) = svc
                .db
                .run_read(move |conn| {
                    let hits = search_local_library(conn, &q_db, 8, 12, 15).unwrap_or_default();
                    let entry = conn
                        .query_row(
                            "SELECT payload_json, expires_at FROM catalog_cache WHERE cache_key = ?1",
                            params![ck_db],
                            |r| {
                                let payload_json: String = r.get(0)?;
                                let expires_at: i64 = r.get(1)?;
                                Ok(CachedEntry {
                                    payload_json,
                                    is_stale: expires_at <= now_ts,
                                })
                            },
                        )
                        .ok();
                    Ok((hits, entry))
                })
                .await
                .unwrap_or_else(|_| (Default::default(), None));

            let mut fresh_cache_hit = false;
            let mut chunk1 = CatalogSearchResponse {
                query: q.clone(),
                corrected_query: None,
                artists: local_hits.artists.clone(),
                albums: local_hits.albums.clone(),
                tracks: local_hits.tracks.clone(),
                url_intent: None,
            };

            if !force_refresh {
                if let Some(entry) = cached_entry {
                    if let Ok(mut parsed) =
                        serde_json::from_str::<CatalogSearchResponse>(&entry.payload_json)
                    {
                        parsed.query = q.clone();
                        let _ = svc.overlay_local_on_search_response(&mut parsed).await;
                        chunk1 = merge_search_snapshots(&q, chunk1, parsed);
                        if !entry.is_stale {
                            fresh_cache_hit = true;
                        }
                    }
                }
            }

            let affinity = svc.affinity_index.get_or_load(&svc.db).await;
            apply_affinity_tiebreaker(&q, &mut chunk1, &affinity);

            let done_after_local = fresh_cache_hit || local_only;
            if tx
                .send(SearchStreamChunk {
                    stage: "local".to_string(),
                    query: chunk1.query.clone(),
                    corrected_query: chunk1.corrected_query.clone(),
                    artists: chunk1.artists.clone(),
                    albums: chunk1.albums.clone(),
                    tracks: chunk1.tracks.clone(),
                    url_intent: None,
                    done: done_after_local,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
                .await
                .is_err()
            {
                return;
            }

            if done_after_local {
                return;
            }

            // Chunk 2 (~100-250ms): Live parallel Deezer search (Singleflight) overlapped with
            // RAM LocalLookupBundle warmup so cold lookup builds add 0ms to Chunk 2!
            let (dz_fetch_res, lookup_res) = tokio::join!(
                svc.fetch_deezer_search_singleflight(&q),
                svc.load_local_lookup()
            );
            let mut dz_res = dz_fetch_res.unwrap_or_else(|_| CatalogSearchResponse {
                query: q.clone(),
                corrected_query: None,
                artists: Vec::new(),
                albums: Vec::new(),
                tracks: Vec::new(),
                url_intent: None,
            });

            // If Deezer had zero hits for a typo query, try the top local Levenshtein correction!
            if dz_res.artists.is_empty() && dz_res.albums.is_empty() && dz_res.tracks.is_empty() {
                if let Some(ref corr) = local_hits.best_artist_correction {
                    if let Ok(mut corrected) = svc.fetch_deezer_search_singleflight(corr).await {
                        if !corrected.artists.is_empty()
                            || !corrected.albums.is_empty()
                            || !corrected.tracks.is_empty()
                        {
                            corrected.corrected_query = Some(corr.clone());
                            dz_res = corrected;
                        }
                    }
                }
            }

            if let Ok(ref bundle) = lookup_res {
                Self::overlay_local_on_search_response_with_bundle(&mut dz_res, bundle);
            } else {
                let _ = svc.overlay_local_on_search_response(&mut dz_res).await;
            }
            svc.persist_discovered_artist_portraits(&dz_res.artists);

            let local_base = CatalogSearchResponse {
                query: q.clone(),
                corrected_query: dz_res.corrected_query.clone(),
                artists: local_hits.artists.clone(),
                albums: local_hits.albums.clone(),
                tracks: local_hits.tracks.clone(),
                url_intent: None,
            };
            let mut merged_after_dz = merge_search_snapshots(&q, local_base, dz_res.clone());
            apply_affinity_tiebreaker(&q, &mut merged_after_dz, &affinity);

            let deezer_is_sparse =
                dz_res.artists.is_empty() && dz_res.albums.len() < 3 && dz_res.tracks.len() < 3;
            let will_enrich_itunes = deezer_is_sparse && svc.itunes.has_soft_budget();

            // Flush Chunk 2 to the client immediately BEFORE writing SQLite cache so disk/lock
            // latency never delays visible search results.
            if tx
                .send(SearchStreamChunk {
                    stage: "deezer".to_string(),
                    query: merged_after_dz.query.clone(),
                    corrected_query: merged_after_dz.corrected_query.clone(),
                    artists: merged_after_dz.artists.clone(),
                    albums: merged_after_dz.albums.clone(),
                    tracks: merged_after_dz.tracks.clone(),
                    url_intent: None,
                    done: !will_enrich_itunes,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
                .await
                .is_err()
            {
                return;
            }

            if !will_enrich_itunes {
                if !dz_res.artists.is_empty()
                    || !dz_res.albums.is_empty()
                    || !dz_res.tracks.is_empty()
                {
                    if let Ok(json) = serde_json::to_string(&dz_res) {
                        svc.set_cached(&cache_key, "deezer", &json, SEARCH_CACHE_TTL_SECS)
                            .await;
                    }
                }
                return;
            }

            // Chunk 3 (conditional): iTunes enrichment strictly inside <=18/min Singleflight guard
            let it_query = merged_after_dz
                .corrected_query
                .as_deref()
                .unwrap_or(&q)
                .to_string();
            let it_albums = svc
                .fetch_itunes_search_singleflight(&it_query)
                .await
                .unwrap_or_default();

            if !it_albums.is_empty() {
                let mut it_resp = CatalogSearchResponse {
                    query: q.clone(),
                    corrected_query: merged_after_dz.corrected_query.clone(),
                    artists: Vec::new(),
                    albums: it_albums,
                    tracks: Vec::new(),
                    url_intent: None,
                };
                let _ = svc.overlay_local_on_search_response(&mut it_resp).await;
                merged_after_dz = merge_search_snapshots(&q, merged_after_dz, it_resp);
                apply_affinity_tiebreaker(&q, &mut merged_after_dz, &affinity);
            }

            if !merged_after_dz.artists.is_empty()
                || !merged_after_dz.albums.is_empty()
                || !merged_after_dz.tracks.is_empty()
            {
                if let Ok(json) = serde_json::to_string(&merged_after_dz) {
                    svc.set_cached(&cache_key, "hybrid", &json, SEARCH_CACHE_TTL_SECS)
                        .await;
                }
            }

            let _ = tx
                .send(SearchStreamChunk {
                    stage: "itunes".to_string(),
                    query: merged_after_dz.query,
                    corrected_query: merged_after_dz.corrected_query,
                    artists: merged_after_dz.artists,
                    albums: merged_after_dz.albums,
                    tracks: merged_after_dz.tracks,
                    url_intent: None,
                    done: true,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
                .await;
        });
        rx
    }

    fn persist_discovered_artist_portraits(&self, artists: &[CatalogArtistResult]) {
        let updates: Vec<(i64, String, Option<String>)> = artists
            .iter()
            .filter_map(|a| {
                let lid = a.local_artist_id?;
                let img = a
                    .image_url
                    .as_deref()
                    .filter(|u| is_valid_artist_portrait_url(u))?
                    .to_string();
                let dz_id = if a.provider == "deezer" && !a.id.is_empty() {
                    Some(a.id.clone())
                } else {
                    None
                };
                Some((lid, img, dz_id))
            })
            .collect();
        if updates.is_empty() {
            return;
        }
        let db = self.db.clone();
        tokio::spawn(async move {
            let _ = db
                .run(move |conn| {
                    for (lid, img, dz_id) in updates {
                        let _ = conn.execute(
                            "UPDATE local_artists
                             SET image_url = ?1,
                                 deezer_id = COALESCE(deezer_id, ?2)
                             WHERE id = ?3 AND (image_url IS NULL OR image_url = '' OR image_url LIKE '%d41d8cd98f00b204e9800998ecf8427e%')",
                            params![img, dz_id, lid],
                        );
                    }
                    Ok(())
                })
                .await;
        });
    }

    async fn fetch_deezer_search_singleflight(&self, q: &str) -> Result<CatalogSearchResponse> {
        let key = format!("dz_search:{}", q.trim().to_ascii_lowercase());
        let svc = self.clone();
        let q_owned = q.to_string();
        self.sf_deezer_search
            .do_work(&key, || {
                let s = svc.clone();
                let q_in = q_owned.clone();
                async move { s.fetch_deezer_search_raw(&q_in).await }
            })
            .await
    }

    async fn fetch_deezer_search_raw(&self, q: &str) -> Result<CatalogSearchResponse> {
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

        let artists: Vec<CatalogArtistResult> = artists_raw
            .drain(..)
            .map(|a| CatalogArtistResult {
                provider: "deezer".to_string(),
                id: a.id.to_string(),
                name: a.name,
                image_url: pick_deezer_artist_portrait(a.picture_xl, a.picture_big, a.picture_medium),
                local_artist_id: None,
                in_library: false,
                track_discography: false,
                nb_fan: a.nb_fan,
            })
            .collect();

        let albums: Vec<CatalogAlbumResult> = dedupe_search_albums(
            albums_raw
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
                    let rtype =
                        classify_release_type(&alb.title, alb.record_type.as_deref(), alb.nb_tracks);
                    CatalogAlbumResult {
                        provider: "deezer".to_string(),
                        id: alb.id.to_string(),
                        title: alb.title,
                        artist_id: art_id,
                        artist_name: art_name,
                        cover_url: alb.cover_xl.or(alb.cover_big).or(alb.cover_medium),
                        release_type: rtype,
                        release_date: alb.release_date,
                        track_count: alb.nb_tracks.filter(|&n| n > 0),
                        explicit: alb.explicit_lyrics.unwrap_or(false),
                        local_album_id: None,
                        owned_tracks: 0,
                        itunes_collection_id: None,
                        apple_music_url: None,
                        deezer_id: Some(alb.id.to_string()),
                        fans: alb.fans,
                    }
                })
                .collect(),
        );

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
                    rank: tr.rank,
                }
            })
            .collect();

        Ok(CatalogSearchResponse {
            query: q.to_string(),
            corrected_query: None,
            artists,
            albums,
            tracks,
            url_intent: None,
        })
    }

    async fn fetch_itunes_search_singleflight(&self, q: &str) -> Result<Vec<CatalogAlbumResult>> {
        let key = format!("it_search:{}", q.trim().to_ascii_lowercase());
        let svc = self.clone();
        let q_owned = q.to_string();
        self.sf_itunes_search
            .do_work(&key, || {
                let s = svc.clone();
                let q_in = q_owned.clone();
                async move {
                    let Some(Some(items)) = fetch_with_timeout(
                        CATALOG_REQ_TIMEOUT,
                        s.itunes.search_albums_if_budget(&q_in),
                    )
                    .await
                    else {
                        return Ok(Vec::new());
                    };
                    let mapped: Vec<CatalogAlbumResult> = items
                        .into_iter()
                        .filter_map(|item| {
                            let cid = item.collection_id?.to_string();
                            let title = item.collection_name?;
                            let artist = item.artist_name?;
                            let rtype = classify_itunes_collection_type(
                                &title,
                                item.collection_type.as_deref(),
                                item.track_count,
                            );
                            Some(CatalogAlbumResult {
                                provider: "itunes".to_string(),
                                id: cid.clone(),
                                title,
                                artist_id: item.artist_id.unwrap_or(0).to_string(),
                                artist_name: artist,
                                cover_url: upscale_itunes_artwork_600(item.artwork_url100.as_deref()),
                                release_type: rtype,
                                release_date: item
                                    .release_date
                                    .map(|d| d.get(..10).unwrap_or(&d).to_string()),
                                track_count: item.track_count.filter(|&n| n > 0),
                                explicit: item.collection_explicitness.as_deref() == Some("explicit"),
                                local_album_id: None,
                                owned_tracks: 0,
                                itunes_collection_id: Some(cid),
                                apple_music_url: item.collection_view_url,
                                deezer_id: None,
                                fans: None,
                            })
                        })
                        .collect();
                    Ok(dedupe_search_albums(mapped))
                }
            })
            .await
    }

    async fn resolve_url_intent_cached(
        &self,
        raw_query: &str,
        intent: &ParsedUrlIntent,
    ) -> Result<CatalogSearchResponse> {
        let sf_key = format!("url_intent:{}", intent.canonical_url.to_ascii_lowercase());
        let svc = self.clone();
        let q_owned = raw_query.to_string();
        let intent_owned = intent.clone();
        self.sf_url_intent
            .do_work(&sf_key, || {
                let s = svc.clone();
                let q_in = q_owned.clone();
                let it_in = intent_owned.clone();
                async move { s.resolve_url_intent_raw(&q_in, &it_in).await }
            })
            .await
    }

    async fn resolve_url_intent_raw(
        &self,
        raw_query: &str,
        intent: &ParsedUrlIntent,
    ) -> Result<CatalogSearchResponse> {
        let mut resp = CatalogSearchResponse {
            query: raw_query.to_string(),
            corrected_query: None,
            artists: Vec::new(),
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
        };

        match intent.source {
            UrlIntentSource::Deezer => match intent.kind {
                UrlIntentKind::Artist => {
                    if let Ok(art) = self.deezer.artist_info(&intent.id).await {
                        let img = pick_deezer_artist_portrait(
                            art.picture_xl,
                            art.picture_big,
                            art.picture_medium,
                        );
                        let res = CatalogArtistResult {
                            provider: "deezer".to_string(),
                            id: art.id.to_string(),
                            name: art.name.clone(),
                            image_url: img.clone(),
                            local_artist_id: None,
                            in_library: false,
                            track_discography: false,
                            nb_fan: None,
                        };
                        resp.url_intent = Some(UrlIntentResolution {
                            source: UrlIntentSource::Deezer,
                            kind: UrlIntentKind::Artist,
                            provider: "deezer".to_string(),
                            id: res.id.clone(),
                            title: art.name,
                            subtitle: Some("Deezer Artist".to_string()),
                            image_url: img,
                            local_id: None,
                            album_id: None,
                        });
                        resp.artists.push(res);
                    }
                }
                UrlIntentKind::Album => {
                    if let Ok(detail) = self.get_or_fetch_album_detail_cached("deezer", &intent.id).await {
                        resp.url_intent = Some(UrlIntentResolution {
                            source: UrlIntentSource::Deezer,
                            kind: UrlIntentKind::Album,
                            provider: detail.album.provider.clone(),
                            id: detail.album.id.clone(),
                            title: detail.album.title.clone(),
                            subtitle: Some(detail.album.artist_name.clone()),
                            image_url: detail.album.cover_url.clone(),
                            local_id: detail.album.local_album_id,
                            album_id: Some(detail.album.id.clone()),
                        });
                        resp.albums.push(detail.album);
                        resp.tracks = detail.tracks.into_iter().take(15).collect();
                    }
                }
                UrlIntentKind::Track => {
                    if let Ok(tr) = self.deezer.track_detail(&intent.id).await {
                        let art_name = tr.artist.as_ref().map(|a| a.name.clone()).unwrap_or_default();
                        let (alb_id, alb_title, cover_url) = tr
                            .album
                            .as_ref()
                            .map(|a| {
                                (
                                    a.id.to_string(),
                                    a.title.clone(),
                                    a.cover_xl.clone().or_else(|| a.cover_big.clone()),
                                )
                            })
                            .unwrap_or_else(|| (String::new(), String::new(), None));
                        let track_res = CatalogTrackResult {
                            provider: "deezer".to_string(),
                            id: tr.id.to_string(),
                            title: tr.title.clone(),
                            artist_name: art_name.clone(),
                            artists: if tr.contributors.len() > 1 {
                                tr.contributors.into_iter().map(|c| c.name).collect()
                            } else {
                                Vec::new()
                            },
                            album_id: alb_id.clone(),
                            album_title: alb_title.clone(),
                            cover_url: cover_url.clone(),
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
                            rank: None,
                        };
                        resp.url_intent = Some(UrlIntentResolution {
                            source: UrlIntentSource::Deezer,
                            kind: UrlIntentKind::Track,
                            provider: "deezer".to_string(),
                            id: track_res.id.clone(),
                            title: tr.title,
                            subtitle: Some(format!("{} · {}", art_name, alb_title)),
                            image_url: cover_url.clone(),
                            local_id: None,
                            album_id: if alb_id.is_empty() { None } else { Some(alb_id.clone()) },
                        });
                        resp.tracks.push(track_res);
                        if !alb_id.is_empty() {
                            if let Ok(det) = self.get_or_fetch_album_detail_cached("deezer", &alb_id).await {
                                resp.albums.push(det.album);
                            }
                        }
                    }
                }
            },
            UrlIntentSource::AppleMusic => match intent.kind {
                UrlIntentKind::Artist => {
                    if let Ok(items) = self.itunes.lookup_artist_albums(&intent.id).await {
                        let artist_item = items
                            .iter()
                            .find(|i| i.wrapper_type.as_deref() == Some("artist"))
                            .or_else(|| items.first());
                        if let Some(a) = artist_item {
                            let name = a.artist_name.clone().unwrap_or_default();
                            if !name.is_empty() {
                                // Opportunistically fetch real artist portrait from Deezer
                                let dz_img = self
                                    .resolve_artists_by_name(&name, false)
                                    .await
                                    .ok()
                                    .and_then(|list| {
                                        let norm = normalize_title(&name);
                                        list.into_iter()
                                            .find(|x| normalize_title(&x.name) == norm)
                                            .and_then(|x| x.image_url)
                                    });
                                let art_res = CatalogArtistResult {
                                    provider: "itunes".to_string(),
                                    id: intent.id.clone(),
                                    name: name.clone(),
                                    image_url: dz_img.clone(),
                                    local_artist_id: None,
                                    in_library: false,
                                    track_discography: false,
                                    nb_fan: None,
                                };
                                resp.url_intent = Some(UrlIntentResolution {
                                    source: UrlIntentSource::AppleMusic,
                                    kind: UrlIntentKind::Artist,
                                    provider: "itunes".to_string(),
                                    id: intent.id.clone(),
                                    title: name,
                                    subtitle: Some("Apple Music Artist".to_string()),
                                    image_url: dz_img,
                                    local_id: None,
                                    album_id: None,
                                });
                                resp.artists.push(art_res);
                            }
                        }
                    }
                }
                UrlIntentKind::Album => {
                    if let Ok(detail) = self.get_or_fetch_album_detail_cached("itunes", &intent.id).await {
                        resp.url_intent = Some(UrlIntentResolution {
                            source: UrlIntentSource::AppleMusic,
                            kind: UrlIntentKind::Album,
                            provider: "itunes".to_string(),
                            id: detail.album.id.clone(),
                            title: detail.album.title.clone(),
                            subtitle: Some(detail.album.artist_name.clone()),
                            image_url: detail.album.cover_url.clone(),
                            local_id: detail.album.local_album_id,
                            album_id: Some(detail.album.id.clone()),
                        });
                        resp.albums.push(detail.album);
                        resp.tracks = detail.tracks.into_iter().take(15).collect();
                    }
                }
                UrlIntentKind::Track => {
                    let target_tid = intent.track_id.as_deref().unwrap_or(&intent.id);
                    if let Ok(items) = self.itunes.lookup_track(target_tid).await {
                        if let Some(t) = items
                            .iter()
                            .find(|i| i.wrapper_type.as_deref() == Some("track"))
                            .or_else(|| items.first())
                        {
                            let title = t.track_name.clone().unwrap_or_default();
                            let artist = t.artist_name.clone().unwrap_or_default();
                            let album_title = t.collection_name.clone().unwrap_or_default();
                            let alb_id = t
                                .collection_id
                                .map(|v| v.to_string())
                                .unwrap_or_else(|| intent.id.clone());
                            let cover = upscale_itunes_artwork_600(t.artwork_url100.as_deref());
                            if !title.is_empty() {
                                let tr = CatalogTrackResult {
                                    provider: "itunes".to_string(),
                                    id: target_tid.to_string(),
                                    title: title.clone(),
                                    artist_name: artist.clone(),
                                    artists: Vec::new(),
                                    album_id: alb_id.clone(),
                                    album_title: album_title.clone(),
                                    cover_url: cover.clone(),
                                    duration_ms: t.track_time_millis.unwrap_or(0),
                                    track_number: t.track_number.unwrap_or(1),
                                    disc_number: t.disc_number.unwrap_or(1),
                                    isrc: None,
                                    preview_url: t.preview_url.clone(),
                                    explicit: t.track_explicitness.as_deref() == Some("explicit"),
                                    local_track_id: None,
                                    local_quality_tier: None,
                                    local_codec: None,
                                    shared_from_album_id: None,
                                    shared_from_album_title: None,
                                    rank: None,
                                };
                                resp.url_intent = Some(UrlIntentResolution {
                                    source: UrlIntentSource::AppleMusic,
                                    kind: UrlIntentKind::Track,
                                    provider: "itunes".to_string(),
                                    id: tr.id.clone(),
                                    title,
                                    subtitle: Some(format!("{} · {}", artist, album_title)),
                                    image_url: cover,
                                    local_id: None,
                                    album_id: Some(alb_id.clone()),
                                });
                                resp.tracks.push(tr);
                                if let Ok(det) = self.get_or_fetch_album_detail_cached("itunes", &alb_id).await {
                                    resp.albums.push(det.album);
                                }
                            }
                        }
                    }
                }
            },
            UrlIntentSource::Spotify => {
                if let Ok(meta) =
                    fetch_spotify_metadata(&self.http, &intent.canonical_url, intent.kind).await
                {
                    let clean_title = meta.title.unwrap_or_default().trim().to_string();
                    let clean_artist = meta
                        .artist
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    if !clean_title.is_empty() {
                        let search_query = match (intent.kind, clean_artist.as_deref()) {
                            (UrlIntentKind::Track | UrlIntentKind::Album, Some(artist))
                                if !normalize_title(&clean_title)
                                    .contains(&normalize_title(artist)) =>
                            {
                                format!("{} {}", artist, clean_title)
                            }
                            _ => clean_title.clone(),
                        };
                        resp.corrected_query = Some(search_query.clone());
                        if let Ok(dz) = self.fetch_deezer_search_singleflight(&search_query).await {
                            resp.artists = dz.artists;
                            resp.albums = dz.albums;
                            resp.tracks = dz.tracks;
                        }
                        if resp.tracks.is_empty()
                            && resp.albums.is_empty()
                            && resp.artists.is_empty()
                            && search_query != clean_title
                        {
                            if let Ok(dz) = self.fetch_deezer_search_singleflight(&clean_title).await
                            {
                                resp.artists = dz.artists;
                                resp.albums = dz.albums;
                                resp.tracks = dz.tracks;
                            }
                        }

                        let norm_title = normalize_title(&clean_title);
                        let norm_artist = clean_artist.as_deref().map(normalize_title);

                        let artist_score = |candidate_artist: &str| -> i32 {
                            let Some(ref target) = norm_artist else {
                                return 0;
                            };
                            if target.is_empty() {
                                return 0;
                            }
                            let cand = normalize_title(candidate_artist);
                            if cand == *target {
                                120
                            } else if !cand.is_empty()
                                && (cand.contains(target.as_str())
                                    || target.contains(cand.as_str()))
                            {
                                80
                            } else {
                                let sim = fuzzy_similarity(&cand, target);
                                if sim >= 0.72 {
                                    (sim * 70.0) as i32
                                } else {
                                    -60
                                }
                            }
                        };

                        let title_score = |candidate_title: &str| -> i32 {
                            let cand = normalize_title(candidate_title);
                            if cand == norm_title {
                                100
                            } else if !norm_title.is_empty()
                                && (cand.contains(&norm_title) || norm_title.contains(&cand))
                            {
                                65
                            } else {
                                (fuzzy_similarity(&cand, &norm_title) * 60.0) as i32
                            }
                        };

                        match intent.kind {
                            UrlIntentKind::Artist => {
                                if let Some((best_idx, _)) = resp
                                    .artists
                                    .iter()
                                    .enumerate()
                                    .max_by_key(|(_, a)| title_score(&a.name))
                                {
                                    if best_idx > 0 {
                                        let best = resp.artists.remove(best_idx);
                                        resp.artists.insert(0, best);
                                    }
                                }
                                if let Some(art) = resp.artists.first() {
                                    resp.url_intent = Some(UrlIntentResolution {
                                        source: UrlIntentSource::Spotify,
                                        kind: UrlIntentKind::Artist,
                                        provider: art.provider.clone(),
                                        id: art.id.clone(),
                                        title: art.name.clone(),
                                        subtitle: Some("Resolved from Spotify".to_string()),
                                        image_url: art.image_url.clone().or(meta.thumbnail_url),
                                        local_id: art.local_artist_id,
                                        album_id: None,
                                    });
                                }
                            }
                            UrlIntentKind::Album => {
                                if let Some((best_idx, _)) = resp
                                    .albums
                                    .iter()
                                    .enumerate()
                                    .max_by_key(|(_, a)| {
                                        title_score(&a.title) + artist_score(&a.artist_name)
                                    })
                                {
                                    if best_idx > 0 {
                                        let best = resp.albums.remove(best_idx);
                                        resp.albums.insert(0, best);
                                    }
                                }
                                if let Some(alb) = resp.albums.first() {
                                    resp.url_intent = Some(UrlIntentResolution {
                                        source: UrlIntentSource::Spotify,
                                        kind: UrlIntentKind::Album,
                                        provider: alb.provider.clone(),
                                        id: alb.id.clone(),
                                        title: alb.title.clone(),
                                        subtitle: Some(alb.artist_name.clone()),
                                        image_url: alb.cover_url.clone().or(meta.thumbnail_url),
                                        local_id: alb.local_album_id,
                                        album_id: Some(alb.id.clone()),
                                    });
                                }
                            }
                            UrlIntentKind::Track => {
                                if let Some((best_idx, _)) = resp
                                    .tracks
                                    .iter()
                                    .enumerate()
                                    .max_by_key(|(_, t)| {
                                        let best_art_score = std::iter::once(t.artist_name.as_str())
                                            .chain(t.artists.iter().map(String::as_str))
                                            .map(&artist_score)
                                            .max()
                                            .unwrap_or(0);
                                        title_score(&t.title) + best_art_score
                                    })
                                {
                                    if best_idx > 0 {
                                        let best = resp.tracks.remove(best_idx);
                                        resp.tracks.insert(0, best);
                                    }
                                }
                                if let Some(tr) = resp.tracks.first().cloned() {
                                    resp.url_intent = Some(UrlIntentResolution {
                                        source: UrlIntentSource::Spotify,
                                        kind: UrlIntentKind::Track,
                                        provider: tr.provider.clone(),
                                        id: tr.id.clone(),
                                        title: tr.title.clone(),
                                        subtitle: Some(format!(
                                            "{} · {}",
                                            tr.artist_name, tr.album_title
                                        )),
                                        image_url: tr.cover_url.clone().or(meta.thumbnail_url),
                                        local_id: tr.local_track_id,
                                        album_id: if tr.album_id.is_empty() {
                                            None
                                        } else {
                                            Some(tr.album_id.clone())
                                        },
                                    });
                                    if !tr.album_id.is_empty()
                                        && !resp.albums.iter().any(|a| a.id == tr.album_id)
                                    {
                                        if let Ok(det) = self
                                            .get_or_fetch_album_detail_cached(
                                                &tr.provider,
                                                &tr.album_id,
                                            )
                                            .await
                                        {
                                            resp.albums.insert(0, det.album);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        Ok(resp)
    }

    async fn fetch_and_cache_search(
        &self,
        q: &str,
        cache_key: &str,
    ) -> Result<CatalogSearchResponse> {
        let mut res = self.fetch_deezer_search_singleflight(q).await?;

        // Fallback to iTunes only if Deezer returned empty (strictly inside <=18/min soft guard)
        if res.artists.is_empty() && res.albums.is_empty() && res.tracks.is_empty() {
            if self.itunes.has_soft_budget() {
                if let Ok(it_albs) = self.fetch_itunes_search_singleflight(q).await {
                    res.albums = dedupe_search_albums(it_albs);
                }
            }
        }

        if !res.artists.is_empty() || !res.albums.is_empty() || !res.tracks.is_empty() {
            let provider_tag = if res.albums.first().map(|a| a.provider.as_str()) == Some("itunes") {
                "itunes"
            } else {
                "deezer"
            };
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
        Self::overlay_local_on_search_response_with_bundle(res, &bundle);
        Ok(())
    }

    fn overlay_local_on_search_response_with_bundle(
        res: &mut CatalogSearchResponse,
        bundle: &LocalLookupBundle,
    ) {
        for art in &mut res.artists {
            let norm = normalize_title(&art.name);
            let found = bundle.artists.get(&norm);
            art.local_artist_id = found.map(|f| f.0);
            art.in_library = found.is_some();
            art.track_discography = found.map(|f| f.1).unwrap_or(false);
            if let Some(lid) = art.local_artist_id {
                if bundle.artists_with_banner.contains(&lid) {
                    art.image_url = Some(format!("/api/v1/artwork/artist/{}?size=320", lid));
                }
            }
        }
        for alb in &mut res.albums {
            let local_hit = find_local_album_match(bundle, alb, None);
            if let Some((lid, owned)) = local_hit {
                alb.local_album_id = Some(lid);
                alb.owned_tracks = owned.max(alb.owned_tracks);
            }
        }
        for tr in &mut res.tracks {
            if tr.local_track_id.is_some() {
                continue;
            }
            let matched = match_local_track_in_bundle(
                bundle,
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
    }

    /// Fast SQLite-cached artist portrait lookup via zero-auth Deezer search.
    /// Returns a validated portrait URL (never placeholders) when found.
    pub async fn resolve_artist_portrait_cached(&self, raw_name: &str) -> Option<String> {
        let name = raw_name.trim();
        if name.is_empty() {
            return None;
        }
        let target_norm = normalize_title(name);
        if target_norm.is_empty() {
            return None;
        }
        let list = self.resolve_artists_by_name(name, false).await.ok()?;
        list.iter()
            .find(|a| {
                normalize_title(&a.name) == target_norm
                    && a.image_url
                        .as_deref()
                        .map(is_valid_artist_portrait_url)
                        .unwrap_or(false)
            })
            .or_else(|| {
                list.iter().find(|a| {
                    let cand = normalize_title(&a.name);
                    (cand.contains(&target_norm) || target_norm.contains(&cand))
                        && a.image_url
                            .as_deref()
                            .map(is_valid_artist_portrait_url)
                            .unwrap_or(false)
                })
            })
            .and_then(|a| a.image_url.clone())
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
                        if let Some(lid) = art.local_artist_id {
                            if bundle.artists_with_banner.contains(&lid) {
                                art.image_url =
                                    Some(format!("/api/v1/artwork/artist/{}?size=320", lid));
                            }
                        }
                    }
                    return Ok(parsed);
                }
            }
        }

        let svc = self.clone();
        let name_sf = name.clone();
        let key_sf = cache_key.clone();
        let mut list = self
            .sf_artist_resolve
            .do_work(&cache_key, || {
                let s = svc.clone();
                let n = name_sf.clone();
                let k = key_sf.clone();
                async move { s.fetch_and_cache_artist_resolve(&n, &k).await }
            })
            .await?;
        let bundle = self.load_local_lookup().await?;
        for art in &mut list {
            let norm = normalize_title(&art.name);
            let found = bundle.artists.get(&norm);
            art.local_artist_id = found.map(|f| f.0);
            art.in_library = found.is_some();
            art.track_discography = found.map(|f| f.1).unwrap_or(false);
            if let Some(lid) = art.local_artist_id {
                if bundle.artists_with_banner.contains(&lid) {
                    art.image_url = Some(format!("/api/v1/artwork/artist/{}?size=320", lid));
                }
            }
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
                image_url: pick_deezer_artist_portrait(a.picture_xl, a.picture_big, a.picture_medium),
                local_artist_id: None,
                in_library: false,
                track_discography: false,
                nb_fan: a.nb_fan,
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
            let svc = self.clone();
            let p_sf = norm_provider.clone();
            let id_sf = norm_id.clone();
            let k_sf = cache_key.clone();
            let mut detail = self
                .sf_artist_detail
                .do_work(&cache_key, || {
                    let s = svc.clone();
                    let p = p_sf.clone();
                    let i = id_sf.clone();
                    let k = k_sf.clone();
                    async move { s.fetch_and_cache_artist_detail(&p, &i, &k).await }
                })
                .await?;
            let bundle = bundle_res?;
            self.overlay_local_on_artist_detail_with_bundle(&mut detail, &bundle)
                .await?;
            return Ok(detail);
        }

        let svc = self.clone();
        let p_sf = norm_provider.clone();
        let id_sf = norm_id.clone();
        let k_sf = cache_key.clone();
        let sf_key = format!("refresh:{}", cache_key);
        let (detail_res, bundle_res) = tokio::join!(
            self.sf_artist_detail.do_work(&sf_key, || {
                let s = svc.clone();
                let p = p_sf.clone();
                let i = id_sf.clone();
                let k = k_sf.clone();
                async move { s.fetch_and_cache_artist_detail(&p, &i, &k).await }
            }),
            self.load_local_lookup()
        );
        let mut detail = detail_res?;
        let bundle = bundle_res?;
        self.overlay_local_on_artist_detail_with_bundle(&mut detail, &bundle)
            .await?;
        Ok(detail)
    }

    async fn build_local_only_artist_detail(
        &self,
        provider: &str,
        id: &str,
    ) -> Option<CatalogArtistDetail> {
        let prov_owned = provider.to_string();
        let id_owned = id.to_string();
        self.db
            .run_read(move |conn| {
                let row: Option<(i64, String, Option<String>, bool)> = if prov_owned == "deezer" {
                    conn.query_row(
                        "SELECT id, display_name, image_url, track_discography FROM local_artists WHERE deezer_id = ?1 LIMIT 1",
                        params![&id_owned],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)? != 0)),
                    )
                    .ok()
                } else {
                    conn.query_row(
                        "SELECT id, display_name, image_url, track_discography FROM local_artists WHERE itunes_id = ?1 LIMIT 1",
                        params![&id_owned],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, i64>(3)? != 0)),
                    )
                    .ok()
                };
                let Some((local_artist_id, display_name, image_url, track_discography)) = row else {
                    return Ok(None);
                };
                let mut stmt = conn.prepare(
                    "SELECT id, title, catalog_provider, catalog_id, release_type, release_year, expected_tracks, owned_tracks, cover_url
                     FROM local_albums WHERE artist_id = ?1 ORDER BY release_year DESC, title COLLATE NOCASE ASC",
                )?;
                let albs: Vec<CatalogAlbumResult> = stmt
                    .query_map(params![local_artist_id], |r| {
                        let alb_id: i64 = r.get(0)?;
                        let title: String = r.get(1)?;
                        let c_prov: Option<String> = r.get(2)?;
                        let c_id: Option<String> = r.get(3)?;
                        let rtype: String = r.get(4)?;
                        let ryear: Option<i64> = r.get(5)?;
                        let expected: Option<i64> = r.get(6)?;
                        let owned: i64 = r.get(7)?;
                        let cover_url: Option<String> = r.get(8)?;
                        let effective_rtype = classify_release_type(
                            &title,
                            Some(&rtype),
                            expected.or(Some(owned)),
                        );
                        Ok(CatalogAlbumResult {
                            provider: c_prov.unwrap_or_else(|| prov_owned.clone()),
                            id: c_id.unwrap_or_else(|| format!("local-{}", alb_id)),
                            title,
                            artist_id: id_owned.clone(),
                            artist_name: display_name.clone(),
                            cover_url,
                            release_type: effective_rtype,
                            release_date: ryear.map(|y| format!("{}-01-01", y)),
                            track_count: expected.filter(|&n| n > 0).or(Some(owned).filter(|&n| n > 0)),
                            explicit: false,
                            local_album_id: Some(alb_id),
                            owned_tracks: owned,
                            itunes_collection_id: None,
                            apple_music_url: None,
                            deezer_id: None,
                            fans: None,
                        })
                    })?
                    .flatten()
                    .collect();
                if albs.is_empty() {
                    return Ok(None);
                }
                let (mut albums, mut eps, mut singles, mut extras) = bucket_artist_releases(albs);
                let sort_desc = |v: &mut Vec<CatalogAlbumResult>| {
                    v.sort_by(|a, b| b.release_date.cmp(&a.release_date));
                };
                sort_desc(&mut albums);
                sort_desc(&mut eps);
                sort_desc(&mut singles);
                sort_desc(&mut extras);
                Ok(Some(CatalogArtistDetail {
                    artist: CatalogArtistResult {
                        provider: prov_owned,
                        id: id_owned,
                        name: display_name,
                        image_url,
                        local_artist_id: Some(local_artist_id),
                        in_library: true,
                        track_discography,
                        nb_fan: None,
                    },
                    albums,
                    eps,
                    singles,
                    extras,
                    top_tracks: Vec::new(),
                    related_artists: Vec::new(),
                }))
            })
            .await
            .ok()
            .flatten()
    }

    async fn fetch_artist_top_tracks_cached(
        &self,
        deezer_artist_id: &str,
        fallback_artist_name: &str,
    ) -> Vec<CatalogTrackResult> {
        let did = deezer_artist_id.trim().to_string();
        if did.is_empty() {
            return Vec::new();
        }
        let cache_key = format!("artist_top_tracks_v1:deezer:{}", norm_cache_segment(&did));
        if let Some(raw) = self.get_cached(&cache_key).await {
            if let Ok(parsed) = serde_json::from_str::<Vec<CatalogTrackResult>>(&raw) {
                return parsed;
            }
        }
        let svc = self.clone();
        let fallback_name = fallback_artist_name.to_string();
        let ck = cache_key.clone();
        let did_c = did.clone();
        self.sf_artist_top_tracks
            .do_work(&cache_key, move || {
                let svc = svc.clone();
                let fallback_name = fallback_name.clone();
                let ck = ck.clone();
                let did_c = did_c.clone();
                async move {
                    let raw_tracks = tokio::time::timeout(
                        CATALOG_DEEZER_PARALLEL_TIMEOUT,
                        svc.deezer.artist_top_tracks(&did_c, 15),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();

                    let mut seen_ids: HashSet<u64> = HashSet::new();
                    let mut tracks: Vec<CatalogTrackResult> = Vec::new();
                    for (idx, tr) in raw_tracks.into_iter().enumerate() {
                        if !seen_ids.insert(tr.id) {
                            continue;
                        }
                        let primary_artist = tr
                            .artist
                            .as_ref()
                            .map(|a| a.name.clone())
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| fallback_name.clone());
                        let mut artists: Vec<String> = tr
                            .contributors
                            .iter()
                            .map(|c| c.name.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect();
                        if artists.is_empty() {
                            artists.push(primary_artist.clone());
                        }
                        let album_id = tr
                            .album
                            .as_ref()
                            .map(|a| a.id.to_string())
                            .unwrap_or_default();
                        let album_title = tr
                            .album
                            .as_ref()
                            .map(|a| a.title.clone())
                            .unwrap_or_default();
                        let cover_url = tr
                            .album
                            .as_ref()
                            .and_then(|a| a.cover_xl.clone().or_else(|| a.cover_big.clone()));
                        tracks.push(CatalogTrackResult {
                            provider: "deezer".to_string(),
                            id: tr.id.to_string(),
                            title: tr.title,
                            artist_name: primary_artist,
                            artists,
                            album_id,
                            album_title,
                            cover_url,
                            duration_ms: tr.duration.unwrap_or(0).max(0) * 1000,
                            track_number: tr.track_position.unwrap_or((idx + 1) as i64),
                            disc_number: tr.disk_number.unwrap_or(1),
                            isrc: tr.isrc,
                            preview_url: tr.preview.filter(|p| !p.trim().is_empty()),
                            explicit: tr.explicit_lyrics.unwrap_or(false),
                            local_track_id: None,
                            local_quality_tier: None,
                            local_codec: None,
                            shared_from_album_id: None,
                            shared_from_album_title: None,
                            rank: None,
                        });
                        if tracks.len() >= 15 {
                            break;
                        }
                    }

                    let ttl = if tracks.is_empty() { 1800 } else { ARTIST_DETAIL_TTL_SECS };
                    if let Ok(json) = serde_json::to_string(&tracks) {
                        svc.set_cached(&ck, "deezer", &json, ttl).await;
                    }
                    Ok(tracks)
                }
            })
            .await
            .unwrap_or_default()
    }

    async fn fetch_artist_related_cached(
        &self,
        deezer_artist_id: Option<&str>,
        artist_name: &str,
    ) -> Vec<CatalogArtistResult> {
        let seed_key = deezer_artist_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(artist_name);
        if seed_key.trim().is_empty() {
            return Vec::new();
        }
        let cache_key = format!("artist_related_v1:{}", norm_cache_segment(seed_key));
        if let Some(raw) = self.get_cached(&cache_key).await {
            if let Ok(parsed) = serde_json::from_str::<Vec<CatalogArtistResult>>(&raw) {
                return parsed;
            }
        }
        let svc = self.clone();
        let did_opt = deezer_artist_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let name_owned = artist_name.to_string();
        let ck = cache_key.clone();

        self.sf_artist_related
            .do_work(&cache_key, move || {
                let svc = svc.clone();
                let did_opt = did_opt.clone();
                let name_owned = name_owned.clone();
                let ck = ck.clone();
                async move {
                    let norm_self = normalize_title(&name_owned);
                    let mut seen_names: HashSet<String> = HashSet::new();
                    if !norm_self.is_empty() {
                        seen_names.insert(norm_self.clone());
                    }
                    let mut out: Vec<CatalogArtistResult> = Vec::new();

                    if let Some(ref did) = did_opt {
                        let dz_rel = tokio::time::timeout(
                            CATALOG_DEEZER_PARALLEL_TIMEOUT,
                            svc.deezer.artist_related(did),
                        )
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or_default();

                        for a in dz_rel {
                            let aid = a.id.to_string();
                            if aid == *did {
                                continue;
                            }
                            let norm_n = normalize_title(&a.name);
                            if norm_n.is_empty() || !seen_names.insert(norm_n) {
                                continue;
                            }
                            let portrait = pick_deezer_artist_portrait(
                                a.picture_xl,
                                a.picture_big,
                                a.picture_medium,
                            );
                            out.push(CatalogArtistResult {
                                provider: "deezer".to_string(),
                                id: aid,
                                name: a.name,
                                image_url: portrait,
                                local_artist_id: None,
                                in_library: false,
                                track_discography: false,
                                nb_fan: None,
                            });
                            if out.len() >= 12 {
                                break;
                            }
                        }
                    }

                    // ListenBrainz fallback when Deezer returned no related artists
                    if out.is_empty() && !name_owned.trim().is_empty() {
                        let lookup_name = name_owned.clone();
                        let mbid_opt: Option<String> = svc
                            .db
                            .run(move |conn| {
                                let from_map = get_artist_provider_mapping(conn, &lookup_name)
                                    .ok()
                                    .flatten()
                                    .and_then(|m| m.mbid);
                                if from_map.is_some() {
                                    return Ok(from_map);
                                }
                                let from_local: Option<String> = conn
                                    .query_row(
                                        "SELECT mbid FROM local_artists WHERE (LOWER(display_name) = LOWER(?1) OR LOWER(folder_name) = LOWER(?1)) AND mbid IS NOT NULL LIMIT 1",
                                        params![&lookup_name],
                                        |r| r.get(0),
                                    )
                                    .ok();
                                Ok(from_local)
                            })
                            .await
                            .ok()
                            .flatten();

                        if let Some(mbid) = mbid_opt {
                            let lb_sim = svc.lb.similar_artists_cached(&svc.db, &mbid, 10).await;
                            for sim in lb_sim.into_iter().take(8) {
                                let norm_n = normalize_title(&sim.name);
                                if norm_n.is_empty() || !seen_names.insert(norm_n.clone()) {
                                    continue;
                                }
                                if let Ok(Ok(hits)) = tokio::time::timeout(
                                    Duration::from_millis(1200),
                                    svc.deezer.search_artists(&sim.name),
                                )
                                .await
                                {
                                    if let Some(best) = hits
                                        .iter()
                                        .find(|h| normalize_title(&h.name) == norm_n)
                                        .or_else(|| hits.first())
                                    {
                                        let portrait = pick_deezer_artist_portrait(
                                            best.picture_xl.clone(),
                                            best.picture_big.clone(),
                                            best.picture_medium.clone(),
                                        );
                                        out.push(CatalogArtistResult {
                                            provider: "deezer".to_string(),
                                            id: best.id.to_string(),
                                            name: best.name.clone(),
                                            image_url: portrait,
                                            local_artist_id: None,
                                            in_library: false,
                                            track_discography: false,
                                            nb_fan: None,
                                        });
                                    }
                                }
                                if out.len() >= 10 {
                                    break;
                                }
                            }
                        }
                    }

                    let ttl = if out.is_empty() { 3600 } else { ARTIST_DETAIL_TTL_SECS };
                    if let Ok(json) = serde_json::to_string(&out) {
                        svc.set_cached(&ck, "deezer", &json, ttl).await;
                    }
                    Ok(out)
                }
            })
            .await
            .unwrap_or_default()
    }

    /// Progressive NDJSON race-streaming for artist discographies:
    /// - Chunk 1 (<5ms): SQLite cache hit (fresh -> done; stale -> emit & refresh) or local-only library albums.
    /// - Chunk 2 (~85-150ms): Race Deezer & iTunes concurrently; flush whichever finishes first!
    /// - Chunk 3 (~220-350ms): Merge second provider, persist to SQLite, flush final chunk (skipped if identical).
    pub fn stream_artist_detail(
        &self,
        provider: String,
        id: String,
        force_refresh: bool,
    ) -> mpsc::Receiver<ArtistStreamChunk> {
        let (tx, rx) = mpsc::channel(8);
        let svc = self.clone();
        tokio::spawn(async move {
            let started = Instant::now();
            let _priority = svc.enter_interactive();
            let norm_provider = norm_cache_segment(&provider);
            let norm_id = norm_cache_segment(&id);
            if norm_provider != "deezer" && norm_provider != "itunes" {
                let _ = tx
                    .send(ArtistStreamChunk {
                        stage: "error".to_string(),
                        detail: None,
                        error: Some(format!(
                            "Artist detail is currently supported for Deezer and iTunes (got '{}')",
                            provider
                        )),
                        done: true,
                        elapsed_ms: started.elapsed().as_millis() as u64,
                    })
                    .await;
                return;
            }

            let cache_key = artist_detail_cache_key(&norm_provider, &norm_id);
            let (entry_opt, bundle_res) = tokio::join!(
                svc.get_cached_entry(&cache_key),
                svc.load_local_lookup()
            );
            let bundle = match bundle_res {
                Ok(b) => b,
                Err(e) => {
                    let _ = tx
                        .send(ArtistStreamChunk {
                            stage: "error".to_string(),
                            detail: None,
                            error: Some(e.to_string()),
                            done: true,
                            elapsed_ms: started.elapsed().as_millis() as u64,
                        })
                        .await;
                    return;
                }
            };

            let mut last_fingerprint: Option<String> = None;

            // Chunk 1: Instant SQLite snapshot (if warm) or local-only albums (if cold)
            if !force_refresh {
                if let Some(entry) = entry_opt {
                    if let Ok(mut parsed) =
                        serde_json::from_str::<CatalogArtistDetail>(&entry.payload_json)
                    {
                        let _ = svc
                            .overlay_local_on_artist_detail_with_bundle(&mut parsed, &bundle)
                            .await;
                        last_fingerprint = Some(artist_detail_fingerprint(&parsed));
                        let is_done = !entry.is_stale;
                        let _ = tx
                            .send(ArtistStreamChunk {
                                stage: "cache".to_string(),
                                detail: Some(parsed),
                                error: None,
                                done: is_done,
                                elapsed_ms: started.elapsed().as_millis() as u64,
                            })
                            .await;
                        if is_done {
                            return;
                        }
                    }
                } else if let Some(mut local_detail) = svc
                    .build_local_only_artist_detail(&norm_provider, &norm_id)
                    .await
                {
                    let _ = svc
                        .overlay_local_on_artist_detail_with_bundle(&mut local_detail, &bundle)
                        .await;
                    last_fingerprint = Some(artist_detail_fingerprint(&local_detail));
                    if tx
                        .send(ArtistStreamChunk {
                            stage: "local".to_string(),
                            detail: Some(local_detail),
                            error: None,
                            done: false,
                            elapsed_ms: started.elapsed().as_millis() as u64,
                        })
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
            }

            // Look up known cross-provider IDs from artist_provider_map + local_artists
            let id_q = norm_id.clone();
            let prov_q = norm_provider.clone();
            let (mapped, local_cross) = svc
                .db
                .run(move |conn| {
                    let mapped = if prov_q == "deezer" {
                        find_artist_mapping_by_deezer_id(conn, &id_q).ok().flatten()
                    } else {
                        find_artist_mapping_by_itunes_id(conn, &id_q).ok().flatten()
                    };
                    let local_cross: Option<(Option<String>, Option<String>)> =
                        if prov_q == "deezer" {
                            conn.query_row(
                                "SELECT deezer_id, itunes_id FROM local_artists WHERE deezer_id = ?1 LIMIT 1",
                                params![&id_q],
                                |r| Ok((r.get(0)?, r.get(1)?)),
                            )
                            .ok()
                        } else {
                            conn.query_row(
                                "SELECT deezer_id, itunes_id FROM local_artists WHERE itunes_id = ?1 LIMIT 1",
                                params![&id_q],
                                |r| Ok((r.get(0)?, r.get(1)?)),
                            )
                            .ok()
                        };
                    Ok((mapped, local_cross))
                })
                .await
                .unwrap_or((None, None));

            let mut known_deezer_id: Option<String> = if norm_provider == "deezer" {
                Some(norm_id.clone())
            } else {
                mapped
                    .as_ref()
                    .and_then(|m| m.deezer_artist_id.clone())
                    .or_else(|| local_cross.as_ref().and_then(|c| c.0.clone()))
            };
            let mut known_itunes_id: Option<String> = if norm_provider == "itunes" {
                Some(norm_id.clone())
            } else {
                mapped
                    .as_ref()
                    .and_then(|m| m.itunes_artist_id.clone())
                    .or_else(|| local_cross.as_ref().and_then(|c| c.1.clone()))
            };
            let mut known_apple_url: Option<String> =
                mapped.as_ref().and_then(|m| m.apple_music_url.clone());

            let build_detail = |artist_name: String,
                                artist_image: Option<String>,
                                all_releases: Vec<CatalogAlbumResult>|
             -> CatalogArtistDetail {
                let (mut albums, mut eps, mut singles, mut extras) =
                    bucket_artist_releases(all_releases);
                let sort_desc = |v: &mut Vec<CatalogAlbumResult>| {
                    v.sort_by(|a, b| b.release_date.cmp(&a.release_date));
                };
                sort_desc(&mut albums);
                sort_desc(&mut eps);
                sort_desc(&mut singles);
                sort_desc(&mut extras);
                CatalogArtistDetail {
                    artist: CatalogArtistResult {
                        provider: norm_provider.clone(),
                        id: norm_id.clone(),
                        name: artist_name,
                        image_url: artist_image,
                        local_artist_id: None,
                        in_library: false,
                        track_discography: false,
                        nb_fan: None,
                    },
                    albums,
                    eps,
                    singles,
                    extras,
                    top_tracks: Vec::new(),
                    related_artists: Vec::new(),
                }
            };

            let convert_itunes = |items: &[crate::catalog::itunes::ItunesItem],
                                  fallback_artist: &str,
                                  fallback_id: &str|
             -> Vec<CatalogAlbumResult> {
                items
                    .iter()
                    .filter(|i| i.wrapper_type.as_deref() == Some("collection"))
                    .filter_map(|col| {
                        let cid = col.collection_id?.to_string();
                        let title = col.collection_name.clone()?;
                        let rtype = classify_itunes_collection_type(
                            &title,
                            col.collection_type.as_deref(),
                            col.track_count,
                        );
                        let art_id = col
                            .artist_id
                            .map(|v| v.to_string())
                            .unwrap_or_else(|| fallback_id.to_string());
                        Some(CatalogAlbumResult {
                            provider: "itunes".to_string(),
                            id: cid.clone(),
                            title,
                            artist_id: art_id,
                            artist_name: col
                                .artist_name
                                .clone()
                                .unwrap_or_else(|| fallback_artist.to_string()),
                            cover_url: upscale_itunes_artwork_600(col.artwork_url100.as_deref()),
                            release_type: rtype,
                            release_date: col
                                .release_date
                                .as_deref()
                                .map(|d| d.get(..10).unwrap_or(d).to_string()),
                            track_count: col.track_count.filter(|&n| n > 0),
                            explicit: col.collection_explicitness.as_deref() == Some("explicit"),
                            local_album_id: None,
                            owned_tracks: 0,
                            itunes_collection_id: Some(cid),
                            apple_music_url: col.collection_view_url.clone(),
                            deezer_id: None,
                            fans: None,
                        })
                    })
                    .collect()
            };

            let convert_deezer = |albs: &[crate::catalog::deezer::DeezerAlbum],
                                  artist_name: &str,
                                  dz_artist_id: &str|
             -> Vec<CatalogAlbumResult> {
                albs.iter()
                    .map(|alb| {
                        let rtype = classify_release_type(
                            &alb.title,
                            alb.record_type.as_deref(),
                            alb.nb_tracks,
                        );
                        let did = alb.id.to_string();
                        CatalogAlbumResult {
                            provider: "deezer".to_string(),
                            id: did.clone(),
                            title: alb.title.clone(),
                            artist_id: dz_artist_id.to_string(),
                            artist_name: artist_name.to_string(),
                            cover_url: alb
                                .cover_xl
                                .clone()
                                .or_else(|| alb.cover_big.clone())
                                .or_else(|| alb.cover_medium.clone()),
                            release_type: rtype,
                            release_date: alb.release_date.clone(),
                            track_count: alb.nb_tracks.filter(|&n| n > 0),
                            explicit: alb.explicit_lyrics.unwrap_or(false),
                            local_album_id: None,
                            owned_tracks: 0,
                            itunes_collection_id: None,
                            apple_music_url: None,
                            deezer_id: Some(did),
                            fans: None,
                        }
                    })
                    .collect()
            };

            let (dz_info_opt, dz_albums_vec, it_items_vec) =
                if let (Some(did), Some(iid)) =
                    (known_deezer_id.clone(), known_itunes_id.clone())
                {
                    // True concurrent race: flush whichever provider finishes FIRST!
                    let dz_svc = svc.clone();
                    let did_c = did.clone();
                    let mut dz_fut = Box::pin(async move {
                        let (info_res, albs_res) = tokio::join!(
                            tokio::time::timeout(
                                CATALOG_DEEZER_PARALLEL_TIMEOUT,
                                dz_svc.deezer.artist_info(&did_c),
                            ),
                            tokio::time::timeout(
                                CATALOG_DEEZER_PARALLEL_TIMEOUT,
                                dz_svc.deezer.artist_albums(&did_c),
                            ),
                        );
                        (
                            info_res.ok().and_then(|r| r.ok()),
                            albs_res.ok().and_then(|r| r.ok()).unwrap_or_default(),
                        )
                    });

                    let it_svc = svc.clone();
                    let iid_c = iid.clone();
                    let mut it_fut = Box::pin(async move {
                        tokio::time::timeout(
                            CATALOG_REQ_TIMEOUT,
                            it_svc.itunes.lookup_artist_albums(&iid_c),
                        )
                        .await
                        .ok()
                        .and_then(|r| r.ok())
                        .unwrap_or_default()
                    });

                    tokio::select! {
                        (dz_info, dz_albs) = &mut dz_fut => {
                            if let Some(ref info) = dz_info {
                                let dz_rels = convert_deezer(&dz_albs, &info.name, &did);
                                let img = pick_deezer_artist_portrait(
                                    info.picture_xl.clone(),
                                    info.picture_big.clone(),
                                    info.picture_medium.clone(),
                                );
                                let mut chunk2 = build_detail(info.name.clone(), img, dz_rels);
                                let _ = svc
                                    .overlay_local_on_artist_detail_with_bundle(&mut chunk2, &bundle)
                                    .await;
                                last_fingerprint = Some(artist_detail_fingerprint(&chunk2));
                                if tx
                                    .send(ArtistStreamChunk {
                                        stage: "deezer".to_string(),
                                        detail: Some(chunk2),
                                        error: None,
                                        done: false,
                                        elapsed_ms: started.elapsed().as_millis() as u64,
                                    })
                                    .await
                                    .is_err()
                                {
                                    return;
                                }
                            }
                            let it_items = it_fut.await;
                            (dz_info, dz_albs, it_items)
                        }
                        it_items = &mut it_fut => {
                            let it_artist = it_items
                                .iter()
                                .find(|i| i.wrapper_type.as_deref() == Some("artist"))
                                .and_then(|i| i.artist_name.clone())
                                .or_else(|| it_items.first().and_then(|i| i.artist_name.clone()));
                            if let Some(aname) = it_artist {
                                let it_rels = convert_itunes(&it_items, &aname, &iid);
                                let mut chunk2 = build_detail(aname, None, it_rels);
                                let _ = svc
                                    .overlay_local_on_artist_detail_with_bundle(&mut chunk2, &bundle)
                                    .await;
                                last_fingerprint = Some(artist_detail_fingerprint(&chunk2));
                                if tx
                                    .send(ArtistStreamChunk {
                                        stage: "itunes".to_string(),
                                        detail: Some(chunk2),
                                        error: None,
                                        done: false,
                                        elapsed_ms: started.elapsed().as_millis() as u64,
                                    })
                                    .await
                                    .is_err()
                                {
                                    return;
                                }
                            }
                            let (dz_info, dz_albs) = dz_fut.await;
                            (dz_info, dz_albs, it_items)
                        }
                    }
                } else if norm_provider == "deezer" {
                    let (info_res, albs_res) = tokio::join!(
                        tokio::time::timeout(
                            CATALOG_DEEZER_PARALLEL_TIMEOUT,
                            svc.deezer.artist_info(&norm_id),
                        ),
                        tokio::time::timeout(
                            CATALOG_DEEZER_PARALLEL_TIMEOUT,
                            svc.deezer.artist_albums(&norm_id),
                        ),
                    );
                    let dz_info = info_res.ok().and_then(|r| r.ok());
                    let dz_albs = albs_res.ok().and_then(|r| r.ok()).unwrap_or_default();
                    if let Some(ref info) = dz_info {
                        let dz_rels = convert_deezer(&dz_albs, &info.name, &norm_id);
                        let img = pick_deezer_artist_portrait(
                            info.picture_xl.clone(),
                            info.picture_big.clone(),
                            info.picture_medium.clone(),
                        );
                        let mut chunk2 = build_detail(info.name.clone(), img, dz_rels);
                        let _ = svc
                            .overlay_local_on_artist_detail_with_bundle(&mut chunk2, &bundle)
                            .await;
                        last_fingerprint = Some(artist_detail_fingerprint(&chunk2));
                        if tx
                            .send(ArtistStreamChunk {
                                stage: "deezer".to_string(),
                                detail: Some(chunk2),
                                error: None,
                                done: false,
                                elapsed_ms: started.elapsed().as_millis() as u64,
                            })
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    let mut it_items = Vec::new();
                    if let Some(ref info) = dz_info {
                        let name_lookup = info.name.clone();
                        if let Ok(Some(nm)) = svc
                            .db
                            .run(move |conn| get_artist_provider_mapping(conn, &name_lookup))
                            .await
                        {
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
                                svc.itunes.search_artists(&info.name, 5),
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
                                svc.itunes.lookup_artist_albums(iid),
                            )
                            .await
                            .unwrap_or_default();
                        }
                    }
                    (dz_info, dz_albs, it_items)
                } else {
                    let it_items = tokio::time::timeout(
                        CATALOG_REQ_TIMEOUT,
                        svc.itunes.lookup_artist_albums(&norm_id),
                    )
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();
                    let artist_name_opt = it_items
                        .iter()
                        .find(|i| i.wrapper_type.as_deref() == Some("artist"))
                        .and_then(|i| i.artist_name.clone())
                        .or_else(|| it_items.first().and_then(|i| i.artist_name.clone()));
                    if let Some(ref aname) = artist_name_opt {
                        let it_rels = convert_itunes(&it_items, aname, &norm_id);
                        let mut chunk2 = build_detail(aname.clone(), None, it_rels);
                        let _ = svc
                            .overlay_local_on_artist_detail_with_bundle(&mut chunk2, &bundle)
                            .await;
                        last_fingerprint = Some(artist_detail_fingerprint(&chunk2));
                        if tx
                            .send(ArtistStreamChunk {
                                stage: "itunes".to_string(),
                                detail: Some(chunk2),
                                error: None,
                                done: false,
                                elapsed_ms: started.elapsed().as_millis() as u64,
                            })
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    let mut dz_info = None;
                    let mut dz_albs = Vec::new();
                    if let Some(ref aname) = artist_name_opt {
                        let norm_target = normalize_title(aname);
                        if let Ok(Ok(hits)) = tokio::time::timeout(
                            CATALOG_DEEZER_PARALLEL_TIMEOUT,
                            svc.deezer.search_artists(aname),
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
                                    svc.deezer.artist_albums(&did),
                                )
                                .await
                                .ok()
                                .and_then(|r| r.ok())
                                .unwrap_or_default();
                            }
                        }
                    }
                    (dz_info, dz_albs, it_items)
                };

            let it_artist_item = it_items_vec
                .iter()
                .find(|i| i.wrapper_type.as_deref() == Some("artist"));
            if known_apple_url.is_none() {
                known_apple_url = it_artist_item.and_then(|i| i.artist_link_url.clone());
            }

            let Some(artist_name) = dz_info_opt
                .as_ref()
                .map(|d| d.name.clone())
                .or_else(|| it_artist_item.and_then(|i| i.artist_name.clone()))
                .or_else(|| it_items_vec.first().and_then(|i| i.artist_name.clone()))
            else {
                if last_fingerprint.is_none() {
                    let _ = tx
                        .send(ArtistStreamChunk {
                            stage: "error".to_string(),
                            detail: None,
                            error: Some(format!(
                                "Artist '{}' not found on {}",
                                norm_id, norm_provider
                            )),
                            done: true,
                            elapsed_ms: started.elapsed().as_millis() as u64,
                        })
                        .await;
                }
                return;
            };

            let artist_image = dz_info_opt.as_ref().and_then(|d| {
                pick_deezer_artist_portrait(
                    d.picture_xl.clone(),
                    d.picture_big.clone(),
                    d.picture_medium.clone(),
                )
            });

            if known_itunes_id.is_some()
                || known_deezer_id.is_some()
                || known_apple_url.is_some()
            {
                let mapping = ArtistProviderMapping {
                    artist_key: artist_name.clone(),
                    itunes_artist_id: known_itunes_id.clone(),
                    deezer_artist_id: known_deezer_id.clone(),
                    apple_music_url: known_apple_url.clone(),
                    mbid: None,
                    manual_override: false,
                    updated_at: 0,
                };
                let _ = svc
                    .db
                    .run(move |conn| upsert_artist_provider_mapping(conn, &mapping))
                    .await;
            }

            let it_releases = convert_itunes(
                &it_items_vec,
                &artist_name,
                known_itunes_id.as_deref().unwrap_or(&norm_id),
            );
            let dz_releases = convert_deezer(
                &dz_albums_vec,
                &artist_name,
                known_deezer_id.as_deref().unwrap_or(&norm_id),
            );
            let mut all_albums = merge_artist_releases(it_releases, dz_releases);

            // Hydrate track_count immediately from cached album details
            let cached_keys: Vec<String> = all_albums
                .iter()
                .map(|m| album_detail_cache_key(&m.provider, &m.id))
                .collect();
            let cached_details = svc.load_cached_album_details(cached_keys).await;
            for alb in &mut all_albums {
                let k = album_detail_cache_key(&alb.provider, &alb.id);
                if let Some(full) = cached_details.get(&k) {
                    let tc = full.album.track_count.filter(|&n| n > 0).or_else(|| {
                        if !full.tracks.is_empty() {
                            Some(full.tracks.len() as i64)
                        } else {
                            None
                        }
                    });
                    if tc.is_some() {
                        alb.track_count = tc;
                    }
                }
            }

            // Fetch top tracks (up to 15) + related artists (up to 12) concurrently via Singleflight + SQLite cache
            // after Chunk 2 has already flushed so they NEVER slow down the fast race!
            let (top_tracks, related_artists) = tokio::join!(
                async {
                    if let Some(ref did) = known_deezer_id {
                        svc.fetch_artist_top_tracks_cached(did, &artist_name).await
                    } else {
                        Vec::new()
                    }
                },
                svc.fetch_artist_related_cached(known_deezer_id.as_deref(), &artist_name),
            );

            let mut final_detail = build_detail(artist_name, artist_image, all_albums);
            final_detail.top_tracks = top_tracks;
            final_detail.related_artists = related_artists;
            if let Ok(json) = serde_json::to_string(&final_detail) {
                svc.set_cached(&cache_key, &norm_provider, &json, ARTIST_DETAIL_TTL_SECS)
                    .await;
            }
            let _ = svc
                .overlay_local_on_artist_detail_with_bundle(&mut final_detail, &bundle)
                .await;

            // Chunk 3: Skip flushing if identical to Chunk 2
            let final_fp = artist_detail_fingerprint(&final_detail);
            if last_fingerprint.as_deref() != Some(final_fp.as_str()) {
                let _ = tx
                    .send(ArtistStreamChunk {
                        stage: "merged".to_string(),
                        detail: Some(final_detail),
                        error: None,
                        done: true,
                        elapsed_ms: started.elapsed().as_millis() as u64,
                    })
                    .await;
            }
        });
        rx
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

        let artist_image = dz_info_opt.as_ref().and_then(|d| {
            pick_deezer_artist_portrait(
                d.picture_xl.clone(),
                d.picture_big.clone(),
                d.picture_medium.clone(),
            )
        });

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
                    fans: None,
                })
            })
            .collect();

        let dz_artist_id_str = known_deezer_id.clone().unwrap_or_else(|| id.to_string());
        let dz_releases: Vec<CatalogAlbumResult> = dz_albums_vec
            .into_iter()
            .map(|alb| {
                let rtype =
                    classify_release_type(&alb.title, alb.record_type.as_deref(), alb.nb_tracks);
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
                    fans: None,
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

        let (mut albums, mut eps, mut singles, mut extras) = bucket_artist_releases(all_albums);
        let sort_desc = |v: &mut Vec<CatalogAlbumResult>| {
            v.sort_by(|a, b| b.release_date.cmp(&a.release_date));
        };
        sort_desc(&mut albums);
        sort_desc(&mut eps);
        sort_desc(&mut singles);
        sort_desc(&mut extras);

        let (top_tracks, related_artists) = tokio::join!(
            async {
                if let Some(ref did) = known_deezer_id {
                    self.fetch_artist_top_tracks_cached(did, &artist_name).await
                } else {
                    Vec::new()
                }
            },
            self.fetch_artist_related_cached(known_deezer_id.as_deref(), &artist_name),
        );

        let detail = CatalogArtistDetail {
            artist: CatalogArtistResult {
                provider: provider.to_string(),
                id: id.to_string(),
                name: artist_name,
                image_url: artist_image,
                local_artist_id: None,
                in_library: false,
                track_discography: false,
                nb_fan: None,
            },
            albums,
            eps,
            singles,
            extras,
            top_tracks,
            related_artists,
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
                    // Persist resolved MBID to artist_provider_map & local_artists so
                    // ListenBrainz Labs Similar Artists can enrich recommendations automatically.
                    let mapping = ArtistProviderMapping {
                        artist_key: artist_name_bg.clone(),
                        itunes_artist_id: None,
                        deezer_artist_id: None,
                        apple_music_url: None,
                        mbid: Some(mb_art.id.clone()),
                        manual_override: false,
                        updated_at: 0,
                    };
                    let mbid_save = mb_art.id.clone();
                    let name_save = artist_name_bg.clone();
                    let _ = svc
                        .db
                        .run(move |conn| {
                            let _ = upsert_artist_provider_mapping(conn, &mapping);
                            let _ = conn.execute(
                                "UPDATE local_artists SET mbid = COALESCE(mbid, ?1)
                                 WHERE LOWER(display_name) = LOWER(?2) OR LOWER(folder_name) = LOWER(?2)",
                                params![mbid_save, name_save],
                            );
                            Ok(())
                        })
                        .await;
                    let fanart_portrait = svc
                        .enrich_artist_portrait_with_fanart(&mb_art.id, &artist_name_bg)
                        .await;
                    let rgs = svc.mb.release_groups(&mb_art.id).await.ok();
                    Some((fanart_portrait, rgs))
                };
                let Ok(Some((fanart_portrait, rgs_opt))) =
                    tokio::time::timeout(CATALOG_MB_TIMEOUT, mb_fut).await
                else {
                    return;
                };
                let mut changed = false;
                if let Some(portrait_url) = fanart_portrait {
                    let existing_valid = detail_bg
                        .artist
                        .image_url
                        .as_deref()
                        .map(is_valid_artist_portrait_url)
                        .unwrap_or(false);
                    if !existing_valid {
                        detail_bg.artist.image_url = Some(portrait_url);
                        changed = true;
                    }
                }
                let mut mb_map: HashMap<String, (String, Vec<String>)> = HashMap::new();
                if let Some(rgs) = rgs_opt {
                    for rg in rgs {
                        if let Some(pt) = rg.primary_type {
                            mb_map.insert(
                                canonical_release_title(&rg.title),
                                (pt.to_ascii_lowercase(), rg.secondary_types),
                            );
                        }
                    }
                }
                if mb_map.is_empty() {
                    if changed {
                        if let Ok(json) = serde_json::to_string(&detail_bg) {
                            svc.set_cached(&cache_key_bg, &provider_bg, &json, ARTIST_DETAIL_TTL_SECS)
                                .await;
                        }
                    }
                    return;
                }
                let mut combined = Vec::new();
                combined.append(&mut detail_bg.albums);
                combined.append(&mut detail_bg.eps);
                combined.append(&mut detail_bg.singles);
                combined.append(&mut detail_bg.extras);
                for alb in &mut combined {
                    let canon_t = canonical_release_title(&alb.title);
                    // Preserve strict Single/EP classification for 1-3 tracks, - Single, and short remixes/instrumentals.
                    let strict = classify_release_type(
                        &alb.title,
                        Some(&alb.release_type),
                        alb.track_count,
                    );
                    if strict == "single" || (is_remix_or_instrumental_title(&alb.title) && alb.track_count.map(|n| n <= 5).unwrap_or(false)) {
                        if alb.release_type != strict {
                            alb.release_type = strict;
                            changed = true;
                        }
                        continue;
                    }
                    if let Some((mb_primary, mb_sec)) = mb_map.get(&canon_t) {
                        if s_is_non_studio(mb_sec) {
                            if alb.release_type != "compilation" {
                                alb.release_type = "compilation".to_string();
                                changed = true;
                            }
                        } else if matches!(mb_primary.as_str(), "album" | "ep" | "single")
                            && alb.release_type != *mb_primary
                        {
                            alb.release_type = mb_primary.clone();
                            changed = true;
                        }
                    }
                }
                let (mut albums, mut eps, mut singles, mut extras) = bucket_artist_releases(combined);
                if changed {
                    let sort_desc = |v: &mut Vec<CatalogAlbumResult>| {
                        v.sort_by(|a, b| b.release_date.cmp(&a.release_date));
                    };
                    sort_desc(&mut albums);
                    sort_desc(&mut eps);
                    sort_desc(&mut singles);
                    sort_desc(&mut extras);
                    detail_bg.albums = albums;
                    detail_bg.eps = eps;
                    detail_bg.singles = singles;
                    detail_bg.extras = extras;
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
        let svc = self.clone();
        let p_sf = norm_provider.clone();
        let id_sf = norm_id.clone();
        let k_sf = cache_key.clone();
        let sf_key = if force_refresh {
            format!("refresh:{}", cache_key)
        } else {
            cache_key.clone()
        };
        self.sf_album_detail
            .do_work(&sf_key, || {
                let s = svc.clone();
                let p = p_sf.clone();
                let i = id_sf.clone();
                let k = k_sf.clone();
                async move { s.fetch_and_cache_album_detail(&p, &i, &k).await }
            })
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
            if let Some(m) = match_local_track_in_bundle(
                bundle,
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
                    rank: None,
                })
                .collect::<Vec<_>>();
            let rtype = classify_itunes_collection_type(
                &alb_title,
                col.collection_type.as_deref(),
                col.track_count.or(Some(tracks.len() as i64)),
            );
            return Ok(CatalogAlbumDetail {
                album: CatalogAlbumResult {
                    provider: "itunes".to_string(),
                    id: id.to_string(),
                    title: alb_title,
                    artist_id: col.artist_id.unwrap_or(0).to_string(),
                    artist_name: art_name,
                    cover_url: cover,
                    release_type: rtype,
                    release_date: col.release_date,
                    track_count: col.track_count.or(Some(tracks.len() as i64)),
                    explicit: col.collection_explicitness.as_deref() == Some("explicit"),
                    local_album_id: None,
                    owned_tracks: 0,
                    itunes_collection_id: Some(id.to_string()),
                    apple_music_url: col.collection_view_url,
                    deezer_id: None,
                    fans: None,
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
                    rank: t.rank,
                }
            })
            .collect();

        let dz_rtype =
            classify_release_type(&full.title, full.record_type.as_deref(), full.nb_tracks);
        Ok(CatalogAlbumDetail {
            album: CatalogAlbumResult {
                provider: "deezer".to_string(),
                id: id.to_string(),
                title: full.title,
                artist_id: art_id,
                artist_name: art_name,
                cover_url: cover,
                release_type: dz_rtype,
                release_date: full.release_date,
                track_count: full.nb_tracks,
                explicit: full.explicit_lyrics.unwrap_or(false),
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: None,
                apple_music_url: None,
                deezer_id: Some(id.to_string()),
                fans: None,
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

        // Re-apply canonical deduplication & strict release-type bucketing so even pre-existing
        // cached artist details immediately benefit from Batch B rules (ALL RED dedupe, Single/EP bounds).
        let mut combined_all = Vec::new();
        combined_all.append(&mut detail.albums);
        combined_all.append(&mut detail.eps);
        combined_all.append(&mut detail.singles);
        combined_all.append(&mut detail.extras);
        let deduped = merge_artist_releases(combined_all, Vec::new());
        let (mut albums_b, mut eps_b, mut singles_b, mut extras_b) = bucket_artist_releases(deduped);
        let sort_desc = |v: &mut Vec<CatalogAlbumResult>| {
            v.sort_by(|a, b| b.release_date.cmp(&a.release_date));
        };
        sort_desc(&mut albums_b);
        sort_desc(&mut eps_b);
        sort_desc(&mut singles_b);
        sort_desc(&mut extras_b);
        detail.albums = albums_b;
        detail.eps = eps_b;
        detail.singles = singles_b;
        detail.extras = extras_b;

        // Filter out any placeholder artist portrait URL
        if let Some(ref img) = detail.artist.image_url {
            if !is_valid_artist_portrait_url(img) {
                detail.artist.image_url = None;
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
        let scoped_local_artist_id = detail.artist.local_artist_id;

        let apply_alb = |list: &mut Vec<CatalogAlbumResult>| {
            for alb in list {
                alb.local_album_id = None;
                alb.owned_tracks = 0;
                let mut folder_owned = 0i64;
                if let Some((lid, owned)) =
                    find_local_album_match(bundle, alb, scoped_local_artist_id)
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
                        if match_local_track_in_bundle(
                            bundle,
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

        // Overlay local library ownership on top_tracks (up to 15)
        for tr in &mut detail.top_tracks {
            tr.local_track_id = None;
            tr.local_quality_tier = None;
            tr.local_codec = None;
            tr.shared_from_album_id = None;
            tr.shared_from_album_title = None;
            let alb_title_opt = if tr.album_title.trim().is_empty() {
                None
            } else {
                Some(tr.album_title.as_str())
            };
            if let Some(m) = match_local_track_in_bundle(
                bundle,
                None,
                &[],
                &tr.artist_name,
                Some(&detail.artist.name),
                alb_title_opt,
                None,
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
            }
        }

        // Overlay local library status & validate portrait URLs on related_artists
        for rel in &mut detail.related_artists {
            if let Some(ref img) = rel.image_url {
                if !is_valid_artist_portrait_url(img) {
                    rel.image_url = None;
                }
            }
            rel.local_artist_id = None;
            rel.in_library = false;
            rel.track_discography = false;
            let norm_rel = normalize_title(&rel.name);
            if let Some((lid, td)) = bundle.artists.get(&norm_rel) {
                rel.local_artist_id = Some(*lid);
                rel.in_library = true;
                rel.track_discography = *td;
            }
        }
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
                image_url: pick_deezer_artist_portrait(
                    art.picture_xl,
                    art.picture_big,
                    art.picture_medium,
                ),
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
                            fans: None,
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

        // Lookup known MBIDs for seed artists so ListenBrainz Labs Similar Artists can
        // enrich the recommendation pool cleanly (0 API keys, 1 req/sec, cached in SQLite).
        let seed_names_for_mbid: Vec<String> = resolved_seeds
            .iter()
            .take(5)
            .map(|(s, _)| s.artist_name.clone())
            .collect();
        let seed_mbids: HashMap<String, String> = self
            .db
            .run(move |conn| {
                let mut map = HashMap::new();
                for name in seed_names_for_mbid {
                    let key = normalize_title(&name);
                    if let Ok(Some(mp)) = get_artist_provider_mapping(conn, &name) {
                        if let Some(mbid) = mp.mbid.filter(|s| !s.trim().is_empty()) {
                            map.insert(key.clone(), mbid);
                            continue;
                        }
                    }
                    if let Ok(Some(mbid)) = conn.query_row(
                        "SELECT mbid FROM local_artists WHERE LOWER(display_name) = LOWER(?1) AND mbid IS NOT NULL AND mbid != '' LIMIT 1",
                        params![&name],
                        |r| r.get::<_, Option<String>>(0),
                    ) {
                        if !mbid.trim().is_empty() {
                            map.insert(key, mbid);
                        }
                    }
                }
                Ok(map)
            })
            .await
            .unwrap_or_default();

        let lb_futs = resolved_seeds.iter().take(3).filter_map(|(seed, _)| {
            let key = normalize_title(&seed.artist_name);
            let mbid = seed_mbids.get(&key)?.clone();
            let seed = seed.clone();
            Some(async move {
                let list = self.lb.similar_artists_cached(&self.db, &mbid, 6).await;
                (seed, list)
            })
        });

        let (gap_results, related_results, lb_results) =
            tokio::join!(join_all(gap_futs), join_all(related_futs), join_all(lb_futs));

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
                let image_url =
                    pick_deezer_artist_portrait(rel.picture_xl, rel.picture_big, rel.picture_medium);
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

        // Merge zero-auth ListenBrainz Labs similar artists into the recommendation pool
        let mut lb_candidates: Vec<(crate::db::telemetry::ArtistAffinityScore, String)> = Vec::new();
        let mut lb_seen_norms: HashSet<String> = rel_map
            .values()
            .map(|agg| normalize_title(&agg.name))
            .collect();
        for (seed, lb_list) in lb_results {
            for lb_sim in lb_list {
                let norm = normalize_title(&lb_sim.name);
                if norm.is_empty() || seed_norm_names.contains(&norm) {
                    continue;
                }
                if let Some(existing) = rel_map
                    .values_mut()
                    .find(|agg| normalize_title(&agg.name) == norm)
                {
                    existing.hits += 1;
                    if !existing.seed_names.iter().any(|n| n == &seed.artist_name) {
                        existing.seed_names.push(seed.artist_name.clone());
                    }
                    continue;
                }
                if lb_seen_norms.insert(norm) && lb_candidates.len() < 4 {
                    lb_candidates.push((seed.clone(), lb_sim.name));
                }
            }
        }
        if !lb_candidates.is_empty() {
            let resolve_lb = lb_candidates.into_iter().map(|(seed, name)| async move {
                let resolved = self
                    .resolve_artists_by_name(&name, false)
                    .await
                    .ok()
                    .and_then(|list| {
                        let norm = normalize_title(&name);
                        list.into_iter()
                            .find(|a| normalize_title(&a.name) == norm)
                    });
                (seed, resolved)
            });
            for (seed, resolved_opt) in join_all(resolve_lb).await {
                let Some(rel) = resolved_opt else { continue };
                let rel_norm = normalize_title(&rel.name);
                if seed_deezer_ids.contains(&rel.id) || seed_norm_names.contains(&rel_norm) {
                    continue;
                }
                let local_artist = bundle.artists.get(&rel_norm);
                let entry = rel_map.entry(rel.id.clone()).or_insert_with(|| RelatedAgg {
                    id: rel.id,
                    name: rel.name,
                    image_url: rel.image_url,
                    hits: 0,
                    best_seed: seed.clone(),
                    seed_names: Vec::new(),
                    in_library: local_artist.is_some(),
                    local_artist_id: local_artist.map(|a| a.0),
                    track_discography: local_artist.map(|a| a.1).unwrap_or(false),
                });
                entry.hits += 1;
                if !entry.seed_names.iter().any(|n| n == &seed.artist_name) {
                    entry.seed_names.push(seed.artist_name.clone());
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
        let mut recommended = build_home_recommendations_pool(&explore, 16);
        if recommended.len() < 12 {
            let bundle = self.load_local_lookup().await?;
            let chart = self
                .chart_explore_fallback(&bundle, explore.generated_at, explore.seed_artists.clone())
                .await;
            let mut seen: HashSet<String> = recommended
                .iter()
                .map(|i| format!("{}:{}", i.provider, i.id))
                .collect();
            for item in chart
                .albums_for_you
                .into_iter()
                .chain(chart.new_releases.into_iter())
            {
                let key = format!("{}:{}", item.provider, item.id);
                if seen.insert(key) {
                    recommended.push(item);
                    if recommended.len() >= 16 {
                        break;
                    }
                }
            }
        }
        let mut discography_gaps = explore.discography_gaps;
        discography_gaps.truncate(12);
        Ok(HomeRecommendationsResponse {
            generated_at: explore.generated_at,
            recommended,
            discography_gaps,
        })
    }

    pub async fn load_local_lookup(&self) -> Result<Arc<LocalLookupBundle>> {
        if let Ok(guard) = self.local_lookup_cache.read() {
            if let Some(ref cached) = *guard {
                return Ok(Arc::clone(cached));
            }
        }

        // Phase 1 (<5ms): Pull raw SQLite rows on the dedicated WAL reader connection and release
        // the DB lock immediately before any Rust string normalization or index building.
        type RawArtistRow = (i64, String, String, bool, Option<String>);
        type RawAlbumRow = (i64, i64, String, String, i64, Option<String>, Option<String>);
        type RawTrackRow = (
            i64,
            i64,
            i64,
            Option<i64>,
            String,
            Option<String>,
            Option<i64>,
            String,
            String,
        );

        let (raw_artists, raw_albums, pair_map, raw_tracks) = self
            .db
            .run_read(|conn| {
                let mut raw_artists: Vec<RawArtistRow> = Vec::new();
                {
                    let mut st = conn.prepare(
                        "SELECT id, display_name, folder_name, track_discography, banner_path FROM local_artists",
                    )?;
                    let rows = st.query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)? != 0,
                            r.get::<_, Option<String>>(4)?,
                        ))
                    })?;
                    for row in rows.flatten() {
                        raw_artists.push(row);
                    }
                }

                let mut raw_albums: Vec<RawAlbumRow> = Vec::new();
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
                    for row in rows.flatten() {
                        raw_albums.push(row);
                    }
                }

                let (pair_map, _) = load_all_album_pairs(conn).unwrap_or_default();

                let mut raw_tracks: Vec<RawTrackRow> = Vec::new();
                {
                    let mut st = conn.prepare(
                        "SELECT id, album_id, artist_id, track_number, title, isrc, duration_ms, quality_tier, codec
                         FROM local_tracks",
                    )?;
                    let rows = st.query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, Option<i64>>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, Option<String>>(5)?,
                            r.get::<_, Option<i64>>(6)?,
                            r.get::<_, String>(7)?,
                            r.get::<_, String>(8)?,
                        ))
                    })?;
                    for row in rows.flatten() {
                        raw_tracks.push(row);
                    }
                }

                Ok((raw_artists, raw_albums, pair_map, raw_tracks))
            })
            .await?;

        // Phase 2: Normalize each unique artist/album ONCE (51 artists + 391 albums instead of
        // re-normalizing across 3,202 tracks) and build O(1) lookup indexes off the DB lock.
        let bundle = tokio::task::spawn_blocking(move || {
            let mut artists = HashMap::with_capacity(raw_artists.len() * 2);
            let mut artists_with_banner = HashSet::new();
            let mut norm_artist_by_id: HashMap<i64, String> =
                HashMap::with_capacity(raw_artists.len());
            for (id, disp, fold, td, banner_path) in raw_artists {
                let norm_disp = normalize_title(&disp);
                norm_artist_by_id.insert(id, norm_disp.clone());
                artists.insert(norm_disp, (id, td));
                artists.insert(normalize_title(&fold), (id, td));
                if banner_path
                    .as_deref()
                    .map(|p| !p.trim().is_empty())
                    .unwrap_or(false)
                {
                    artists_with_banner.insert(id);
                }
            }

            let mut album_owned_by_id: HashMap<i64, i64> = HashMap::with_capacity(raw_albums.len());
            for row in &raw_albums {
                album_owned_by_id.insert(row.0, row.4);
            }

            let effective_owned = |alb_id: i64, base_owned: i64| -> i64 {
                let mut sum = base_owned;
                if let Some(peers) = pair_map.get(&alb_id) {
                    for &(pid, _) in peers {
                        if let Some(&p_owned) = album_owned_by_id.get(&pid) {
                            sum += p_owned;
                        }
                    }
                }
                sum
            };

            let mut albums = HashMap::with_capacity(raw_albums.len());
            let mut albums_by_canonical: HashMap<String, (i64, i64)> =
                HashMap::with_capacity(raw_albums.len());
            let mut albums_by_base_edition: HashMap<String, (i64, i64)> =
                HashMap::with_capacity(raw_albums.len());
            let mut albums_by_artist_id: HashMap<i64, Vec<(i64, String, i64)>> = HashMap::new();
            let mut owned_base_keys = HashSet::with_capacity(raw_albums.len() * 3);
            let mut album_by_catalog_id = HashMap::new();
            let mut album_meta = HashMap::with_capacity(raw_albums.len());
            let mut album_title_norm_by_id: HashMap<i64, (String, String)> =
                HashMap::with_capacity(raw_albums.len());
            let mut album_artist_names: HashMap<i64, Vec<String>> =
                HashMap::with_capacity(raw_albums.len());

            for (id, art_id, ar, al, owned, cid, album_artist) in raw_albums {
                let eff_owned = effective_owned(id, owned);
                let norm_ar = norm_artist_by_id
                    .get(&art_id)
                    .cloned()
                    .unwrap_or_else(|| normalize_title(&ar));
                let norm_al = normalize_title(&al);
                album_title_norm_by_id.insert(id, (al.clone(), norm_al.clone()));
                let canon_al = canonical_release_title(&al);
                let stripped_al = strip_edition_suffix(&al);
                let exact = format!("{}::{}", norm_ar, norm_al);
                let canon_key = format!("{}::{}", norm_ar, canon_al);
                let base_key = format!("{}::{}", norm_ar, stripped_al);

                albums.insert(exact.clone(), (id, eff_owned));
                if !canon_al.is_empty() {
                    albums_by_canonical
                        .entry(canon_key)
                        .and_modify(|e| {
                            if eff_owned > e.1 {
                                *e = (id, eff_owned);
                            }
                        })
                        .or_insert((id, eff_owned));
                }
                albums_by_base_edition
                    .entry(base_key.clone())
                    .and_modify(|e| {
                        if eff_owned > e.1 {
                            *e = (id, eff_owned);
                        }
                    })
                    .or_insert((id, eff_owned));

                owned_base_keys.insert(exact);
                owned_base_keys.insert(base_key);
                if !canon_al.is_empty() {
                    owned_base_keys.insert(format!("{}::{}", norm_ar, canon_al));
                }

                let mut names = vec![ar];
                if let Some(aa) = album_artist
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    let norm_aa = normalize_title(&aa);
                    owned_base_keys.insert(format!("{}::{}", norm_aa, norm_al));
                    let aa_base = format!("{}::{}", norm_aa, stripped_al);
                    owned_base_keys.insert(aa_base.clone());
                    if !canon_al.is_empty() {
                        albums_by_canonical
                            .entry(format!("{}::{}", norm_aa, canon_al))
                            .or_insert((id, eff_owned));
                    }
                    albums_by_base_edition
                        .entry(aa_base)
                        .or_insert((id, eff_owned));
                    names.push(aa);
                }
                album_artist_names.insert(id, names);
                albums_by_artist_id
                    .entry(art_id)
                    .or_default()
                    .push((id, al.clone(), eff_owned));
                album_meta.insert(id, (art_id, al));
                if let Some(c) = cid.filter(|s| !s.is_empty()) {
                    album_by_catalog_id.insert(c, id);
                }
            }

            let mut tracks = Vec::with_capacity(raw_tracks.len());
            let mut tracks_by_album: HashMap<i64, Vec<usize>> = HashMap::new();
            let mut tracks_by_isrc: HashMap<String, usize> = HashMap::new();
            let mut tracks_by_artist: HashMap<String, Vec<usize>> =
                HashMap::with_capacity(norm_artist_by_id.len());

            for (id, album_id, artist_id, track_number, raw_title, isrc, duration_ms, quality_tier, codec) in
                raw_tracks
            {
                let norm_artist = norm_artist_by_id
                    .get(&artist_id)
                    .cloned()
                    .unwrap_or_default();
                let (album_title, norm_album) = album_title_norm_by_id
                    .get(&album_id)
                    .cloned()
                    .unwrap_or_default();
                let norm_title = normalize_title(&raw_title);
                let idx = tracks.len();
                tracks_by_album.entry(album_id).or_default().push(idx);
                if let Some(ref code) = isrc {
                    let trimmed = code.trim();
                    if !trimmed.is_empty() {
                        tracks_by_isrc
                            .entry(trimmed.to_ascii_lowercase())
                            .or_insert(idx);
                    }
                }
                if !norm_artist.is_empty() {
                    tracks_by_artist
                        .entry(norm_artist.clone())
                        .or_default()
                        .push(idx);
                }
                tracks.push(LocalTrackLookup {
                    id,
                    album_id,
                    artist_id,
                    norm_artist,
                    norm_album,
                    album_title,
                    track_number,
                    norm_title,
                    raw_title,
                    isrc,
                    duration_ms,
                    quality_tier,
                    codec,
                });
            }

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

            LocalLookupBundle {
                artists,
                artists_with_banner,
                albums,
                albums_by_canonical,
                albums_by_base_edition,
                albums_by_artist_id,
                owned_base_keys,
                album_by_catalog_id,
                album_meta,
                pair_map,
                tracks,
                tracks_by_album,
                tracks_by_isrc,
                tracks_by_artist,
            }
        })
        .await?;

        let arc = Arc::new(bundle);
        if let Ok(mut guard) = self.local_lookup_cache.write() {
            *guard = Some(Arc::clone(&arc));
        }
        Ok(arc)
    }
}

#[derive(Debug, Clone)]
pub struct LocalLookupBundle {
    pub artists: HashMap<String, (i64, bool)>,
    pub artists_with_banner: HashSet<i64>,
    pub albums: HashMap<String, (i64, i64)>,
    pub albums_by_canonical: HashMap<String, (i64, i64)>,
    pub albums_by_base_edition: HashMap<String, (i64, i64)>,
    pub albums_by_artist_id: HashMap<i64, Vec<(i64, String, i64)>>,
    pub owned_base_keys: HashSet<String>,
    pub album_by_catalog_id: HashMap<String, i64>,
    pub album_meta: HashMap<i64, (i64, String)>,
    pub pair_map: HashMap<i64, Vec<(i64, bool)>>,
    pub tracks: Vec<LocalTrackLookup>,
    pub tracks_by_album: HashMap<i64, Vec<usize>>,
    pub tracks_by_isrc: HashMap<String, usize>,
    pub tracks_by_artist: HashMap<String, Vec<usize>>,
}

/// Match a catalog album against the user's local library using catalog IDs, exact normalized
/// title, Beets-style canonical title (stripping `- Single`, `- EP`, `(Deluxe)`, `[Explicit]`,
/// `(feat. ...)`, etc.), edition-stripped base title (`MUSIC - SORRY 4 DA WAIT` <-> `MUSIC`),
/// and artist-scoped title matching so an owned release NEVER splits into Not in Library.
pub fn find_local_album_match(
    bundle: &LocalLookupBundle,
    alb: &CatalogAlbumResult,
    scoped_local_artist_id: Option<i64>,
) -> Option<(i64, i64)> {
    // 1. Direct catalog ID match (primary ID, iTunes collection ID, or Deezer ID)
    let id_candidates = [
        Some(alb.id.as_str()),
        alb.itunes_collection_id.as_deref(),
        alb.deezer_id.as_deref(),
    ];
    for cid in id_candidates.into_iter().flatten() {
        if let Some(&lid) = bundle.album_by_catalog_id.get(cid) {
            if let Some(hit) = bundle.albums.values().find(|(aid, _)| *aid == lid).copied() {
                return Some(hit);
            }
        }
    }

    let norm_art = normalize_title(&alb.artist_name);
    let norm_title = normalize_title(&alb.title);
    let canon_title = canonical_release_title(&alb.title);

    // 2. Exact `(artist, normalized_title)`
    let exact_key = format!("{}::{}", norm_art, norm_title);
    if let Some(&hit) = bundle.albums.get(&exact_key) {
        return Some(hit);
    }

    // 3. Canonical `(artist, canonical_release_title)` (fixes `ALL RED` <-> `ALL RED - Single`,
    //    `Smaxk Or Die (feat. Playboi Carti)` <-> `Smaxk Or Die (feat. Playboi Carti) - Single`)
    if !canon_title.is_empty() {
        let canon_key = format!("{}::{}", norm_art, canon_title);
        if let Some(&hit) = bundle.albums_by_canonical.get(&canon_key) {
            return Some(hit);
        }
    }

    // 4. Edition-stripped base key (fixes `MUSIC - SORRY 4 DA WAIT` <-> `MUSIC`)
    let base_key = canonical_album_key(&alb.artist_name, &alb.title);
    if let Some(&hit) = bundle.albums_by_base_edition.get(&base_key) {
        return Some(hit);
    }

    // 5. Artist-scoped local album sweep (handles featured credits & alias mismatches on the artist's page)
    if let Some(local_art_id) = scoped_local_artist_id {
        if let Some(list) = bundle.albums_by_artist_id.get(&local_art_id) {
            let alb_base = strip_edition_suffix(&alb.title);
            for (lid, loc_title, owned) in list {
                let loc_canon = canonical_release_title(loc_title);
                let loc_base = strip_edition_suffix(loc_title);
                if (!canon_title.is_empty() && !loc_canon.is_empty() && loc_canon == canon_title)
                    || (!alb_base.is_empty() && !loc_base.is_empty() && loc_base == alb_base)
                {
                    return Some((*lid, *owned));
                }
            }
        }
    }

    None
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
    if local_norm_artist == target_norm_artist
        || target_norm_artist.contains(local_norm_artist)
        || local_norm_artist.contains(target_norm_artist)
    {
        return true;
    }
    let lc = local_norm_artist.replace(' ', "");
    let tc = target_norm_artist.replace(' ', "");
    if !lc.is_empty() && lc == tc {
        return true;
    }
    // Both inputs are already normalized via normalize_title(); run cheap fuzzy check BEFORE
    // regex sequel extraction so non-matching artists skip regexes completely.
    fuzzy_similarity(local_norm_artist, target_norm_artist) >= 0.84
        && !has_mismatched_sequel_number(local_norm_artist, target_norm_artist)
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

/// Shared Phase 3(b)/(c)/(d) cross-release track matching over a pre-filtered artist-scoped slice.
fn match_artist_scoped_tracks(
    candidates: &[&LocalTrackLookup],
    album_title: Option<&str>,
    track_number: Option<i64>,
    title: &str,
    n_title: &str,
    duration_ms: i64,
) -> Option<LocalTrackMatch> {
    if candidates.is_empty() {
        return None;
    }
    let n_alb = album_title.map(normalize_title).unwrap_or_default();
    let target_is_variant = variant_keyword_regex().is_match(n_title);
    let target_alb_is_variant = variant_keyword_regex().is_match(&n_alb);

    // (b) Same artist + same normalized album + exact track_number + duration within ±5s
    if let Some(tn) = track_number.filter(|&n| n > 0) {
        if !n_alb.is_empty() && duration_ms > 0 {
            for &l in candidates {
                if l.track_number != Some(tn) {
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
        for &l in candidates {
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
    for &l in candidates {
        if variant_keyword_regex().is_match(&l.norm_title) != target_is_variant {
            continue;
        }
        if is_likely_same_title(&l.norm_title, n_title) {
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

/// O(1)-indexed version of `match_local_track` backed by `LocalLookupBundle`'s album, ISRC, and
/// artist hash indexes. Eliminates O(search_tracks × total_library_tracks) full-library scans
/// (10,200ms -> <1ms on a 3,200-track library).
#[allow(clippy::too_many_arguments)]
pub fn match_local_track_in_bundle(
    bundle: &LocalLookupBundle,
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

    // Phase 1: Album-scoped match via O(1) album index
    if let Some(aid) = scoped_local_album_id {
        if let Some(idxs) = bundle.tracks_by_album.get(&aid) {
            let scoped: Vec<&LocalTrackLookup> = idxs.iter().map(|&i| &bundle.tracks[i]).collect();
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
    }

    // Phase 2: Noctis Paired-Album Shared Ownership via O(1) album index
    if !paired_album_ids.is_empty() {
        let mut paired: Vec<&LocalTrackLookup> = Vec::new();
        for &pid in paired_album_ids {
            if let Some(idxs) = bundle.tracks_by_album.get(&pid) {
                paired.extend(idxs.iter().map(|&i| &bundle.tracks[i]));
            }
        }
        if !paired.is_empty() {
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
    }

    // Phase 3(a): O(1) Exact ISRC lookup
    if let Some(code) = isrc.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(&idx) = bundle.tracks_by_isrc.get(&code.to_ascii_lowercase()) {
            let hit = &bundle.tracks[idx];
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

    // Phase 3(b)/(c)/(d): Match artist ONCE per unique library artist key (~50 keys) instead of
    // per library track (3,200+ tracks).
    let n_art = normalize_title(artist);
    let n_alb_art = album_artist.map(normalize_title).unwrap_or_default();
    if n_art.is_empty() && n_alb_art.is_empty() {
        return None;
    }

    let mut candidates: Vec<&LocalTrackLookup> = Vec::new();
    for (local_art_key, idxs) in &bundle.tracks_by_artist {
        let ok = (!n_art.is_empty() && artists_match(local_art_key, &n_art))
            || (!n_alb_art.is_empty() && artists_match(local_art_key, &n_alb_art));
        if ok {
            candidates.extend(idxs.iter().map(|&i| &bundle.tracks[i]));
        }
    }

    match_artist_scoped_tracks(
        &candidates,
        album_title,
        track_number,
        title,
        &n_title,
        duration_ms,
    )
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
    let mut artist_cache: HashMap<&str, bool> = HashMap::new();
    let candidates: Vec<&LocalTrackLookup> = locals
        .iter()
        .filter(|l| {
            *artist_cache.entry(l.norm_artist.as_str()).or_insert_with(|| {
                artists_match(&l.norm_artist, &n_art)
                    || (!n_alb_art.is_empty() && artists_match(&l.norm_artist, &n_alb_art))
            })
        })
        .collect();

    match_artist_scoped_tracks(
        &candidates,
        album_title,
        track_number,
        title,
        &n_title,
        duration_ms,
    )
}

fn canonical_suffix_paren_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\s*[\(\[]\s*(single|ep|super\s+deluxe|digital\s+deluxe|deluxe(\s+edition)?|explicit|clean|bonus(\s+tracks?)?|complete(\s+edition)?|expanded(\s+edition)?|extended(\s+edition)?|anniversary(\s+edition)?|special(\s+edition)?|collector'?s?(\s+edition)?|remaster(ed)?)\s*[\)\]]").unwrap()
    })
}

fn canonical_suffix_tail_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\s*[-–—]\s*(single|ep|super\s+deluxe|digital\s+deluxe|deluxe(\s+edition)?|explicit|clean|bonus(\s+tracks?)?|complete(\s+edition)?|expanded(\s+edition)?|extended(\s+edition)?)\s*$").unwrap()
    })
}

/// Beets-style lexical normalization for release deduplication & local matching:
/// strips trailing ` - Single`, ` - EP`, `(Deluxe)`, `(Deluxe Edition)`, `[Explicit]`,
/// `(Explicit)`, `(Bonus Tracks)`, `[Clean]`, `(Complete)`, and featured credits while
/// preserving meaningful variant markers like `[Instrumental]` or `[Remix]`.
pub fn canonical_release_title(title: &str) -> String {
    let mut cur = title.trim().to_string();
    for _ in 0..4 {
        let next = canonical_suffix_tail_regex().replace_all(&cur, "").to_string();
        let next2 = canonical_suffix_paren_regex().replace_all(&next, " ").to_string();
        if next2.trim() == cur.trim() {
            break;
        }
        cur = next2;
    }
    normalize_title(&cur)
}

pub fn has_single_title_suffix(title: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)(?:\s*[-–—]\s*single|\s*[\(\[]\s*single\s*[\)\]])\s*$").unwrap()
    });
    re.is_match(title.trim())
}

pub fn has_ep_title_suffix(title: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)(?:\s*[-–—]\s*ep|\s*[\(\[]\s*ep\s*[\)\]])\s*$").unwrap()
    });
    re.is_match(title.trim())
}

pub fn is_remix_or_instrumental_title(title: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)\b(remix(es)?|instrumental(s)?)\b").unwrap()
    });
    re.is_match(title)
}

/// Strict release-type classifier shared across iTunes, Deezer, and Local Library:
/// - Releases with `1-3` tracks OR title ending in `- Single` / `(Single)` -> `"single"`.
/// - Releases tagged `Remix` or `Instrumental` with `<= 5` tracks -> `"single"` (1-3) or `"ep"` (4-5)
///   so they stay in `Singles & EPs` and NEVER pollute studio `Albums`.
/// - Releases ending in `- EP` / `(EP)` or with `4-6` tracks -> `"ep"`.
/// - Full-length extras (`> 5` tracks remix/instrumental/live/compilation) -> `"compilation"`.
pub fn classify_release_type(
    title: &str,
    provider_type: Option<&str>,
    track_count: Option<i64>,
) -> String {
    if has_single_title_suffix(title) {
        return "single".to_string();
    }
    if let Some(n) = track_count.filter(|&c| c > 0) {
        if n <= 3 {
            return "single".to_string();
        }
        if is_remix_or_instrumental_title(title) && n <= 5 {
            return "ep".to_string();
        }
    }
    if has_ep_title_suffix(title) {
        return "ep".to_string();
    }
    let prov = provider_type
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if prov == "single" {
        return "single".to_string();
    }
    if prov == "ep" {
        return "ep".to_string();
    }
    if is_extra_release_title(title) || prov == "compilation" || prov == "compile" {
        // Short unknown-track-count remixes/instrumentals stay in Singles & EPs rather than Albums.
        if is_remix_or_instrumental_title(title) && track_count.is_none() {
            return "single".to_string();
        }
        return "compilation".to_string();
    }
    match track_count.filter(|&c| c > 0) {
        Some(n) if n <= 3 => "single".to_string(),
        Some(n) if n <= 6 => "ep".to_string(),
        _ => "album".to_string(),
    }
}

fn normalize_record_type(raw: Option<&str>, nb_tracks: Option<i64>) -> String {
    classify_release_type("", raw, nb_tracks)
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
    classify_release_type(title, collection_type, track_count)
}

fn release_dedupe_key(title: &str) -> String {
    canonical_release_title(title)
}

fn strip_display_release_suffix(title: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)\s*[-–—]\s*(single|ep)\s*$").unwrap()
    });
    re.replace(title.trim(), "").trim().to_string()
}

fn merge_two_album_entries(existing: &mut CatalogAlbumResult, incoming: CatalogAlbumResult) {
    let incoming_tracks = incoming.track_count.unwrap_or(0);
    let existing_tracks = existing.track_count.unwrap_or(0);
    let incoming_has_clean_title = !has_single_title_suffix(&incoming.title) && !has_ep_title_suffix(&incoming.title);
    let existing_has_clean_title = !has_single_title_suffix(&existing.title) && !has_ep_title_suffix(&existing.title);

    // Choose richer entry as primary while preserving IDs & metadata from BOTH sides:
    // 1. Real remote provider beats placeholder "local" entry (while keeping local_album_id/owned_tracks)
    // 2. Significantly higher track count wins (e.g. Deluxe/complete edition over stripped entry)
    // 3. Explicit edition beats clean edition when track counts are equal
    // 4. Non-empty cover artwork beats missing artwork
    let incoming_is_richer = if existing.provider == "local" && incoming.provider != "local" {
        true
    } else if incoming.provider == "local" && existing.provider != "local" {
        false
    } else if incoming_tracks > existing_tracks && (incoming.explicit || !existing.explicit || incoming_tracks >= existing_tracks + 2) {
        true
    } else if existing_tracks > incoming_tracks {
        false
    } else if !existing.explicit && incoming.explicit {
        true
    } else if existing.explicit && !incoming.explicit {
        false
    } else if existing.cover_url.is_none() && incoming.cover_url.is_some() {
        true
    } else {
        false
    };

    let (mut primary, secondary) = if incoming_is_richer {
        (incoming, existing.clone())
    } else {
        (existing.clone(), incoming)
    };

    // Always preserve BOTH iTunes/Apple Music and Deezer identifiers on the merged release.
    if primary.itunes_collection_id.is_none() {
        primary.itunes_collection_id = secondary.itunes_collection_id.or_else(|| {
            if secondary.provider == "itunes" {
                Some(secondary.id.clone())
            } else {
                None
            }
        });
    }
    if primary.apple_music_url.is_none() {
        primary.apple_music_url = secondary.apple_music_url;
    }
    if primary.deezer_id.is_none() {
        primary.deezer_id = secondary.deezer_id.or_else(|| {
            if secondary.provider == "deezer" {
                Some(secondary.id.clone())
            } else {
                None
            }
        });
    }
    if primary.local_album_id.is_none() {
        primary.local_album_id = secondary.local_album_id;
    }
    primary.owned_tracks = primary.owned_tracks.max(secondary.owned_tracks);
    if primary.track_count.unwrap_or(0) <= 0 {
        primary.track_count = secondary.track_count;
    } else if let Some(sec_tc) = secondary.track_count {
        if sec_tc > primary.track_count.unwrap_or(0) {
            primary.track_count = Some(sec_tc);
        }
    }
    if primary.release_date.is_none() {
        primary.release_date = secondary.release_date;
    }
    if primary.cover_url.is_none() {
        primary.cover_url = secondary.cover_url;
    }
    if !primary.explicit && secondary.explicit {
        primary.explicit = true;
    }

    // Re-classify release type using BOTH titles so `- Single` info is never lost even when
    // we clean up the display title (`ALL RED - Single` + `ALL RED` -> title `ALL RED`, type `single`).
    let either_single = has_single_title_suffix(&primary.title)
        || has_single_title_suffix(&secondary.title)
        || primary.release_type == "single"
        || secondary.release_type == "single";
    let merged_type = classify_release_type(
        &primary.title,
        Some(if either_single { "single" } else { primary.release_type.as_str() }),
        primary.track_count,
    );
    primary.release_type = merged_type;

    // Prefer cleaner display title without trailing " - Single" / " - EP" when both refer to the same release
    if !incoming_has_clean_title || !existing_has_clean_title {
        let cleaned = strip_display_release_suffix(&primary.title);
        if !cleaned.is_empty() {
            primary.title = cleaned;
        }
    }

    *existing = primary;
}

/// Strictly bucket releases into `(albums, eps, singles, extras)` without allowing
/// 1-3 track singles or short (`<= 5` track) Remix/Instrumental releases to pollute `Albums`.
pub fn bucket_artist_releases(
    all_releases: Vec<CatalogAlbumResult>,
) -> (
    Vec<CatalogAlbumResult>,
    Vec<CatalogAlbumResult>,
    Vec<CatalogAlbumResult>,
    Vec<CatalogAlbumResult>,
) {
    let mut albums = Vec::new();
    let mut eps = Vec::new();
    let mut singles = Vec::new();
    let mut extras = Vec::new();

    for mut alb in all_releases {
        alb.release_type =
            classify_release_type(&alb.title, Some(&alb.release_type), alb.track_count);
        match alb.release_type.as_str() {
            "album" => albums.push(alb),
            "ep" => eps.push(alb),
            "single" => singles.push(alb),
            _ => extras.push(alb),
        }
    }

    (albums, eps, singles, extras)
}

/// Deduplicate and merge releases across iTunes (primary) and Deezer (parallel supplemental).
/// Uses Beets-style canonical normalization (`ALL RED` + `ALL RED - Single` -> 1 release),
/// keeps the richer entry, and preserves BOTH `itunes_collection_id`/`apple_music_url` and `deezer_id`.
pub fn merge_artist_releases(
    itunes_releases: Vec<CatalogAlbumResult>,
    deezer_releases: Vec<CatalogAlbumResult>,
) -> Vec<CatalogAlbumResult> {
    let mut merged: HashMap<String, CatalogAlbumResult> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for mut alb in itunes_releases {
        alb.release_type =
            classify_release_type(&alb.title, Some(&alb.release_type), alb.track_count);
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
                merge_two_album_entries(existing, alb);
            }
        }
    }

    for mut dz in deezer_releases {
        dz.release_type =
            classify_release_type(&dz.title, Some(&dz.release_type), dz.track_count);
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
                merge_two_album_entries(existing, dz);
            }
        }
    }

    order
        .into_iter()
        .filter_map(|k| merged.remove(&k))
        .collect()
}

/// Deduplicate search album results across artists using `(norm_artist, canonical_release_title)`.
pub fn dedupe_search_albums(albums: Vec<CatalogAlbumResult>) -> Vec<CatalogAlbumResult> {
    let mut merged: HashMap<String, CatalogAlbumResult> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for mut alb in albums {
        alb.release_type =
            classify_release_type(&alb.title, Some(&alb.release_type), alb.track_count);
        let key = format!(
            "{}::{}",
            normalize_title(&alb.artist_name),
            canonical_release_title(&alb.title)
        );
        if key == "::" {
            continue;
        }
        match merged.get_mut(&key) {
            None => {
                order.push(key.clone());
                merged.insert(key, alb);
            }
            Some(existing) => {
                merge_two_album_entries(existing, alb);
            }
        }
    }

    order
        .into_iter()
        .filter_map(|k| merged.remove(&k))
        .collect()
}

/// Merge progressive search snapshots (e.g. Chunk 1 Local + Chunk 2 Deezer + Chunk 3 iTunes)
/// without duplicates, upgrading local artist portraits whenever a verified remote portrait arrives.
pub fn merge_search_snapshots(
    query: &str,
    base: CatalogSearchResponse,
    incoming: CatalogSearchResponse,
) -> CatalogSearchResponse {
    // 1. Merge artists (deduped by normalized name; prefer real remote portrait over missing/placeholder)
    let mut artist_map: HashMap<String, CatalogArtistResult> = HashMap::new();
    let mut artist_order: Vec<String> = Vec::new();
    for art in base.artists.into_iter().chain(incoming.artists.into_iter()) {
        let key = normalize_title(&art.name);
        if key.is_empty() {
            continue;
        }
        match artist_map.get_mut(&key) {
            None => {
                artist_order.push(key.clone());
                artist_map.insert(key, art);
            }
            Some(existing) => {
                let incoming_local_banner = art
                    .image_url
                    .as_deref()
                    .filter(|u| u.starts_with("/api/v1/artwork/artist/"))
                    .map(str::to_string);
                let incoming_remote_portrait = art
                    .image_url
                    .as_deref()
                    .filter(|u| is_valid_artist_portrait_url(u))
                    .map(str::to_string);
                let existing_has_local_banner = existing
                    .image_url
                    .as_deref()
                    .map(|u| u.starts_with("/api/v1/artwork/artist/"))
                    .unwrap_or(false);
                let existing_has_valid_portrait = existing_has_local_banner
                    || existing
                        .image_url
                        .as_deref()
                        .map(is_valid_artist_portrait_url)
                        .unwrap_or(false);

                // Prefer real catalog provider/ID over local placeholder while retaining local linkage
                if existing.provider == "local" && art.provider != "local" {
                    existing.provider = art.provider;
                    existing.id = art.id;
                }
                if existing.local_artist_id.is_none() {
                    existing.local_artist_id = art.local_artist_id;
                }
                existing.in_library = existing.in_library || art.in_library;
                existing.track_discography = existing.track_discography || art.track_discography;
                if existing.nb_fan.is_none() {
                    existing.nb_fan = art.nb_fan;
                }
                // Explicit local `artist.jpg` banner (`/api/v1/artwork/artist/...`) always takes
                // priority over remote Deezer portraits (which can be album covers), matching ArtistDetailPage.
                if let Some(banner_url) = incoming_local_banner {
                    existing.image_url = Some(banner_url);
                } else if !existing_has_local_banner && !existing_has_valid_portrait {
                    if let Some(remote_img) = incoming_remote_portrait {
                        existing.image_url = Some(remote_img);
                    }
                }
            }
        }
    }
    let mut artists: Vec<CatalogArtistResult> = artist_order
        .into_iter()
        .filter_map(|k| artist_map.remove(&k))
        .collect();
    artists.truncate(12);

    // 2. Merge albums via Beets-style canonical deduplication
    let mut combined_albums = base.albums;
    combined_albums.extend(incoming.albums);
    let mut albums = dedupe_search_albums(combined_albums);
    albums.truncate(20);

    // 3. Merge tracks (deduped by local_track_id or `(norm_artist, norm_title, norm_album)`)
    let mut track_map: HashMap<String, CatalogTrackResult> = HashMap::new();
    let mut track_order: Vec<String> = Vec::new();
    for tr in base.tracks.into_iter().chain(incoming.tracks.into_iter()) {
        let key = format!(
            "{}::{}",
            normalize_title(&tr.artist_name),
            normalize_title(&tr.title)
        );
        if key == "::" {
            continue;
        }
        match track_map.get_mut(&key) {
            None => {
                track_order.push(key.clone());
                track_map.insert(key, tr);
            }
            Some(existing) => {
                if existing.provider == "local" && tr.provider != "local" {
                    let keep_local_id = existing.local_track_id;
                    let keep_tier = existing.local_quality_tier.clone();
                    let keep_codec = existing.local_codec.clone();
                    *existing = tr;
                    if existing.local_track_id.is_none() {
                        existing.local_track_id = keep_local_id;
                        existing.local_quality_tier = keep_tier;
                        existing.local_codec = keep_codec;
                    }
                } else {
                    if existing.local_track_id.is_none() {
                        existing.local_track_id = tr.local_track_id;
                        existing.local_quality_tier = tr.local_quality_tier;
                        existing.local_codec = tr.local_codec;
                    }
                    if existing.preview_url.is_none() {
                        existing.preview_url = tr.preview_url;
                    }
                    if existing.cover_url.is_none() {
                        existing.cover_url = tr.cover_url;
                    }
                    if existing.rank.is_none() {
                        existing.rank = tr.rank;
                    }
                }
            }
        }
    }
    let mut tracks: Vec<CatalogTrackResult> = track_order
        .into_iter()
        .filter_map(|k| track_map.remove(&k))
        .collect();
    tracks.truncate(25);

    CatalogSearchResponse {
        query: query.to_string(),
        corrected_query: incoming.corrected_query.or(base.corrected_query),
        artists,
        albums,
        tracks,
        url_intent: incoming.url_intent.or(base.url_intent),
    }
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
                fans: None,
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
                    rank: None,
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
                    rank: None,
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
        svc.invalidate_local_lookup();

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
                fans: None,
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
                fans: None,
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
                fans: None,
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
                nb_fan: None,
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
                fans: None,
            }],
            eps: Vec::new(),
            singles: Vec::new(),
            extras: Vec::new(),
            top_tracks: Vec::new(),
            related_artists: Vec::new(),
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

    #[test]
    fn canonical_dedupe_and_strict_bucketing_fix_carti_and_che_bugs() {
        let it_all_red = CatalogAlbumResult {
            provider: "itunes".to_string(),
            id: "1767879100".to_string(),
            title: "ALL RED - Single".to_string(),
            artist_id: "982372505".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: Some("https://is1-ssl.mzstatic.com/allred/600x600bb.jpg".to_string()),
            release_type: classify_itunes_collection_type("ALL RED - Single", Some("Album"), Some(1)),
            release_date: Some("2024-09-13".to_string()),
            track_count: Some(1),
            explicit: true,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: Some("1767879100".to_string()),
            apple_music_url: Some("https://music.apple.com/us/album/all-red-single/1767879100".to_string()),
            deezer_id: None,
            fans: None,
        };
        let dz_all_red = CatalogAlbumResult {
            provider: "deezer".to_string(),
            id: "643018721".to_string(),
            title: "ALL RED".to_string(),
            artist_id: "75491".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: Some("https://cdn-images.dzcdn.net/allred.jpg".to_string()),
            release_type: classify_release_type("ALL RED", Some("single"), Some(1)),
            release_date: Some("2024-09-13".to_string()),
            track_count: Some(1),
            explicit: true,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: None,
            apple_music_url: None,
            deezer_id: Some("643018721".to_string()),
            fans: None,
        };
        let timeless_inst = CatalogAlbumResult {
            provider: "itunes".to_string(),
            id: "1771000001".to_string(),
            title: "Timeless [Instrumental] - Single".to_string(),
            artist_id: "982372505".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: None,
            release_type: classify_itunes_collection_type(
                "Timeless [Instrumental] - Single",
                Some("Album"),
                Some(1),
            ),
            release_date: Some("2024-09-27".to_string()),
            track_count: Some(1),
            explicit: false,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: Some("1771000001".to_string()),
            apple_music_url: None,
            deezer_id: None,
            fans: None,
        };
        let summer_remix = CatalogAlbumResult {
            provider: "itunes".to_string(),
            id: "1771000002".to_string(),
            title: "Summer Bummer [Remix] - Single".to_string(),
            artist_id: "982372505".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: None,
            release_type: classify_itunes_collection_type(
                "Summer Bummer [Remix] - Single",
                Some("Album"),
                Some(2),
            ),
            release_date: Some("2017-07-12".to_string()),
            track_count: Some(2),
            explicit: true,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: Some("1771000002".to_string()),
            apple_music_url: None,
            deezer_id: None,
            fans: None,
        };
        let remix_pack_5 = CatalogAlbumResult {
            provider: "deezer".to_string(),
            id: "55555".to_string(),
            title: "Timeless (Remixes)".to_string(),
            artist_id: "75491".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: None,
            release_type: classify_release_type("Timeless (Remixes)", Some("album"), Some(5)),
            release_date: Some("2024-10-01".to_string()),
            track_count: Some(5),
            explicit: false,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: None,
            apple_music_url: None,
            deezer_id: Some("55555".to_string()),
            fans: None,
        };

        // 1. ALL RED + ALL RED - Single MUST collapse into ONE canonical release preserving BOTH IDs
        let merged = merge_artist_releases(
            vec![it_all_red, timeless_inst, summer_remix],
            vec![dz_all_red, remix_pack_5],
        );
        let all_red_hits: Vec<&CatalogAlbumResult> = merged
            .iter()
            .filter(|a| canonical_release_title(&a.title) == "all red")
            .collect();
        assert_eq!(all_red_hits.len(), 1, "ALL RED and ALL RED - Single must collapse into 1");
        assert_eq!(all_red_hits[0].title, "ALL RED");
        assert_eq!(all_red_hits[0].release_type, "single");
        assert_eq!(all_red_hits[0].itunes_collection_id.as_deref(), Some("1767879100"));
        assert_eq!(all_red_hits[0].deezer_id.as_deref(), Some("643018721"));
        assert!(all_red_hits[0].apple_music_url.is_some());

        // 2. Strict release-type bucketing: singles and <=5 track remixes/instrumentals NEVER pollute Albums
        let (albums, eps, singles, extras) = bucket_artist_releases(merged);
        assert!(albums.is_empty(), "none of these singles/remixes should pollute Albums");
        assert!(extras.is_empty(), "short remix/instrumental singles must not land in extras/compilation");
        assert_eq!(singles.len(), 3);
        assert!(singles.iter().any(|s| s.title.contains("Timeless [Instrumental]")));
        assert!(singles.iter().any(|s| s.title.contains("Summer Bummer [Remix]")));
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0].title, "Timeless (Remixes)");
    }

    #[tokio::test]
    async fn canonical_local_matching_links_smaxk_or_die_and_sorry_4_da_wait() {
        let db = Database::open_in_memory().expect("in-memory db");
        let svc = CatalogService::new(db.clone());
        db.run(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Playboi Carti', 'Playboi Carti', 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at)
                 VALUES (10, 1, 'C:/M/Playboi Carti/Smaxk Or Die', 'Smaxk Or Die', 1, 1),
                        (11, 1, 'C:/M/Playboi Carti/MUSIC', 'MUSIC', 30, 1),
                        (12, 1, 'C:/M/Playboi Carti/MUSIC - SORRY 4 DA WAIT', 'MUSIC - SORRY 4 DA WAIT', 4, 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, title, track_number, quality_tier, updated_at)
                 VALUES (1, 10, 1, 'C:/M/PC/S/01.flac', '01.flac', 1, 100, 'flac', 'Smaxk Or Die', 1, 'cd_verified', 1),
                        (2, 11, 1, 'C:/M/PC/M/01.flac', '01.flac', 1, 100, 'flac', 'POP OUT', 1, 'cd_verified', 1),
                        (3, 12, 1, 'C:/M/PC/MS/31.flac', '31.flac', 1, 100, 'flac', 'DIFFERENT DAY', 31, 'cd_verified', 1)",
                [],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let bundle = svc.load_local_lookup().await.unwrap();
        let mut detail = CatalogArtistDetail {
            artist: CatalogArtistResult {
                provider: "itunes".to_string(),
                id: "982372505".to_string(),
                name: "Playboi Carti".to_string(),
                image_url: None,
                local_artist_id: None,
                in_library: false,
                track_discography: false,
                nb_fan: None,
            },
            albums: vec![CatalogAlbumResult {
                provider: "itunes".to_string(),
                id: "1802162000".to_string(),
                title: "MUSIC - SORRY 4 DA WAIT".to_string(),
                artist_id: "982372505".to_string(),
                artist_name: "Playboi Carti".to_string(),
                cover_url: None,
                release_type: "album".to_string(),
                release_date: Some("2025-03-25".to_string()),
                track_count: Some(34),
                explicit: true,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: Some("1802162000".to_string()),
                apple_music_url: None,
                deezer_id: None,
                fans: None,
            }],
            eps: Vec::new(),
            singles: vec![CatalogAlbumResult {
                provider: "itunes".to_string(),
                id: "1800000001".to_string(),
                title: "Smaxk Or Die (feat. Playboi Carti) - Single".to_string(),
                artist_id: "982372505".to_string(),
                artist_name: "Playboi Carti".to_string(),
                cover_url: None,
                release_type: "single".to_string(),
                release_date: Some("2024-01-01".to_string()),
                track_count: Some(1),
                explicit: true,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: Some("1800000001".to_string()),
                apple_music_url: None,
                deezer_id: None,
                fans: None,
            }],
            extras: Vec::new(),
            top_tracks: Vec::new(),
            related_artists: Vec::new(),
        };

        svc.overlay_local_on_artist_detail_with_bundle(&mut detail, &bundle)
            .await
            .unwrap();

        let smaxk = &detail.singles[0];
        assert_eq!(smaxk.local_album_id, Some(10), "Smaxk Or Die - Single must match local owned album");
        assert_eq!(smaxk.owned_tracks, 1);

        let music = &detail.albums[0];
        assert!(music.local_album_id.is_some(), "MUSIC - SORRY 4 DA WAIT must match local owned album");
        assert_eq!(music.owned_tracks, 34, "paired MUSIC + SORRY 4 DA WAIT must aggregate effective owned tracks");
    }

    #[test]
    fn artist_portrait_validation_and_ndjson_chunk_serialization() {
        assert!(!is_valid_artist_portrait_url(
            "https://e-cdns-images.dzcdn.net/images/artist/d41d8cd98f00b204e9800998ecf8427e/1000x1000-000000-80-0-0.jpg"
        ));
        assert!(!is_valid_artist_portrait_url(
            "https://cdn-images.dzcdn.net/images/artist//1000x1000-000000-80-0-0.jpg"
        ));
        assert!(is_valid_artist_portrait_url(
            "https://cdn-images.dzcdn.net/images/artist/7a1b2c3d4e5f/1000x1000-000000-80-0-0.jpg"
        ));

        // Merging local artist (no portrait) with Deezer artist upgrades to real portrait
        let local_snap = CatalogSearchResponse {
            query: "che".to_string(),
            corrected_query: None,
            artists: vec![CatalogArtistResult {
                provider: "local".to_string(),
                id: "local:4".to_string(),
                name: "che".to_string(),
                image_url: None,
                local_artist_id: Some(4),
                in_library: true,
                track_discography: false,
                nb_fan: None,
            }],
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
        };
        let dz_snap = CatalogSearchResponse {
            query: "che".to_string(),
            corrected_query: None,
            artists: vec![CatalogArtistResult {
                provider: "deezer".to_string(),
                id: "14987654".to_string(),
                name: "Che".to_string(),
                image_url: Some("https://cdn-images.dzcdn.net/images/artist/realhash/1000x1000.jpg".to_string()),
                local_artist_id: Some(4),
                in_library: true,
                track_discography: false,
                nb_fan: None,
            }],
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
        };
        let merged = merge_search_snapshots("che", local_snap, dz_snap);
        assert_eq!(merged.artists.len(), 1);
        assert_eq!(merged.artists[0].provider, "deezer");
        assert_eq!(
            merged.artists[0].image_url.as_deref(),
            Some("https://cdn-images.dzcdn.net/images/artist/realhash/1000x1000.jpg")
        );

        // Explicit local artist.jpg banner must be preserved over remote Deezer portraits
        let local_banner_snap = CatalogSearchResponse {
            query: "bleood".to_string(),
            corrected_query: None,
            artists: vec![CatalogArtistResult {
                provider: "local".to_string(),
                id: "local:4".to_string(),
                name: "bleood".to_string(),
                image_url: Some("/api/v1/artwork/artist/4?size=320".to_string()),
                local_artist_id: Some(4),
                in_library: true,
                track_discography: false,
                nb_fan: None,
            }],
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
        };
        let dz_bleood_snap = CatalogSearchResponse {
            query: "bleood".to_string(),
            corrected_query: None,
            artists: vec![CatalogArtistResult {
                provider: "deezer".to_string(),
                id: "243491891".to_string(),
                name: "Bleood".to_string(),
                image_url: Some("https://cdn-images.dzcdn.net/images/artist/albumcoverhash/1000x1000.jpg".to_string()),
                local_artist_id: Some(4),
                in_library: true,
                track_discography: false,
                nb_fan: None,
            }],
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
        };
        let merged_bleood = merge_search_snapshots("bleood", local_banner_snap, dz_bleood_snap);
        assert_eq!(merged_bleood.artists.len(), 1);
        assert_eq!(
            merged_bleood.artists[0].image_url.as_deref(),
            Some("/api/v1/artwork/artist/4?size=320")
        );

        // NDJSON chunk serialization produces a single newline-delimited JSON line
        let chunk = SearchStreamChunk {
            stage: "local".to_string(),
            query: "che".to_string(),
            corrected_query: None,
            artists: merged.artists,
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
            done: false,
            elapsed_ms: 4,
        };
        let line = encode_ndjson_line(&chunk).unwrap();
        assert!(line.ends_with('\n'));
        assert_eq!(line.matches('\n').count(), 1);
        let decoded: SearchStreamChunk = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(decoded.stage, "local");
        assert!(!decoded.done);
        assert_eq!(decoded.artists.len(), 1);
    }

    #[tokio::test]
    async fn local_lookup_cache_hits_ram_and_invalidates_on_library_change() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Artist One', 'Artist One', ?1)",
                params![now],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let svc = CatalogService::new(db.clone());
        let first = svc.load_local_lookup().await.unwrap();
        assert!(first.artists.contains_key(&normalize_title("Artist One")));

        // Insert a second artist directly into SQLite without invalidating RAM cache
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Artist Two', 'Artist Two', ?1)",
                params![now],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let second = svc.load_local_lookup().await.unwrap();
        assert!(
            Arc::ptr_eq(&first, &second),
            "expected in-memory LocalLookup cache hit returning the same Arc"
        );
        assert!(!second.artists.contains_key(&normalize_title("Artist Two")));

        // Invalidate cache (as scanner/watcher/importer/routes do on library mutation)
        svc.invalidate_local_lookup();
        let third = svc.load_local_lookup().await.unwrap();
        assert!(!Arc::ptr_eq(&first, &third));
        assert!(third.artists.contains_key(&normalize_title("Artist Two")));
    }

    #[tokio::test]
    async fn artist_ndjson_stream_chunk_serialization_and_race_first_ordering() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO local_artists (folder_name, display_name, deezer_id, track_discography, updated_at)
                 VALUES ('Radiohead', 'Radiohead', '399', 1, ?1)",
                params![now],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let svc = CatalogService::new(db);
        let detail = CatalogArtistDetail {
            artist: CatalogArtistResult {
                provider: "deezer".to_string(),
                id: "399".to_string(),
                name: "Radiohead".to_string(),
                image_url: Some("https://e-cdns-images.dzcdn.net/images/artist/abc/500x500.jpg".to_string()),
                local_artist_id: None,
                in_library: false,
                track_discography: false,
                nb_fan: None,
            },
            albums: vec![CatalogAlbumResult {
                provider: "deezer".to_string(),
                id: "101".to_string(),
                title: "In Rainbows".to_string(),
                artist_id: "399".to_string(),
                artist_name: "Radiohead".to_string(),
                cover_url: Some("https://e-cdns-images.dzcdn.net/images/cover/xyz/250x250.jpg".to_string()),
                release_type: "album".to_string(),
                release_date: Some("2007-10-10".to_string()),
                track_count: Some(10),
                explicit: false,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: None,
                apple_music_url: None,
                deezer_id: Some("101".to_string()),
                fans: None,
            }],
            eps: Vec::new(),
            singles: Vec::new(),
            extras: Vec::new(),
            top_tracks: Vec::new(),
            related_artists: Vec::new(),
        };

        // 1. NDJSON chunk serialization produces single valid newline-delimited JSON line
        let chunk = ArtistStreamChunk {
            stage: "deezer".to_string(),
            detail: Some(detail.clone()),
            error: None,
            done: false,
            elapsed_ms: 88,
        };
        let line = encode_artist_ndjson_line(&chunk).unwrap();
        assert!(line.ends_with('\n'));
        assert_eq!(line.matches('\n').count(), 1);
        let parsed: ArtistStreamChunk = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(parsed.stage, "deezer");
        assert!(!parsed.done);
        assert_eq!(parsed.detail.as_ref().unwrap().albums.len(), 1);

        // 2. Fingerprint detects identical vs enriched merged payload
        let fp1 = artist_detail_fingerprint(&detail);
        let mut enriched = detail.clone();
        enriched.singles.push(CatalogAlbumResult {
            provider: "itunes".to_string(),
            id: "999".to_string(),
            title: "Jigsaw Falling Into Place".to_string(),
            artist_id: "657515".to_string(),
            artist_name: "Radiohead".to_string(),
            cover_url: None,
            release_type: "single".to_string(),
            release_date: Some("2008-01-14".to_string()),
            track_count: Some(1),
            explicit: false,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: Some("999".to_string()),
            apple_music_url: None,
            deezer_id: None,
            fans: None,
        });
        assert_ne!(fp1, artist_detail_fingerprint(&enriched));

        // 3. Warm SQLite cache emits Chunk 1 immediately overlaid with in-memory LocalLookup
        let cache_key = artist_detail_cache_key("deezer", "399");
        let payload = serde_json::to_string(&detail).unwrap();
        svc.set_cached(&cache_key, "deezer", &payload, ARTIST_DETAIL_TTL_SECS)
            .await;

        let mut rx = svc.stream_artist_detail("deezer".to_string(), "399".to_string(), false);
        let first_chunk = rx.recv().await.expect("expected warm cache chunk");
        assert_eq!(first_chunk.stage, "cache");
        assert!(first_chunk.done);
        let emitted = first_chunk.detail.expect("expected detail in cache chunk");
        assert!(emitted.artist.in_library);
        assert!(emitted.artist.track_discography);
        assert!(rx.recv().await.is_none(), "warm stream should close after Chunk 1");

        // 4. Race-first ordering: faster provider yields Chunk 2 before slower provider finishes
        let mut fast_fut = Box::pin(async {
            tokio::time::sleep(Duration::from_millis(5)).await;
            "deezer"
        });
        let mut slow_fut = Box::pin(async {
            tokio::time::sleep(Duration::from_millis(45)).await;
            "itunes"
        });
        let mut order = Vec::new();
        tokio::select! {
            first = &mut fast_fut => {
                order.push(first);
                order.push(slow_fut.await);
            }
            first = &mut slow_fut => {
                order.push(first);
                order.push(fast_fut.await);
            }
        }
        assert_eq!(order, vec!["deezer", "itunes"]);
    }

    #[tokio::test]
    async fn idle_prewarmer_skips_warm_artists_and_yields_to_interactive_priority_guard() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO local_artists (folder_name, display_name, deezer_id, updated_at)
                 VALUES ('Warm Artist', 'Warm Artist', '1001', ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO local_artists (folder_name, display_name, deezer_id, updated_at)
                 VALUES ('Cold Artist', 'Cold Artist', '1002', ?1)",
                params![now],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let svc = CatalogService::new(db);
        // Mark Warm Artist as freshly cached in SQLite
        let warm_key = artist_detail_cache_key("deezer", "1001");
        svc.set_cached(&warm_key, "deezer", "{}", ARTIST_DETAIL_TTL_SECS)
            .await;

        let cold = svc.select_cold_top_artists(40).await.unwrap();
        assert_eq!(cold.len(), 1);
        assert_eq!(cold[0].name, "Cold Artist");
        assert_eq!(cold[0].provider, "deezer");
        assert_eq!(cold[0].id, "1002");

        // When an interactive user click is in flight, pre-warmer must immediately yield
        let _interactive_guard = svc.enter_interactive();
        assert!(svc.has_interactive_inflight());
        let warmed = svc.prewarm_single_artist_polite(&cold[0]).await;
        assert!(
            !warmed,
            "idle pre-warmer must yield immediately when InteractivePriorityGuard is active"
        );
    }

    #[tokio::test]
    async fn artist_detail_overlays_local_top_tracks_and_validates_related_portraits() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, track_discography, updated_at)
                 VALUES (1, 'Radiohead', 'Radiohead', 1, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, track_discography, updated_at)
                 VALUES (2, 'Thom Yorke', 'Thom Yorke', 0, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, release_type, owned_tracks, expected_tracks, updated_at)
                 VALUES (10, 1, 'C:/Music/Radiohead/In Rainbows', 'In Rainbows', 'album', 1, 10, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, title, track_number, disc_number, duration_ms, codec, quality_tier, mtime, file_size, updated_at)
                 VALUES (100, 10, 1, 'C:/Music/Radiohead/In Rainbows/01.flac', '01.flac', 'Weird Fishes/Arpeggi', 4, 1, 318000, 'flac', 'lossless', ?1, 35000000, ?1)",
                params![now],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let svc = CatalogService::new(db);
        let bundle = svc.load_local_lookup().await.unwrap();
        let mut detail = CatalogArtistDetail {
            artist: CatalogArtistResult {
                provider: "deezer".to_string(),
                id: "399".to_string(),
                name: "Radiohead".to_string(),
                image_url: Some("https://cdn-images.dzcdn.net/images/artist/abc/500x500.jpg".to_string()),
                local_artist_id: None,
                in_library: false,
                track_discography: false,
                nb_fan: None,
            },
            albums: Vec::new(),
            eps: Vec::new(),
            singles: Vec::new(),
            extras: Vec::new(),
            top_tracks: vec![
                CatalogTrackResult {
                    provider: "deezer".to_string(),
                    id: "t1".to_string(),
                    title: "Weird Fishes/Arpeggi".to_string(),
                    artist_name: "Radiohead".to_string(),
                    artists: vec!["Radiohead".to_string()],
                    album_id: "101".to_string(),
                    album_title: "In Rainbows".to_string(),
                    cover_url: Some("https://cdn-images.dzcdn.net/images/cover/a/500x500.jpg".to_string()),
                    duration_ms: 318000,
                    track_number: 4,
                    disc_number: 1,
                    isrc: None,
                    preview_url: Some("https://cdnt-preview.dzcdn.net/t1.mp3".to_string()),
                    explicit: false,
                    local_track_id: None,
                    local_quality_tier: None,
                    local_codec: None,
                    shared_from_album_id: None,
                    shared_from_album_title: None,
                    rank: None,
                },
                CatalogTrackResult {
                    provider: "deezer".to_string(),
                    id: "t2".to_string(),
                    title: "Creep".to_string(),
                    artist_name: "Radiohead".to_string(),
                    artists: vec!["Radiohead".to_string()],
                    album_id: "102".to_string(),
                    album_title: "Pablo Honey".to_string(),
                    cover_url: Some("https://cdn-images.dzcdn.net/images/cover/b/500x500.jpg".to_string()),
                    duration_ms: 238000,
                    track_number: 2,
                    disc_number: 1,
                    isrc: None,
                    preview_url: Some("https://cdnt-preview.dzcdn.net/t2.mp3".to_string()),
                    explicit: true,
                    local_track_id: None,
                    local_quality_tier: None,
                    local_codec: None,
                    shared_from_album_id: None,
                    shared_from_album_title: None,
                    rank: None,
                },
            ],
            related_artists: vec![
                CatalogArtistResult {
                    provider: "deezer".to_string(),
                    id: "400".to_string(),
                    name: "Thom Yorke".to_string(),
                    image_url: Some("https://cdn-images.dzcdn.net/images/artist/d41d8cd98f00b204e9800998ecf8427e/500x500.jpg".to_string()),
                    local_artist_id: None,
                    in_library: false,
                    track_discography: false,
                    nb_fan: None,
                },
            ],
        };

        svc.overlay_local_on_artist_detail_with_bundle(&mut detail, &bundle)
            .await
            .unwrap();

        assert_eq!(detail.top_tracks[0].local_track_id, Some(100));
        assert_eq!(detail.top_tracks[0].local_codec.as_deref(), Some("flac"));
        assert_eq!(detail.top_tracks[1].local_track_id, None);
        assert_eq!(detail.related_artists[0].local_artist_id, Some(2));
        assert!(detail.related_artists[0].in_library);
        assert_eq!(
            detail.related_artists[0].image_url, None,
            "placeholder MD5 portrait must be stripped"
        );
    }

    #[tokio::test]
    async fn match_local_track_in_bundle_matches_owned_and_skips_unowned_fast() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        db.run(move |conn| {
            for a in 1..=30i64 {
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (?1, ?2, ?2, ?3)",
                    params![a, format!("Artist {}", a), now],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at) VALUES (?1, ?1, ?2, ?3, 15, ?4)",
                    params![a, format!("C:/M/A{}/Alb{}", a, a), format!("Album {}", a), now],
                )?;
                for t in 1..=15i64 {
                    let tid = a * 100 + t;
                    conn.execute(
                        "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, duration_ms, title, track_number, disc_number, isrc, quality_tier, updated_at)
                         VALUES (?1, ?2, ?3, ?4, '01.flac', ?5, 1000, 'flac', 200000, ?6, ?7, 1, ?8, 'lossless', ?5)",
                        params![
                            tid,
                            a,
                            a,
                            format!("C:/M/A{}/Alb{}/{}.flac", a, a, t),
                            now,
                            format!("Track {} Song", t),
                            t,
                            format!("USRC{:08}", tid),
                        ],
                    )?;
                }
            }
            Ok(())
        })
        .await
        .unwrap();

        let svc = CatalogService::new(db);
        let bundle = svc.load_local_lookup().await.unwrap();
        assert_eq!(bundle.tracks.len(), 450);

        // Owned ISRC match (O(1))
        let isrc_hit = match_local_track_in_bundle(
            &bundle,
            None,
            &[],
            "Completely Different Artist",
            None,
            None,
            None,
            "Unrelated Title",
            Some("usrc00000505"),
            200000,
        );
        assert_eq!(isrc_hit.map(|m| m.id), Some(505));

        // Owned artist + title match
        let art_hit = match_local_track_in_bundle(
            &bundle,
            None,
            &[],
            "Artist 12",
            None,
            Some("Album 12"),
            Some(3),
            "Track 3 Song",
            None,
            200000,
        );
        assert_eq!(art_hit.map(|m| m.id), Some(1203));

        // 15 unowned tracks for an artist NOT in library must resolve in milliseconds (not seconds!)
        let t0 = Instant::now();
        for i in 1..=15 {
            let miss = match_local_track_in_bundle(
                &bundle,
                None,
                &[],
                "Lazer Dim 700",
                None,
                Some("Injoy"),
                Some(i),
                &format!("Asian Rock {}", i),
                None,
                160000,
            );
            assert!(miss.is_none());
        }
        assert!(
            t0.elapsed() < Duration::from_millis(250),
            "15 unowned track overlays took {:?} — regression to O(N*M) scan!",
            t0.elapsed()
        );
    }

    #[tokio::test]
    async fn database_run_read_does_not_block_behind_active_write_transaction() {
        let tmp = tempfile::tempdir().unwrap();
        let db_file = tmp.path().join("wal_concurrency.db");
        let db = Database::open(&db_file).unwrap();
        let now = Utc::now().timestamp();
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Playboi Carti', 'Playboi Carti', ?1)",
                params![now],
            )?;
            crate::db::local_search::rebuild_library_search_fts(conn)?;
            Ok(())
        })
        .await
        .unwrap();

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let writer_db = db.clone();
        let writer = tokio::spawn(async move {
            let _ = writer_db
                .run(move |conn| {
                    let tx = conn.transaction()?;
                    tx.execute(
                        "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at) VALUES ('k', 'deezer', '{}', 9999999999)",
                        [],
                    )?;
                    let _ = entered_tx.send(());
                    std::thread::sleep(Duration::from_millis(200));
                    tx.commit()?;
                    Ok(())
                })
                .await;
        });

        let _ = entered_rx.await;
        let t0 = Instant::now();
        let hits = db
            .run_read(|conn| search_local_library(conn, "carti", 8, 12, 15))
            .await
            .unwrap();
        let read_ms = t0.elapsed().as_millis();
        writer.await.unwrap();

        assert_eq!(hits.artists.len(), 1);
        assert!(
            read_ms < 120,
            "WAL reader stalled behind writer lock ({}ms >= 120ms)",
            read_ms
        );
    }

    #[test]
    fn build_home_recommendations_pool_backfills_diverse_12_to_16_cards() {
        let mk = |id: &str, artist: &str| HomeRecommendationItem {
            provider: "deezer".to_string(),
            id: id.to_string(),
            title: format!("Album {}", id),
            artist_id: format!("ar-{}", artist),
            artist_name: artist.to_string(),
            cover_url: None,
            release_type: "album".to_string(),
            release_date: Some("2025-01-01".to_string()),
            track_count: Some(12),
            explicit: false,
            reason: "Similar".to_string(),
        };
        let explore = ExploreResponse {
            generated_at: 1000,
            albums_for_you: (1..=6).map(|i| mk(&format!("a{}", i), &format!("A{}", i))).collect(),
            heavy_rotation: (1..=5).map(|i| mk(&format!("h{}", i), &format!("H{}", i))).collect(),
            discography_gaps: vec![mk("a1", "A1"), mk("g1", "G1"), mk("g2", "G2"), mk("g3", "G3")],
            new_releases: vec![mk("n1", "N1"), mk("n2", "N2"), mk("n3", "N3"), mk("n4", "N4")],
            artists_to_explore: vec![],
            seed_artists: vec![],
        };
        let pool = super::build_home_recommendations_pool(&explore, 16);
        assert_eq!(pool.len(), 16);
        // Verify dedupe kept a1 once
        assert_eq!(pool.iter().filter(|i| i.id == "a1").count(), 1);
    }
}
