use crate::catalog::local_match::LocalLookupBundle;
use crate::catalog::normalize::{
    is_extra_release_title, normalize_record_type, pick_deezer_artist_portrait,
};
use crate::catalog::types::{
    CatalogAlbumResult, CatalogArtistDetail, ExploreArtistItem, ExploreResponse,
    HomeRecommendationItem, HomeRecommendationsResponse, ScoredRecommendation,
};
use crate::catalog::{
    artist_detail_cache_key, fetch_with_timeout, CatalogService, CATALOG_REQ_TIMEOUT,
    DEEZER_CHART_FALLBACK_KEY, DEEZER_CHART_FALLBACK_TTL_SECS, EXPLORE_CACHE_KEY, EXPLORE_TTL_SECS,
};
use crate::db::provider_map::get_artist_provider_mapping;
use crate::library::pairs::strip_edition_suffix;
use crate::missing::diff::normalize_title;
use anyhow::Result;
use chrono::{NaiveDate, Utc};
use futures_util::future::join_all;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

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

impl CatalogService {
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
}

#[cfg(test)]
mod tests {
    use super::*;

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
