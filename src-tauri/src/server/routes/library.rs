use crate::config::thumb_cache_dir;
use crate::db::local_search::{sync_local_album_fts, sync_local_track_fts};
use crate::db::{Database, LibraryStats, LocalAlbum, LocalAlbumSummary, LocalArtist, LocalTrack, PairedAlbumInfo};
use crate::importer::tagger::move_file_to_trash;
use crate::library::duplicates::{
    build_duplicate_groups, compute_audio_file_fingerprint, load_tracks_with_cached_fingerprints,
    record_undo_entry, remove_tracks_from_db, resolve_duplicates, save_track_fingerprint,
    undo_library_trash, DuplicateResolutionItem, DuplicateScanStatus, DuplicatesResponse,
    UndoMovedFileEntry,
};
use crate::library::pairs::{delete_manual_pair, load_all_album_pairs, upsert_manual_pair};
use crate::library::sanitizer::sanitize_windows_component;
use crate::library::scanner::scan_library;
use crate::server::is_direct_local_request;
use crate::server::routes::audit::OptionalPeerAddr;
use crate::server::state::{ApiError, AppState};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use image::codecs::jpeg::JpegEncoder;
use image::ExtendedColorType;
use lofty::config::WriteOptions;
use lofty::file::TaggedFileExt;
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey, Tag, TagExt};
use md5::{Digest, Md5};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::SeekFrom;
use std::path::{Path as FsPath, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const MAX_THUMB_CACHE_BYTES: u64 = 200 * 1024 * 1024; // 200 MiB LRU cap
const STREAM_CHUNK_BYTES: usize = 64 * 1024; // 64 KiB async streaming chunks

pub fn snap_artwork_size(size: u32) -> u32 {
    if size <= 128 {
        128
    } else if size <= 320 {
        320
    } else if size <= 640 {
        640
    } else {
        1024
    }
}

pub fn enforce_thumb_cache_cap(cache_dir: &std::path::Path, max_bytes: u64) {
    let Ok(rd) = std::fs::read_dir(cache_dir) else {
        return;
    };
    let mut files: Vec<(std::path::PathBuf, u64, std::time::SystemTime)> = Vec::new();
    let mut total: u64 = 0;
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            let len = meta.len();
            let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            total = total.saturating_add(len);
            files.push((path, len, mtime));
        }
    }
    if total <= max_bytes {
        return;
    }
    files.sort_by_key(|(_, _, mtime)| *mtime);
    for (path, len, _) in files {
        if total <= max_bytes {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

pub async fn get_stats(State(st): State<AppState>) -> Result<Json<LibraryStats>, ApiError> {
    let lib_path = st.cfg.read().unwrap().library_path.clone();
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
    let cfg = st.cfg.read().unwrap().clone();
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

pub async fn search_local_tracks(
    State(st): State<AppState>,
    Query(query): Query<ArtistsQuery>,
) -> Result<Json<Vec<LocalTrack>>, ApiError> {
    let q = query.q.unwrap_or_default().trim().to_string();
    if q.is_empty() {
        return Ok(Json(vec![]));
    }
    let tracks = st
        .db
        .run_read(move |conn| search_local_tracks_db(conn, &q))
        .await?;
    Ok(Json(tracks))
}

pub(crate) fn search_local_tracks_db(
    conn: &rusqlite::Connection,
    q: &str,
) -> anyhow::Result<Vec<LocalTrack>> {
    let hits = crate::db::local_search::search_local_library(conn, q, 0, 0, 50)?;
    let ids: Vec<i64> = hits
        .tracks
        .into_iter()
        .filter_map(|t| t.local_track_id)
        .collect();
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT t.id, t.album_id, t.artist_id, ar.display_name, al.title,
                t.file_path, t.filename, t.file_size, t.codec, t.bit_depth,
                t.sample_rate, t.bitrate_kbps, t.duration_ms, t.title,
                t.track_number, t.disc_number, t.isrc, t.quality_tier, t.audit_json,
                t.master_ceiling, t.master_ceiling_source, t.integrity_status
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id
         WHERE t.id IN ({})",
        ph
    );
    let mut stmt = conn.prepare(&sql)?;
    let param_vals: Vec<rusqlite::types::Value> = ids
        .iter()
        .map(|&id| rusqlite::types::Value::Integer(id))
        .collect();
    let rows = stmt.query_map(rusqlite::params_from_iter(param_vals), |r| {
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
    let by_id: HashMap<i64, LocalTrack> = rows.flatten().map(|t| (t.id, t)).collect();
    let mut tracks = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(t) = by_id.get(&id) {
            tracks.push(t.clone());
        }
    }
    Ok(tracks)
}

// ---------------------------------------------------------------------------
// Keyset (Cursor) Pagination for Local Tracks: GET /api/v1/library/tracks/page
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
pub struct TracksPageQuery {
    pub sort: Option<String>,
    pub dir: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
    pub q: Option<String>,
    pub missing_cover: Option<bool>,
    pub year_min: Option<i64>,
    pub year_max: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackPageResponse {
    pub items: Vec<LocalTrack>,
    pub next_cursor: Option<String>,
    pub total_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TrackKeysetCursor {
    sort: String,
    dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    s: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    n: Option<i64>,
    id: i64,
}

fn hex_encode_bytes(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{:02x}", b);
    }
    out
}

fn hex_decode_bytes(hex: &str) -> Option<Vec<u8>> {
    let trimmed = hex.trim();
    if trimmed.is_empty() || trimmed.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(trimmed.len() / 2);
    for i in (0..trimmed.len()).step_by(2) {
        let byte = u8::from_str_radix(&trimmed[i..i + 2], 16).ok()?;
        out.push(byte);
    }
    Some(out)
}

fn encode_track_cursor(cursor: &TrackKeysetCursor) -> Option<String> {
    let bytes = serde_json::to_vec(cursor).ok()?;
    Some(hex_encode_bytes(&bytes))
}

fn decode_track_cursor(raw: &str) -> Option<TrackKeysetCursor> {
    let bytes = hex_decode_bytes(raw)?;
    serde_json::from_slice(&bytes).ok()
}

fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('%');
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out.push('%');
    out
}

pub fn query_tracks_page(
    conn: &rusqlite::Connection,
    query: &TracksPageQuery,
) -> anyhow::Result<TrackPageResponse> {
    let sort_key = match query
        .sort
        .as_deref()
        .map(str::trim)
        .unwrap_or("recent")
        .to_ascii_lowercase()
        .as_str()
    {
        "title" => "title",
        "artist" => "artist",
        "album" => "album",
        "duration" => "duration",
        _ => "recent",
    };

    let dir_key = match query
        .dir
        .as_deref()
        .map(str::trim)
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("asc") => "asc",
        Some("desc") => "desc",
        _ => {
            if sort_key == "recent" {
                "desc"
            } else {
                "asc"
            }
        }
    };

    let limit = query.limit.unwrap_or(100).clamp(1, 250);
    let is_numeric_sort = matches!(sort_key, "recent" | "duration");
    let sort_expr = match sort_key {
        "title" => "LOWER(t.title)",
        "artist" => "LOWER(ar.display_name)",
        "album" => "LOWER(al.title)",
        "duration" => "COALESCE(t.duration_ms, 0)",
        _ => "t.mtime",
    };

    let mut base_clauses: Vec<String> = Vec::new();
    let mut base_params: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(q_raw) = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let pat = escape_like_pattern(&q_raw.to_ascii_lowercase());
        base_clauses.push(
            "(LOWER(t.title) LIKE ? ESCAPE '\\' OR LOWER(ar.display_name) LIKE ? ESCAPE '\\' OR LOWER(al.title) LIKE ? ESCAPE '\\')".to_string(),
        );
        base_params.push(rusqlite::types::Value::Text(pat.clone()));
        base_params.push(rusqlite::types::Value::Text(pat.clone()));
        base_params.push(rusqlite::types::Value::Text(pat));
    }

    if query.missing_cover == Some(true) {
        base_clauses.push("COALESCE(TRIM(al.cover_path), '') = ''".to_string());
    }
    if let Some(ymin) = query.year_min {
        base_clauses.push("al.release_year >= ?".to_string());
        base_params.push(rusqlite::types::Value::Integer(ymin));
    }
    if let Some(ymax) = query.year_max {
        base_clauses.push("al.release_year <= ?".to_string());
        base_params.push(rusqlite::types::Value::Integer(ymax));
    }

    let base_where = if base_clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", base_clauses.join(" AND "))
    };

    let count_sql = format!(
        "SELECT COUNT(*)
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id{}",
        base_where
    );
    let total_count: i64 = conn.query_row(
        &count_sql,
        rusqlite::params_from_iter(base_params.iter().cloned()),
        |r| r.get(0),
    )?;

    let mut page_clauses = base_clauses;
    let mut page_params = base_params;

    if let Some(raw_cursor) = query.cursor.as_deref().filter(|s| !s.trim().is_empty()) {
        if let Some(cur) = decode_track_cursor(raw_cursor) {
            if cur.sort == sort_key && cur.dir == dir_key {
                let cmp = if dir_key == "asc" { ">" } else { "<" };
                if is_numeric_sort {
                    if let Some(nv) = cur.n {
                        page_clauses.push(format!(
                            "(({expr} {cmp} ?) OR ({expr} = ? AND t.id {cmp} ?))",
                            expr = sort_expr,
                            cmp = cmp
                        ));
                        page_params.push(rusqlite::types::Value::Integer(nv));
                        page_params.push(rusqlite::types::Value::Integer(nv));
                        page_params.push(rusqlite::types::Value::Integer(cur.id));
                    }
                } else if let Some(sv) = cur.s {
                    page_clauses.push(format!(
                        "(({expr} {cmp} ?) OR ({expr} = ? AND t.id {cmp} ?))",
                        expr = sort_expr,
                        cmp = cmp
                    ));
                    page_params.push(rusqlite::types::Value::Text(sv.clone()));
                    page_params.push(rusqlite::types::Value::Text(sv));
                    page_params.push(rusqlite::types::Value::Integer(cur.id));
                }
            }
        }
    }

    let page_where = if page_clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", page_clauses.join(" AND "))
    };
    let dir_sql = if dir_key == "asc" { "ASC" } else { "DESC" };
    let select_sql = format!(
        "SELECT t.id, t.album_id, t.artist_id, ar.display_name, al.title,
                t.file_path, t.filename, t.file_size, t.codec, t.bit_depth,
                t.sample_rate, t.bitrate_kbps, t.duration_ms, t.title,
                t.track_number, t.disc_number, t.isrc, t.quality_tier, t.audit_json,
                t.master_ceiling, t.master_ceiling_source, t.integrity_status, t.mtime
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id
         {where_clause}
         ORDER BY {sort_expr} {dir_sql}, t.id {dir_sql}
         LIMIT ?",
        where_clause = page_where,
        sort_expr = sort_expr,
        dir_sql = dir_sql
    );
    page_params.push(rusqlite::types::Value::Integer((limit + 1) as i64));

    let mut stmt = conn.prepare(&select_sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(page_params), |r| {
        let track = LocalTrack {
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
        };
        let mtime: i64 = r.get(22)?;
        Ok((track, mtime))
    })?;

    let mut collected: Vec<(LocalTrack, i64)> = rows.flatten().collect();
    let has_more = collected.len() > limit;
    if has_more {
        collected.truncate(limit);
    }

    let next_cursor = if has_more {
        collected.last().and_then(|(last_track, last_mtime)| {
            let cur = match sort_key {
                "title" => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: Some(last_track.title.to_ascii_lowercase()),
                    n: None,
                    id: last_track.id,
                },
                "artist" => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: Some(last_track.artist_name.to_ascii_lowercase()),
                    n: None,
                    id: last_track.id,
                },
                "album" => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: Some(last_track.album_title.to_ascii_lowercase()),
                    n: None,
                    id: last_track.id,
                },
                "duration" => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: None,
                    n: Some(last_track.duration_ms.unwrap_or(0)),
                    id: last_track.id,
                },
                _ => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: None,
                    n: Some(*last_mtime),
                    id: last_track.id,
                },
            };
            encode_track_cursor(&cur)
        })
    } else {
        None
    };

    let items = collected.into_iter().map(|(t, _)| t).collect();
    Ok(TrackPageResponse {
        items,
        next_cursor,
        total_count,
    })
}

pub async fn list_tracks_page(
    State(st): State<AppState>,
    Query(query): Query<TracksPageQuery>,
) -> Result<Json<TrackPageResponse>, ApiError> {
    let page = st
        .db
        .run_read(move |conn| query_tracks_page(conn, &query))
        .await?;
    Ok(Json(page))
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

#[derive(Deserialize)]
pub struct ArtworkQuery {
    pub size: Option<u32>,
}

pub fn resize_image_bytes_to_jpeg(raw: &[u8], max_dim: u32, quality: u8) -> anyhow::Result<Vec<u8>> {
    let img = image::load_from_memory(raw)?;
    let resized = if img.width() > max_dim || img.height() > max_dim {
        img.thumbnail(max_dim, max_dim)
    } else {
        img
    };
    let rgb = resized.to_rgb8();
    let mut out = Vec::new();
    let mut enc = JpegEncoder::new_with_quality(&mut out, quality);
    enc.encode(rgb.as_raw(), rgb.width(), rgb.height(), ExtendedColorType::Rgb8)?;
    Ok(out)
}

pub fn invalidate_album_thumb_cache(album_id: i64) {
    let cache_dir = thumb_cache_dir();
    let prefix = format!("album_{}_", album_id);
    if let Ok(rd) = std::fs::read_dir(&cache_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(&prefix) {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

async fn serve_artwork_with_thumb_cache(
    kind: &str,
    id: i64,
    source_key: &str,
    raw_bytes: Vec<u8>,
    raw_mime: String,
    size_opt: Option<u32>,
    req_headers: &HeaderMap,
) -> Response {
    let clamped_size = size_opt.map(snap_artwork_size);
    let mut hasher = Md5::new();
    hasher.update(kind.as_bytes());
    hasher.update(id.to_le_bytes());
    hasher.update(source_key.as_bytes());
    hasher.update(clamped_size.unwrap_or(0).to_le_bytes());
    hasher.update((raw_bytes.len() as u64).to_le_bytes());
    let hash_hex = format!("{:x}", hasher.finalize());
    let etag = format!("\"{}\"", hash_hex);

    if let Some(inm) = req_headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
        if inm.trim() == etag || inm.contains(&hash_hex) {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::ETAG, etag)
                .header(
                    header::CACHE_CONTROL,
                    if clamped_size.is_some() {
                        "public, max-age=604800, immutable"
                    } else {
                        "public, max-age=3600"
                    },
                )
                .body(Body::empty())
                .unwrap();
        }
    }

    if let Some(max_dim) = clamped_size {
        let cache_dir = thumb_cache_dir();
        let cache_path = cache_dir.join(format!("{}_{}_{}_{}.jpg", kind, id, max_dim, &hash_hex[..12]));
        if let Ok(cached_bytes) = tokio::fs::read(&cache_path).await {
            if !cached_bytes.is_empty() {
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "image/jpeg")
                    .header(header::ETAG, etag)
                    .header(header::CACHE_CONTROL, "public, max-age=604800, immutable")
                    .body(Body::from(cached_bytes))
                    .unwrap();
            }
            let _ = tokio::fs::remove_file(&cache_path).await;
        }

        let raw_clone = raw_bytes.clone();
        let encoded = tokio::task::spawn_blocking(move || resize_image_bytes_to_jpeg(&raw_clone, max_dim, 84))
            .await
            .ok()
            .and_then(|r| r.ok());

        if let Some(jpeg_bytes) = encoded {
            if !jpeg_bytes.is_empty() {
                let _ = tokio::fs::create_dir_all(&cache_dir).await;
                static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
                let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let tmp_path = cache_dir.join(format!(
                    ".{}_{}_{}_{}.{}.{}.tmp",
                    kind,
                    id,
                    max_dim,
                    &hash_hex[..12],
                    std::process::id(),
                    seq
                ));
                if tokio::fs::write(&tmp_path, &jpeg_bytes).await.is_ok() {
                    if tokio::fs::rename(&tmp_path, &cache_path).await.is_err() {
                        let _ = tokio::fs::remove_file(&tmp_path).await;
                    } else {
                        static THUMB_WRITES: AtomicU64 = AtomicU64::new(0);
                        if THUMB_WRITES
                            .fetch_add(1, Ordering::Relaxed)
                            .is_multiple_of(50)
                        {
                            let cap_dir = cache_dir.clone();
                            tokio::task::spawn_blocking(move || {
                                enforce_thumb_cache_cap(&cap_dir, MAX_THUMB_CACHE_BYTES);
                            });
                        }
                    }
                }
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "image/jpeg")
                    .header(header::ETAG, etag)
                    .header(header::CACHE_CONTROL, "public, max-age=604800, immutable")
                    .body(Body::from(jpeg_bytes))
                    .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
            }
        }
    }

    build_raw_artwork_response(raw_bytes, &raw_mime, &etag)
}

pub(crate) fn sanitize_mime_header(raw_mime: &str) -> HeaderValue {
    if raw_mime.is_empty() {
        return HeaderValue::from_static("application/octet-stream");
    }
    HeaderValue::from_str(raw_mime)
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"))
}

pub(crate) fn build_raw_artwork_response(
    raw_bytes: Vec<u8>,
    raw_mime: &str,
    etag: &str,
) -> Response {
    let content_type = sanitize_mime_header(raw_mime);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, "public, max-age=3600")
        .body(Body::from(raw_bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub async fn artwork_artist(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Query(query): Query<ArtworkQuery>,
    headers: HeaderMap,
) -> Response {
    let info = st
        .db
        .run_read(move |conn| {
            let banner: Option<String> = conn
                .query_row(
                    "SELECT banner_path FROM local_artists WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .ok()
                .flatten();
            if let Some(bp) = banner {
                return Ok((Some(bp), None));
            }
            let first_alb: Option<(Option<String>, String)> = conn
                .query_row(
                    "SELECT al.cover_path, t.file_path
                     FROM local_albums al
                     JOIN local_tracks t ON t.album_id = al.id
                     WHERE al.artist_id = ?1
                     ORDER BY (al.cover_path IS NULL) ASC, al.id ASC
                     LIMIT 1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .ok();
            Ok((first_alb.as_ref().and_then(|x| x.0.clone()), first_alb.map(|x| x.1)))
        })
        .await;

    if let Ok((Some(img_path), _)) = &info {
        if let Ok(bytes) = tokio::fs::read(img_path).await {
            let mime = mime_guess::from_path(img_path).first_or_octet_stream();
            return serve_artwork_with_thumb_cache(
                "artist",
                id,
                img_path,
                bytes,
                mime.as_ref().to_string(),
                query.size,
                &headers,
            )
            .await;
        }
    }
    if let Ok((_, Some(track_path))) = info {
        if let Some((bytes, mime)) = extract_embedded_cover(&track_path).await {
            return serve_artwork_with_thumb_cache(
                "artist",
                id,
                &track_path,
                bytes,
                mime,
                query.size,
                &headers,
            )
            .await;
        }
    }
    StatusCode::NOT_FOUND.into_response()
}

pub async fn artwork_album(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    Query(query): Query<ArtworkQuery>,
    headers: HeaderMap,
) -> Response {
    let info = st
        .db
        .run_read(move |conn| {
            let cover_path: Option<String> = conn
                .query_row(
                    "SELECT cover_path FROM local_albums WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .ok()
                .flatten();
            let first_track: Option<String> = conn
                .query_row(
                    "SELECT file_path FROM local_tracks WHERE album_id = ?1 LIMIT 1",
                    params![id],
                    |r| r.get(0),
                )
                .ok();
            Ok((cover_path, first_track))
        })
        .await;

    if let Ok((Some(cp), _)) = &info {
        if let Ok(bytes) = tokio::fs::read(cp).await {
            let mime = mime_guess::from_path(cp).first_or_octet_stream();
            return serve_artwork_with_thumb_cache(
                "album",
                id,
                cp,
                bytes,
                mime.as_ref().to_string(),
                query.size,
                &headers,
            )
            .await;
        }
    }
    if let Ok((_, Some(track_path))) = info {
        if let Some((bytes, mime)) = extract_embedded_cover(&track_path).await {
            return serve_artwork_with_thumb_cache(
                "album",
                id,
                &track_path,
                bytes,
                mime,
                query.size,
                &headers,
            )
            .await;
        }
    }
    StatusCode::NOT_FOUND.into_response()
}

/// Formats a Windows `explorer.exe` raw argument `/select,"<clean_path>"` safely:
/// normalizes `/` to `\`, strips extended-length `\\?\` prefixes, and rejects
/// embedded quotes or control characters so spaces, brackets, and Unicode work reliably.
pub fn format_windows_explorer_select_arg(raw_path: &str) -> Result<String, &'static str> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err("Empty path");
    }
    if trimmed.contains('"')
        || trimmed.contains('\0')
        || trimmed.contains('\r')
        || trimmed.contains('\n')
    {
        return Err("Path contains unsafe characters for Windows Explorer");
    }
    let normalized = trimmed.replace('/', "\\");
    let clean = normalized
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{}", rest))
        .or_else(|| normalized.strip_prefix(r"\\?\").map(|s| s.to_string()))
        .unwrap_or(normalized);
    Ok(format!("/select,\"{}\"", clean))
}

#[derive(Deserialize)]
pub struct RevealBody {
    pub album_id: Option<i64>,
    pub track_id: Option<i64>,
}

pub async fn reveal_in_explorer(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<RevealBody>,
) -> Result<Response, ApiError> {
    let server_port = st.cfg.read().unwrap().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Reveal in Explorer is only available on desktop" })),
        )
            .into_response());
    }

    let lib_root = st.cfg.read().unwrap().library_path.clone();
    let resolved: Option<(String, Option<String>, bool)> = st
        .db
        .run_read(move |conn| {
            if let Some(tid) = body.track_id {
                let p: Option<String> = conn
                    .query_row(
                        "SELECT file_path FROM local_tracks WHERE id = ?1",
                        params![tid],
                        |r| r.get(0),
                    )
                    .ok();
                return Ok(p.map(|s| (s, None, true)));
            }
            if let Some(aid) = body.album_id {
                let p: Option<String> = conn
                    .query_row(
                        "SELECT folder_path FROM local_albums WHERE id = ?1",
                        params![aid],
                        |r| r.get(0),
                    )
                    .ok();
                if let Some(fp) = p {
                    let track_parent: Option<String> = conn
                        .query_row(
                            "SELECT file_path FROM local_tracks WHERE album_id = ?1 LIMIT 1",
                            params![aid],
                            |r| r.get::<_, String>(0),
                        )
                        .ok()
                        .and_then(|tp| {
                            std::path::Path::new(&tp)
                                .parent()
                                .map(|d| d.to_string_lossy().to_string())
                        });
                    return Ok(Some((fp, track_parent, false)));
                }
                return Ok(None);
            }
            Ok(None)
        })
        .await?;

    let Some((primary_raw, fallback_raw, is_file)) = resolved else {
        return Ok((StatusCode::NOT_FOUND, "Target album or track not found").into_response());
    };

    let reveal_outcome = tokio::task::spawn_blocking(
        move || -> Result<String, (StatusCode, String)> {
            let target_raw = if std::path::Path::new(&primary_raw).exists() {
                primary_raw
            } else if let Some(fb) = fallback_raw {
                fb
            } else {
                return Err((StatusCode::NOT_FOUND, "Target path not found on disk".to_string()));
            };

            let root_canon = std::fs::canonicalize(&lib_root)
                .unwrap_or_else(|_| std::path::PathBuf::from(&lib_root));
            let target_canon = std::fs::canonicalize(&target_raw)
                .map_err(|e| (StatusCode::NOT_FOUND, e.to_string()))?;
            if !target_canon.starts_with(&root_canon) {
                return Err((
                    StatusCode::FORBIDDEN,
                    "Path is outside configured library".to_string(),
                ));
            }

            #[cfg(target_os = "windows")]
            let display_path = {
                use std::os::windows::process::CommandExt;
                let raw = target_canon.to_string_lossy();
                let normalized = raw.replace('/', "\\");
                let clean = normalized
                    .strip_prefix(r"\\?\UNC\")
                    .map(|rest| format!(r"\\{}", rest))
                    .or_else(|| normalized.strip_prefix(r"\\?\").map(|s| s.to_string()))
                    .unwrap_or(normalized);
                if clean.contains('"')
                    || clean.contains('\0')
                    || clean.contains('\r')
                    || clean.contains('\n')
                {
                    return Err((
                        StatusCode::BAD_REQUEST,
                        "Path contains unsupported quote or control characters".to_string(),
                    ));
                }
                let mut cmd = std::process::Command::new("explorer.exe");
                if is_file {
                    let select_arg = format_windows_explorer_select_arg(&clean)
                        .map_err(|msg| (StatusCode::BAD_REQUEST, msg.to_string()))?;
                    cmd.raw_arg(select_arg);
                } else {
                    cmd.raw_arg(format!("\"{}\"", clean));
                }
                let _ = cmd.spawn();
                clean
            };

            #[cfg(target_os = "linux")]
            let display_path = {
                let encoded_path = target_canon
                    .to_string_lossy()
                    .split('/')
                    .map(|seg| urlencoding::encode(seg).into_owned())
                    .collect::<Vec<_>>()
                    .join("/");
                let file_uri = format!("file://{}", encoded_path);
                let method = if is_file {
                    "org.freedesktop.FileManager1.ShowItems"
                } else {
                    "org.freedesktop.FileManager1.ShowFolders"
                };
                let dbus_ok = std::process::Command::new("dbus-send")
                    .args([
                        "--session",
                        "--dest=org.freedesktop.FileManager1",
                        "--type=method_call",
                        "/org/freedesktop/FileManager1",
                        method,
                        &format!("array:string:{}", file_uri),
                        "string:",
                    ])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);

                if !dbus_ok {
                    let fallback_dir = if is_file {
                        target_canon.parent().unwrap_or(&target_canon)
                    } else {
                        target_canon.as_path()
                    };
                    let _ = std::process::Command::new("xdg-open")
                        .arg(fallback_dir)
                        .spawn();
                }
                target_canon.to_string_lossy().to_string()
            };

            #[cfg(target_os = "macos")]
            let display_path = {
                let mut cmd = std::process::Command::new("open");
                if is_file {
                    cmd.arg("-R");
                }
                cmd.arg(&target_canon);
                let _ = cmd.spawn();
                target_canon.to_string_lossy().to_string()
            };

            Ok(display_path)
        },
    )
    .await
    .map_err(|e| ApiError(e.into()))?;

    match reveal_outcome {
        Ok(path) => Ok(Json(serde_json::json!({ "ok": true, "path": path })).into_response()),
        Err((status, msg)) => Ok((status, msg).into_response()),
    }
}

pub async fn fix_album_cover(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> Result<Response, ApiError> {
    let (server_port, lib_root) = {
        let cfg = st.cfg.read().unwrap();
        (cfg.server_port, cfg.library_path.clone())
    };
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Fix album cover is only available on desktop" })),
        )
            .into_response());
    }

    let row = st
        .db
        .run_read(move |conn| {
            conn.query_row(
                "SELECT al.folder_path, al.title, ar.display_name, al.catalog_provider, al.catalog_id, al.cover_url
                 FROM local_albums al
                 JOIN local_artists ar ON ar.id = al.artist_id
                 WHERE al.id = ?1",
                params![id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, Option<String>>(5)?,
                    ))
                },
            )
            .map_err(anyhow::Error::from)
        })
        .await?;

    let (folder_path, title, artist_name, cat_provider, cat_id, existing_url) = row;
    let folder_check = folder_path.clone();
    let folder_canon = tokio::task::spawn_blocking(move || -> anyhow::Result<PathBuf> {
        let root_canon = std::fs::canonicalize(&lib_root)?;
        let dir_canon = std::fs::canonicalize(&folder_check)?;
        if !dir_canon.starts_with(&root_canon) || !dir_canon.is_dir() {
            anyhow::bail!("Album folder is outside configured library");
        }
        Ok(dir_canon)
    })
    .await
    .map_err(|e| ApiError(e.into()))?;
    let folder_canon = match folder_canon {
        Ok(p) => p,
        Err(e) => {
            return Ok((StatusCode::FORBIDDEN, e.to_string()).into_response());
        }
    };

    let mut resolved_url = existing_url.filter(|u| !u.trim().is_empty());

    if resolved_url.is_none() {
        if let (Some(prov), Some(cid)) = (cat_provider.as_deref(), cat_id.as_deref()) {
            if let Ok(detail) = st.catalog.album_detail(prov, cid).await {
                resolved_url = detail.album.cover_url;
            }
        }
    }

    if resolved_url.is_none() {
        let q = format!("{} {}", artist_name, title);
        if let Ok(search_res) = st.catalog.search(&q).await {
            if let Some(best) = search_res.albums.first() {
                resolved_url = best.cover_url.clone();
            }
        }
    }

    let Some(cover_url) = resolved_url else {
        return Ok((
            StatusCode::NOT_FOUND,
            "No catalog cover artwork found for this release",
        )
            .into_response());
    };

    let (bytes, _mime) = crate::importer::tagger::fetch_validated_cover_bytes(&cover_url)
        .await
        .map_err(ApiError)?;

    // Validate & normalize to a clean high-quality cover.jpg without touching audio or lyrics
    let jpeg_bytes = tokio::task::spawn_blocking(move || resize_image_bytes_to_jpeg(&bytes, 1400, 92))
        .await
        .map_err(|e| ApiError(e.into()))?
        .map_err(ApiError)?;

    let cover_dest = folder_canon.join("cover.jpg");
    let cover_tmp = folder_canon.join(".cover.jpg.tmp");
    tokio::fs::write(&cover_tmp, &jpeg_bytes)
        .await
        .map_err(|e| ApiError(e.into()))?;
    tokio::fs::rename(&cover_tmp, &cover_dest)
        .await
        .map_err(|e| ApiError(e.into()))?;

    let cover_path_str = cover_dest.to_string_lossy().to_string();
    let cp_db = cover_path_str.clone();
    let cu_db = cover_url.clone();
    let now = chrono::Utc::now().timestamp();
    st.db
        .run(move |conn| {
            conn.execute(
                "UPDATE local_albums SET cover_path = ?2, cover_url = COALESCE(cover_url, ?3), updated_at = ?4 WHERE id = ?1",
                params![id, cp_db, cu_db, now],
            )?;
            Ok(())
        })
        .await?;

    let _ = tokio::task::spawn_blocking(move || invalidate_album_thumb_cache(id)).await;

    Ok(Json(serde_json::json!({
        "ok": true,
        "cover_path": cover_path_str,
        "cover_url": cover_url
    }))
    .into_response())
}

async fn extract_embedded_cover(track_path: &str) -> Option<(Vec<u8>, String)> {
    let p = track_path.to_string();
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::task::spawn_blocking(move || {
            let path = std::path::Path::new(&p);
            crate::forensics::integrity::run_parser_guarded("lofty-cover", path, || {
                let tagged = Probe::open(path)?.read()?;
                let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) else {
                    return Ok(None);
                };
                let Some(pic) = tag.pictures().first() else {
                    return Ok(None);
                };
                let mime = pic
                    .mime_type()
                    .map(|m| {
                        sanitize_mime_header(m.as_str())
                            .to_str()
                            .unwrap_or("application/octet-stream")
                            .to_string()
                    })
                    .unwrap_or_else(|| "image/jpeg".to_string());
                Ok(Some((pic.data().to_vec(), mime)))
            })
            .ok()
            .flatten()
        }),
    )
    .await
    .ok()
    .and_then(|res| res.ok())
    .flatten()
}

fn parse_byte_range(range_hdr: &str, total: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = range_hdr.strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if total == 0 {
        return Some(Err(()));
    }
    if start_s.is_empty() {
        let suffix = end_s.parse::<u64>().ok()?;
        if suffix == 0 {
            return Some(Err(()));
        }
        let start = total.saturating_sub(suffix);
        return Some(Ok((start, total - 1)));
    }
    let start = start_s.parse::<u64>().ok()?;
    if start >= total {
        return Some(Err(()));
    }
    let end = if end_s.is_empty() {
        total - 1
    } else {
        end_s.parse::<u64>().ok()?.min(total - 1)
    };
    if start > end {
        return Some(Err(()));
    }
    Some(Ok((start, end)))
}

pub(crate) fn stream_file_body(file: tokio::fs::File, remaining: u64) -> Body {
    let stream = futures_util::stream::unfold((file, remaining), |(mut f, rem)| async move {
        if rem == 0 {
            return None;
        }
        let to_read = (rem as usize).min(STREAM_CHUNK_BYTES);
        let mut buf = vec![0u8; to_read];
        match f.read(&mut buf).await {
            Ok(0) => None,
            Ok(n) => {
                buf.truncate(n);
                Some((
                    Ok::<Vec<u8>, std::io::Error>(buf),
                    (f, rem.saturating_sub(n as u64)),
                ))
            }
            Err(e) => Some((Err(e), (f, 0))),
        }
    });
    Body::from_stream(stream)
}

pub async fn stream_local_track(
    State(st): State<AppState>,
    Path(track_id): Path<i64>,
    headers: HeaderMap,
) -> Response {
    let path_opt: Option<String> = st
        .db
        .run_read(move |conn| {
            let p = conn.query_row(
                "SELECT file_path FROM local_tracks WHERE id = ?1",
                params![track_id],
                |r| r.get::<_, String>(0),
            );
            Ok(p.ok())
        })
        .await
        .ok()
        .flatten();

    let Some(file_path) = path_opt else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mime = mime_guess::from_path(&file_path)
        .first_or_octet_stream()
        .to_string();

    let Ok(mut file) = tokio::fs::File::open(&file_path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(meta) = file.metadata().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let total = meta.len();

    if let Some(range_hdr) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(parsed) = parse_byte_range(range_hdr, total) {
            match parsed {
                Ok((start, end)) => {
                    let len = end - start + 1;
                    if file.seek(SeekFrom::Start(start)).await.is_err() {
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    }
                    return Response::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_TYPE, mime)
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(
                            header::CONTENT_RANGE,
                            format!("bytes {}-{}/{}", start, end, total),
                        )
                        .header(header::CONTENT_LENGTH, len)
                        .body(stream_file_body(file, len))
                        .unwrap();
                }
                Err(()) => {
                    return Response::builder()
                        .status(StatusCode::RANGE_NOT_SATISFIABLE)
                        .header(header::CONTENT_RANGE, format!("bytes */{}", total))
                        .body(Body::empty())
                        .unwrap();
                }
            }
        }
    }

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, total)
        .body(stream_file_body(file, total))
        .unwrap()
}

// ============================================================================
// Acoustic Duplicate Finder, Safe Consolidation, Undo & Batch Library Tools
// ============================================================================

struct DuplicateScanRunningGuard {
    state: std::sync::Arc<crate::server::state::DuplicateScanState>,
}

impl Drop for DuplicateScanRunningGuard {
    fn drop(&mut self) {
        self.state.running.store(false, Ordering::SeqCst);
        if let Ok(mut status) = self.state.status.write() {
            if status.running {
                status.running = false;
                status.current_file = None;
                if status.finished_at.is_none() {
                    status.finished_at = Some(Utc::now().timestamp());
                }
            }
        }
    }
}

pub async fn start_duplicates_scan(
    State(st): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if st
        .duplicate_scan
        .running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        let status = st.duplicate_scan.status.read().unwrap().clone();
        return Ok(Json(serde_json::json!({
            "started": false,
            "already_running": true,
            "status": status,
        })));
    }
    let running_guard = DuplicateScanRunningGuard {
        state: st.duplicate_scan.clone(),
    };

    let initial = DuplicateScanStatus {
        running: true,
        started_at: Some(Utc::now().timestamp()),
        ..Default::default()
    };
    *st.duplicate_scan.status.write().unwrap() = initial.clone();

    let st_bg = st.clone();
    tokio::spawn(async move {
        let _running_guard = running_guard;
        let scan_res: anyhow::Result<()> = async {
            let candidates = st_bg
                .db
                .run_read(|conn| load_tracks_with_cached_fingerprints(conn))
                .await?;
            let total = candidates.len();
            {
                let mut status = st_bg.duplicate_scan.status.write().unwrap();
                status.total = total;
            }
            let _ = st_bg.events.send(serde_json::json!({
                "type": "duplicate_scan_progress",
                "data": st_bg.duplicate_scan.status.read().unwrap().clone(),
            }));

            let mut tracks_out = Vec::with_capacity(total);
            let mut fp_map: HashMap<i64, (Vec<u32>, u32)> = HashMap::new();
            let mut cached_hits = 0usize;
            let mut fingerprinted = 0usize;

            for (idx, cand) in candidates.into_iter().enumerate() {
                let track_id = cand.item.track_id;
                let file_path = PathBuf::from(&cand.item.file_path);
                let file_size = cand.item.file_size;
                let mtime = cand.mtime;
                let duration_ms = cand.item.duration_ms;

                if cand.cached_valid {
                    if let (Some(fp), Some(simhash)) = (cand.cached_fp, cand.cached_simhash) {
                        if !fp.is_empty() {
                            fp_map.insert(track_id, (fp, simhash));
                        }
                    }
                    cached_hits += 1;
                } else if tokio::fs::metadata(&file_path)
                    .await
                    .map(|m| m.is_file())
                    .unwrap_or(false)
                {
                    let path_clone = file_path.clone();
                    let decoded = tokio::time::timeout(
                        std::time::Duration::from_secs(20),
                        tokio::task::spawn_blocking(move || {
                            compute_audio_file_fingerprint(&path_clone)
                        }),
                    )
                    .await;
                    if let Ok(Ok(Ok((raw_fp, simhash, est_dur)))) = decoded {
                        if !raw_fp.is_empty() {
                            let fp_for_db = raw_fp.clone();
                            let dur = duration_ms.or(est_dur);
                            let _ = st_bg
                                .db
                                .run(move |conn| {
                                    save_track_fingerprint(
                                        conn, track_id, file_size, mtime, dur, simhash, &fp_for_db,
                                    )
                                })
                                .await;
                            fp_map.insert(track_id, (raw_fp, simhash));
                            fingerprinted += 1;
                        }
                    }
                }

                let processed = idx + 1;
                if processed % 10 == 0 || processed == total {
                    let snap = {
                        let mut status = st_bg.duplicate_scan.status.write().unwrap();
                        status.processed = processed;
                        status.cached_hits = cached_hits;
                        status.fingerprinted = fingerprinted;
                        status.current_file = Some(cand.item.filename.clone());
                        status.clone()
                    };
                    let _ = st_bg.events.send(serde_json::json!({
                        "type": "duplicate_scan_progress",
                        "data": snap,
                    }));
                }

                tracks_out.push(cand.item);
            }

            let groups = tokio::task::spawn_blocking(move || {
                build_duplicate_groups(&tracks_out, &fp_map)
            })
            .await
            .unwrap_or_default();

            let reclaimable: i64 = groups.iter().map(|g| g.reclaimable_bytes).sum();
            let group_count = groups.len();
            *st_bg.duplicate_scan.groups.write().unwrap() = groups;

            let final_status = {
                let mut status = st_bg.duplicate_scan.status.write().unwrap();
                status.running = false;
                status.processed = total;
                status.cached_hits = cached_hits;
                status.fingerprinted = fingerprinted;
                status.group_count = group_count;
                status.reclaimable_bytes = reclaimable;
                status.current_file = None;
                status.finished_at = Some(Utc::now().timestamp());
                status.last_error = None;
                status.clone()
            };
            st_bg.duplicate_scan.running.store(false, Ordering::SeqCst);
            let _ = st_bg.events.send(serde_json::json!({
                "type": "duplicate_scan_complete",
                "data": final_status,
            }));
            Ok(())
        }
        .await;

        if let Err(e) = scan_res {
            let mut status = st_bg.duplicate_scan.status.write().unwrap();
            status.running = false;
            status.finished_at = Some(Utc::now().timestamp());
            status.last_error = Some(e.to_string());
        }
    });

    Ok(Json(serde_json::json!({
        "started": true,
        "already_running": false,
        "status": initial,
    })))
}

pub async fn get_duplicates(
    State(st): State<AppState>,
) -> Result<Json<DuplicatesResponse>, ApiError> {
    let existing_ids: HashSet<i64> = st
        .db
        .run_read(|conn| {
            let mut stmt = conn.prepare("SELECT id FROM local_tracks")?;
            let rows = stmt.query_map([], |r| r.get::<_, i64>(0))?;
            Ok(rows.flatten().collect())
        })
        .await?;

    let mut status = st.duplicate_scan.status.read().unwrap().clone();
    let cached_groups = st.duplicate_scan.groups.read().unwrap().clone();

    let mut live_groups = Vec::new();
    for mut g in cached_groups {
        g.tracks.retain(|t| existing_ids.contains(&t.track_id));
        if g.tracks.len() >= 2 {
            if !g.tracks.iter().any(|t| t.track_id == g.recommended_keeper_id) {
                g.recommended_keeper_id = g.tracks[0].track_id;
                g.tracks[0].is_recommended_keeper = true;
            }
            g.reclaimable_bytes = g
                .tracks
                .iter()
                .filter(|t| t.track_id != g.recommended_keeper_id)
                .map(|t| t.file_size.max(0))
                .sum();
            live_groups.push(g);
        }
    }

    status.group_count = live_groups.len();
    status.reclaimable_bytes = live_groups.iter().map(|g| g.reclaimable_bytes).sum();

    Ok(Json(DuplicatesResponse {
        status,
        groups: live_groups,
    }))
}

#[derive(Deserialize)]
pub struct ResolveDuplicatesBody {
    pub resolutions: Vec<DuplicateResolutionItem>,
    #[serde(default)]
    pub dry_run: bool,
}

pub async fn resolve_library_duplicates(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<ResolveDuplicatesBody>,
) -> Result<Response, ApiError> {
    let (server_port, lib_root) = {
        let cfg = st.cfg.read().unwrap();
        (cfg.server_port, PathBuf::from(&cfg.library_path))
    };
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Duplicate consolidation is only available on desktop" })),
        )
            .into_response());
    }

    let result = resolve_duplicates(&st.db, &lib_root, body.resolutions, body.dry_run).await?;
    if !body.dry_run && result.moved_count > 0 {
        st.catalog.invalidate_local_lookup();
        let _ = st.events.send(serde_json::json!({
            "type": "library_updated",
            "data": { "reason": "duplicate_resolve", "moved_count": result.moved_count }
        }));
    }
    Ok(Json(result).into_response())
}

#[derive(Deserialize, Default)]
pub struct UndoBody {
    pub undo_id: Option<String>,
}

pub async fn undo_library_action(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    body: Option<Json<UndoBody>>,
) -> Result<Response, ApiError> {
    let (server_port, cfg_snap) = {
        let cfg = st.cfg.read().unwrap();
        (cfg.server_port, cfg.clone())
    };
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Library undo is only available on desktop" })),
        )
            .into_response());
    }

    let req_id = body.and_then(|b| b.undo_id.clone());
    let lib_root = PathBuf::from(&cfg_snap.library_path);
    let result = undo_library_trash(&st.db, &lib_root, req_id).await?;

    if result.restored_count > 0 {
        let _ = scan_library(st.db.clone(), cfg_snap, st.events.clone()).await;
        st.catalog.invalidate_local_lookup();
        let _ = st.events.send(serde_json::json!({
            "type": "library_updated",
            "data": { "reason": "undo_restore", "restored_count": result.restored_count }
        }));
    }

    Ok(Json(result).into_response())
}

#[derive(Deserialize)]
pub struct BatchTrashBody {
    #[serde(default)]
    pub track_ids: Vec<i64>,
    #[serde(default)]
    pub album_ids: Vec<i64>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Serialize)]
pub struct BatchTrashResponse {
    pub dry_run: bool,
    pub undo_id: Option<String>,
    pub track_count: usize,
    pub moved_count: usize,
    pub freed_bytes: i64,
    pub sample_titles: Vec<String>,
    pub errors: Vec<String>,
}

async fn resolve_batch_target_tracks(
    db: &Database,
    track_ids: Vec<i64>,
    album_ids: Vec<i64>,
) -> anyhow::Result<Vec<(i64, i64, String, String, String, String, i64)>> {
    db.run_read(move |conn| {
        let mut id_set: HashSet<i64> = track_ids.into_iter().collect();
        for chunk in album_ids.chunks(500) {
            if chunk.is_empty() {
                continue;
            }
            let ph = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!("SELECT id FROM local_tracks WHERE album_id IN ({})", ph);
            let mut stmt = conn.prepare(&sql)?;
            let params_vals: Vec<rusqlite::types::Value> = chunk
                .iter()
                .map(|&id| rusqlite::types::Value::Integer(id))
                .collect();
            let rows = stmt.query_map(rusqlite::params_from_iter(params_vals), |r| {
                r.get::<_, i64>(0)
            })?;
            for id in rows.flatten() {
                id_set.insert(id);
            }
        }
        if id_set.is_empty() {
            return Ok(Vec::new());
        }
        let mut sorted_ids: Vec<i64> = id_set.into_iter().collect();
        sorted_ids.sort_unstable();
        struct BatchRow {
            id: i64,
            album_id: i64,
            file_path: String,
            title: String,
            artist: String,
            album: String,
            file_size: i64,
            disc: i64,
            track: i64,
        }
        let mut results: Vec<BatchRow> = Vec::with_capacity(sorted_ids.len());
        for chunk in sorted_ids.chunks(500) {
            let ph = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!(
                "SELECT t.id, t.album_id, t.file_path, t.title, ar.display_name, al.title, t.file_size,
                        COALESCE(t.disc_number, 1), COALESCE(t.track_number, 999)
                 FROM local_tracks t
                 JOIN local_artists ar ON ar.id = t.artist_id
                 JOIN local_albums al ON al.id = t.album_id
                 WHERE t.id IN ({})",
                ph
            );
            let mut stmt = conn.prepare(&sql)?;
            let params_vals: Vec<rusqlite::types::Value> = chunk
                .iter()
                .map(|&id| rusqlite::types::Value::Integer(id))
                .collect();
            let rows = stmt.query_map(rusqlite::params_from_iter(params_vals), |r| {
                Ok(BatchRow {
                    id: r.get(0)?,
                    album_id: r.get(1)?,
                    file_path: r.get(2)?,
                    title: r.get(3)?,
                    artist: r.get(4)?,
                    album: r.get(5)?,
                    file_size: r.get(6)?,
                    disc: r.get(7)?,
                    track: r.get(8)?,
                })
            })?;
            results.extend(rows.flatten());
        }
        results.sort_by(|a, b| {
            a.artist
                .to_ascii_lowercase()
                .cmp(&b.artist.to_ascii_lowercase())
                .then_with(|| a.album.to_ascii_lowercase().cmp(&b.album.to_ascii_lowercase()))
                .then_with(|| a.disc.cmp(&b.disc))
                .then_with(|| a.track.cmp(&b.track))
        });
        Ok(results
            .into_iter()
            .map(|r| (r.id, r.album_id, r.file_path, r.title, r.artist, r.album, r.file_size))
            .collect())
    })
    .await
}

pub async fn batch_trash_library(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<BatchTrashBody>,
) -> Result<Response, ApiError> {
    let (server_port, lib_root) = {
        let cfg = st.cfg.read().unwrap();
        (cfg.server_port, PathBuf::from(&cfg.library_path))
    };
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Batch trash is only available on desktop" })),
        )
            .into_response());
    }

    let targets = resolve_batch_target_tracks(&st.db, body.track_ids, body.album_ids).await?;
    let track_count = targets.len();
    let sample_titles: Vec<String> = targets
        .iter()
        .take(8)
        .map(|(_, _, _, title, artist, _, _)| format!("{} — {}", artist, title))
        .collect();

    if body.dry_run || targets.is_empty() {
        let total_bytes: i64 = targets.iter().map(|t| t.6.max(0)).sum();
        return Ok(Json(BatchTrashResponse {
            dry_run: body.dry_run,
            undo_id: None,
            track_count,
            moved_count: 0,
            freed_bytes: total_bytes,
            sample_titles,
            errors: Vec::new(),
        })
        .into_response());
    }

    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let lib_root_move = lib_root.clone();

    let (moved_entries, errors) =
        tokio::task::spawn_blocking(move || -> (Vec<UndoMovedFileEntry>, Vec<String>) {
            let mut moved = Vec::new();
            let mut errs = Vec::new();
            for (tid, _alb_id, file_path, title, artist, album, file_size) in targets {
                let src = PathBuf::from(&file_path);
                if !src.exists() {
                    errs.push(format!("Missing on disk: {}", title));
                    continue;
                }
                match move_file_to_trash(&src, &lib_root_move) {
                    Ok(trash_path) => {
                        moved.push(UndoMovedFileEntry {
                            track_id: tid,
                            title,
                            artist_name: artist,
                            album_title: album,
                            original_path: file_path,
                            trash_path: trash_path.to_string_lossy().to_string(),
                            file_size,
                            copied_sidecars: Vec::new(),
                        });
                    }
                    Err(e) => errs.push(format!("Failed to trash {}: {}", title, e)),
                }
            }
            (moved, errs)
        })
        .await
        .map_err(|e| ApiError(anyhow::anyhow!("batch trash task panicked: {}", e)))?;

    let moved_count = moved_entries.len();
    let freed_bytes: i64 = moved_entries.iter().map(|e| e.file_size.max(0)).sum();
    let removed_ids: Vec<i64> = moved_entries.iter().map(|e| e.track_id).collect();

    let undo_id = if !moved_entries.is_empty() {
        let summary = format!(
            "Moved {} {} to Trash",
            moved_count,
            if moved_count == 1 { "track" } else { "tracks" }
        );
        let entries_db = moved_entries.clone();
        let id = st
            .db
            .run(move |conn| {
                remove_tracks_from_db(conn, &removed_ids)?;
                record_undo_entry(conn, "batch_trash", &summary, &entries_db)
            })
            .await?;
        st.catalog.invalidate_local_lookup();
        let _ = st.events.send(serde_json::json!({
            "type": "library_updated",
            "data": { "reason": "batch_trash", "moved_count": moved_count }
        }));
        Some(id)
    } else {
        None
    };

    Ok(Json(BatchTrashResponse {
        dry_run: false,
        undo_id,
        track_count,
        moved_count,
        freed_bytes,
        sample_titles,
        errors,
    })
    .into_response())
}

#[derive(Deserialize)]
pub struct BatchTagsBody {
    #[serde(default)]
    pub track_ids: Vec<i64>,
    #[serde(default)]
    pub album_ids: Vec<i64>,
    pub genre: Option<String>,
    pub year: Option<u32>,
    pub album_artist: Option<String>,
    #[serde(default)]
    pub dry_run: bool,
}

#[derive(Serialize)]
pub struct BatchTagFileResult {
    pub track_id: i64,
    pub title: String,
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct BatchTagsResponse {
    pub dry_run: bool,
    pub track_count: usize,
    pub updated_count: usize,
    pub failed_count: usize,
    pub fields: Vec<String>,
    pub sample_titles: Vec<String>,
    pub results: Vec<BatchTagFileResult>,
}

/// Safely updates `genre`, `year`, and/or `album_artist` on an audio file inside
/// `library_root` using `lofty`, preserving embedded cover art, audio frames, and any
/// `.lrc`/`.elrc` sidecar files untouched. Returns `(new_mtime, new_file_size)`.
pub fn apply_batch_tag_edit_to_file(
    file_path: &FsPath,
    library_root: &FsPath,
    genre: Option<&str>,
    year: Option<u32>,
    album_artist: Option<&str>,
) -> anyhow::Result<(i64, i64)> {
    let canon_root = std::fs::canonicalize(library_root)?;
    let canon_file = std::fs::canonicalize(file_path)?;
    if !canon_file.starts_with(&canon_root) {
        anyhow::bail!("Refusing to edit tags outside library root");
    }
    if !canon_file.is_file() {
        anyhow::bail!("Target audio path is not a file");
    }

    let mut tagged = Probe::open(&canon_file)?.read()?;
    let tag_type = tagged.primary_tag_type();
    if tagged.primary_tag().is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    if let Some(tag) = tagged.primary_tag_mut() {
        if let Some(g) = genre {
            let trimmed = g.trim();
            if !trimmed.is_empty() {
                tag.set_genre(trimmed.to_string());
            }
        }
        if let Some(y) = year {
            if (1000..=2999).contains(&y) {
                tag.set_year(y);
            }
        }
        if let Some(aa) = album_artist {
            let trimmed = aa.trim();
            if !trimmed.is_empty() {
                tag.insert_text(ItemKey::AlbumArtist, trimmed.to_string());
            }
        }
        tag.save_to_path(&canon_file, WriteOptions::default())?;
    }

    let meta = std::fs::metadata(&canon_file)?;
    let file_size = meta.len() as i64;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or_else(|| Utc::now().timestamp());
    Ok((mtime, file_size))
}

pub async fn batch_edit_tags(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<BatchTagsBody>,
) -> Result<Response, ApiError> {
    let (server_port, lib_root) = {
        let cfg = st.cfg.read().unwrap();
        (cfg.server_port, PathBuf::from(&cfg.library_path))
    };
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Batch tag editing is only available on desktop" })),
        )
            .into_response());
    }

    let genre_clean = body
        .genre
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let album_artist_clean = body
        .album_artist
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let year_clean = body.year.filter(|&y| (1000..=2999).contains(&y));

    let mut fields = Vec::new();
    if let Some(ref g) = genre_clean {
        fields.push(format!("Genre: {}", g));
    }
    if let Some(y) = year_clean {
        fields.push(format!("Year: {}", y));
    }
    if let Some(ref aa) = album_artist_clean {
        fields.push(format!("Album Artist: {}", aa));
    }

    if fields.is_empty() {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Provide at least one field (genre, year, or album_artist)" })),
        )
            .into_response());
    }

    let targets = resolve_batch_target_tracks(&st.db, body.track_ids, body.album_ids).await?;
    let track_count = targets.len();
    let sample_titles: Vec<String> = targets
        .iter()
        .take(8)
        .map(|(_, _, _, title, artist, _, _)| format!("{} — {}", artist, title))
        .collect();

    if body.dry_run || targets.is_empty() {
        return Ok(Json(BatchTagsResponse {
            dry_run: body.dry_run,
            track_count,
            updated_count: 0,
            failed_count: 0,
            fields,
            sample_titles,
            results: Vec::new(),
        })
        .into_response());
    }

    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let genre_bg = genre_clean.clone();
    let aa_bg = album_artist_clean.clone();
    let lib_root_bg = lib_root.clone();

    let per_file = tokio::task::spawn_blocking(
        move || -> Vec<(i64, i64, String, anyhow::Result<(i64, i64)>)> {
            let mut out = Vec::with_capacity(targets.len());
            for (tid, alb_id, file_path, title, _artist, _album, _size) in targets {
                let res = apply_batch_tag_edit_to_file(
                    FsPath::new(&file_path),
                    &lib_root_bg,
                    genre_bg.as_deref(),
                    year_clean,
                    aa_bg.as_deref(),
                );
                out.push((tid, alb_id, title, res));
            }
            out
        },
    )
    .await
    .map_err(|e| ApiError(anyhow::anyhow!("batch tag task panicked: {}", e)))?;

    let mut results = Vec::with_capacity(per_file.len());
    let mut succeeded_updates: Vec<(i64, i64, i64, i64)> = Vec::new(); // (tid, alb_id, mtime, file_size)
    let mut updated_count = 0usize;
    let mut failed_count = 0usize;

    for (tid, alb_id, title, res) in per_file {
        match res {
            Ok((new_mtime, new_size)) => {
                updated_count += 1;
                succeeded_updates.push((tid, alb_id, new_mtime, new_size));
                results.push(BatchTagFileResult {
                    track_id: tid,
                    title,
                    ok: true,
                    error: None,
                });
            }
            Err(e) => {
                failed_count += 1;
                results.push(BatchTagFileResult {
                    track_id: tid,
                    title,
                    ok: false,
                    error: Some(e.to_string()),
                });
            }
        }
    }

    if !succeeded_updates.is_empty() {
        let aa_db = album_artist_clean.clone();
        let genre_db = genre_clean.clone();
        st.db
            .run(move |conn| {
                let tx = conn.transaction()?;
                let now = Utc::now().timestamp();
                let mut touched_albums: HashSet<i64> = HashSet::new();
                for (tid, alb_id, new_mtime, new_size) in succeeded_updates {
                    tx.execute(
                        "UPDATE local_tracks
                         SET mtime = ?1,
                             file_size = ?2,
                             genre = COALESCE(?3, genre),
                             updated_at = ?4
                         WHERE id = ?5",
                        params![new_mtime, new_size, genre_db, now, tid],
                    )?;
                    let _ = sync_local_track_fts(&tx, tid);
                    touched_albums.insert(alb_id);
                }
                for alb_id in touched_albums {
                    if let Some(y) = year_clean {
                        tx.execute(
                            "UPDATE local_albums SET release_year = ?1, updated_at = ?2 WHERE id = ?3",
                            params![y as i64, now, alb_id],
                        )?;
                    }
                    if let Some(ref aa) = aa_db {
                        tx.execute(
                            "UPDATE local_albums SET album_artist = ?1, updated_at = ?2 WHERE id = ?3",
                            params![aa, now, alb_id],
                        )?;
                    }
                    let _ = sync_local_album_fts(&tx, alb_id);
                }
                tx.commit()?;
                Ok(())
            })
            .await?;

        st.catalog.invalidate_local_lookup();
        let _ = st.events.send(serde_json::json!({
            "type": "library_updated",
            "data": { "reason": "batch_tags", "updated_count": updated_count }
        }));
    }

    Ok(Json(BatchTagsResponse {
        dry_run: false,
        track_count,
        updated_count,
        failed_count,
        fields,
        sample_titles,
        results,
    })
    .into_response())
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
    fn resize_image_bytes_to_jpeg_downscales_to_320_max() {
        use image::{ImageBuffer, ImageFormat, Rgb};
        use std::io::Cursor;

        let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_pixel(600, 600, Rgb([212, 168, 83]));
        let mut png_bytes = Vec::new();
        img.write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png).unwrap();

        let jpg = super::resize_image_bytes_to_jpeg(&png_bytes, 320, 84).unwrap();
        let decoded = image::load_from_memory(&jpg).unwrap();
        assert!(decoded.width() <= 320 && decoded.height() <= 320);
        assert_eq!(decoded.width(), 320);
        assert_eq!(decoded.height(), 320);
    }

    #[test]
    fn tracks_page_keyset_pagination_has_no_duplicates_or_skips_across_sorts_and_filters() {
        use super::{query_tracks_page, TracksPageQuery};
        use std::collections::HashSet;

        let db = Database::open_in_memory().unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at)
                 VALUES (1, 'Daft Punk', 'Daft Punk', 1), (2, 'Tame Impala', 'Tame Impala', 1)",
                [],
            )?;
            // Album 1 has local cover; Album 2 lacks local cover
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, release_year, owned_tracks, cover_path, updated_at)
                 VALUES (1, 1, 'C:/M/DP/Discovery', 'Discovery', 2001, 4, 'C:/M/DP/Discovery/cover.jpg', 100),
                        (2, 2, 'C:/M/TI/Currents', 'Currents', 2015, 3, NULL, 200)",
                [],
            )?;
            // Intentionally include ties on title, artist, and mtime to test (sort_col, id) stability
            let seed = [
                (1, 1, 1, "Alpha", 1000, 180_000),
                (2, 1, 1, "Alpha", 1000, 240_000),
                (3, 1, 1, "Bravo", 2000, 210_000),
                (4, 1, 1, "Delta", 3000, 300_000),
                (5, 2, 2, "Charlie", 2000, 210_000),
                (6, 2, 2, "Echo", 4000, 150_000),
                (7, 2, 2, "Foxtrot", 5000, 420_000),
            ];
            for (id, alb_id, art_id, title, mtime, dur) in seed {
                conn.execute(
                    "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, duration_ms, title, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1000, 'flac', ?7, ?8, 100)",
                    rusqlite::params![
                        id,
                        alb_id,
                        art_id,
                        format!("C:/M/{}.flac", id),
                        format!("{}.flac", id),
                        mtime,
                        dur,
                        title
                    ],
                )?;
            }

            // Verify exhaustive paging with limit=2 across title, artist, and recent sorts
            for (sort, dir, expected_ids) in [
                ("title", "asc", vec![1, 2, 3, 5, 4, 6, 7]),
                ("artist", "asc", vec![1, 2, 3, 4, 5, 6, 7]),
                ("recent", "desc", vec![7, 6, 4, 5, 3, 2, 1]),
                ("duration", "asc", vec![6, 1, 3, 5, 2, 4, 7]),
            ] {
                let mut collected_ids = Vec::new();
                let mut cursor: Option<String> = None;
                let mut guard = 0;
                loop {
                    guard += 1;
                    assert!(guard <= 10, "pagination loop should terminate");
                    let page = query_tracks_page(
                        conn,
                        &TracksPageQuery {
                            sort: Some(sort.to_string()),
                            dir: Some(dir.to_string()),
                            cursor: cursor.clone(),
                            limit: Some(2),
                            ..Default::default()
                        },
                    )?;
                    assert_eq!(page.total_count, 7);
                    for item in page.items {
                        collected_ids.push(item.id);
                    }
                    cursor = page.next_cursor;
                    if cursor.is_none() {
                        break;
                    }
                }
                let unique: HashSet<i64> = collected_ids.iter().copied().collect();
                assert_eq!(unique.len(), 7, "no duplicates for sort={sort}");
                assert_eq!(collected_ids, expected_ids, "exact order for sort={sort}");
            }

            // Verify missing_cover + year_min + q filters
            let missing_cov = query_tracks_page(
                conn,
                &TracksPageQuery {
                    missing_cover: Some(true),
                    year_min: Some(2010),
                    limit: Some(10),
                    ..Default::default()
                },
            )?;
            assert_eq!(missing_cov.total_count, 3);
            assert_eq!(missing_cov.items.len(), 3);
            assert!(missing_cov.items.iter().all(|t| t.album_id == 2));

            let searched = query_tracks_page(
                conn,
                &TracksPageQuery {
                    q: Some("alpha".to_string()),
                    sort: Some("title".to_string()),
                    limit: Some(1),
                    ..Default::default()
                },
            )?;
            assert_eq!(searched.total_count, 2);
            assert_eq!(searched.items.len(), 1);
            assert!(searched.next_cursor.is_some());
            let searched_p2 = query_tracks_page(
                conn,
                &TracksPageQuery {
                    q: Some("alpha".to_string()),
                    sort: Some("title".to_string()),
                    cursor: searched.next_cursor,
                    limit: Some(1),
                    ..Default::default()
                },
            )?;
            assert_eq!(searched_p2.items.len(), 1);
            assert_ne!(searched.items[0].id, searched_p2.items[0].id);
            assert!(searched_p2.next_cursor.is_none());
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

    #[test]
    fn batch_lofty_tag_update_preserves_audio_and_lyrics() {
        use lofty::file::{AudioFile, TaggedFileExt};
        use lofty::probe::Probe;
        use lofty::tag::{Accessor, ItemKey};
        use std::io::Write;

        let tmp = tempfile::tempdir().unwrap();
        let album_dir = tmp.path().join("Daft Punk").join("Discovery");
        std::fs::create_dir_all(&album_dir).unwrap();

        let wav_path = album_dir.join("01 - One More Time.wav");
        let lrc_path = album_dir.join("01 - One More Time.lrc");
        let lrc_content = b"[00:02.00] One more time, we're gonna celebrate";
        std::fs::write(&lrc_path, lrc_content).unwrap();

        // Create a valid 1-second 44.1kHz mono PCM WAV file
        let pcm_samples = vec![1024i16; 4410];
        let data_bytes = (pcm_samples.len() * 2) as u32;
        let riff_size = 36 + data_bytes;
        {
            let mut f = std::fs::File::create(&wav_path).unwrap();
            f.write_all(b"RIFF").unwrap();
            f.write_all(&riff_size.to_le_bytes()).unwrap();
            f.write_all(b"WAVEfmt ").unwrap();
            f.write_all(&16u32.to_le_bytes()).unwrap();
            f.write_all(&1u16.to_le_bytes()).unwrap();
            f.write_all(&1u16.to_le_bytes()).unwrap();
            f.write_all(&44100u32.to_le_bytes()).unwrap();
            f.write_all(&88200u32.to_le_bytes()).unwrap();
            f.write_all(&2u16.to_le_bytes()).unwrap();
            f.write_all(&16u16.to_le_bytes()).unwrap();
            f.write_all(b"data").unwrap();
            f.write_all(&data_bytes.to_le_bytes()).unwrap();
            for s in &pcm_samples {
                f.write_all(&s.to_le_bytes()).unwrap();
            }
            f.flush().unwrap();
        }

        let (_mtime, new_size) = super::apply_batch_tag_edit_to_file(
            &wav_path,
            tmp.path(),
            Some("French House"),
            Some(2001),
            Some("Daft Punk"),
        )
        .unwrap();
        assert!(new_size >= (44 + data_bytes) as i64);

        // Verify metadata persisted cleanly and audio duration stayed intact
        let reread = Probe::open(&wav_path).unwrap().read().unwrap();
        assert!(reread.properties().duration().as_millis() >= 90);
        let tag = reread.primary_tag().expect("expected primary tag written");
        assert_eq!(tag.genre().as_deref(), Some("French House"));
        assert_eq!(tag.year(), Some(2001));
        assert_eq!(tag.get_string(&ItemKey::AlbumArtist), Some("Daft Punk"));

        // Verify .lrc sidecar is completely untouched
        assert_eq!(std::fs::read(&lrc_path).unwrap(), lrc_content);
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

    #[tokio::test]
    async fn search_local_tracks_handles_punctuation_and_fts5_operators_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Database::open(&tmp.path().join("search_punct.db")).unwrap();
        db.run(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at)
                 VALUES (1, 'AC-DC', 'AC/DC', 100),
                        (2, 'Jay-Z', 'Jay-Z', 100),
                        (3, 'Frank Ocean', 'Frank Ocean', 100)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at)
                 VALUES (10, 1, '/tmp/acdc/bib', 'Back in Black', 1, 100),
                        (20, 2, '/tmp/jayz/bp', 'The Blueprint', 1, 100),
                        (30, 3, '/tmp/fo/co', 'Channel Orange (R&B)', 1, 100)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (id, album_id, artist_id, title, file_path, filename, file_size, codec, mtime, updated_at)
                 VALUES (100, 10, 1, 'Back in Black (Remix)', '/tmp/acdc/bib/01.flac', '01.flac', 1000, 'flac', 100, 100),
                        (200, 20, 2, 'Don''t You Know', '/tmp/jayz/bp/01.flac', '01.flac', 1000, 'flac', 100, 100),
                        (300, 30, 3, 'Not Just Money OR Nothing', '/tmp/fo/co/01.flac', '01.flac', 1000, 'flac', 100, 100)",
                [],
            )?;
            crate::db::local_search::rebuild_library_search_fts(conn)?;
            Ok(())
        })
        .await
        .unwrap();

        for q in ["AC/DC", "Jay-Z", "R&B", "Don't", "(Remix)", "OR", "AND", "NOT"] {
            let q_owned = q.to_string();
            let res = db
                .run_read(move |conn| super::search_local_tracks_db(conn, &q_owned))
                .await
                .unwrap_or_else(|e| panic!("query {:?} must not error: {}", q, e));
            if matches!(q, "AC/DC" | "Jay-Z" | "R&B" | "Don't" | "(Remix)") {
                assert!(
                    !res.is_empty(),
                    "expected at least one track hit for punctuation query {:?}",
                    q
                );
            }
        }
    }

    #[test]
    fn artwork_response_sanitizes_malformed_and_non_ascii_mime_without_panicking() {
        use axum::http::{HeaderValue, StatusCode};
        for bad_mime in [
            "image/jpeg\r\nX-Injected: evil",
            "image/png\n",
            "image/\0bad",
            "imäge/жpeg",
            "",
        ] {
            let hv = super::sanitize_mime_header(bad_mime);
            assert_eq!(hv, HeaderValue::from_static("application/octet-stream"));
            let resp = super::build_raw_artwork_response(vec![1, 2, 3], bad_mime, "\"etag1\"");
            assert_eq!(resp.status(), StatusCode::OK);
        }

        let valid = super::sanitize_mime_header("image/png");
        assert_eq!(valid, HeaderValue::from_static("image/png"));
    }

    #[test]
    fn windows_explorer_raw_arg_strips_extended_prefix_normalizes_slashes_and_rejects_quotes() {
        let with_prefix = r"\\?\C:\Users\demo\Music\Pz’\Heaven knows\13 - Boy's a liar [Pt. 2].flac";
        assert_eq!(
            super::format_windows_explorer_select_arg(with_prefix).unwrap(),
            r#"/select,"C:\Users\demo\Music\Pz’\Heaven knows\13 - Boy's a liar [Pt. 2].flac""#
        );

        let forward = "C:/Users/demo/Music/PinkPantheress/Heaven knows/01 - Another life.flac";
        assert_eq!(
            super::format_windows_explorer_select_arg(forward).unwrap(),
            r#"/select,"C:\Users\demo\Music\PinkPantheress\Heaven knows\01 - Another life.flac""#
        );

        let unc = r"\\?\UNC\nas\Music\Track.flac";
        assert_eq!(
            super::format_windows_explorer_select_arg(unc).unwrap(),
            r#"/select,"\\nas\Music\Track.flac""#
        );

        assert!(super::format_windows_explorer_select_arg(r#"C:\Music\bad"quote.flac"#).is_err());
        assert!(super::format_windows_explorer_select_arg("").is_err());
    }
}
