use crate::config::thumb_cache_dir;
use crate::server::is_direct_local_request;
use crate::server::routes::settings::OptionalPeerAddr;
use crate::server::state::{ApiError, AppState};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use image::codecs::jpeg::JpegEncoder;
use image::ExtendedColorType;
use lofty::file::TaggedFileExt;
use lofty::probe::Probe;
use md5::{Digest, Md5};
use rusqlite::params;
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_THUMB_CACHE_BYTES: u64 = 200 * 1024 * 1024; // 200 MiB LRU cap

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

pub async fn fix_album_cover(
    State(st): State<AppState>,
    Path(id): Path<i64>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> Result<Response, ApiError> {
    let (server_port, lib_root) = {
        let cfg = st.cfg.read();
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

#[cfg(test)]
mod tests {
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
}
