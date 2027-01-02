use crate::catalog::itunes::upscale_itunes_artwork_600;
use crate::catalog::local_match::{
    find_local_album_match, match_local_track_in_bundle, LocalLookupBundle,
};
use crate::catalog::normalize::{
    classify_itunes_collection_type, classify_release_type, dedupe_search_albums,
    is_valid_artist_portrait_url, merge_search_snapshots, pick_deezer_artist_portrait,
};
use crate::catalog::types::{
    CatalogAlbumResult, CatalogArtistResult, CatalogSearchResponse, CatalogTrackResult,
    SearchStreamChunk,
};
use crate::catalog::url_intent::{
    fetch_spotify_metadata, parse_url_intent, ParsedUrlIntent, UrlIntentKind, UrlIntentResolution,
    UrlIntentSource,
};
use crate::catalog::{
    fetch_with_timeout, search_cache_key, CachedEntry, CatalogService, CATALOG_REQ_TIMEOUT,
    SEARCH_CACHE_TTL_SECS,
};
use crate::db::affinity::apply_affinity_tiebreaker;
use crate::db::local_search::search_local_library;
use crate::missing::diff::{fuzzy_similarity, normalize_title};
use anyhow::Result;
use chrono::Utc;
use rusqlite::params;
use std::time::Instant;
use tokio::sync::mpsc;

impl CatalogService {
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
}
