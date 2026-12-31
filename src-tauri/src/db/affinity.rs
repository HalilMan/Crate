use crate::catalog::{CatalogSearchResponse, CatalogTrackResult};
use crate::db::local_search::score_local_match;
use crate::db::telemetry::{is_preview_source, normalize_affinity_key};
use crate::db::Database;
use anyhow::Result;
use chrono::Utc;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

pub const MIN_AFFINITY_LISTEN_MS: i64 = 30_000;
pub const MAX_AFFINITY_SKIP_RATIO: f64 = 0.7;
pub const SEARCH_AFFINITY_TOP_LIMIT: usize = 200;
pub const MAX_BACKEND_AFFINITY_BOOST: f64 = 0.35;
const MIN_LEXICAL_MATCH_FOR_AFFINITY: f64 = 0.45;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TopAffinityArtist {
    pub artist_key: String,
    pub artist_name: String,
    pub score: f64,
    pub last_played_at: Option<i64>,
    pub local_artist_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListeningAffinityMap {
    /// Active primary weighting source: `"noctis" | "crate" | "library"`
    pub active_source: String,
    /// Normalized artist key (`normalize_affinity_key`) -> affinity score in `[0.0, 1.0]`
    pub artist_scores: HashMap<String, f64>,
    /// Normalized album key (`artist_key::album_key`) -> affinity score in `[0.0, 1.0]`
    pub album_scores: HashMap<String, f64>,
    /// Top artists ordered by descending affinity (up to 200) for `Quick Dig` and search
    pub top_artists: Vec<TopAffinityArtist>,
    /// Unix timestamp when this snapshot was built
    pub computed_at: i64,
}

impl Default for ListeningAffinityMap {
    fn default() -> Self {
        Self {
            active_source: "library".to_string(),
            artist_scores: HashMap::new(),
            album_scores: HashMap::new(),
            top_artists: Vec::new(),
            computed_at: 0,
        }
    }
}

impl ListeningAffinityMap {
    pub fn score_for_artist(&self, artist_name: &str) -> f64 {
        let key = normalize_affinity_key(artist_name);
        if key.is_empty() {
            return 0.0;
        }
        self.artist_scores.get(&key).copied().unwrap_or(0.0)
    }

    pub fn score_for_album(&self, artist_name: &str, album_title: &str) -> f64 {
        let a_key = normalize_affinity_key(artist_name);
        let al_key = normalize_affinity_key(album_title);
        if a_key.is_empty() || al_key.is_empty() {
            return 0.0;
        }
        let key = format!("{}::{}", a_key, al_key);
        self.album_scores.get(&key).copied().unwrap_or(0.0)
    }

    pub fn to_api_response(&self) -> SearchAffinityResponse {
        let mut artist_scores = HashMap::with_capacity(self.top_artists.len().min(SEARCH_AFFINITY_TOP_LIMIT));
        for top in self.top_artists.iter().take(SEARCH_AFFINITY_TOP_LIMIT) {
            artist_scores.insert(top.artist_key.clone(), top.score);
        }

        let mut album_pairs: Vec<(&String, &f64)> = self.album_scores.iter().collect();
        album_pairs.sort_by(|a, b| {
            b.1.partial_cmp(a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(b.0))
        });
        let mut album_scores = HashMap::with_capacity(album_pairs.len().min(SEARCH_AFFINITY_TOP_LIMIT));
        for (k, v) in album_pairs.into_iter().take(SEARCH_AFFINITY_TOP_LIMIT) {
            album_scores.insert(k.clone(), *v);
        }

        SearchAffinityResponse {
            active_source: self.active_source.clone(),
            artist_scores,
            album_scores,
            top_artists: self
                .top_artists
                .iter()
                .take(SEARCH_AFFINITY_TOP_LIMIT)
                .cloned()
                .collect(),
            computed_at: self.computed_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchAffinityResponse {
    pub active_source: String,
    pub artist_scores: HashMap<String, f64>,
    pub album_scores: HashMap<String, f64>,
    pub top_artists: Vec<TopAffinityArtist>,
    pub computed_at: i64,
}

/// Thread-safe RAM-cached listening affinity index backed by `Arc<RwLock<Arc<ListeningAffinityMap>>>`.
/// Warm reads take nanoseconds (single `RwLock::read` + `Arc::clone`), and writes only occur
/// after explicit invalidation (Noctis sync, play event insert, or library scan/watcher update).
#[derive(Clone)]
pub struct ListeningAffinityIndex {
    cache: Arc<RwLock<Arc<ListeningAffinityMap>>>,
    generation: Arc<AtomicU64>,
    loaded_gen: Arc<AtomicU64>,
    reload_lock: Arc<tokio::sync::Mutex<()>>,
}

impl Default for ListeningAffinityIndex {
    fn default() -> Self {
        Self::new()
    }
}

impl ListeningAffinityIndex {
    pub fn new() -> Self {
        Self {
            cache: Arc::new(RwLock::new(Arc::new(ListeningAffinityMap::default()))),
            generation: Arc::new(AtomicU64::new(1)),
            loaded_gen: Arc::new(AtomicU64::new(0)),
            reload_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }

    pub fn invalidate(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
    }

    #[cfg(test)]
    pub fn current_generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub fn is_dirty(&self) -> bool {
        self.loaded_gen.load(Ordering::Acquire) != self.generation.load(Ordering::Acquire)
    }

    pub fn snapshot(&self) -> Arc<ListeningAffinityMap> {
        self.cache
            .read()
            .map(|g| Arc::clone(&*g))
            .unwrap_or_else(|_| Arc::new(ListeningAffinityMap::default()))
    }

    /// Commits a computed affinity map ONLY if `generation` has not advanced since `sampled_gen`,
    /// preventing stale in-flight reloads from clobbering a newer invalidation.
    pub(crate) fn commit_if_current(&self, sampled_gen: u64, map: ListeningAffinityMap) -> (Arc<ListeningAffinityMap>, bool) {
        let arc = Arc::new(map);
        if self.generation.load(Ordering::Acquire) == sampled_gen {
            if let Ok(mut guard) = self.cache.write() {
                *guard = Arc::clone(&arc);
            }
            self.loaded_gen.store(sampled_gen, Ordering::Release);
            (arc, true)
        } else {
            // A newer invalidation occurred while we were reloading — do not mark clean or clobber.
            (arc, false)
        }
    }

    /// Returns the warm RAM snapshot if clean; otherwise coalesces concurrent reloads via
    /// `reload_lock`, recomputes on the dedicated WAL reader connection, and commits only if
    /// no newer invalidation arrived mid-flight.
    pub async fn get_or_load(&self, db: &Database) -> Arc<ListeningAffinityMap> {
        if self.loaded_gen.load(Ordering::Acquire) == self.generation.load(Ordering::Acquire) {
            return self.snapshot();
        }
        let _guard = self.reload_lock.lock().await;
        let sampled_gen = self.generation.load(Ordering::Acquire);
        if self.loaded_gen.load(Ordering::Acquire) == sampled_gen {
            return self.snapshot();
        }
        let now_ts = Utc::now().timestamp();
        match db
            .run_read(move |conn| compute_listening_affinity_map(conn, now_ts))
            .await
        {
            Ok(map) => {
                let (arc, committed) = self.commit_if_current(sampled_gen, map);
                if committed {
                    arc
                } else {
                    self.snapshot()
                }
            }
            Err(e) => {
                tracing::warn!(error = %e, "failed to compute listening affinity map");
                self.snapshot()
            }
        }
    }

    /// Synchronous helper for direct SQLite connections and unit tests.
    #[cfg(test)]
    pub fn get_or_load_conn(
        &self,
        conn: &Connection,
        now_ts: i64,
    ) -> Result<Arc<ListeningAffinityMap>> {
        let sampled_gen = self.generation.load(Ordering::Acquire);
        if self.loaded_gen.load(Ordering::Acquire) == sampled_gen {
            return Ok(self.snapshot());
        }
        let map = compute_listening_affinity_map(conn, now_ts)?;
        let (arc, _) = self.commit_if_current(sampled_gen, map);
        Ok(arc)
    }
}

#[derive(Default)]
struct ArtistSignalAcc {
    artist_name: String,
    local_artist_id: Option<i64>,
    is_local_only: bool,
    noctis_play_weight: f64,
    noctis_external_plays: f64,
    is_noctis_favorite: bool,
    crate_play_weight: f64,
    owned_tracks: i64,
    owned_albums: i64,
    is_followed: bool,
    last_played_at: Option<i64>,
}

#[derive(Default)]
struct AlbumSignalAcc {
    noctis_play_weight: f64,
    noctis_external_plays: f64,
    crate_play_weight: f64,
    owned_tracks: i64,
}

fn recency_decay(now_ts: i64, played_at: i64) -> f64 {
    let age_days = ((now_ts - played_at).max(0) as f64) / 86_400.0;
    // Gentle 30-90d recency decay with 0.25 floor so all-time favorites still retain affinity
    0.25 + 0.75 * (-age_days / 45.0).exp()
}

fn should_ignore_play_event(
    listen_ms: i64,
    track_duration_ms: Option<i64>,
    stored_skip_ratio: Option<f64>,
    source: &str,
) -> bool {
    if is_preview_source(source) {
        return true;
    }
    if listen_ms < MIN_AFFINITY_LISTEN_MS {
        return true;
    }
    if let Some(sr) = stored_skip_ratio {
        if sr.is_finite() && sr > MAX_AFFINITY_SKIP_RATIO {
            return true;
        }
    }
    if let Some(total) = track_duration_ms {
        if total > 0 {
            let played_frac = (listen_ms.max(0) as f64 / total as f64).clamp(0.0, 1.0);
            let computed_skip = 1.0 - played_frac;
            if computed_skip > MAX_AFFINITY_SKIP_RATIO {
                return true;
            }
        }
    }
    false
}

/// Computes the Noctis-First listening affinity map from SQLite.
/// - When Noctis data exists (Noctis `play_events`, synced `external_play_count` / `noctis_sync_state`,
///   or `noctis_favorite_artists`), Noctis plays + favorites take primary weight by default.
/// - When no Noctis data exists, falls back cleanly to Crate full plays + owned library depth.
/// - Ignores quick 30s preview skips (`listen_duration_ms < 30_000`, `skip_ratio > 0.7`, or preview source).
pub fn compute_listening_affinity_map(
    conn: &Connection,
    now_ts: i64,
) -> Result<ListeningAffinityMap> {
    let mut artists: HashMap<String, ArtistSignalAcc> = HashMap::new();
    let mut albums: HashMap<String, AlbumSignalAcc> = HashMap::new();
    let mut has_noctis_data = false;
    let mut has_crate_plays = false;

    // 1. Owned library depth + Noctis synced `external_play_count` per artist
    {
        let mut stmt = conn.prepare(
            "SELECT ar.id, ar.display_name, ar.track_discography, ar.is_local_only,
                    COUNT(t.id) AS track_cnt,
                    COUNT(DISTINCT t.album_id) AS album_cnt,
                    COALESCE(SUM(t.external_play_count), 0) AS ext_plays
             FROM local_artists ar
             LEFT JOIN local_tracks t ON t.artist_id = ar.id
             GROUP BY ar.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)? != 0,
                r.get::<_, i64>(3)? != 0,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
            ))
        })?;
        for row in rows.flatten() {
            let (id, name, is_followed, is_local_only, track_cnt, album_cnt, ext_plays) = row;
            let key = normalize_affinity_key(&name);
            if key.is_empty() {
                continue;
            }
            if ext_plays > 0 {
                has_noctis_data = true;
            }
            let acc = artists.entry(key).or_insert_with(|| ArtistSignalAcc {
                artist_name: name.clone(),
                ..Default::default()
            });
            if acc.artist_name.is_empty() {
                acc.artist_name = name;
            }
            if acc.local_artist_id.is_none() {
                acc.local_artist_id = Some(id);
            }
            acc.is_local_only = acc.is_local_only || is_local_only;
            acc.is_followed = acc.is_followed || is_followed;
            acc.owned_tracks += track_cnt.max(0);
            acc.owned_albums += album_cnt.max(0);
            acc.noctis_external_plays += ext_plays.max(0) as f64;
        }
    }

    // 2. Per-album owned depth + external_play_count
    {
        let mut stmt = conn.prepare(
            "SELECT ar.display_name, al.title,
                    COUNT(t.id) AS track_cnt,
                    COALESCE(SUM(t.external_play_count), 0) AS ext_plays
             FROM local_albums al
             JOIN local_artists ar ON ar.id = al.artist_id
             LEFT JOIN local_tracks t ON t.album_id = al.id
             GROUP BY al.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for row in rows.flatten() {
            let (artist_name, album_title, track_cnt, ext_plays) = row;
            let a_key = normalize_affinity_key(&artist_name);
            let al_key = normalize_affinity_key(&album_title);
            if a_key.is_empty() || al_key.is_empty() {
                continue;
            }
            let key = format!("{}::{}", a_key, al_key);
            let acc = albums.entry(key).or_default();
            acc.owned_tracks += track_cnt.max(0);
            acc.noctis_external_plays += ext_plays.max(0) as f64;
        }
    }

    // 3. Noctis synced favorite artists
    if let Ok(mut stmt) =
        conn.prepare("SELECT artist_key, artist_name FROM noctis_favorite_artists")
    {
        if let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) {
            for row in rows.flatten() {
                let (raw_key, artist_name) = row;
                let key = {
                    let k = normalize_affinity_key(&artist_name);
                    if k.is_empty() {
                        normalize_affinity_key(&raw_key)
                    } else {
                        k
                    }
                };
                if key.is_empty() {
                    continue;
                }
                has_noctis_data = true;
                let acc = artists.entry(key).or_insert_with(|| ArtistSignalAcc {
                    artist_name: artist_name.clone(),
                    ..Default::default()
                });
                if acc.artist_name.is_empty() {
                    acc.artist_name = artist_name;
                }
                acc.is_noctis_favorite = true;
            }
        }
    }

    // Also check if noctis_sync_state has any historical plays recorded even for unmatched tracks
    if !has_noctis_data {
        let sync_plays: i64 = conn
            .query_row(
                "SELECT COALESCE(SUM(legacy_play_count), 0) FROM noctis_sync_state",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if sync_plays > 0 {
            has_noctis_data = true;
        }
    }

    // 4. Aggregate play_events (Noctis vs Crate full plays) with strict skip & preview filtering
    {
        let mut stmt = conn.prepare(
            "SELECT artist_key, artist_name, album_key, album_title, local_artist_id,
                    MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)) AS eff_ms,
                    track_duration_ms, skip_ratio, source, played_at
             FROM play_events
             WHERE is_passive_loop = 0",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<i64>>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, Option<i64>>(6)?,
                r.get::<_, Option<f64>>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, i64>(9)?,
            ))
        })?;

        for row in rows.flatten() {
            let (
                raw_artist_key,
                artist_name,
                raw_album_key,
                album_title,
                local_artist_id,
                eff_ms,
                track_duration_ms,
                skip_ratio,
                source,
                played_at,
            ) = row;

            if should_ignore_play_event(eff_ms, track_duration_ms, skip_ratio, &source) {
                continue;
            }

            let artist_key = {
                let k = normalize_affinity_key(&artist_name);
                if k.is_empty() {
                    normalize_affinity_key(&raw_artist_key)
                } else {
                    k
                }
            };
            if artist_key.is_empty() {
                continue;
            }

            let decay = recency_decay(now_ts, played_at);
            let is_noctis = source.trim().eq_ignore_ascii_case("noctis");
            if is_noctis {
                has_noctis_data = true;
            } else {
                has_crate_plays = true;
            }

            let acc = artists
                .entry(artist_key.clone())
                .or_insert_with(|| ArtistSignalAcc {
                    artist_name: artist_name.clone(),
                    local_artist_id,
                    ..Default::default()
                });
            if acc.artist_name.is_empty() {
                acc.artist_name = artist_name;
            }
            if acc.local_artist_id.is_none() {
                acc.local_artist_id = local_artist_id;
            }
            if is_noctis {
                acc.noctis_play_weight += decay;
            } else {
                acc.crate_play_weight += decay;
            }
            acc.last_played_at = Some(match acc.last_played_at {
                Some(prev) => prev.max(played_at),
                None => played_at,
            });

            let album_key = if !album_title.trim().is_empty() {
                let al = normalize_affinity_key(&album_title);
                if al.is_empty() {
                    String::new()
                } else {
                    format!("{}::{}", artist_key, al)
                }
            } else if raw_album_key.contains("::") {
                raw_album_key
            } else {
                String::new()
            };
            if !album_key.is_empty() {
                let al_acc = albums.entry(album_key).or_default();
                if is_noctis {
                    al_acc.noctis_play_weight += decay;
                } else {
                    al_acc.crate_play_weight += decay;
                }
            }
        }
    }

    let active_source = if has_noctis_data {
        "noctis"
    } else if has_crate_plays {
        "crate"
    } else {
        "library"
    };

    // 5. Compute raw artist scores with Noctis-first vs standalone fallback weighting
    let mut raw_artists: Vec<(String, ArtistSignalAcc, f64)> = Vec::with_capacity(artists.len());
    let mut max_artist_raw = 0.0f64;

    for (key, acc) in artists {
        let raw = if has_noctis_data {
            let noctis_total = acc.noctis_play_weight + acc.noctis_external_plays * 0.85;
            let noctis_term = 3.0 * noctis_total.ln_1p();
            let fav_term = if acc.is_noctis_favorite {
                2.4
            } else if acc.is_followed {
                0.55
            } else {
                0.0
            };
            let crate_term = 1.0 * acc.crate_play_weight.ln_1p();
            let library_term = 0.25 * (acc.owned_tracks as f64).ln_1p()
                + 0.20 * (acc.owned_albums as f64).ln_1p();
            noctis_term + fav_term + crate_term + library_term
        } else if has_crate_plays {
            let crate_term = 2.6 * acc.crate_play_weight.ln_1p();
            let library_term = 0.95 * (acc.owned_tracks as f64).ln_1p()
                + 0.85 * (acc.owned_albums as f64).ln_1p()
                + if acc.is_followed { 0.9 } else { 0.0 };
            crate_term + library_term
        } else {
            1.2 * (acc.owned_tracks as f64).ln_1p()
                + 1.0 * (acc.owned_albums as f64).ln_1p()
                + if acc.is_followed { 1.0 } else { 0.0 }
        };

        if raw > 0.0 {
            if raw > max_artist_raw {
                max_artist_raw = raw;
            }
            raw_artists.push((key, acc, raw));
        }
    }

    let mut artist_scores = HashMap::with_capacity(raw_artists.len());
    let mut top_artists = Vec::with_capacity(raw_artists.len());

    if max_artist_raw > 0.0 {
        for (key, acc, raw) in raw_artists {
            let norm = ((raw / max_artist_raw) * 10_000.0).round() / 10_000.0;
            let norm = norm.clamp(0.0, 1.0);
            artist_scores.insert(key.clone(), norm);
            if !acc.is_local_only {
                top_artists.push(TopAffinityArtist {
                    artist_key: key,
                    artist_name: acc.artist_name,
                    score: norm,
                    last_played_at: acc.last_played_at,
                    local_artist_id: acc.local_artist_id,
                });
            }
        }
    }

    top_artists.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.last_played_at.cmp(&a.last_played_at))
            .then_with(|| {
                a.artist_name
                    .to_ascii_lowercase()
                    .cmp(&b.artist_name.to_ascii_lowercase())
            })
    });
    top_artists.truncate(SEARCH_AFFINITY_TOP_LIMIT);

    // 6. Compute normalized album scores in [0.0, 1.0]
    let mut raw_albums: Vec<(String, f64)> = Vec::with_capacity(albums.len());
    let mut max_album_raw = 0.0f64;
    for (key, acc) in albums {
        let raw = if has_noctis_data {
            let noctis_total = acc.noctis_play_weight + acc.noctis_external_plays * 0.85;
            3.0 * noctis_total.ln_1p()
                + 1.0 * acc.crate_play_weight.ln_1p()
                + 0.25 * (acc.owned_tracks as f64).ln_1p()
        } else if has_crate_plays {
            2.6 * acc.crate_play_weight.ln_1p() + 0.9 * (acc.owned_tracks as f64).ln_1p()
        } else {
            1.2 * (acc.owned_tracks as f64).ln_1p()
        };
        if raw > 0.0 {
            if raw > max_album_raw {
                max_album_raw = raw;
            }
            raw_albums.push((key, raw));
        }
    }
    let mut album_scores = HashMap::with_capacity(raw_albums.len());
    if max_album_raw > 0.0 {
        for (key, raw) in raw_albums {
            let norm = ((raw / max_album_raw) * 10_000.0).round() / 10_000.0;
            album_scores.insert(key, norm.clamp(0.0, 1.0));
        }
    }

    Ok(ListeningAffinityMap {
        active_source: active_source.to_string(),
        artist_scores,
        album_scores,
        top_artists,
        computed_at: now_ts,
    })
}

fn bounded_affinity_boost(lexical_strength: f64, affinity: f64) -> f64 {
    if lexical_strength < MIN_LEXICAL_MATCH_FOR_AFFINITY || affinity <= 0.0 {
        return 0.0;
    }
    (affinity.clamp(0.0, 1.0) * lexical_strength.clamp(0.0, 1.0) * MAX_BACKEND_AFFINITY_BOOST)
        .min(MAX_BACKEND_AFFINITY_BOOST)
}

/// Applies a bounded, lexical-gated listening affinity tie-breaker to backend search results
/// (`/api/v1/catalog/search` and `/api/v1/catalog/search/stream`) so backend callers such as
/// `Noctis.Plugins.Crate` inherit personalized ranking with 0ms perceptible overhead.
pub fn apply_affinity_tiebreaker(
    query: &str,
    resp: &mut CatalogSearchResponse,
    affinity: &ListeningAffinityMap,
) {
    let q = query.trim();
    if q.is_empty() || (affinity.artist_scores.is_empty() && affinity.album_scores.is_empty()) {
        return;
    }

    // 1. Artists
    if resp.artists.len() > 1 {
        let len = resp.artists.len() as f64;
        let mut indexed: Vec<(usize, f64)> = resp
            .artists
            .iter()
            .enumerate()
            .map(|(idx, artist)| {
                let lex = score_local_match(q, &artist.name, "");
                let pos_prior = 0.15 * (1.0 - (idx as f64) / len);
                let boost = bounded_affinity_boost(lex, affinity.score_for_artist(&artist.name));
                (idx, lex + pos_prior + boost)
            })
            .collect();
        indexed.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
        let old = std::mem::take(&mut resp.artists);
        let mut slots: Vec<Option<_>> = old.into_iter().map(Some).collect();
        resp.artists = indexed
            .into_iter()
            .filter_map(|(i, _)| slots[i].take())
            .collect();
    }

    // 2. Albums
    if resp.albums.len() > 1 {
        let len = resp.albums.len() as f64;
        let mut indexed: Vec<(usize, f64)> = resp
            .albums
            .iter()
            .enumerate()
            .map(|(idx, album)| {
                let lex = score_local_match(q, &album.title, &album.artist_name);
                let pos_prior = 0.15 * (1.0 - (idx as f64) / len);
                let aff = affinity
                    .score_for_artist(&album.artist_name)
                    .max(affinity.score_for_album(&album.artist_name, &album.title));
                let boost = bounded_affinity_boost(lex, aff);
                (idx, lex + pos_prior + boost)
            })
            .collect();
        indexed.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
        let old = std::mem::take(&mut resp.albums);
        let mut slots: Vec<Option<_>> = old.into_iter().map(Some).collect();
        resp.albums = indexed
            .into_iter()
            .filter_map(|(i, _)| slots[i].take())
            .collect();
    }

    // 3. Tracks
    if resp.tracks.len() > 1 {
        let len = resp.tracks.len() as f64;
        let mut seen_ids: HashSet<usize> = HashSet::with_capacity(resp.tracks.len());
        let mut indexed: Vec<(usize, f64)> = resp
            .tracks
            .iter()
            .enumerate()
            .map(|(idx, tr): (usize, &CatalogTrackResult)| {
                let lex = score_local_match(q, &tr.title, &tr.artist_name);
                let pos_prior = 0.15 * (1.0 - (idx as f64) / len);
                let aff = affinity
                    .score_for_artist(&tr.artist_name)
                    .max(affinity.score_for_album(&tr.artist_name, &tr.album_title));
                let boost = bounded_affinity_boost(lex, aff);
                (idx, lex + pos_prior + boost)
            })
            .collect();
        indexed.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
        let old = std::mem::take(&mut resp.tracks);
        let mut slots: Vec<Option<_>> = old.into_iter().map(Some).collect();
        resp.tracks = indexed
            .into_iter()
            .filter(|(i, _)| seen_ids.insert(*i))
            .filter_map(|(i, _)| slots[i].take())
            .collect();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{CatalogArtistResult, CatalogSearchResponse};
    use crate::db::telemetry::{record_play_event, PlayEventInput};
    use rusqlite::params;
    use tempfile::tempdir;

    fn open_temp_db() -> (tempfile::TempDir, Database) {
        let dir = tempdir().expect("create tempdir");
        let db = Database::open(&dir.path().join("crate_affinity_test.db")).expect("open temp db");
        (dir, db)
    }

    #[test]
    fn noctis_plays_and_favorites_take_primary_priority_when_noctis_history_is_present() {
        let (_dir, db) = open_temp_db();
        let now = 1_760_000_000i64;

        db.with_conn(|conn| {
            // Artist A: huge owned library + Crate desktop plays, NO Noctis history
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, track_discography, is_local_only, updated_at)
                 VALUES (1, 'Taylor Swift', 'Taylor Swift', 0, 0, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, updated_at)
                 VALUES (1, 1, '/tmp/ts/red', 'Red', ?1)",
                params![now],
            )?;
            for i in 0..15 {
                conn.execute(
                    "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, external_play_count, updated_at)
                     VALUES (1, 1, ?1, ?2, ?3, 1000, 'flac', ?4, 0, ?3)",
                    params![format!("/tmp/ts/{i}.flac"), format!("{i}.flac"), now, format!("Song {i}")],
                )?;
            }
            for i in 0..3 {
                record_play_event(
                    conn,
                    &PlayEventInput {
                        track_title: format!("Crate Play {i}"),
                        artist_name: "Taylor Swift".to_string(),
                        duration_listened_ms: 180_000,
                        track_duration_ms: Some(200_000),
                        source: Some("crate_desktop".to_string()),
                        played_at: Some(now - i * 3600),
                        ..Default::default()
                    },
                    now,
                )?;
            }

            // Artist B: modest library, but Noctis plays + Noctis favorite
            conn.execute(
                "INSERT INTO noctis_favorite_artists (artist_key, artist_name, updated_at)
                 VALUES ('lazer dim 700', 'LAZER DIM 700', ?1)",
                params![now],
            )?;
            for i in 0..5 {
                record_play_event(
                    conn,
                    &PlayEventInput {
                        track_title: format!("Treacherous {i}"),
                        artist_name: "LAZER DIM 700".to_string(),
                        duration_listened_ms: 140_000,
                        track_duration_ms: Some(150_000),
                        source: Some("noctis".to_string()),
                        played_at: Some(now - i * 7200),
                        ..Default::default()
                    },
                    now,
                )?;
            }

            let map = compute_listening_affinity_map(conn, now)?;
            assert_eq!(map.active_source, "noctis");
            let lazer = map.score_for_artist("LAZER DIM 700");
            let taylor = map.score_for_artist("Taylor Swift");
            assert!(
                lazer > taylor && lazer >= 0.99,
                "expected Noctis artist LAZER DIM 700 ({lazer}) to outrank Crate/library Taylor Swift ({taylor})"
            );
            assert_eq!(map.top_artists[0].artist_name, "LAZER DIM 700");
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn standalone_fallback_uses_crate_plays_and_owned_library_without_noctis_history() {
        let (_dir, db) = open_temp_db();
        let now = 1_760_000_000i64;

        db.with_conn(|conn| {
            // 1. Library-only fallback when no plays exist at all
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, track_discography, is_local_only, updated_at)
                 VALUES (1, 'Radiohead', 'Radiohead', 1, 0, ?1), (2, 'One Hit', 'One Hit', 0, 0, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, updated_at)
                 VALUES (1, 1, '/tmp/rh/1', 'In Rainbows', ?1), (2, 1, '/tmp/rh/2', 'OK Computer', ?1), (3, 2, '/tmp/oh/1', 'Single', ?1)",
                params![now],
            )?;
            for i in 0..10 {
                conn.execute(
                    "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, updated_at)
                     VALUES (1, 1, ?1, ?2, ?3, 1000, 'flac', ?4, ?3)",
                    params![format!("/tmp/rh/{i}.flac"), format!("{i}.flac"), now, format!("T{i}")],
                )?;
            }
            conn.execute(
                "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, updated_at)
                 VALUES (3, 2, '/tmp/oh/0.flac', '0.flac', ?1, 1000, 'flac', 'Only Song', ?1)",
                params![now],
            )?;

            let lib_map = compute_listening_affinity_map(conn, now)?;
            assert_eq!(lib_map.active_source, "library");
            assert!(lib_map.score_for_artist("Radiohead") > lib_map.score_for_artist("One Hit"));

            // 2. Adding Crate full plays switches active_source to "crate" and boosts the played artist
            for i in 0..6 {
                record_play_event(
                    conn,
                    &PlayEventInput {
                        track_title: format!("Heavy Spin {i}"),
                        artist_name: "Burial".to_string(),
                        duration_listened_ms: 210_000,
                        track_duration_ms: Some(240_000),
                        source: Some("crate_desktop".to_string()),
                        played_at: Some(now - i * 1800),
                        ..Default::default()
                    },
                    now,
                )?;
            }

            let crate_map = compute_listening_affinity_map(conn, now)?;
            assert_eq!(crate_map.active_source, "crate");
            assert!(
                crate_map.score_for_artist("Burial") > crate_map.score_for_artist("One Hit"),
                "expected Crate-played artist Burial to outrank minimally-owned One Hit"
            );
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn preview_skips_under_30s_or_high_skip_ratio_do_not_inflate_affinity() {
        let (_dir, db) = open_temp_db();
        let now = 1_760_000_000i64;

        db.with_conn(|conn| {
            // Insert raw play_events representing 30s preview skips and high skip_ratio (> 0.7)
            conn.execute(
                "INSERT INTO play_events (
                    track_title, artist_name, artist_key, duration_listened_ms, listen_duration_ms,
                    track_duration_ms, skip_ratio, source, is_passive_loop, played_at, played_at_iso
                 ) VALUES
                    ('Quick Skip 1', 'Skipped Artist', 'skipped artist', 18000, 18000, 200000, 0.91, 'crate_desktop', 0, ?1, '2025-10-01T12:00:00Z'),
                    ('Quick Skip 2', 'Skipped Artist', 'skipped artist', 29000, 29000, 180000, 0.84, 'noctis', 0, ?1, '2025-10-01T12:01:00Z'),
                    ('High Skip Ratio', 'Skipped Artist', 'skipped artist', 45000, 45000, 300000, 0.85, 'noctis', 0, ?1, '2025-10-01T12:02:00Z'),
                    ('Preview 30s', 'Preview Artist', 'preview artist', 30000, 30000, 30000, 0.0, 'crate_preview', 0, ?1, '2025-10-01T12:03:00Z'),
                    ('Real Full Spin', 'Genuine Artist', 'genuine artist', 190000, 190000, 200000, 0.05, 'noctis', 0, ?1, '2025-10-01T12:04:00Z')",
                params![now],
            )?;

            let map = compute_listening_affinity_map(conn, now)?;
            assert_eq!(map.score_for_artist("Skipped Artist"), 0.0);
            assert_eq!(map.score_for_artist("Preview Artist"), 0.0);
            assert_eq!(map.score_for_artist("Genuine Artist"), 1.0);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn cache_invalidation_updates_affinity_scores_cleanly_and_tiebreaker_respects_guardrail() {
        let (_dir, db) = open_temp_db();
        let now = 1_760_000_000i64;
        let index = ListeningAffinityIndex::new();

        db.with_conn(|conn| {
            // Initial load (empty)
            let snap1 = index.get_or_load_conn(conn, now)?;
            assert!(!index.is_dirty());
            assert_eq!(snap1.score_for_artist("LAZER DIM 700"), 0.0);

            // Insert Noctis plays WITHOUT invalidating -> cached RAM snapshot stays stale
            for i in 0..4 {
                record_play_event(
                    conn,
                    &PlayEventInput {
                        track_title: format!("Treacherous {i}"),
                        artist_name: "LAZER DIM 700".to_string(),
                        duration_listened_ms: 150_000,
                        track_duration_ms: Some(160_000),
                        source: Some("noctis".to_string()),
                        played_at: Some(now - i * 1000),
                        ..Default::default()
                    },
                    now,
                )?;
            }
            let snap_cached = index.get_or_load_conn(conn, now)?;
            assert_eq!(snap_cached.score_for_artist("LAZER DIM 700"), 0.0);

            // Invalidate -> next load reflects updated Noctis affinity cleanly
            index.invalidate();
            assert!(index.is_dirty());
            let snap2 = index.get_or_load_conn(conn, now)?;
            assert!(!index.is_dirty());
            assert_eq!(snap2.active_source, "noctis");
            assert_eq!(snap2.score_for_artist("LAZER DIM 700"), 1.0);

            // Verify backend tie-breaker promotes LAZER DIM 700 on ambiguous "Treacherous",
            // while NEVER letting LAZER DIM 700 beat explicit exact "Taylor Swift".
            let mut ambiguous = CatalogSearchResponse {
                query: "Treacherous".to_string(),
                corrected_query: None,
                artists: Vec::new(),
                albums: Vec::new(),
                tracks: vec![
                    CatalogTrackResult {
                        provider: "deezer".to_string(),
                        id: "ts-1".to_string(),
                        title: "Treacherous".to_string(),
                        artist_name: "Taylor Swift".to_string(),
                        artists: vec!["Taylor Swift".to_string()],
                        album_id: "al-ts".to_string(),
                        album_title: "Red".to_string(),
                        duration_ms: 242_000,
                        track_number: 3,
                        disc_number: 1,
                        isrc: None,
                        preview_url: None,
                        explicit: false,
                        cover_url: None,
                        rank: Some(950_000),
                        local_track_id: None,
                        local_quality_tier: None,
                        local_codec: None,
                        shared_from_album_id: None,
                        shared_from_album_title: None,
                    },
                    CatalogTrackResult {
                        provider: "deezer".to_string(),
                        id: "ld-1".to_string(),
                        title: "Treacherous".to_string(),
                        artist_name: "LAZER DIM 700".to_string(),
                        artists: vec!["LAZER DIM 700".to_string()],
                        album_id: "al-ld".to_string(),
                        album_title: "KEEPIN IT CLOUDY".to_string(),
                        duration_ms: 140_000,
                        track_number: 1,
                        disc_number: 1,
                        isrc: None,
                        preview_url: None,
                        explicit: true,
                        cover_url: None,
                        rank: Some(120_000),
                        local_track_id: None,
                        local_quality_tier: None,
                        local_codec: None,
                        shared_from_album_id: None,
                        shared_from_album_title: None,
                    },
                ],
                url_intent: None,
            };
            apply_affinity_tiebreaker("Treacherous", &mut ambiguous, &snap2);
            assert_eq!(ambiguous.tracks[0].artist_name, "LAZER DIM 700");

            let mut explicit = CatalogSearchResponse {
                query: "Taylor Swift".to_string(),
                corrected_query: None,
                artists: vec![
                    CatalogArtistResult {
                        provider: "deezer".to_string(),
                        id: "ld-a".to_string(),
                        name: "LAZER DIM 700".to_string(),
                        image_url: None,
                        local_artist_id: None,
                        in_library: false,
                        track_discography: false,
                        nb_fan: Some(250_000),
                    },
                    CatalogArtistResult {
                        provider: "deezer".to_string(),
                        id: "ts-a".to_string(),
                        name: "Taylor Swift".to_string(),
                        image_url: None,
                        local_artist_id: None,
                        in_library: false,
                        track_discography: false,
                        nb_fan: Some(15_000_000),
                    },
                ],
                albums: Vec::new(),
                tracks: Vec::new(),
                url_intent: None,
            };
            apply_affinity_tiebreaker("Taylor Swift", &mut explicit, &snap2);
            assert_eq!(explicit.artists[0].name, "Taylor Swift");

            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn generation_counter_prevents_stale_reload_from_clobbering_concurrent_invalidation() {
        let index = ListeningAffinityIndex::new();
        assert!(index.is_dirty());

        // 1. Initial load at gen 1 commits cleanly
        let gen1 = index.current_generation();
        let mut map1 = ListeningAffinityMap {
            active_source: "crate".to_string(),
            ..Default::default()
        };
        map1.artist_scores.insert("radiohead".to_string(), 0.75);
        let (_, committed1) = index.commit_if_current(gen1, map1);
        assert!(committed1);
        assert!(!index.is_dirty());
        assert_eq!(index.snapshot().artist_scores.get("radiohead"), Some(&0.75));

        // 2. Invalidate -> gen 2; reload A samples gen 2 before running SQLite read
        index.invalidate();
        assert!(index.is_dirty());
        let sampled_a = index.current_generation();
        assert_eq!(sampled_a, gen1 + 1);

        // 3. Concurrent Noctis sync invalidates again -> gen 3 WHILE reload A is in flight
        index.invalidate();
        assert_eq!(index.current_generation(), gen1 + 2);

        // 4. Stale reload A finishes with gen-2 data -> MUST NOT overwrite cache or clear dirty!
        let mut stale_map = ListeningAffinityMap {
            active_source: "stale".to_string(),
            ..Default::default()
        };
        stale_map.artist_scores.insert("stale_artist".to_string(), 0.5);
        let (_, committed_stale) = index.commit_if_current(sampled_a, stale_map);
        assert!(
            !committed_stale,
            "stale reload must be rejected after concurrent invalidation"
        );
        assert!(
            index.is_dirty(),
            "index must stay dirty so the newer invalidation is not lost"
        );
        assert!(
            !index.snapshot().artist_scores.contains_key("stale_artist"),
            "stale reload must not clobber cached snapshot"
        );

        // 5. Fresh reload B at gen 3 commits cleanly and marks index clean
        let sampled_b = index.current_generation();
        let mut fresh_map = ListeningAffinityMap {
            active_source: "noctis".to_string(),
            ..Default::default()
        };
        fresh_map.artist_scores.insert("burial".to_string(), 0.99);
        let (_, committed_fresh) = index.commit_if_current(sampled_b, fresh_map);
        assert!(committed_fresh);
        assert!(!index.is_dirty());
        assert_eq!(index.snapshot().artist_scores.get("burial"), Some(&0.99));
    }
}
