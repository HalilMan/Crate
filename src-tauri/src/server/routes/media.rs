use crate::config::media_cache_dir;
use crate::db::provider_map::{get_album_match_override, get_artist_provider_mapping};
use crate::media_cache::{
    classify_media_path, clear_cache, detect_local_album_media, detect_local_artist_media,
    files_dir, get_cache_stats, is_valid_cache_filename, resolve_remote_media_with_hint_and_db,
    ClearCacheResult, DirectMediaHint, MediaCacheStats, MediaKind, MediaSource,
};
use crate::server::routes::library::stream_file_body;
use crate::server::state::AppState;
use axum::body::Body;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use tokio::io::AsyncSeekExt;

#[derive(Debug, Deserialize)]
pub struct ResolveMediaQuery {
    pub kind: String, // "album" | "artist"
    pub local_album_id: Option<i64>,
    pub local_artist_id: Option<i64>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub title: Option<String>,
    pub apple_music_url: Option<String>,
    pub itunes_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ResolvedLiveMedia {
    pub available: bool,
    pub url: Option<String>,
    pub mime: Option<String>,
    pub media_kind: Option<MediaKind>,
    pub source: Option<MediaSource>,
}

impl ResolvedLiveMedia {
    fn none() -> Self {
        Self {
            available: false,
            url: None,
            mime: None,
            media_kind: None,
            source: None,
        }
    }
}

async fn lookup_album_folder(st: &AppState, album_id: i64) -> Option<(PathBuf, String, String)> {
    st.db
        .run_read(move |conn| {
            let res = conn.query_row(
                "SELECT al.folder_path, ar.display_name, al.title
                 FROM local_albums al
                 JOIN local_artists ar ON ar.id = al.artist_id
                 WHERE al.id = ?1",
                params![album_id],
                |r| Ok((PathBuf::from(r.get::<_, String>(0)?), r.get::<_, String>(1)?, r.get::<_, String>(2)?)),
            );
            Ok(res.ok())
        })
        .await
        .ok()
        .flatten()
}

pub fn resolve_safe_artist_dir(library_root: &Path, folder_name: &str) -> Option<PathBuf> {
    let trimmed = folder_name.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
    {
        return None;
    }
    let rel = Path::new(trimmed);
    if rel.is_absolute() {
        return None;
    }
    let mut comps = rel.components();
    match (comps.next(), comps.next()) {
        (Some(std::path::Component::Normal(_)), None) => {}
        _ => return None,
    }
    let canon_root = std::fs::canonicalize(library_root).ok()?;
    let candidate = canon_root.join(rel);
    let canon_dir = std::fs::canonicalize(&candidate).ok()?;
    if !canon_dir.starts_with(&canon_root) || !canon_dir.is_dir() {
        return None;
    }
    Some(canon_dir)
}

async fn lookup_artist_folder(
    st: &AppState,
    artist_id: i64,
    library_path: String,
) -> Option<(PathBuf, String)> {
    let row = st
        .db
        .run_read(move |conn| {
            let res = conn.query_row(
                "SELECT folder_name, display_name FROM local_artists WHERE id = ?1",
                params![artist_id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            );
            Ok(res.ok())
        })
        .await
        .ok()
        .flatten()?;
    let (folder, name) = row;
    tokio::task::spawn_blocking(move || {
        let safe_dir = resolve_safe_artist_dir(Path::new(&library_path), &folder)?;
        Some((safe_dir, name))
    })
    .await
    .ok()
    .flatten()
}

pub async fn resolve_live_media(
    State(st): State<AppState>,
    Query(q): Query<ResolveMediaQuery>,
) -> Json<ResolvedLiveMedia> {
    let kind = q.kind.trim().to_ascii_lowercase();
    if kind != "album" && kind != "artist" {
        return Json(ResolvedLiveMedia::none());
    }

    let cfg = st.cfg.read().unwrap().clone();
    let mut artist_name = q.artist.clone().unwrap_or_default();
    let mut album_or_title = q
        .album
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| q.title.clone())
        .unwrap_or_default();

    // 1. Resolve local DB folder & metadata (always backfill artist/album names even when local live media is off)
    if kind == "album" {
        if let Some(album_id) = q.local_album_id {
            if let Some((folder, db_artist, db_album)) = lookup_album_folder(&st, album_id).await {
                if artist_name.trim().is_empty() {
                    artist_name = db_artist;
                }
                if album_or_title.trim().is_empty() {
                    album_or_title = db_album;
                }
                if cfg.live_media_local_enabled {
                    if let Some(hit) =
                        tokio::task::spawn_blocking(move || detect_local_album_media(&folder))
                            .await
                            .ok()
                            .flatten()
                    {
                        return Json(ResolvedLiveMedia {
                            available: true,
                            url: Some(format!("/api/v1/media/local-album/{}", album_id)),
                            mime: Some(hit.mime),
                            media_kind: Some(hit.media_kind),
                            source: Some(MediaSource::Local),
                        });
                    }
                }
            }
        }
    } else if kind == "artist" {
        if let Some(artist_id) = q.local_artist_id {
            if let Some((folder, db_artist)) =
                lookup_artist_folder(&st, artist_id, cfg.library_path.clone()).await
            {
                if artist_name.trim().is_empty() {
                    artist_name = db_artist;
                }
                if cfg.live_media_local_enabled {
                    if let Some(hit) =
                        tokio::task::spawn_blocking(move || detect_local_artist_media(&folder))
                            .await
                            .ok()
                            .flatten()
                    {
                        return Json(ResolvedLiveMedia {
                            available: true,
                            url: Some(format!("/api/v1/media/local-artist/{}", artist_id)),
                            mime: Some(hit.mime),
                            media_kind: Some(hit.media_kind),
                            source: Some(MediaSource::Local),
                        });
                    }
                }
            }
        }
    }

    // 2. Remote sources (Apple Music Animated Artwork, optional yt-dlp), backed by persistent media-cache/
    // Check album_match_overrides / artist_provider_map BEFORE fuzzy iTunes text searches.
    if artist_name.trim().is_empty() && album_or_title.trim().is_empty() {
        return Json(ResolvedLiveMedia::none());
    }

    let mut hint = DirectMediaHint {
        apple_music_url: q.apple_music_url.filter(|s| !s.trim().is_empty()),
        itunes_id: q.itunes_id.filter(|s| !s.trim().is_empty()),
    };
    if hint.apple_music_url.is_none() || hint.itunes_id.is_none() {
        let kind_db = kind.clone();
        let art_db = artist_name.clone();
        let alb_db = album_or_title.clone();
        if let Ok(db_hint) = st
            .db
            .run_read(move |conn| {
                if kind_db == "album" {
                    let ov = get_album_match_override(conn, &art_db, &alb_db)?;
                    Ok(ov.map(|o| (o.apple_music_url, o.itunes_collection_id)))
                } else {
                    let mp = get_artist_provider_mapping(conn, &art_db)?;
                    Ok(mp.map(|m| (m.apple_music_url, m.itunes_artist_id)))
                }
            })
            .await
        {
            if let Some((db_url, db_id)) = db_hint {
                if hint.apple_music_url.is_none() {
                    hint.apple_music_url = db_url;
                }
                if hint.itunes_id.is_none() {
                    hint.itunes_id = db_id;
                }
            }
        }
    }

    let cache_root = media_cache_dir();
    if let Some(entry) = resolve_remote_media_with_hint_and_db(
        &cache_root,
        &cfg,
        &kind,
        &artist_name,
        &album_or_title,
        if hint.apple_music_url.is_some() || hint.itunes_id.is_some() {
            Some(&hint)
        } else {
            None
        },
        Some(&st.db),
    )
    .await
    {
        return Json(ResolvedLiveMedia {
            available: true,
            url: Some(format!("/api/v1/media/cache/{}", entry.filename)),
            mime: Some(entry.mime),
            media_kind: Some(entry.media_kind),
            source: Some(entry.source),
        });
    }

    Json(ResolvedLiveMedia::none())
}

/// Stream a media file with full HTTP Range (206 Partial Content) support for smooth looping
/// `<video>` playback on both Desktop WebView2 and Android Capacitor WebView.
pub async fn stream_file_with_range(path: &Path, headers: &HeaderMap) -> Response {
    let Some((mime, _)) = classify_media_path(path) else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let Ok(mut file) = tokio::fs::File::open(path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(meta) = file.metadata().await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let total = meta.len();
    if total == 0 {
        return StatusCode::NOT_FOUND.into_response();
    }

    if let Some(range_hdr) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some(spec) = range_hdr.strip_prefix("bytes=") {
            // Take first range spec if multiple
            let first = spec.split(',').next().unwrap_or("").trim();
            if let Some((start_s, end_s)) = first.split_once('-') {
                let parsed = if start_s.is_empty() {
                    // Suffix byte range: bytes=-500
                    end_s.parse::<u64>().ok().map(|suffix| {
                        let start = total.saturating_sub(suffix);
                        (start, total.saturating_sub(1))
                    })
                } else {
                    start_s.parse::<u64>().ok().map(|start| {
                        let end = if end_s.is_empty() {
                            total.saturating_sub(1)
                        } else {
                            end_s
                                .parse::<u64>()
                                .unwrap_or_else(|_| total.saturating_sub(1))
                                .min(total.saturating_sub(1))
                        };
                        (start, end)
                    })
                };

                if let Some((start, end)) = parsed {
                    if start <= end && start < total {
                        // Cap single range chunk to 4 MiB and stream in 64 KiB async chunks
                        let capped_end = end.min(start.saturating_add(4 * 1024 * 1024 - 1));
                        let len = capped_end - start + 1;
                        if file.seek(SeekFrom::Start(start)).await.is_ok() {
                            return Response::builder()
                                .status(StatusCode::PARTIAL_CONTENT)
                                .header(header::CONTENT_TYPE, mime)
                                .header(header::ACCEPT_RANGES, "bytes")
                                .header(
                                    header::CONTENT_RANGE,
                                    format!("bytes {}-{}/{}", start, capped_end, total),
                                )
                                .header(header::CONTENT_LENGTH, len)
                                .header(header::CACHE_CONTROL, "public, max-age=3600")
                                .body(stream_file_body(file, len))
                                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                        }
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    } else {
                        return Response::builder()
                            .status(StatusCode::RANGE_NOT_SATISFIABLE)
                            .header(header::CONTENT_RANGE, format!("bytes */{}", total))
                            .body(Body::empty())
                            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
                    }
                }
            }
        }
    }

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, total)
        .header(header::CACHE_CONTROL, "public, max-age=3600")
        .body(stream_file_body(file, total))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub async fn stream_local_album_media(
    State(st): State<AppState>,
    AxumPath(album_id): AxumPath<i64>,
    headers: HeaderMap,
) -> Response {
    let library_path = st.cfg.read().unwrap().library_path.clone();
    let Some((folder, _, _)) = lookup_album_folder(&st, album_id).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let lib_root = PathBuf::from(&library_path);
    let Some(hit) = tokio::task::spawn_blocking(move || {
        let canon_root = std::fs::canonicalize(&lib_root).ok()?;
        let canon_folder = std::fs::canonicalize(&folder).ok()?;
        if !canon_folder.starts_with(&canon_root) {
            return None;
        }
        let hit = detect_local_album_media(&canon_folder)?;
        let canon_hit = std::fs::canonicalize(&hit.path).ok()?;
        if !canon_hit.starts_with(&canon_root) {
            return None;
        }
        Some(hit)
    })
    .await
    .ok()
    .flatten()
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    stream_file_with_range(&hit.path, &headers).await
}

pub async fn stream_local_artist_media(
    State(st): State<AppState>,
    AxumPath(artist_id): AxumPath<i64>,
    headers: HeaderMap,
) -> Response {
    let library_path = st.cfg.read().unwrap().library_path.clone();
    let Some((folder, _)) = lookup_artist_folder(&st, artist_id, library_path.clone()).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let lib_root = PathBuf::from(&library_path);
    let Some(hit) = tokio::task::spawn_blocking(move || {
        let canon_root = std::fs::canonicalize(&lib_root).ok()?;
        let canon_folder = std::fs::canonicalize(&folder).ok()?;
        if !canon_folder.starts_with(&canon_root) {
            return None;
        }
        let hit = detect_local_artist_media(&canon_folder)?;
        let canon_hit = std::fs::canonicalize(&hit.path).ok()?;
        if !canon_hit.starts_with(&canon_root) {
            return None;
        }
        Some(hit)
    })
    .await
    .ok()
    .flatten()
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    stream_file_with_range(&hit.path, &headers).await
}

pub async fn stream_cached_media(
    AxumPath(filename): AxumPath<String>,
    headers: HeaderMap,
) -> Response {
    if !is_valid_cache_filename(&filename) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let path = files_dir(&media_cache_dir()).join(filename);
    let is_file = tokio::fs::metadata(&path)
        .await
        .map(|m| m.is_file())
        .unwrap_or(false);
    if !is_file {
        return StatusCode::NOT_FOUND.into_response();
    }
    stream_file_with_range(&path, &headers).await
}

pub async fn get_media_cache_stats() -> Json<MediaCacheStats> {
    let stats = tokio::task::spawn_blocking(|| get_cache_stats(&media_cache_dir()))
        .await
        .unwrap_or(MediaCacheStats {
            file_count: 0,
            total_bytes: 0,
            miss_count: 0,
            ytdlp_available: false,
        });
    Json(stats)
}

pub async fn clear_media_cache_handler() -> Json<ClearCacheResult> {
    let res = tokio::task::spawn_blocking(|| clear_cache(&media_cache_dir()))
        .await
        .unwrap_or(ClearCacheResult {
            removed_files: 0,
            freed_bytes: 0,
        });
    Json(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_safe_artist_dir_rejects_traversal_and_unc_paths() {
        let root = std::env::temp_dir().join(format!("crate_media_safe_{}", uuid::Uuid::new_v4()));
        let outside =
            std::env::temp_dir().join(format!("crate_media_outside_{}", uuid::Uuid::new_v4()));
        let artist_dir = root.join("Madvillain");
        std::fs::create_dir_all(&artist_dir).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        assert!(resolve_safe_artist_dir(&root, "Madvillain").is_some());

        let outside_name = outside.file_name().unwrap().to_string_lossy().to_string();
        let rel_escape = format!("..\\{}", outside_name);
        let rel_escape_slash = format!("../{}", outside_name);
        for bad in [
            "",
            ".",
            "..",
            &rel_escape,
            &rel_escape_slash,
            "\\\\evil-server\\share",
            "C:\\Windows\\System32",
            "Madvillain/sub",
            "Madvillain\\sub",
            "NonExistentArtist",
        ] {
            assert!(
                resolve_safe_artist_dir(&root, bad).is_none(),
                "expected folder_name to be rejected: {:?}",
                bad
            );
        }

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }
}
