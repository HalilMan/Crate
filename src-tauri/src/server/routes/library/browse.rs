use crate::db::{
    LibraryStats, LocalAlbum, LocalAlbumSummary, LocalArtist, LocalTrack, PairedAlbumInfo,
};
use crate::library::pairs::{delete_manual_pair, load_all_album_pairs, upsert_manual_pair};
use crate::library::sanitizer::sanitize_windows_component;
use crate::library::scanner::scan_library;
use crate::server::state::{ApiError, AppState};
use axum::extract::{Path, Query, State};
use axum::Json;
use rusqlite::params;
use serde::{Deserialize, Serialize};

pub async fn get_stats(State(st): State<AppState>) -> Result<Json<LibraryStats>, ApiError> {
    let lib_path = st.cfg.read().library_path.clone();
    let stats = st
        .db
        .run_read(move |conn| {
            let total_artists: i64 =
                conn.query_row("SELECT COUNT(*) FROM local_artists", [], |r| r.get(0))?;
            let total_albums: i64 =
                conn.query_row("SELECT COUNT(*) FROM local_albums", [], |r| r.get(0))?;
            let total_tracks: i64 =
                conn.query_row("SELECT COUNT(*) FROM local_tracks", [], |r| r.get(0))?;
            let flac_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM local_tracks WHERE codec = 'flac'",
                [],
                |r| r.get(0),
            )?;
            let mp3_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM local_tracks WHERE codec = 'mp3'",
                [],
                |r| r.get(0),
            )?;
            let wav_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM local_tracks WHERE codec = 'wav'",
                [],
                |r| r.get(0),
            )?;
            let other_count = (total_tracks - flac_count - mp3_count - wav_count).max(0);
            let hires_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM local_tracks WHERE bit_depth >= 24 OR sample_rate > 48000",
                [],
                |r| r.get(0),
            )?;
            let lossy_upgradeable_count: i64 = conn.query_row(
                "SELECT COUNT(*) FROM local_tracks
                 WHERE quality_tier = 'lossy_upgradeable'
                   AND COALESCE(master_ceiling, '') NOT IN ('confirmed_best', 'lossy_best')",
                [],
                |r| r.get(0),
            )?;
            let local_only_artists: i64 = conn.query_row(
                "SELECT COUNT(*) FROM local_artists WHERE is_local_only = 1",
                [],
                |r| r.get(0),
            )?;
            let tracked_discography_artists: i64 = conn.query_row(
                "SELECT COUNT(*) FROM local_artists WHERE track_discography = 1",
                [],
                |r| r.get(0),
            )?;
            let total_size_bytes: i64 = conn.query_row(
                "SELECT COALESCE(SUM(file_size), 0) FROM local_tracks",
                [],
                |r| r.get(0),
            )?;
            let last_scan_at: Option<i64> = conn
                .query_row("SELECT MAX(updated_at) FROM local_tracks", [], |r| r.get(0))
                .ok()
                .flatten();

            Ok(LibraryStats {
                total_artists,
                total_albums,
                total_tracks,
                flac_count,
                mp3_count,
                wav_count,
                other_count,
                hires_count,
                lossy_upgradeable_count,
                local_only_artists,
                tracked_discography_artists,
                library_path: lib_path,
                total_size_bytes,
                last_scan_at,
            })
        })
        .await?;
    Ok(Json(stats))
}

pub async fn trigger_scan(
    State(st): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let db = st.db.clone();
    let cfg = st.cfg.read().clone();
    let events = st.events.clone();
    let catalog = st.catalog.clone();
    tokio::spawn(async move {
        if scan_library(db, cfg, events).await.is_ok() {
            catalog.refresh_explore_in_background();
        }
    });
    Ok(Json(serde_json::json!({ "started": true })))
}

#[derive(Deserialize)]
pub struct ArtistsQuery {
    pub q: Option<String>,
}

pub fn query_library_artists(
    conn: &rusqlite::Connection,
    q: &str,
) -> anyhow::Result<Vec<LocalArtist>> {
    let q_lc = q.trim().to_ascii_lowercase();
    let mut stmt = conn.prepare(
        "SELECT ar.id, ar.folder_name, ar.display_name, ar.deezer_id, ar.mbid, ar.itunes_id,
                ar.image_url, ar.banner_path, ar.track_discography, ar.is_local_only,
                (SELECT COUNT(DISTINCT COALESCE(al.group_key, CAST(al.id AS TEXT)))
                 FROM local_albums al WHERE al.artist_id = ar.id) AS album_count,
                (SELECT COUNT(*) FROM local_tracks t WHERE t.artist_id = ar.id) AS track_count,
                (SELECT COUNT(*) FROM local_tracks t WHERE t.artist_id = ar.id AND t.codec = 'mp3') AS mp3_count,
                (SELECT COUNT(*) FROM local_albums al
                 WHERE al.artist_id = ar.id
                   AND (al.group_key IS NULL
                        OR LOWER(TRIM(COALESCE(al.album_artist, ar.display_name))) = LOWER(TRIM(ar.display_name)))) AS owned_anchor_albums
         FROM local_artists ar
         ORDER BY ar.display_name COLLATE NOCASE ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let album_count: i64 = r.get(10)?;
        let owned_anchor_albums: i64 = r.get(13)?;
        let track_discography = r.get::<_, i64>(8)? != 0;
        Ok((
            LocalArtist {
                id: r.get(0)?,
                folder_name: r.get(1)?,
                display_name: r.get(2)?,
                deezer_id: r.get(3)?,
                mbid: r.get(4)?,
                itunes_id: r.get(5)?,
                image_url: r.get(6)?,
                banner_path: r.get(7)?,
                track_discography,
                is_local_only: r.get::<_, i64>(9)? != 0,
                album_count,
                track_count: r.get(11)?,
                mp3_count: r.get(12)?,
            },
            owned_anchor_albums,
        ))
    })?;
    let mut out = Vec::new();
    for (artist, owned_anchor_albums) in rows.flatten() {
        if !artist.track_discography && artist.album_count > 0 && owned_anchor_albums == 0 {
            continue;
        }
        if q_lc.is_empty() || artist.display_name.to_ascii_lowercase().contains(&q_lc) {
            out.push(artist);
        }
    }
    Ok(out)
}

pub async fn list_artists(
    State(st): State<AppState>,
    Query(query): Query<ArtistsQuery>,
) -> Result<Json<Vec<LocalArtist>>, ApiError> {
    let q = query.q.unwrap_or_default();
    let artists = st
        .db
        .run_read(move |conn| query_library_artists(conn, &q))
        .await?;
    Ok(Json(artists))
}

pub async fn get_artist_detail(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (artist, albums) = st
        .db
        .run_read(move |conn| {
            let artist = conn.query_row(
                "SELECT ar.id, ar.folder_name, ar.display_name, ar.deezer_id, ar.mbid, ar.itunes_id,
                        ar.image_url, ar.banner_path, ar.track_discography, ar.is_local_only,
                        (SELECT COUNT(*) FROM local_albums al WHERE al.artist_id = ar.id),
                        (SELECT COUNT(*) FROM local_tracks t WHERE t.artist_id = ar.id),
                        (SELECT COUNT(*) FROM local_tracks t WHERE t.artist_id = ar.id AND t.codec = 'mp3')
                 FROM local_artists ar WHERE ar.id = ?1",
                params![id],
                |r| {
                    Ok(LocalArtist {
                        id: r.get(0)?,
                        folder_name: r.get(1)?,
                        display_name: r.get(2)?,
                        deezer_id: r.get(3)?,
                        mbid: r.get(4)?,
                        itunes_id: r.get(5)?,
                        image_url: r.get(6)?,
                        banner_path: r.get(7)?,
                        track_discography: r.get::<_, i64>(8)? != 0,
                        is_local_only: r.get::<_, i64>(9)? != 0,
                        album_count: r.get(10)?,
                        track_count: r.get(11)?,
                        mp3_count: r.get(12)?,
                    })
                },
            )?;
            let mut st_alb = conn.prepare(
                "SELECT al.id, al.artist_id, ar.display_name, al.folder_path, al.title,
                        al.catalog_provider, al.catalog_id, al.release_type, al.release_year,
                        al.release_date, al.expected_tracks, al.owned_tracks, al.cover_path,
                        al.cover_url, al.auto_fill
                 FROM local_albums al
                 JOIN local_artists ar ON ar.id = al.artist_id
                 WHERE al.artist_id = ?1
                 ORDER BY al.release_year DESC, al.title COLLATE NOCASE ASC",
            )?;
            let rows = st_alb.query_map(params![id], |r| {
                Ok(LocalAlbum {
                    id: r.get(0)?,
                    artist_id: r.get(1)?,
                    artist_name: r.get(2)?,
                    folder_path: r.get(3)?,
                    title: r.get(4)?,
                    catalog_provider: r.get(5)?,
                    catalog_id: r.get(6)?,
                    release_type: r.get(7)?,
                    release_year: r.get(8)?,
                    release_date: r.get(9)?,
                    expected_tracks: r.get(10)?,
                    owned_tracks: r.get(11)?,
                    cover_path: r.get(12)?,
                    cover_url: r.get(13)?,
                    auto_fill: r.get::<_, i64>(14)? != 0,
                    effective_owned_tracks: None,
                    paired_album_ids: vec![],
                    album_artist: None,
                    group_key: None,
                    grouped_album_ids: vec![],
                })
            })?;
            let mut albums_vec = rows.flatten().collect::<Vec<_>>();
            let (pair_map, _) = load_all_album_pairs(conn).unwrap_or_default();
            let mut owned_by_id: std::collections::HashMap<i64, i64> = std::collections::HashMap::new();
            for a in &albums_vec {
                owned_by_id.insert(a.id, a.owned_tracks);
            }
            for a in &mut albums_vec {
                if let Some(pairs) = pair_map.get(&a.id) {
                    let pids: Vec<i64> = pairs.iter().map(|(pid, _)| *pid).collect();
                    let extra: i64 = pids
                        .iter()
                        .filter_map(|pid| owned_by_id.get(pid))
                        .sum();
                    a.effective_owned_tracks = Some(a.owned_tracks + extra);
                    a.paired_album_ids = pids;
                } else {
                    a.effective_owned_tracks = Some(a.owned_tracks);
                }
            }
            Ok((artist, albums_vec))
        })
        .await?;

    Ok(Json(serde_json::json!({ "artist": artist, "albums": albums })))
}

#[derive(Deserialize)]
pub struct PatchArtistBody {
    pub track_discography: Option<bool>,
    pub is_local_only: Option<bool>,
}

pub async fn patch_artist(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(body): Json<PatchArtistBody>,
) -> Result<Json<LocalArtist>, ApiError> {
    let artist = st
        .db
        .run(move |conn| {
            if let Some(td) = body.track_discography {
                conn.execute(
                    "UPDATE local_artists SET track_discography = ?1 WHERE id = ?2",
                    params![if td { 1 } else { 0 }, id],
                )?;
            }
            if let Some(lo) = body.is_local_only {
                conn.execute(
                    "UPDATE local_artists SET is_local_only = ?1 WHERE id = ?2",
                    params![if lo { 1 } else { 0 }, id],
                )?;
            }
            if body.track_discography.is_some() || body.is_local_only.is_some() {
                let _ = conn.execute(
                    "DELETE FROM catalog_cache WHERE cache_key = ?1",
                    params![crate::missing::radar::RADAR_CACHE_KEY],
                );
            }
            let artist = conn.query_row(
                "SELECT ar.id, ar.folder_name, ar.display_name, ar.deezer_id, ar.mbid, ar.itunes_id,
                        ar.image_url, ar.banner_path, ar.track_discography, ar.is_local_only,
                        (SELECT COUNT(*) FROM local_albums al WHERE al.artist_id = ar.id),
                        (SELECT COUNT(*) FROM local_tracks t WHERE t.artist_id = ar.id),
                        (SELECT COUNT(*) FROM local_tracks t WHERE t.artist_id = ar.id AND t.codec = 'mp3')
                 FROM local_artists ar WHERE ar.id = ?1",
                params![id],
                |r| {
                    Ok(LocalArtist {
                        id: r.get(0)?,
                        folder_name: r.get(1)?,
                        display_name: r.get(2)?,
                        deezer_id: r.get(3)?,
                        mbid: r.get(4)?,
                        itunes_id: r.get(5)?,
                        image_url: r.get(6)?,
                        banner_path: r.get(7)?,
                        track_discography: r.get::<_, i64>(8)? != 0,
                        is_local_only: r.get::<_, i64>(9)? != 0,
                        album_count: r.get(10)?,
                        track_count: r.get(11)?,
                        mp3_count: r.get(12)?,
                    })
                },
            )?;
            Ok(artist)
        })
        .await?;
    st.catalog.invalidate_local_lookup();
    Ok(Json(artist))
}

#[derive(Deserialize)]
pub struct FollowCatalogArtistBody {
    pub provider: String,
    pub catalog_id: String,
    pub name: String,
    pub image_url: Option<String>,
    pub track_discography: bool,
}

pub async fn follow_catalog_artist(
    State(st): State<AppState>,
    Json(body): Json<FollowCatalogArtistBody>,
) -> Result<Json<LocalArtist>, ApiError> {
    let provider = body.provider.trim().to_lowercase();
    let catalog_id = body.catalog_id.trim().to_string();
    let name = body.name.trim().to_string();
    if name.is_empty() {
        return Err(ApiError(anyhow::anyhow!("Artist name is required")));
    }
    let image_url = body.image_url;
    let track = body.track_discography;
    let now = chrono::Utc::now().timestamp();

    let artist = st
        .db
        .run(move |conn| {
            let existing_id: Option<i64> = if provider == "deezer" && !catalog_id.is_empty() {
                conn.query_row(
                    "SELECT id FROM local_artists WHERE deezer_id = ?1 LIMIT 1",
                    params![&catalog_id],
                    |r| r.get(0),
                )
                .ok()
            } else if provider == "itunes" && !catalog_id.is_empty() {
                conn.query_row(
                    "SELECT id FROM local_artists WHERE itunes_id = ?1 LIMIT 1",
                    params![&catalog_id],
                    |r| r.get(0),
                )
                .ok()
            } else {
                None
            }
            .or_else(|| {
                conn.query_row(
                    "SELECT id FROM local_artists WHERE LOWER(display_name) = LOWER(?1) OR LOWER(folder_name) = LOWER(?1) LIMIT 1",
                    params![&name],
                    |r| r.get(0),
                )
                .ok()
            });

            let deezer_id = if provider == "deezer" && !catalog_id.is_empty() {
                Some(catalog_id.clone())
            } else {
                None
            };
            let itunes_id = if provider == "itunes" && !catalog_id.is_empty() {
                Some(catalog_id.clone())
            } else {
                None
            };

            let id = if let Some(id) = existing_id {
                conn.execute(
                    "UPDATE local_artists
                     SET track_discography = ?1,
                         deezer_id = COALESCE(deezer_id, ?2),
                         itunes_id = COALESCE(itunes_id, ?3),
                         image_url = COALESCE(image_url, ?4),
                         updated_at = ?5
                     WHERE id = ?6",
                    params![
                        if track { 1 } else { 0 },
                        deezer_id,
                        itunes_id,
                        image_url,
                        now,
                        id
                    ],
                )?;
                id
            } else {
                let folder_name = sanitize_windows_component(&name);
                let res = conn.execute(
                    "INSERT INTO local_artists (folder_name, display_name, deezer_id, itunes_id, image_url, track_discography, is_local_only, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
                    params![
                        folder_name,
                        &name,
                        deezer_id,
                        itunes_id,
                        image_url,
                        if track { 1 } else { 0 },
                        now
                    ],
                );
                match res {
                    Ok(_) => conn.last_insert_rowid(),
                    Err(_) => {
                        let unique_folder = sanitize_windows_component(&format!(
                            "{} ({}_{})",
                            name, provider, catalog_id
                        ));
                        conn.execute(
                            "INSERT INTO local_artists (folder_name, display_name, deezer_id, itunes_id, image_url, track_discography, is_local_only, updated_at)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
                            params![
                                unique_folder,
                                &name,
                                deezer_id,
                                itunes_id,
                                image_url,
                                if track { 1 } else { 0 },
                                now
                            ],
                        )?;
                        conn.last_insert_rowid()
                    }
                }
            };

            let _ = crate::db::local_search::sync_local_artist_fts(conn, id);

            let _ = conn.execute(
                "DELETE FROM catalog_cache WHERE cache_key = ?1",
                params![crate::missing::radar::RADAR_CACHE_KEY],
            );

            let artist = conn.query_row(
                "SELECT ar.id, ar.folder_name, ar.display_name, ar.deezer_id, ar.mbid, ar.itunes_id,
                        ar.image_url, ar.banner_path, ar.track_discography, ar.is_local_only,
                        (SELECT COUNT(*) FROM local_albums al WHERE al.artist_id = ar.id),
                        (SELECT COUNT(*) FROM local_tracks t WHERE t.artist_id = ar.id),
                        (SELECT COUNT(*) FROM local_tracks t WHERE t.artist_id = ar.id AND t.codec = 'mp3')
                 FROM local_artists ar WHERE ar.id = ?1",
                params![id],
                |r| {
                    Ok(LocalArtist {
                        id: r.get(0)?,
                        folder_name: r.get(1)?,
                        display_name: r.get(2)?,
                        deezer_id: r.get(3)?,
                        mbid: r.get(4)?,
                        itunes_id: r.get(5)?,
                        image_url: r.get(6)?,
                        banner_path: r.get(7)?,
                        track_discography: r.get::<_, i64>(8)? != 0,
                        is_local_only: r.get::<_, i64>(9)? != 0,
                        album_count: r.get(10)?,
                        track_count: r.get(11)?,
                        mp3_count: r.get(12)?,
                    })
                },
            )?;
            Ok(artist)
        })
        .await?;
    st.catalog.invalidate_local_lookup();
    Ok(Json(artist))
}

#[derive(Deserialize)]
pub struct AlbumsQuery {
    pub q: Option<String>,
    pub sort: Option<String>,
    pub limit: Option<usize>,
}

pub fn query_library_albums(
    conn: &rusqlite::Connection,
    q: &str,
    sort: &str,
    limit: Option<usize>,
) -> anyhow::Result<Vec<LocalAlbumSummary>> {
    let mut stmt = conn.prepare(
        "SELECT al.id, al.artist_id, ar.display_name, al.folder_path, al.title,
                al.catalog_provider, al.catalog_id, al.release_type, al.release_year,
                al.expected_tracks, al.owned_tracks, al.cover_path, al.cover_url, al.auto_fill,
                ar.is_local_only, ar.track_discography,
                COALESCE(MAX(t.mtime), al.updated_at) AS latest_mtime,
                COALESCE(SUM(CASE WHEN LOWER(t.codec) = 'flac' THEN 1 ELSE 0 END), 0) AS flac_count,
                COALESCE(SUM(CASE WHEN LOWER(t.codec) = 'wav' THEN 1 ELSE 0 END), 0) AS wav_count,
                COALESCE(SUM(CASE WHEN LOWER(t.codec) = 'mp3' THEN 1 ELSE 0 END), 0) AS mp3_count,
                COALESCE(SUM(CASE WHEN t.bit_depth >= 24 OR t.sample_rate > 48000 THEN 1 ELSE 0 END), 0) AS hires_count,
                MAX(t.bit_depth) AS max_bit_depth,
                MAX(t.sample_rate) AS max_sample_rate,
                COALESCE(MAX(t.codec), '') AS primary_codec,
                al.album_artist, al.group_key, al.release_date,
                AVG(CASE
                    WHEN t.dr_score IS NOT NULL
                     AND t.dr_score >= 0.5
                     AND t.dr_score <= 40.0
                     AND COALESCE(t.integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')
                    THEN t.dr_score
                END) AS avg_dr14,
                AVG(CASE
                    WHEN t.lufs IS NOT NULL
                     AND t.lufs > -70.0
                     AND t.lufs < 0.0
                     AND COALESCE(t.integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')
                    THEN t.lufs
                END) AS avg_lufs
         FROM local_albums al
         JOIN local_artists ar ON ar.id = al.artist_id
         LEFT JOIN local_tracks t ON t.album_id = al.id
         GROUP BY al.id",
    )?;

    let rows = stmt.query_map([], |r| {
        let flac_count: i64 = r.get(17)?;
        let wav_count: i64 = r.get(18)?;
        let mp3_count: i64 = r.get(19)?;
        let hires_count: i64 = r.get(20)?;
        let max_bit_depth: Option<i64> = r.get(21)?;
        let max_sample_rate: Option<i64> = r.get(22)?;
        let primary_codec: String = r.get(23)?;

        let quality_summary = if hires_count > 0 && mp3_count == 0 {
            let bits = max_bit_depth.unwrap_or(24).max(24);
            let khz = (max_sample_rate.unwrap_or(96000) + 500) / 1000;
            format!("{}·{}", bits, khz)
        } else if flac_count > 0 && mp3_count == 0 {
            "FLAC".to_string()
        } else if wav_count > 0 && mp3_count == 0 {
            "WAV".to_string()
        } else if mp3_count > 0 && (flac_count + wav_count) == 0 {
            "MP3".to_string()
        } else if mp3_count > 0 {
            "MIXED".to_string()
        } else if !primary_codec.is_empty() {
            primary_codec.to_ascii_uppercase()
        } else {
            "—".to_string()
        };

        let owned_tracks: i64 = r.get(10)?;
        Ok(LocalAlbumSummary {
            id: r.get(0)?,
            artist_id: r.get(1)?,
            artist_name: r.get(2)?,
            folder_path: r.get(3)?,
            title: r.get(4)?,
            catalog_provider: r.get(5)?,
            catalog_id: r.get(6)?,
            release_type: r.get(7)?,
            release_year: r.get(8)?,
            release_date: r.get(26)?,
            expected_tracks: r.get(9)?,
            owned_tracks,
            effective_owned_tracks: owned_tracks,
            paired_album_ids: vec![],
            cover_path: r.get(11)?,
            cover_url: r.get(12)?,
            auto_fill: r.get::<_, i64>(13)? != 0,
            artist_is_local_only: r.get::<_, i64>(14)? != 0,
            artist_track_discography: r.get::<_, i64>(15)? != 0,
            latest_mtime: r.get(16)?,
            flac_count,
            wav_count,
            mp3_count,
            hires_count,
            max_bit_depth,
            max_sample_rate,
            primary_codec,
            quality_summary,
            avg_dr14: r.get::<_, Option<f64>>(27)?.map(|v| (v * 10.0).round() / 10.0),
            avg_lufs: r.get::<_, Option<f64>>(28)?.map(|v| (v * 10.0).round() / 10.0),
            album_artist: r.get(24)?,
            group_key: r.get(25)?,
            grouped_album_ids: vec![],
        })
    })?;

    let mut all_albums = rows.flatten().collect::<Vec<_>>();
    let (pair_map, _) = load_all_album_pairs(conn).unwrap_or_default();
    let owned_by_id: std::collections::HashMap<i64, i64> =
        all_albums.iter().map(|a| (a.id, a.owned_tracks)).collect();

    for a in &mut all_albums {
        if let Some(pairs) = pair_map.get(&a.id) {
            let pids: Vec<i64> = pairs.iter().map(|(pid, _)| *pid).collect();
            let extra: i64 = pids.iter().filter_map(|pid| owned_by_id.get(pid)).sum();
            a.effective_owned_tracks = a.owned_tracks + extra;
            a.paired_album_ids = pids;
        }
    }

    // Group albums sharing a non-null group_key into a single summary entry
    let mut grouped_albums: Vec<LocalAlbumSummary> = Vec::with_capacity(all_albums.len());
    let mut group_idx_by_key: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for alb in all_albums {
        if let Some(ref gk) = alb.group_key {
            if let Some(&idx) = group_idx_by_key.get(gk) {
                let rep = &mut grouped_albums[idx];
                rep.grouped_album_ids.push(alb.id);
                rep.owned_tracks += alb.owned_tracks;
                rep.effective_owned_tracks += alb.effective_owned_tracks;
                rep.flac_count += alb.flac_count;
                rep.wav_count += alb.wav_count;
                rep.mp3_count += alb.mp3_count;
                rep.hires_count += alb.hires_count;
                if alb.latest_mtime > rep.latest_mtime {
                    rep.latest_mtime = alb.latest_mtime;
                }
                if alb.max_bit_depth > rep.max_bit_depth {
                    rep.max_bit_depth = alb.max_bit_depth;
                }
                if alb.max_sample_rate > rep.max_sample_rate {
                    rep.max_sample_rate = alb.max_sample_rate;
                }
                if rep.cover_path.is_none() && alb.cover_path.is_some() {
                    rep.cover_path = alb.cover_path;
                }
                if rep.cover_url.is_none() && alb.cover_url.is_some() {
                    rep.cover_url = alb.cover_url;
                }
                if rep.release_year.is_none() && alb.release_year.is_some() {
                    rep.release_year = alb.release_year;
                }
                if rep.release_date.is_none() && alb.release_date.is_some() {
                    rep.release_date = alb.release_date;
                }
                if rep.avg_dr14.is_none() && alb.avg_dr14.is_some() {
                    rep.avg_dr14 = alb.avg_dr14;
                }
                if rep.avg_lufs.is_none() && alb.avg_lufs.is_some() {
                    rep.avg_lufs = alb.avg_lufs;
                }
                let display_artist = rep
                    .album_artist
                    .as_deref()
                    .or(alb.album_artist.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Various Artists")
                    .to_string();
                rep.artist_name = display_artist.clone();
                if rep.album_artist.is_none() {
                    rep.album_artist = Some(display_artist);
                }
                rep.quality_summary = if rep.hires_count > 0 && rep.mp3_count == 0 {
                    let bits = rep.max_bit_depth.unwrap_or(24).max(24);
                    let khz = (rep.max_sample_rate.unwrap_or(96000) + 500) / 1000;
                    format!("{}·{}", bits, khz)
                } else if rep.flac_count > 0 && rep.mp3_count == 0 {
                    "FLAC".to_string()
                } else if rep.wav_count > 0 && rep.mp3_count == 0 {
                    "WAV".to_string()
                } else if rep.mp3_count > 0 && (rep.flac_count + rep.wav_count) == 0 {
                    "MP3".to_string()
                } else if rep.mp3_count > 0 {
                    "MIXED".to_string()
                } else if !rep.primary_codec.is_empty() {
                    rep.primary_codec.to_ascii_uppercase()
                } else {
                    "—".to_string()
                };
            } else {
                let key = gk.clone();
                let mut rep = alb;
                rep.grouped_album_ids = vec![rep.id];
                let idx = grouped_albums.len();
                group_idx_by_key.insert(key, idx);
                grouped_albums.push(rep);
            }
        } else {
            grouped_albums.push(alb);
        }
    }

    let q_lc = q.trim().to_ascii_lowercase();
    let mut filtered = if q_lc.is_empty() {
        grouped_albums
    } else {
        grouped_albums
            .into_iter()
            .filter(|a| {
                a.title.to_ascii_lowercase().contains(&q_lc)
                    || a.artist_name.to_ascii_lowercase().contains(&q_lc)
            })
            .collect()
    };

    match sort {
        "alpha" => {
            filtered.sort_by(|a, b| {
                a.title
                    .to_ascii_lowercase()
                    .cmp(&b.title.to_ascii_lowercase())
                    .then_with(|| {
                        a.artist_name
                            .to_ascii_lowercase()
                            .cmp(&b.artist_name.to_ascii_lowercase())
                    })
            });
        }
        "year" => {
            filtered.sort_by(|a, b| match (b.release_year, a.release_year) {
                (Some(by), Some(ay)) => by
                    .cmp(&ay)
                    .then_with(|| a.title.to_ascii_lowercase().cmp(&b.title.to_ascii_lowercase())),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => a.title.to_ascii_lowercase().cmp(&b.title.to_ascii_lowercase()),
            });
        }
        "incomplete" => {
            filtered.sort_by(|a, b| {
                let a_miss = if !a.artist_is_local_only {
                    a.expected_tracks
                        .unwrap_or(0)
                        .saturating_sub(a.effective_owned_tracks)
                } else {
                    0
                };
                let b_miss = if !b.artist_is_local_only {
                    b.expected_tracks
                        .unwrap_or(0)
                        .saturating_sub(b.effective_owned_tracks)
                } else {
                    0
                };
                let a_inc = a_miss > 0;
                let b_inc = b_miss > 0;
                b_inc
                    .cmp(&a_inc)
                    .then_with(|| b_miss.cmp(&a_miss))
                    .then_with(|| b.latest_mtime.cmp(&a.latest_mtime))
            });
        }
        _ => {
            filtered.sort_by(|a, b| {
                b.latest_mtime
                    .cmp(&a.latest_mtime)
                    .then_with(|| a.title.to_ascii_lowercase().cmp(&b.title.to_ascii_lowercase()))
            });
        }
    }

    if let Some(lim) = limit {
        filtered.truncate(lim);
    }

    Ok(filtered)
}

pub async fn list_albums(
    State(st): State<AppState>,
    Query(query): Query<AlbumsQuery>,
) -> Result<Json<Vec<LocalAlbumSummary>>, ApiError> {
    let q = query.q.unwrap_or_default();
    let sort = query.sort.unwrap_or_else(|| "recent".to_string());
    let limit = query.limit;
    let albums = st
        .db
        .run_read(move |conn| query_library_albums(conn, &q, &sort, limit))
        .await?;
    Ok(Json(albums))
}

pub async fn get_album_detail(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (album, tracks) = st
        .db
        .run_read(move |conn| {
            let album = conn.query_row(
                "SELECT al.id, al.artist_id, ar.display_name, al.folder_path, al.title,
                        al.catalog_provider, al.catalog_id, al.release_type, al.release_year,
                        al.expected_tracks, al.owned_tracks, al.cover_path, al.cover_url, al.auto_fill,
                        al.album_artist, al.group_key, al.release_date
                 FROM local_albums al
                 JOIN local_artists ar ON ar.id = al.artist_id
                 WHERE al.id = ?1",
                params![id],
                |r| {
                    Ok(LocalAlbum {
                        id: r.get(0)?,
                        artist_id: r.get(1)?,
                        artist_name: r.get(2)?,
                        folder_path: r.get(3)?,
                        title: r.get(4)?,
                        catalog_provider: r.get(5)?,
                        catalog_id: r.get(6)?,
                        release_type: r.get(7)?,
                        release_year: r.get(8)?,
                        release_date: r.get(16)?,
                        expected_tracks: r.get(9)?,
                        owned_tracks: r.get(10)?,
                        cover_path: r.get(11)?,
                        cover_url: r.get(12)?,
                        auto_fill: r.get::<_, i64>(13)? != 0,
                        effective_owned_tracks: None,
                        paired_album_ids: vec![],
                        album_artist: r.get(14)?,
                        group_key: r.get(15)?,
                        grouped_album_ids: vec![],
                    })
                },
            )?;
            let mut album = album;
            let track_album_ids: Vec<i64> = if let Some(ref gk) = album.group_key {
                let mut st_grp = conn.prepare(
                    "SELECT id, owned_tracks FROM local_albums WHERE group_key = ?1",
                )?;
                let grp_rows = st_grp.query_map(params![gk], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
                })?;
                let mut gids = Vec::new();
                let mut total_owned = 0i64;
                for (gid, cnt) in grp_rows.flatten() {
                    gids.push(gid);
                    total_owned += cnt;
                }
                if gids.len() > 1 {
                    album.owned_tracks = total_owned;
                    album.artist_name = album
                        .album_artist
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Various Artists")
                        .to_string();
                }
                album.grouped_album_ids = gids.clone();
                gids
            } else {
                vec![id]
            };
            let (pair_map, _) = load_all_album_pairs(conn).unwrap_or_default();
            if let Some(pairs) = pair_map.get(&album.id) {
                let mut pids = Vec::with_capacity(pairs.len());
                let mut extra = 0i64;
                for (pid, _) in pairs {
                    pids.push(*pid);
                    if let Ok(cnt) = conn.query_row(
                        "SELECT owned_tracks FROM local_albums WHERE id = ?1",
                        params![pid],
                        |r| r.get::<_, i64>(0),
                    ) {
                        extra += cnt;
                    }
                }
                album.effective_owned_tracks = Some(album.owned_tracks + extra);
                album.paired_album_ids = pids;
            } else {
                album.effective_owned_tracks = Some(album.owned_tracks);
            }

            let placeholders = track_album_ids
                .iter()
                .map(|_| "?")
                .collect::<Vec<_>>()
                .join(", ");
            let tracks_sql = format!(
                "SELECT t.id, t.album_id, t.artist_id, ar.display_name, al.title,
                        t.file_path, t.filename, t.file_size, t.codec, t.bit_depth,
                        t.sample_rate, t.bitrate_kbps, t.duration_ms, t.title,
                        t.track_number, t.disc_number, t.isrc, t.quality_tier, t.audit_json,
                        t.master_ceiling, t.master_ceiling_source, t.integrity_status
                 FROM local_tracks t
                 JOIN local_artists ar ON ar.id = t.artist_id
                 JOIN local_albums al ON al.id = t.album_id
                 WHERE t.album_id IN ({})
                 ORDER BY COALESCE(t.disc_number, 1), COALESCE(t.track_number, 999), t.filename",
                placeholders
            );
            let mut st_tr = conn.prepare(&tracks_sql)?;
            let param_values: Vec<rusqlite::types::Value> = track_album_ids
                .iter()
                .map(|aid| rusqlite::types::Value::Integer(*aid))
                .collect();
            let rows = st_tr.query_map(rusqlite::params_from_iter(param_values), |r| {
                Ok(LocalTrack {
                    id: r.get(0)?,
                    album_id: r.get(1)?,
                    artist_id: r.get(2)?,
                    artist_name: r.get(3)?,
                    album_title: r.get(4)?,
                    file_path: r.get(5)?,
                    filename: r.get(6)?,
                    file_size: r.get(7)?,
                    codec: r.get(8)?,
                    bit_depth: r.get(9)?,
                    sample_rate: r.get(10)?,
                    bitrate_kbps: r.get(11)?,
                    duration_ms: r.get(12)?,
                    title: r.get(13)?,
                    track_number: r.get(14)?,
                    disc_number: r.get(15)?,
                    isrc: r.get(16)?,
                    quality_tier: r.get(17)?,
                    audit_json: r.get(18)?,
                    master_ceiling: r.get(19)?,
                    master_ceiling_source: r.get(20)?,
                    integrity_status: r.get(21)?,
                })
            })?;
            Ok((album, rows.flatten().collect::<Vec<_>>()))
        })
        .await?;
    Ok(Json(serde_json::json!({ "album": album, "tracks": tracks })))
}

#[derive(Deserialize)]
pub struct PatchAlbumBody {
    pub auto_fill: Option<bool>,
}

pub async fn patch_album(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(body): Json<PatchAlbumBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    st.db
        .run(move |conn| {
            if let Some(af) = body.auto_fill {
                conn.execute(
                    "UPDATE local_albums SET auto_fill = ?1 WHERE id = ?2",
                    params![if af { 1 } else { 0 }, id],
                )?;
            }
            Ok(())
        })
        .await?;
    st.catalog.invalidate_local_lookup();
    Ok(Json(serde_json::json!({ "ok": true })))
}

fn load_album_pairs_payload(
    conn: &rusqlite::Connection,
    id: i64,
) -> anyhow::Result<(Vec<PairedAlbumInfo>, Vec<LocalAlbum>)> {
    let artist_id: i64 = conn.query_row(
        "SELECT artist_id FROM local_albums WHERE id = ?1",
        params![id],
        |r| r.get(0),
    )?;

    let (pair_map, _) = load_all_album_pairs(conn).unwrap_or_default();
    let paired_entries = pair_map.get(&id).cloned().unwrap_or_default();
    let mut paired_set = std::collections::HashSet::new();
    let mut pairs = Vec::new();
    for (pid, is_auto) in paired_entries {
        paired_set.insert(pid);
        if let Ok((title, owned)) = conn.query_row(
            "SELECT title, owned_tracks FROM local_albums WHERE id = ?1",
            params![pid],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        ) {
            pairs.push(PairedAlbumInfo {
                album_id: pid,
                title,
                owned_tracks: owned,
                is_auto,
            });
        }
    }

    let mut st_cand = conn.prepare(
        "SELECT al.id, al.artist_id, ar.display_name, al.folder_path, al.title,
                al.catalog_provider, al.catalog_id, al.release_type, al.release_year,
                al.release_date, al.expected_tracks, al.owned_tracks, al.cover_path,
                al.cover_url, al.auto_fill
         FROM local_albums al
         JOIN local_artists ar ON ar.id = al.artist_id
         WHERE al.artist_id = ?1 AND al.id != ?2
         ORDER BY al.title COLLATE NOCASE ASC",
    )?;
    let rows = st_cand.query_map(params![artist_id, id], |r| {
        Ok(LocalAlbum {
            id: r.get(0)?,
            artist_id: r.get(1)?,
            artist_name: r.get(2)?,
            folder_path: r.get(3)?,
            title: r.get(4)?,
            catalog_provider: r.get(5)?,
            catalog_id: r.get(6)?,
            release_type: r.get(7)?,
            release_year: r.get(8)?,
            release_date: r.get(9)?,
            expected_tracks: r.get(10)?,
            owned_tracks: r.get(11)?,
            cover_path: r.get(12)?,
            cover_url: r.get(13)?,
            auto_fill: r.get::<_, i64>(14)? != 0,
            effective_owned_tracks: None,
            paired_album_ids: vec![],
            album_artist: None,
            group_key: None,
            grouped_album_ids: vec![],
        })
    })?;
    let candidates: Vec<LocalAlbum> = rows
        .flatten()
        .filter(|a| !paired_set.contains(&a.id))
        .collect();

    Ok((pairs, candidates))
}

pub async fn get_album_pairs(
    State(st): State<AppState>,
    Path(id): Path<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (pairs, candidates) = st
        .db
        .run_read(move |conn| load_album_pairs_payload(conn, id))
        .await?;
    Ok(Json(serde_json::json!({ "pairs": pairs, "candidates": candidates })))
}

#[derive(Deserialize)]
pub struct PairAlbumBody {
    pub paired_album_id: i64,
}

pub async fn add_album_pair(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Json(body): Json<PairAlbumBody>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (pairs, candidates) = st
        .db
        .run(move |conn| {
            upsert_manual_pair(conn, id, body.paired_album_id)?;
            load_album_pairs_payload(conn, id)
        })
        .await?;
    st.catalog.invalidate_local_lookup();
    Ok(Json(serde_json::json!({ "pairs": pairs, "candidates": candidates })))
}

pub async fn remove_album_pair(
    State(st): State<AppState>,
    Path((id, other_id)): Path<(i64, i64)>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (pairs, candidates) = st
        .db
        .run(move |conn| {
            delete_manual_pair(conn, id, other_id)?;
            load_album_pairs_payload(conn, id)
        })
        .await?;
    st.catalog.invalidate_local_lookup();
    Ok(Json(serde_json::json!({ "pairs": pairs, "candidates": candidates })))
}

// ---------------------------------------------------------------------------
// Dynamic Library Shelves: GET /api/v1/library/shelves
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OnThisDayAlbumItem {
    pub album_id: i64,
    pub artist_id: i64,
    pub title: String,
    pub artist_name: String,
    pub release_date: String,
    pub release_year: i64,
    pub years_ago: i32,
    pub exact_match: bool,
    pub is_milestone: bool,
    pub cover_path: Option<String>,
    pub cover_url: Option<String>,
    pub owned_tracks: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentlyForgottenItem {
    pub album_id: i64,
    pub artist_id: i64,
    pub title: String,
    pub artist_name: String,
    pub cover_path: Option<String>,
    pub cover_url: Option<String>,
    pub release_year: Option<i64>,
    pub play_count: i64,
    pub last_played_at: i64,
    pub days_since_played: i64,
    pub sample_track_id: Option<i64>,
    pub sample_track_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MissingCoversSummary {
    pub count: usize,
    pub album_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibraryShelvesResponse {
    pub on_this_day: Vec<OnThisDayAlbumItem>,
    pub recently_forgotten: Vec<RecentlyForgottenItem>,
    pub missing_covers: MissingCoversSummary,
}

fn anniversary_day_distance(today: chrono::NaiveDate, month: u32, day: u32) -> Option<i64> {
    use chrono::Datelike as _;
    let mut best: Option<i64> = None;
    for yr in [today.year() - 1, today.year(), today.year() + 1] {
        let clamped_day = if month == 2 && day == 29 && chrono::NaiveDate::from_ymd_opt(yr, 2, 29).is_none() {
            28
        } else {
            day
        };
        if let Some(d) = chrono::NaiveDate::from_ymd_opt(yr, month, clamped_day) {
            let diff = (d - today).num_days().abs();
            best = Some(best.map(|b| b.min(diff)).unwrap_or(diff));
        }
    }
    best
}

fn lookup_cached_album_release_date(
    conn: &rusqlite::Connection,
    provider: &str,
    catalog_id: &str,
) -> Option<String> {
    let key = format!("album_detail:{}:{}", provider.trim().to_ascii_lowercase(), catalog_id.trim());
    let payload: String = conn
        .query_row(
            "SELECT payload_json FROM catalog_cache WHERE cache_key = ?1",
            params![key],
            |r| r.get(0),
        )
        .ok()?;
    let val: serde_json::Value = serde_json::from_str(&payload).ok()?;
    let raw = val.get("album")?.get("release_date")?.as_str()?;
    crate::library::scanner::parse_iso_release_date(raw)
}

pub fn query_library_shelves(
    conn: &rusqlite::Connection,
    today: chrono::NaiveDate,
    now_ts: i64,
) -> anyhow::Result<LibraryShelvesResponse> {
    use chrono::Datelike as _;

    // 1. Load owned albums for On This Day + Missing Covers
    let mut stmt = conn.prepare(
        "SELECT al.id, al.artist_id, ar.display_name, al.title, al.release_year,
                al.release_date, al.catalog_provider, al.catalog_id,
                al.cover_path, al.cover_url, al.owned_tracks, al.album_artist, al.group_key
         FROM local_albums al
         JOIN local_artists ar ON ar.id = al.artist_id
         WHERE al.owned_tracks > 0",
    )?;

    struct RawAlbum {
        id: i64,
        artist_id: i64,
        artist_name: String,
        title: String,
        release_year: Option<i64>,
        release_date: Option<String>,
        catalog_provider: Option<String>,
        catalog_id: Option<String>,
        cover_path: Option<String>,
        cover_url: Option<String>,
        owned_tracks: i64,
        album_artist: Option<String>,
        group_key: Option<String>,
    }

    let rows = stmt.query_map([], |r| {
        Ok(RawAlbum {
            id: r.get(0)?,
            artist_id: r.get(1)?,
            artist_name: r.get(2)?,
            title: r.get(3)?,
            release_year: r.get(4)?,
            release_date: r.get(5)?,
            catalog_provider: r.get(6)?,
            catalog_id: r.get(7)?,
            cover_path: r.get(8)?,
            cover_url: r.get(9)?,
            owned_tracks: r.get(10)?,
            album_artist: r.get(11)?,
            group_key: r.get(12)?,
        })
    })?;
    let all_albums: Vec<RawAlbum> = rows.flatten().collect();

    // Track which group_keys have a local cover on at least one member album
    let mut group_has_cover: std::collections::HashSet<String> = std::collections::HashSet::new();
    for al in &all_albums {
        if let Some(ref gk) = al.group_key {
            if al.cover_path.as_deref().map(str::trim).is_some_and(|s| !s.is_empty()) {
                group_has_cover.insert(gk.clone());
            }
        }
    }

    let mut missing_cover_ids: Vec<i64> = Vec::new();
    let mut seen_missing_groups: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut exact_otd: Vec<OnThisDayAlbumItem> = Vec::new();
    let mut nearby_otd: Vec<OnThisDayAlbumItem> = Vec::new();
    let mut seen_otd_groups: std::collections::HashSet<String> = std::collections::HashSet::new();

    for al in &all_albums {
        let has_local_cover = al
            .cover_path
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !has_local_cover {
            let skip_grouped = match al.group_key {
                Some(ref gk) => group_has_cover.contains(gk) || !seen_missing_groups.insert(gk.clone()),
                None => false,
            };
            if !skip_grouped {
                missing_cover_ids.push(al.id);
            }
        }

        let resolved_date = al
            .release_date
            .as_deref()
            .and_then(crate::library::scanner::parse_iso_release_date)
            .or_else(|| {
                match (al.catalog_provider.as_deref(), al.catalog_id.as_deref()) {
                    (Some(p), Some(cid)) if !p.trim().is_empty() && !cid.trim().is_empty() => {
                        lookup_cached_album_release_date(conn, p, cid)
                    }
                    _ => None,
                }
            });

        if let Some(rd_str) = resolved_date {
            if let Ok(rel_date) = chrono::NaiveDate::parse_from_str(&rd_str, "%Y-%m-%d") {
                let years_ago = today.year() - rel_date.year();
                if years_ago >= 1 {
                    if let Some(dist) = anniversary_day_distance(today, rel_date.month(), rel_date.day()) {
                        if dist <= 1 {
                            if let Some(ref gk) = al.group_key {
                                if !seen_otd_groups.insert(gk.clone()) {
                                    continue;
                                }
                            }
                            let display_artist = if al.group_key.is_some() {
                                al.album_artist
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or(&al.artist_name)
                                    .to_string()
                            } else {
                                al.artist_name.clone()
                            };
                            let item = OnThisDayAlbumItem {
                                album_id: al.id,
                                artist_id: al.artist_id,
                                title: al.title.clone(),
                                artist_name: display_artist,
                                release_date: rd_str,
                                release_year: rel_date.year() as i64,
                                years_ago,
                                exact_match: dist == 0,
                                is_milestone: years_ago % 5 == 0,
                                cover_path: al.cover_path.clone(),
                                cover_url: al.cover_url.clone(),
                                owned_tracks: al.owned_tracks,
                            };
                            if dist == 0 {
                                exact_otd.push(item);
                            } else {
                                nearby_otd.push(item);
                            }
                        }
                    }
                }
            }
        }
    }

    let mut on_this_day = exact_otd;
    if on_this_day.len() < 3 {
        on_this_day.extend(nearby_otd);
    }
    on_this_day.sort_by(|a, b| {
        let a_tier: u8 = if a.years_ago % 10 == 0 {
            2
        } else if a.years_ago % 5 == 0 {
            1
        } else {
            0
        };
        let b_tier: u8 = if b.years_ago % 10 == 0 {
            2
        } else if b.years_ago % 5 == 0 {
            1
        } else {
            0
        };
        b.exact_match
            .cmp(&a.exact_match)
            .then_with(|| b_tier.cmp(&a_tier))
            .then_with(|| b.years_ago.cmp(&a.years_ago))
            .then_with(|| a.title.to_ascii_lowercase().cmp(&b.title.to_ascii_lowercase()))
    });
    on_this_day.truncate(12);

    // 2. Recently Forgotten: owned albums with meaningful historical plays and 0 plays in last 180 days
    let cutoff_180d = now_ts - 180 * 86_400;
    let mut play_stats: std::collections::HashMap<i64, (i64, i64, i64)> =
        std::collections::HashMap::new(); // album_id -> (play_count, total_ms, last_played_at)

    if let Ok(mut st_pe) = conn.prepare(
        "SELECT COALESCE(pe.local_album_id, t.album_id) AS alb_id,
                COUNT(*) AS play_count,
                COALESCE(SUM(pe.duration_listened_ms), 0) AS total_ms,
                MAX(pe.played_at) AS last_played_at
         FROM play_events pe
         LEFT JOIN local_tracks t ON t.id = pe.local_track_id
         WHERE COALESCE(pe.local_album_id, t.album_id) IS NOT NULL
         GROUP BY alb_id",
    ) {
        if let Ok(rows) = st_pe.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        }) {
            for (alb_id, cnt, ms, last_ts) in rows.flatten() {
                play_stats.insert(alb_id, (cnt, ms, last_ts));
            }
        }
    }

    // Merge album_affinity (both for seeded affinity and to ensure recently played albums are excluded)
    if let Ok(mut st_af) = conn.prepare(
        "SELECT local_album_id, play_count, total_ms, last_played_at
         FROM album_affinity
         WHERE local_album_id IS NOT NULL",
    ) {
        if let Ok(rows) = st_af.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        }) {
            for (alb_id, cnt, ms, last_ts) in rows.flatten() {
                play_stats
                    .entry(alb_id)
                    .and_modify(|e| {
                        e.0 = e.0.max(cnt);
                        e.1 = e.1.max(ms);
                        e.2 = e.2.max(last_ts);
                    })
                    .or_insert((cnt, ms, last_ts));
            }
        }
    }

    let album_by_id: std::collections::HashMap<i64, &RawAlbum> =
        all_albums.iter().map(|a| (a.id, a)).collect();

    let mut recently_forgotten: Vec<RecentlyForgottenItem> = Vec::new();
    let mut seen_rf_groups: std::collections::HashSet<String> = std::collections::HashSet::new();

    for (alb_id, (play_count, total_ms, last_played_at)) in play_stats {
        if last_played_at <= 0 || last_played_at >= cutoff_180d {
            continue;
        }
        if play_count < 2 && total_ms < 180_000 {
            continue;
        }
        let Some(al) = album_by_id.get(&alb_id) else {
            continue;
        };
        if let Some(ref gk) = al.group_key {
            if !seen_rf_groups.insert(gk.clone()) {
                continue;
            }
        }
        // Pick the most-played owned track on this album (fallback: first track)
        let sample: Option<(i64, String)> = conn
            .query_row(
                "SELECT t.id, t.title
                 FROM local_tracks t
                 LEFT JOIN play_events pe ON pe.local_track_id = t.id
                 WHERE t.album_id = ?1
                 GROUP BY t.id
                 ORDER BY COUNT(pe.id) DESC, COALESCE(t.disc_number, 1) ASC, COALESCE(t.track_number, 9999) ASC, t.id ASC
                 LIMIT 1",
                params![alb_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();

        let days_since_played = ((now_ts - last_played_at) / 86_400).max(180);
        let display_artist = if al.group_key.is_some() {
            al.album_artist
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&al.artist_name)
                .to_string()
        } else {
            al.artist_name.clone()
        };

        recently_forgotten.push(RecentlyForgottenItem {
            album_id: al.id,
            artist_id: al.artist_id,
            title: al.title.clone(),
            artist_name: display_artist,
            cover_path: al.cover_path.clone(),
            cover_url: al.cover_url.clone(),
            release_year: al.release_year,
            play_count,
            last_played_at,
            days_since_played,
            sample_track_id: sample.as_ref().map(|(id, _)| *id),
            sample_track_title: sample.map(|(_, t)| t),
        });
    }

    recently_forgotten.sort_by(|a, b| {
        b.play_count
            .cmp(&a.play_count)
            .then_with(|| a.last_played_at.cmp(&b.last_played_at))
            .then_with(|| a.title.to_ascii_lowercase().cmp(&b.title.to_ascii_lowercase()))
    });
    recently_forgotten.truncate(12);

    missing_cover_ids.sort_unstable();
    Ok(LibraryShelvesResponse {
        on_this_day,
        recently_forgotten,
        missing_covers: MissingCoversSummary {
            count: missing_cover_ids.len(),
            album_ids: missing_cover_ids,
        },
    })
}

pub async fn get_library_shelves(
    State(st): State<AppState>,
) -> Result<Json<LibraryShelvesResponse>, ApiError> {
    let today = chrono::Local::now().date_naive();
    let now_ts = chrono::Utc::now().timestamp();
    let shelves = st
        .db
        .run_read(move |conn| query_library_shelves(conn, today, now_ts))
        .await?;
    Ok(Json(shelves))
}

#[cfg(test)]
mod tests {
    use super::query_library_albums;
    use crate::db::Database;

    #[test]
    fn list_albums_sorts_by_recent_mtime_and_incomplete_with_quality_summary() {
        let db = Database::open_in_memory().unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, track_discography, is_local_only, updated_at)
                 VALUES (1, 'Artist A', 'Artist A', 1, 0, 100)",
                [],
            )?;
            // Album 1: 24/96 FLAC, older mtime, complete via paired album 3
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, release_type, release_year, expected_tracks, owned_tracks, updated_at)
                 VALUES (1, 1, 'C:\\Music\\A\\Alpha', 'Alpha', 'album', 2021, 3, 2, 100)",
                [],
            )?;
            // Album 2: MP3, newest mtime, incomplete (expected 10, owned 4)
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, release_type, release_year, expected_tracks, owned_tracks, updated_at)
                 VALUES (2, 1, 'C:\\Music\\A\\Beta', 'Beta', 'album', 2024, 10, 4, 200)",
                [],
            )?;
            // Album 3: CD FLAC paired with Album 1
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, release_type, release_year, expected_tracks, owned_tracks, updated_at)
                 VALUES (3, 1, 'C:\\Music\\A\\Alpha Deluxe', 'Alpha Deluxe', 'album', 2022, 1, 1, 150)",
                [],
            )?;
            conn.execute(
                "INSERT INTO album_pairs (album_a_id, album_b_id, is_auto, created_at) VALUES (1, 3, 1, 100)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, bit_depth, sample_rate, title, updated_at)
                 VALUES (1, 1, 'f1.flac', 'f1.flac', 1000, 1000, 'flac', 24, 96000, 'T1', 100)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, bitrate_kbps, title, updated_at)
                 VALUES (2, 1, 'f2.mp3', 'f2.mp3', 5000, 500, 'mp3', 320, 'T2', 200)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, bit_depth, sample_rate, title, updated_at)
                 VALUES (3, 1, 'f3.flac', 'f3.flac', 2000, 900, 'flac', 16, 44100, 'T3', 150)",
                [],
            )?;

            let recent = query_library_albums(conn, "", "recent", None)?;
            assert_eq!(recent.len(), 3);
            assert_eq!(recent[0].title, "Beta");
            assert_eq!(recent[0].quality_summary, "MP3");
            assert_eq!(recent[1].title, "Alpha Deluxe");
            assert_eq!(recent[1].quality_summary, "FLAC");
            assert_eq!(recent[2].title, "Alpha");
            assert_eq!(recent[2].quality_summary, "24·96");
            // Paired ownership adds Alpha Deluxe's 1 track -> 2 + 1 = 3
            assert_eq!(recent[2].effective_owned_tracks, 3);

            let incomplete = query_library_albums(conn, "", "incomplete", None)?;
            assert_eq!(incomplete[0].title, "Beta");

            let limited = query_library_albums(conn, "", "recent", Some(2))?;
            assert_eq!(limited.len(), 2);

            let searched = query_library_albums(conn, "deluxe", "alpha", None)?;
            assert_eq!(searched.len(), 1);
            assert_eq!(searched[0].id, 3);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn library_shelves_on_this_day_milestones_and_recently_forgotten_180d_cutoff() {
        use super::query_library_shelves;
        use chrono::NaiveDate;

        let db = Database::open_in_memory().unwrap();
        let today = NaiveDate::from_ymd_opt(2026, 7, 17).unwrap();
        let now_ts: i64 = 1_784_246_400; // 2026-07-17T00:00:00Z

        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at)
                 VALUES (1, 'Tame Impala', 'Tame Impala', 1), (2, 'Daft Punk', 'Daft Punk', 1)",
                [],
            )?;
            // Album 1: exact 11y anniversary (non-milestone), has cover
            // Album 2: exact 20y anniversary (milestone!), missing local cover
            // Album 3: ±1 day anniversary (July 18, 10y milestone), has cover
            // Album 4: unrelated date, recently forgotten (played 200d ago)
            // Album 5: played 200d ago AND 10d ago (should NOT appear in recently_forgotten)
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, release_year, release_date, owned_tracks, cover_path, updated_at)
                 VALUES (1, 1, 'C:/M/1', 'Currents', 2015, '2015-07-17', 2, 'C:/M/1/cover.jpg', 100),
                        (2, 2, 'C:/M/2', 'Classic Twenty', 2006, '2006-07-17', 2, NULL, 100),
                        (3, 2, 'C:/M/3', 'Adjacent Ten', 2016, '2016-07-18', 1, 'C:/M/3/cover.jpg', 100),
                        (4, 1, 'C:/M/4', 'Lonerism', 2012, '2012-10-05', 1, 'C:/M/4/cover.jpg', 100),
                        (5, 2, 'C:/M/5', 'Discovery', 2001, '2001-03-07', 1, NULL, 100)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, title, updated_at)
                 VALUES (10, 4, 1, 'C:/M/4/01.flac', '01.flac', 100, 1000, 'flac', 'Endors Toi', 100),
                        (11, 5, 2, 'C:/M/5/01.flac', '01.flac', 100, 1000, 'flac', 'One More Time', 100)",
                [],
            )?;

            // Before any play events, recently_forgotten should be empty cleanly
            let shelves_empty_hist = query_library_shelves(conn, today, now_ts)?;
            assert!(shelves_empty_hist.recently_forgotten.is_empty());
            // Exact matches (2) < 3, so ±1 day album 3 is included after exact matches, with 20y milestone first!
            assert_eq!(shelves_empty_hist.on_this_day.len(), 3);
            assert_eq!(shelves_empty_hist.on_this_day[0].album_id, 2);
            assert_eq!(shelves_empty_hist.on_this_day[0].years_ago, 20);
            assert!(shelves_empty_hist.on_this_day[0].is_milestone);
            assert_eq!(shelves_empty_hist.on_this_day[1].album_id, 1);
            assert_eq!(shelves_empty_hist.on_this_day[2].album_id, 3);
            assert!(!shelves_empty_hist.on_this_day[2].exact_match);
            assert_eq!(shelves_empty_hist.missing_covers.count, 2);
            assert_eq!(shelves_empty_hist.missing_covers.album_ids, vec![2, 5]);

            // Insert play history: Album 4 played 3x at 220 days ago; Album 5 played 220d ago AND 15d ago
            let old_ts = now_ts - 220 * 86_400;
            let recent_ts = now_ts - 15 * 86_400;
            for offset in [0, 300, 600] {
                conn.execute(
                    "INSERT INTO play_events (track_title, artist_name, artist_key, album_title, album_key, local_track_id, local_album_id, local_artist_id, duration_listened_ms, played_at)
                     VALUES ('Endors Toi', 'Tame Impala', 'tame impala', 'Lonerism', 'tame impala::lonerism', 10, 4, 1, 180000, ?1)",
                    rusqlite::params![old_ts + offset],
                )?;
            }
            conn.execute(
                "INSERT INTO play_events (track_title, artist_name, artist_key, album_title, album_key, local_track_id, local_album_id, local_artist_id, duration_listened_ms, played_at)
                 VALUES ('One More Time', 'Daft Punk', 'daft punk', 'Discovery', 'daft punk::discovery', 11, 5, 2, 220000, ?1),
                        ('One More Time', 'Daft Punk', 'daft punk', 'Discovery', 'daft punk::discovery', 11, 5, 2, 220000, ?2)",
                rusqlite::params![old_ts, recent_ts],
            )?;

            let shelves = query_library_shelves(conn, today, now_ts)?;
            assert_eq!(shelves.recently_forgotten.len(), 1);
            assert_eq!(shelves.recently_forgotten[0].album_id, 4);
            assert_eq!(shelves.recently_forgotten[0].play_count, 3);
            assert_eq!(shelves.recently_forgotten[0].sample_track_id, Some(10));
            assert!(shelves.recently_forgotten[0].days_since_played >= 219);
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn query_library_albums_aggregates_dr14_and_lufs_telemetry() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Database::open(&tmp.path().join("telemetry_summary.db")).unwrap();
        let albums = db
            .run(|conn| {
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Daft Punk', 'Daft Punk', 100)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at)
                     VALUES (10, 1, '/tmp/dp/ram', 'Random Access Memories', 2, 100)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO local_tracks (album_id, artist_id, title, file_path, filename, file_size, codec, bit_depth, sample_rate, dr_score, lufs, mtime, updated_at)
                     VALUES (10, 1, 'Give Life Back to Music', '/tmp/dp/ram/01.flac', '01.flac', 32000000, 'flac', 24, 88200, 10.0, -9.4, 100, 100)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO local_tracks (album_id, artist_id, title, file_path, filename, file_size, codec, bit_depth, sample_rate, dr_score, lufs, mtime, updated_at)
                     VALUES (10, 1, 'Instant Crush', '/tmp/dp/ram/02.flac', '02.flac', 35000000, 'flac', 24, 88200, 12.0, -10.6, 100, 100)",
                    [],
                )?;
                super::query_library_albums(conn, "", "recent", Some(10))
            })
            .await
            .unwrap();
        assert_eq!(albums.len(), 1);
        assert_eq!(albums[0].avg_dr14, Some(11.0));
        assert_eq!(albums[0].avg_lufs, Some(-10.0));
    }
}
