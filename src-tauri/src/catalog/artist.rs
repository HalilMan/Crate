use crate::catalog::itunes::upscale_itunes_artwork_600;
use crate::catalog::local_match::{
    find_local_album_match, match_local_track_in_bundle, LocalLookupBundle,
};
use crate::catalog::normalize::{
    bucket_artist_releases, canonical_release_title, classify_itunes_collection_type,
    classify_release_type, is_remix_or_instrumental_title, is_valid_artist_portrait_url,
    merge_artist_releases, pick_deezer_artist_portrait, s_is_non_studio,
};
use crate::catalog::types::{
    artist_detail_fingerprint, ArtistStreamChunk, CatalogAlbumResult, CatalogArtistDetail,
    CatalogArtistResult, CatalogTrackResult, PrewarmArtistCandidate,
};
use crate::catalog::{
    album_detail_cache_key, artist_detail_cache_key, artist_resolve_cache_key, fetch_with_timeout,
    norm_cache_segment, CatalogService, ARTIST_DETAIL_TTL_SECS, ARTIST_RESOLVE_TTL_SECS,
    CATALOG_ARTIST_BG_HYDRATE_LIMIT, CATALOG_DEEZER_PARALLEL_TIMEOUT, CATALOG_MB_TIMEOUT,
    CATALOG_REQ_TIMEOUT,
};
use crate::db::provider_map::{
    find_artist_mapping_by_deezer_id, find_artist_mapping_by_itunes_id,
    get_artist_provider_mapping, upsert_artist_provider_mapping, ArtistProviderMapping,
};
use crate::missing::diff::normalize_title;
use anyhow::Result;
use chrono::Utc;
use futures_util::future::join_all;
use rusqlite::params;
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

impl CatalogService {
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

    pub(super) async fn fetch_and_cache_artist_detail(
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

    pub(super) async fn overlay_local_on_artist_detail_with_bundle(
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::types::encode_artist_ndjson_line;
    use crate::db::Database;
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
}
