use crate::catalog::itunes::upscale_itunes_artwork;
use crate::catalog::local_match::{match_local_track_in_bundle, LocalLookupBundle};
use crate::catalog::normalize::{classify_itunes_collection_type, classify_release_type};
use crate::catalog::types::{CatalogAlbumDetail, CatalogAlbumResult, CatalogTrackResult};
use crate::catalog::{
    album_detail_cache_key, album_detail_ttl_secs, norm_cache_segment, CatalogService,
};
use crate::missing::diff::{album_titles_compatible, normalize_title};
use anyhow::Result;
use std::time::Duration;

impl CatalogService {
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::ALBUM_DETAIL_TTL_SECS;
    use crate::db::Database;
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
}
