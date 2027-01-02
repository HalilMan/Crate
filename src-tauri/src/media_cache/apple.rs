use super::local::classify_media_path;
use super::ytdlp::enforce_media_cache_cap;
use super::{
    files_dir, normalize_key_part, source_tag, CachedMediaEntry, DirectMediaHint, MediaSource,
    RemoteFetchOutcome, MAX_DOWNLOAD_BYTES, MAX_MEDIA_CACHE_BYTES,
};
use crate::db::Database;
use chrono::Utc;
use parking_lot::Mutex;
use regex::Regex;
use rusqlite::params;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

const APPLE_REFERER: &str = "https://music.apple.com/";
const APPLE_ORIGIN: &str = "https://music.apple.com";
const APPLE_WEBPLAYKID_CACHE_KEY: &str = "media:apple_webplaykid_jwt_v1";
const APPLE_WEBPLAYKID_DEFAULT_TTL_SECS: i64 = 12 * 3600;
const APPLE_WEBPLAYKID_MAX_TTL_SECS: i64 = 7 * 24 * 3600;
const APPLE_JS_BUNDLE_MAX_BYTES: usize = 12 * 1024 * 1024;
const META_TIMEOUT: Duration = Duration::from_secs(8);
const BINARY_TRANSFER_TIMEOUT: Duration = Duration::from_secs(25);

pub fn is_allowed_apple_media_url(raw: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    if let Some(port) = parsed.port() {
        if port != 443 {
            return false;
        }
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    lower == "music.apple.com"
        || lower == "amp-api.music.apple.com"
        || lower == "itunes.apple.com"
        || lower == "mvod.itunes.apple.com"
        || lower == "mzstatic.com"
        || lower.ends_with(".mzstatic.com")
        || lower.ends_with(".itunes.apple.com")
}

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
            .connect_timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 5 {
                    return attempt.error("too many redirects");
                }
                if is_allowed_apple_media_url(attempt.url().as_str()) {
                    attempt.follow()
                } else {
                    attempt.error("redirect to non-Apple host blocked")
                }
            }))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn apple_get(url: &str) -> reqwest::RequestBuilder {
    http_client()
        .get(url)
        .header(reqwest::header::REFERER, APPLE_REFERER)
}

async fn read_bounded_bytes(
    mut res: reqwest::Response,
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, ()> {
    if let Some(len) = res.content_length() {
        if len == 0 || (len as usize) > max_bytes {
            return Ok(None);
        }
    }
    let mut buf = Vec::new();
    loop {
        match tokio::time::timeout(BINARY_TRANSFER_TIMEOUT, res.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                if buf.len().saturating_add(chunk.len()) > max_bytes {
                    return Ok(None);
                }
                buf.extend_from_slice(&chunk);
            }
            Ok(Ok(None)) => break,
            _ => return Err(()),
        }
    }
    if buf.is_empty() {
        Ok(None)
    } else {
        Ok(Some(buf))
    }
}

pub fn is_valid_mp4_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[4..8] == b"ftyp"
}

async fn download_to_cache(
    url: &str,
    cache_root: &Path,
    cache_key: &str,
    source: MediaSource,
    default_ext: &str,
) -> Result<Option<CachedMediaEntry>, ()> {
    if source == MediaSource::AppleMusic && !is_allowed_apple_media_url(url) {
        return Ok(None);
    }
    let req = if source == MediaSource::AppleMusic {
        apple_get(url)
    } else {
        http_client().get(url)
    };
    let res = match tokio::time::timeout(BINARY_TRANSFER_TIMEOUT, req.send()).await {
        Ok(Ok(r)) => r,
        _ => return Err(()),
    };
    if res.status().is_server_error() || res.status().as_u16() == 429 {
        return Err(());
    }
    if !res.status().is_success() {
        return Ok(None);
    }

    let content_type = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let ext = if content_type.contains("webm") || url.contains(".webm") {
        "webm"
    } else if content_type.contains("gif") || url.contains(".gif") {
        "gif"
    } else if content_type.contains("mp4") || content_type.contains("m4v") || url.contains(".mp4") || url.contains(".m4v") {
        "mp4"
    } else {
        default_ext
    };

    let Some(bytes) = read_bounded_bytes(res, MAX_DOWNLOAD_BYTES).await? else {
        return Ok(None);
    };
    if ext == "mp4" && !is_valid_mp4_bytes(&bytes) {
        return Ok(None);
    }

    let dir = files_dir(cache_root);
    if tokio::fs::create_dir_all(&dir).await.is_err() {
        return Err(());
    }
    let filename = format!("{}_{}.{}", cache_key, source_tag(source), ext);
    let tmp_path = dir.join(format!(".{}.{}.tmp", filename, uuid::Uuid::new_v4()));
    let final_path = dir.join(&filename);
    if tokio::fs::write(&tmp_path, &bytes).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(());
    }
    if tokio::fs::rename(&tmp_path, &final_path).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(());
    }

    let cap_root = cache_root.to_path_buf();
    tokio::task::spawn_blocking(move || enforce_media_cache_cap(&cap_root, MAX_MEDIA_CACHE_BYTES));

    let Some((mime, media_kind)) = classify_media_path(&final_path) else {
        return Ok(None);
    };
    Ok(Some(CachedMediaEntry {
        filename,
        path: final_path,
        mime,
        media_kind,
        source,
    }))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppleHtmlMediaUrls {
    pub direct_mp4s: Vec<String>,
    pub hls_masters: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HlsVariant {
    pub url: String,
    pub width: u32,
    pub height: u32,
    pub bandwidth: u64,
    pub codecs: String,
    pub is_sdr: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HlsVariantMedia {
    DirectMp4(String),
    Segments {
        init_url: Option<String>,
        segment_urls: Vec<String>,
    },
}

/// Extract every complete balanced `{ ... }` JSON object immediately following `"<key>" :`
/// (handles arbitrarily nested objects like `"previewFrame": { ... }` before `"video": "..."`).
fn extract_balanced_json_objects_after_key<'a>(text: &'a str, key: &str) -> Vec<&'a str> {
    let needle = format!("\"{}\"", key);
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut search_from = 0usize;

    while let Some(rel) = text[search_from..].find(&needle) {
        let key_end = search_from + rel + needle.len();
        search_from = key_end;

        // Skip whitespace, expect ':', skip whitespace, expect '{'
        let mut i = key_end;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b':' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'{' {
            continue;
        }

        let obj_start = i;
        let max_end = (obj_start + 65_536).min(bytes.len());
        let mut depth = 0usize;
        let mut in_str = false;
        let mut escaped = false;

        while i < max_end {
            let b = bytes[i];
            if in_str {
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == b'"' {
                    in_str = false;
                }
            } else {
                match b {
                    b'"' => in_str = true,
                    b'{' => depth += 1,
                    b'}' => {
                        depth = depth.saturating_sub(1);
                        if depth == 0 {
                            out.push(&text[obj_start..=i]);
                            search_from = i + 1;
                            break;
                        }
                    }
                    _ => {}
                }
            }
            i += 1;
        }
    }

    out
}

#[cfg(test)]
pub fn extract_apple_media_urls_from_html(html: &str) -> AppleHtmlMediaUrls {
    extract_apple_media_urls_from_html_for_kind(html, "album")
}

pub fn extract_apple_media_urls_from_html_for_kind(html: &str, kind: &str) -> AppleHtmlMediaUrls {
    let unescaped = html
        .replace("\\u002F", "/")
        .replace("\\/", "/")
        .replace("\\u0026", "&")
        .replace("&amp;", "&");
    let mut direct_mp4s = Vec::new();
    let mut hls_masters = Vec::new();

    let push_unique = |list: &mut Vec<String>, s: String| {
        if !list.contains(&s) {
            list.push(s);
        }
    };

    let media_url_re = Regex::new(
        r#"https://(?:[a-z0-9-]+\.)?(?:itunes\.apple\.com|mzstatic\.com)/[^"'\s\\<>]+?\.(?:m3u8|mp4|m4v)(?:\?[^"'\s\\<>]*)?"#,
    )
    .ok();

    let prioritized_keys: &[&str] = if kind.eq_ignore_ascii_case("artist") {
        &[
            "motionArtistWide16x9",
            "motionArtistFullscreen16x9",
            "motionArtistSquare1x1",
            "videoArtwork",
            "tallVideoArtwork",
            "editorialVideo",
        ]
    } else {
        &[
            "motionDetailSquare",
            "motionSquareVideo1x1",
            "videoArtwork",
            "editorialVideo",
            "motionDetailTall",
            "tallVideoArtwork",
        ]
    };

    // 1. Prioritize structured Apple Music motion artwork keys (handles nested previewFrame objects)
    if let Some(ref url_re) = media_url_re {
        for key in prioritized_keys {
            for block in extract_balanced_json_objects_after_key(&unescaped, key) {
                for m in url_re.find_iter(block) {
                    let s = m.as_str().to_string();
                    if s.contains(".m3u8") {
                        push_unique(&mut hls_masters, s);
                    } else {
                        push_unique(&mut direct_mp4s, s);
                    }
                }
            }
        }
    }

    // 2. General fallback across the page for any remaining Apple media URLs
    if let Ok(mp4_re) = Regex::new(
        r#"https://(?:[a-z0-9-]+\.)?(?:itunes\.apple\.com|mzstatic\.com)/[^"'\s\\<>]+?\.(?:mp4|m4v)(?:\?[^"'\s\\<>]*)?"#,
    ) {
        for m in mp4_re.find_iter(&unescaped) {
            push_unique(&mut direct_mp4s, m.as_str().to_string());
        }
    }

    if let Ok(m3u8_re) = Regex::new(
        r#"https://(?:[a-z0-9-]+\.)?(?:itunes\.apple\.com|mzstatic\.com)/[^"'\s\\<>]+?\.m3u8(?:\?[^"'\s\\<>]*)?"#,
    ) {
        for m in m3u8_re.find_iter(&unescaped) {
            push_unique(&mut hls_masters, m.as_str().to_string());
        }
    }

    AppleHtmlMediaUrls {
        direct_mp4s,
        hls_masters,
    }
}

fn extract_m3u8_attr(line: &str, key: &str) -> Option<String> {
    let needle = format!("{}=", key);
    let idx = line.find(&needle)?;
    let rest = &line[idx + needle.len()..];
    if let Some(after_quote) = rest.strip_prefix('"') {
        let end = after_quote.find('"')?;
        Some(after_quote[..end].to_string())
    } else {
        let end = rest.find(',').unwrap_or(rest.len());
        Some(rest[..end].trim().to_string())
    }
}

pub fn parse_hls_master_variants(master_m3u8: &str, base_url: &str) -> Vec<HlsVariant> {
    let Ok(base) = reqwest::Url::parse(base_url) else {
        return Vec::new();
    };
    let lines: Vec<&str> = master_m3u8.lines().map(|l| l.trim()).collect();
    let mut variants = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];
        if line.starts_with("#EXT-X-STREAM-INF:") {
            let mut next_uri: Option<&str> = None;
            let mut j = i + 1;
            while j < lines.len() {
                let candidate = lines[j];
                if candidate.is_empty() {
                    j += 1;
                    continue;
                }
                if candidate.starts_with('#') {
                    j += 1;
                    continue;
                }
                next_uri = Some(candidate);
                break;
            }

            if let Some(raw_uri) = next_uri {
                if let Ok(resolved) = base.join(raw_uri) {
                    let (width, height) = extract_m3u8_attr(line, "RESOLUTION")
                        .and_then(|res| {
                            let (w, h) = res.split_once('x').or_else(|| res.split_once('X'))?;
                            Some((w.parse::<u32>().ok()?, h.parse::<u32>().ok()?))
                        })
                        .unwrap_or((0, 0));
                    let bandwidth = extract_m3u8_attr(line, "AVERAGE-BANDWIDTH")
                        .or_else(|| extract_m3u8_attr(line, "BANDWIDTH"))
                        .and_then(|v| v.parse::<u64>().ok())
                        .unwrap_or(0);
                    let codecs = extract_m3u8_attr(line, "CODECS").unwrap_or_default();
                    let video_range = extract_m3u8_attr(line, "VIDEO-RANGE")
                        .unwrap_or_else(|| "SDR".to_string());
                    let is_sdr = video_range.eq_ignore_ascii_case("SDR");

                    variants.push(HlsVariant {
                        url: resolved.to_string(),
                        width,
                        height,
                        bandwidth,
                        codecs,
                        is_sdr,
                    });
                }
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }

    variants
}

/// Rank browser-compatible SDR H.264 (`avc1`) variants for smooth looping `<video>`
/// playback on Desktop WebView2, Linux WebKitGTK, and Android Capacitor WebView.
/// Strictly excludes HEVC (`hvc1`/`hev1`) and HDR (`PQ`/`HLG`) streams that render black/blank.
pub fn rank_hls_variants<'a>(variants: &'a [HlsVariant], kind: &str) -> Vec<&'a HlsVariant> {
    let is_artist = kind.eq_ignore_ascii_case("artist");
    let target_width: i32 = if is_artist { 1024 } else { 960 };

    let mut eligible: Vec<&'a HlsVariant> = variants
        .iter()
        .filter(|v| {
            let codecs_lower = v.codecs.to_ascii_lowercase();
            v.is_sdr && codecs_lower.contains("avc1")
        })
        .collect();

    eligible.sort_by_key(|v| {
        let aspect_score: i64 = if v.width > 0 && v.height > 0 {
            let ratio = v.width as f32 / v.height as f32;
            if is_artist {
                if ratio >= 1.25 {
                    15_000
                } else if (0.85..=1.15).contains(&ratio) {
                    6_000
                } else {
                    1_000
                }
            } else if (0.85..=1.15).contains(&ratio) {
                15_000
            } else {
                3_000
            }
        } else {
            0
        };

        let w = v.width as i32;
        let res_score: i64 = if w == 0 {
            0
        } else if w > 1440 {
            2_000 - (w - 1440) as i64
        } else {
            5_000 - (w - target_width).abs() as i64 * 4
        };

        let bw_score: i64 = if v.bandwidth > 0 && v.bandwidth <= 6_000_000 {
            ((v.bandwidth / 100_000) as i64).min(40)
        } else {
            0
        };

        std::cmp::Reverse(aspect_score + res_score + bw_score)
    });

    eligible
}

#[cfg(test)]
pub fn select_best_hls_variant<'a>(
    variants: &'a [HlsVariant],
    kind: &str,
) -> Option<&'a HlsVariant> {
    rank_hls_variants(variants, kind).into_iter().next()
}

pub fn extract_mp4_from_hls_variant(
    variant_m3u8: &str,
    variant_url: &str,
) -> Option<HlsVariantMedia> {
    let base = reqwest::Url::parse(variant_url).ok()?;
    let mut init_url: Option<String> = None;
    let mut segment_urls: Vec<String> = Vec::new();

    for raw_line in variant_m3u8.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-MAP:") {
            if let Some(uri) = extract_m3u8_attr(line, "URI") {
                if let Ok(resolved) = base.join(&uri) {
                    init_url = Some(resolved.to_string());
                }
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Ok(resolved) = base.join(line) {
            let s = resolved.to_string();
            if !segment_urls.contains(&s) {
                segment_urls.push(s);
            }
        }
    }

    // Apple Music animated artwork standard: single contiguous fMP4 referenced via BYTERANGE
    if let Some(ref init) = init_url {
        let lower = init.to_ascii_lowercase();
        let is_mp4 = lower.contains(".mp4") || lower.contains(".m4v");
        let single_file =
            segment_urls.is_empty() || (segment_urls.len() == 1 && segment_urls[0] == *init);
        if is_mp4 && single_file {
            return Some(HlsVariantMedia::DirectMp4(init.clone()));
        }
    }

    if segment_urls.len() == 1 && init_url.is_none() {
        let lower = segment_urls[0].to_ascii_lowercase();
        if lower.contains(".mp4") || lower.contains(".m4v") {
            return Some(HlsVariantMedia::DirectMp4(segment_urls[0].clone()));
        }
    }

    // Never concatenate MPEG-TS (.ts) segments into an .mp4 container
    let has_ts_segments = segment_urls.iter().any(|u| {
        let path_part = u.split('?').next().unwrap_or(u).to_ascii_lowercase();
        path_part.ends_with(".ts")
    });
    if has_ts_segments {
        return None;
    }

    if init_url.is_some() && !segment_urls.is_empty() {
        return Some(HlsVariantMedia::Segments {
            init_url,
            segment_urls,
        });
    }

    None
}

async fn download_segments_to_cache(
    init_url: Option<&str>,
    segment_urls: &[String],
    cache_root: &Path,
    cache_key: &str,
    source: MediaSource,
) -> Result<Option<CachedMediaEntry>, ()> {
    let mut combined: Vec<u8> = Vec::new();
    let mut urls: Vec<&str> = Vec::new();
    if let Some(init) = init_url {
        urls.push(init);
    }
    for seg in segment_urls {
        if init_url != Some(seg.as_str()) {
            urls.push(seg.as_str());
        }
    }
    if urls.is_empty() {
        return Ok(None);
    }

    for url in urls {
        if source == MediaSource::AppleMusic && !is_allowed_apple_media_url(url) {
            return Ok(None);
        }
        let remaining = MAX_DOWNLOAD_BYTES.saturating_sub(combined.len());
        if remaining == 0 {
            return Ok(None);
        }
        let req = if source == MediaSource::AppleMusic {
            apple_get(url)
        } else {
            http_client().get(url)
        };
        let res = match tokio::time::timeout(BINARY_TRANSFER_TIMEOUT, req.send()).await {
            Ok(Ok(r)) => r,
            _ => return Err(()),
        };
        if res.status().is_server_error() || res.status().as_u16() == 429 {
            return Err(());
        }
        if !res.status().is_success() {
            return Ok(None);
        }
        let Some(chunk) = read_bounded_bytes(res, remaining).await? else {
            return Ok(None);
        };
        combined.extend_from_slice(&chunk);
    }

    if !is_valid_mp4_bytes(&combined) {
        return Ok(None);
    }

    let dir = files_dir(cache_root);
    if tokio::fs::create_dir_all(&dir).await.is_err() {
        return Err(());
    }
    let filename = format!("{}_{}.mp4", cache_key, source_tag(source));
    let tmp_path = dir.join(format!(".{}.{}.tmp", filename, uuid::Uuid::new_v4()));
    let final_path = dir.join(&filename);
    if tokio::fs::write(&tmp_path, &combined).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(());
    }
    if tokio::fs::rename(&tmp_path, &final_path).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return Err(());
    }

    let cap_root = cache_root.to_path_buf();
    tokio::task::spawn_blocking(move || enforce_media_cache_cap(&cap_root, MAX_MEDIA_CACHE_BYTES));

    let Some((mime, media_kind)) = classify_media_path(&final_path) else {
        return Ok(None);
    };
    Ok(Some(CachedMediaEntry {
        filename,
        path: final_path,
        mime,
        media_kind,
        source,
    }))
}

async fn resolve_apple_hls_masters_to_cache(
    master_urls: &[String],
    kind: &str,
    cache_root: &Path,
    cache_key: &str,
) -> RemoteFetchOutcome {
    let mut all_variants: Vec<HlsVariant> = Vec::new();
    let mut had_transient = false;

    for master_url in master_urls.iter().take(6) {
        if !is_allowed_apple_media_url(master_url) {
            continue;
        }
        let res = match tokio::time::timeout(META_TIMEOUT, apple_get(master_url).send()).await {
            Ok(Ok(r)) => r,
            _ => {
                had_transient = true;
                continue;
            }
        };
        if res.status().is_server_error() || res.status().as_u16() == 429 {
            had_transient = true;
            continue;
        }
        if !res.status().is_success() {
            continue;
        }
        let text = match tokio::time::timeout(META_TIMEOUT, res.text()).await {
            Ok(Ok(t)) => t,
            _ => {
                had_transient = true;
                continue;
            }
        };
        let parsed = parse_hls_master_variants(&text, master_url);
        if parsed.is_empty() {
            if let Some(media) = extract_mp4_from_hls_variant(&text, master_url) {
                let res = match media {
                    HlsVariantMedia::DirectMp4(mp4_url) => {
                        download_to_cache(
                            &mp4_url,
                            cache_root,
                            cache_key,
                            MediaSource::AppleMusic,
                            "mp4",
                        )
                        .await
                    }
                    HlsVariantMedia::Segments {
                        init_url,
                        segment_urls,
                    } => {
                        download_segments_to_cache(
                            init_url.as_deref(),
                            &segment_urls,
                            cache_root,
                            cache_key,
                            MediaSource::AppleMusic,
                        )
                        .await
                    }
                };
                match res {
                    Ok(Some(hit)) => return RemoteFetchOutcome::Hit(hit),
                    Err(()) => had_transient = true,
                    Ok(None) => {}
                }
            }
        } else {
            all_variants.extend(parsed);
        }
    }

    let ranked = rank_hls_variants(&all_variants, kind);
    for candidate in ranked.into_iter().take(3) {
        if !is_allowed_apple_media_url(&candidate.url) {
            continue;
        }
        let variant_res =
            match tokio::time::timeout(META_TIMEOUT, apple_get(&candidate.url).send()).await {
                Ok(Ok(r)) => r,
                _ => {
                    had_transient = true;
                    continue;
                }
            };
        if variant_res.status().is_server_error() || variant_res.status().as_u16() == 429 {
            had_transient = true;
            continue;
        }
        if !variant_res.status().is_success() {
            continue;
        }
        let variant_text = match tokio::time::timeout(META_TIMEOUT, variant_res.text()).await {
            Ok(Ok(t)) => t,
            _ => {
                had_transient = true;
                continue;
            }
        };
        let Some(media) = extract_mp4_from_hls_variant(&variant_text, &candidate.url) else {
            continue;
        };
        let dl = match media {
            HlsVariantMedia::DirectMp4(mp4_url) => {
                download_to_cache(&mp4_url, cache_root, cache_key, MediaSource::AppleMusic, "mp4")
                    .await
            }
            HlsVariantMedia::Segments {
                init_url,
                segment_urls,
            } => {
                download_segments_to_cache(
                    init_url.as_deref(),
                    &segment_urls,
                    cache_root,
                    cache_key,
                    MediaSource::AppleMusic,
                )
                .await
            }
        };
        match dl {
            Ok(Some(hit)) => return RemoteFetchOutcome::Hit(hit),
            Err(()) => had_transient = true,
            Ok(None) => {}
        }
    }

    if had_transient {
        RemoteFetchOutcome::TransientError
    } else {
        RemoteFetchOutcome::DefinitiveMiss
    }
}

fn names_compatible(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b || a.contains(b) || b.contains(a) {
        return true;
    }
    let ac = a.replace(' ', "");
    let bc = b.replace(' ', "");
    !ac.is_empty() && (ac == bc || ac.contains(&bc) || bc.contains(&ac))
}

/// Rank iTunes album search/lookup items for a target `(artist, album)`, rejecting wrong-artist
/// matches and preferring full explicit albums over `- Single` releases.
pub fn rank_itunes_album_candidates(
    results: &[serde_json::Value],
    artist: &str,
    album: &str,
) -> Vec<String> {
    let norm_artist = normalize_key_part(artist);
    let cleaned_album = {
        let stripped = crate::library::pairs::strip_edition_suffix(album);
        if stripped.trim().is_empty() {
            album.trim().to_string()
        } else {
            stripped
        }
    };
    let norm_album = normalize_key_part(&cleaned_album);
    let norm_raw_album = normalize_key_part(album);

    let mut scored: Vec<(i32, String)> = Vec::new();
    for item in results {
        let Some(url) = item.get("collectionViewUrl").and_then(|v| v.as_str()) else {
            continue;
        };
        let raw_item_artist = item
            .get("artistName")
            .and_then(|v| v.as_str())
            .unwrap_or_default();
        let raw_item_album = item
            .get("collectionName")
            .and_then(|v| v.as_str())
            .unwrap_or_default();

        let item_artist = normalize_key_part(raw_item_artist);
        let item_album_stripped = normalize_key_part(&crate::library::pairs::strip_edition_suffix(
            raw_item_album
                .trim_end_matches(" - Single")
                .trim_end_matches(" - EP"),
        ));
        let item_album_raw = normalize_key_part(raw_item_album);

        if !norm_artist.is_empty() && !names_compatible(&item_artist, &norm_artist) {
            continue;
        }
        if !norm_album.is_empty()
            && !names_compatible(&item_album_stripped, &norm_album)
            && !names_compatible(&item_album_raw, &norm_raw_album)
        {
            continue;
        }

        let mut score = 0i32;
        if !norm_artist.is_empty() && item_artist == norm_artist {
            score += 100;
        } else if !norm_artist.is_empty() {
            score += 50;
        }

        if !norm_album.is_empty()
            && (item_album_stripped == norm_album || item_album_raw == norm_raw_album)
        {
            score += 100;
        } else if !norm_album.is_empty() {
            score += 50;
        }

        let lower_raw = raw_item_album.to_ascii_lowercase();
        let wants_single = norm_raw_album.ends_with("single");
        if (lower_raw.ends_with("- single") || lower_raw.ends_with("(single)")) && !wants_single {
            score -= 45;
        }
        if item.get("trackCount").and_then(|v| v.as_i64()).unwrap_or(0) >= 4 {
            score += 20;
        }
        if item
            .get("collectionExplicitness")
            .and_then(|v| v.as_str())
            .map(|s| s.eq_ignore_ascii_case("explicit"))
            .unwrap_or(false)
        {
            score += 10;
        }

        scored.push((score, url.to_string()));
    }

    scored.sort_by(|a, b| b.0.cmp(&a.0));
    let mut out = Vec::new();
    for (_, u) in scored {
        if !out.contains(&u) {
            out.push(u);
            if out.len() >= 4 {
                break;
            }
        }
    }
    out
}

async fn lookup_itunes_albums_via_artist(artist: &str, album: &str) -> Result<Vec<String>, ()> {
    let norm_artist = normalize_key_part(artist);
    if norm_artist.is_empty() {
        return Ok(Vec::new());
    }
    crate::catalog::itunes::shared_itunes_guard().acquire().await;
    let artist_url = format!(
        "https://itunes.apple.com/search?term={}&entity=musicArtist&limit=5&country=us",
        urlencoding::encode(artist.trim())
    );
    let res = match tokio::time::timeout(META_TIMEOUT, apple_get(&artist_url).send()).await {
        Ok(Ok(r)) => r,
        _ => return Err(()),
    };
    if res.status().is_server_error() || res.status().as_u16() == 429 {
        return Err(());
    }
    if !res.status().is_success() {
        return Ok(Vec::new());
    }
    let json: serde_json::Value = match tokio::time::timeout(META_TIMEOUT, res.json()).await {
        Ok(Ok(j)) => j,
        _ => return Err(()),
    };
    let Some(artists) = json.get("results").and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };

    let artist_id = artists
        .iter()
        .find_map(|a| {
            let name = a.get("artistName").and_then(|v| v.as_str())?;
            if normalize_key_part(name) == norm_artist {
                a.get("artistId").and_then(|v| v.as_u64())
            } else {
                None
            }
        })
        .or_else(|| {
            artists.iter().find_map(|a| {
                let name = a.get("artistName").and_then(|v| v.as_str())?;
                if names_compatible(&normalize_key_part(name), &norm_artist) {
                    a.get("artistId").and_then(|v| v.as_u64())
                } else {
                    None
                }
            })
        });

    let Some(aid) = artist_id else {
        return Ok(Vec::new());
    };

    crate::catalog::itunes::shared_itunes_guard().acquire().await;
    let lookup_url = format!(
        "https://itunes.apple.com/lookup?id={}&entity=album&limit=50&country=us",
        aid
    );
    let lres = match tokio::time::timeout(META_TIMEOUT, apple_get(&lookup_url).send()).await {
        Ok(Ok(r)) => r,
        _ => return Err(()),
    };
    if lres.status().is_server_error() || lres.status().as_u16() == 429 {
        return Err(());
    }
    if !lres.status().is_success() {
        return Ok(Vec::new());
    }
    let ljson: serde_json::Value = match tokio::time::timeout(META_TIMEOUT, lres.json()).await {
        Ok(Ok(j)) => j,
        _ => return Err(()),
    };
    let Some(items) = ljson.get("results").and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };
    Ok(rank_itunes_album_candidates(items, artist, album))
}

async fn lookup_apple_url_by_itunes_id(kind: &str, itunes_id: &str) -> Option<String> {
    let id = itunes_id.trim();
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    crate::catalog::itunes::shared_itunes_guard().acquire().await;
    let lookup_url = format!("https://itunes.apple.com/lookup?id={}&country=us", id);
    let res = tokio::time::timeout(META_TIMEOUT, apple_get(&lookup_url).send())
        .await
        .ok()?
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let json: serde_json::Value = tokio::time::timeout(META_TIMEOUT, res.json())
        .await
        .ok()?
        .ok()?;
    let results = json.get("results")?.as_array()?;
    let first = results.first()?;
    let url = if kind == "artist" {
        first
            .get("artistLinkUrl")
            .and_then(|v| v.as_str())
    } else {
        first
            .get("collectionViewUrl")
            .and_then(|v| v.as_str())
    }?;
    if is_allowed_apple_media_url(url) {
        Some(url.to_string())
    } else {
        None
    }
}

fn decode_base64url(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for b in input.bytes() {
        if b == b'=' {
            break;
        }
        let val: u32 = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        };
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Some(out)
}

/// Parse the `exp` claim (Unix timestamp seconds) from a standard JWT without external crates.
pub fn parse_jwt_expiry_unix(jwt: &str) -> Option<i64> {
    let mut parts = jwt.trim().split('.');
    let _header = parts.next()?;
    let payload_b64 = parts.next()?;
    let _sig = parts.next()?;
    let decoded = decode_base64url(payload_b64)?;
    let val: serde_json::Value = serde_json::from_slice(&decoded).ok()?;
    val.get("exp").and_then(|v| v.as_i64())
}

pub fn is_jwt_fresh(jwt: &str, now_unix: i64) -> bool {
    if jwt.trim().is_empty() {
        return false;
    }
    match parse_jwt_expiry_unix(jwt) {
        Some(exp) => exp > now_unix + 300,
        None => true,
    }
}

/// Extract an Apple Music `WebPlayKid` public web developer JWT from a `music.apple.com` JS bundle.
pub fn extract_webplaykid_jwt_from_js(js_text: &str) -> Option<String> {
    static JWT_RE: OnceLock<Regex> = OnceLock::new();
    let re = JWT_RE.get_or_init(|| {
        Regex::new(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}").unwrap()
    });
    for m in re.find_iter(js_text) {
        let token = m.as_str();
        let Some(header_b64) = token.split('.').next() else {
            continue;
        };
        let Some(header_bytes) = decode_base64url(header_b64) else {
            continue;
        };
        let Ok(header_json) = serde_json::from_slice::<serde_json::Value>(&header_bytes) else {
            continue;
        };
        if header_json
            .get("kid")
            .and_then(|v| v.as_str())
            .map(|k| k == "WebPlayKid")
            .unwrap_or(false)
        {
            return Some(token.to_string());
        }
    }
    None
}

/// Extract `(country_code, catalog_id)` from a validated `music.apple.com` album or artist URL.
pub fn parse_apple_catalog_country_and_id(url: &str, kind: &str) -> Option<(String, String)> {
    let parsed = reqwest::Url::parse(url.trim()).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    if !parsed
        .host_str()
        .map(|h| h.eq_ignore_ascii_case("music.apple.com"))
        .unwrap_or(false)
    {
        return None;
    }
    let segs: Vec<&str> = parsed.path().split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() < 2 {
        return None;
    }
    let expected_seg = if kind.eq_ignore_ascii_case("artist") {
        "artist"
    } else {
        "album"
    };
    let (country, kind_idx) =
        if segs[0].len() == 2 && segs[0].bytes().all(|b| b.is_ascii_alphabetic()) {
            (segs[0].to_ascii_lowercase(), 1usize)
        } else {
            ("us".to_string(), 0usize)
        };
    if !segs
        .get(kind_idx)
        .map(|s| s.eq_ignore_ascii_case(expected_seg))
        .unwrap_or(false)
    {
        return None;
    }
    let id_seg = segs.get(kind_idx + 2).or_else(|| segs.get(kind_idx + 1))?;
    if id_seg.is_empty() || !id_seg.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((country, (*id_seg).to_string()))
}

/// Extract animated media URLs (`.m3u8` / `.mp4`) from an `amp-api.music.apple.com` JSON payload
/// (`?extend=editorialVideo`). Strictly filters all extracted URLs through `is_allowed_apple_media_url`.
pub fn extract_amp_api_media_urls(json_body: &str, kind: &str) -> AppleHtmlMediaUrls {
    let mut direct_mp4s = Vec::new();
    let mut hls_masters = Vec::new();
    let push_url = |direct: &mut Vec<String>, hls: &mut Vec<String>, raw: &str| {
        let u = raw.trim();
        if !is_allowed_apple_media_url(u) {
            return;
        }
        if u.contains(".m3u8") {
            if !hls.iter().any(|x| x == u) {
                hls.push(u.to_string());
            }
        } else if u.contains(".mp4") || u.contains(".m4v") {
            if !direct.iter().any(|x| x == u) {
                direct.push(u.to_string());
            }
        }
    };

    if let Ok(val) = serde_json::from_str::<serde_json::Value>(json_body) {
        if let Some(ev) = val.pointer("/data/0/attributes/editorialVideo") {
            let preferred_keys: &[&str] = if kind.eq_ignore_ascii_case("artist") {
                &[
                    "motionArtistWide16x9",
                    "motionArtistFullscreen16x9",
                    "motionArtistSquare1x1",
                    "motionDetailSquare",
                    "motionDetailTall",
                ]
            } else {
                &[
                    "motionDetailSquare",
                    "motionSquareVideo1x1",
                    "motionDetailTall",
                    "motionTallVideo3x4",
                ]
            };
            for key in preferred_keys {
                if let Some(video_url) = ev
                    .get(*key)
                    .and_then(|obj| obj.get("video"))
                    .and_then(|v| v.as_str())
                {
                    push_url(&mut direct_mp4s, &mut hls_masters, video_url);
                }
            }
            if let Some(map) = ev.as_object() {
                for obj in map.values() {
                    if let Some(video_url) = obj.get("video").and_then(|v| v.as_str()) {
                        push_url(&mut direct_mp4s, &mut hls_masters, video_url);
                    }
                }
            }
        }
    }

    if direct_mp4s.is_empty() && hls_masters.is_empty() {
        let fallback = extract_apple_media_urls_from_html_for_kind(json_body, kind);
        for u in fallback.direct_mp4s {
            push_url(&mut direct_mp4s, &mut hls_masters, &u);
        }
        for u in fallback.hls_masters {
            push_url(&mut direct_mp4s, &mut hls_masters, &u);
        }
    }

    AppleHtmlMediaUrls {
        direct_mp4s,
        hls_masters,
    }
}

fn mem_webplaykid_cache() -> &'static Mutex<Option<(String, i64)>> {
    static SLOT: OnceLock<Mutex<Option<(String, i64)>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

async fn invalidate_webplaykid_jwt(db: Option<&Database>) {
    *mem_webplaykid_cache().lock() = None;
    if let Some(db) = db {
        let _ = db
            .run(|conn| {
                let _ = conn.execute(
                    "DELETE FROM catalog_cache WHERE cache_key = ?1",
                    params![APPLE_WEBPLAYKID_CACHE_KEY],
                );
                Ok(())
            })
            .await;
    }
}

async fn load_or_fetch_webplaykid_jwt(db: Option<&Database>) -> Option<String> {
    let now = Utc::now().timestamp();

    // 1. Sub-microsecond in-memory cache
    {
        let guard = mem_webplaykid_cache().lock();
        if let Some((ref jwt, exp)) = *guard {
            if exp > now && is_jwt_fresh(jwt, now) {
                return Some(jwt.clone());
            }
        }
    }

    // 2. Persistent SQLite catalog_cache
    if let Some(db) = db {
        let db_hit: Option<(String, i64)> = db
            .run(move |conn| {
                let res = conn.query_row(
                    "SELECT payload_json, expires_at FROM catalog_cache WHERE cache_key = ?1 AND expires_at > ?2",
                    params![APPLE_WEBPLAYKID_CACHE_KEY, now],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
                );
                Ok(res.ok())
            })
            .await
            .ok()
            .flatten();

        if let Some((jwt, exp)) = db_hit {
            if is_jwt_fresh(&jwt, now) {
                *mem_webplaykid_cache().lock() = Some((jwt.clone(), exp));
                return Some(jwt);
            }
        }
    }

    // 3. Extract WebPlayKid JWT from music.apple.com's public web player JS bundle
    let index_res = tokio::time::timeout(
        META_TIMEOUT,
        apple_get("https://music.apple.com/us/browse").send(),
    )
    .await
    .ok()?
    .ok()?;
    if !index_res.status().is_success() {
        return None;
    }
    let html = tokio::time::timeout(META_TIMEOUT, index_res.text())
        .await
        .ok()?
        .ok()?;

    static SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    let script_re = SCRIPT_RE.get_or_init(|| {
        Regex::new(r#"(?i)<script[^>]+src=["'](/assets/index[^"']+\.js)["']"#).unwrap()
    });
    let rel_js = script_re
        .captures(&html)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())?;
    let js_url = format!("https://music.apple.com{}", rel_js);
    if !is_allowed_apple_media_url(&js_url) {
        return None;
    }

    let js_res = tokio::time::timeout(META_TIMEOUT, apple_get(&js_url).send())
        .await
        .ok()?
        .ok()?;
    if !js_res.status().is_success() {
        return None;
    }
    let js_bytes = read_bounded_bytes(js_res, APPLE_JS_BUNDLE_MAX_BYTES)
        .await
        .ok()??;
    let js_text = String::from_utf8_lossy(&js_bytes);
    let jwt = extract_webplaykid_jwt_from_js(&js_text)?;
    if !is_jwt_fresh(&jwt, now) {
        return None;
    }

    let exp = parse_jwt_expiry_unix(&jwt)
        .map(|e| (e - 300).min(now + APPLE_WEBPLAYKID_MAX_TTL_SECS))
        .unwrap_or(now + APPLE_WEBPLAYKID_DEFAULT_TTL_SECS)
        .max(now + 600);

    *mem_webplaykid_cache().lock() = Some((jwt.clone(), exp));
    if let Some(db) = db {
        let jwt_save = jwt.clone();
        let _ = db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at)
                     VALUES (?1, 'apple_webplaykid', ?2, ?3)
                     ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, expires_at = excluded.expires_at",
                    params![APPLE_WEBPLAYKID_CACHE_KEY, jwt_save, exp],
                )?;
                Ok(())
            })
            .await;
    }
    Some(jwt)
}

/// Optional `WebPlayKid` JWT -> `amp-api.music.apple.com/v1/catalog/{country}/{albums|artists}/{id}?extend=editorialVideo`
/// fast path. Returns `None` cleanly on ANY failure, expiry, or empty editorial video so the
/// caller strictly falls back to the proven Batch 2 HTML parser with zero regressions.
async fn try_fetch_amp_api_animated(
    db: Option<&Database>,
    target_url: &str,
    kind: &str,
    cache_root: &Path,
    cache_key: &str,
) -> Option<CachedMediaEntry> {
    let (country, catalog_id) = parse_apple_catalog_country_and_id(target_url, kind)?;
    let jwt = load_or_fetch_webplaykid_jwt(db).await?;

    let resource = if kind.eq_ignore_ascii_case("artist") {
        "artists"
    } else {
        "albums"
    };
    let amp_url = format!(
        "https://amp-api.music.apple.com/v1/catalog/{}/{}/{}?extend=editorialVideo",
        country, resource, catalog_id
    );
    if !is_allowed_apple_media_url(&amp_url) {
        return None;
    }

    let resp = tokio::time::timeout(
        META_TIMEOUT,
        http_client()
            .get(&amp_url)
            .header(reqwest::header::AUTHORIZATION, format!("Bearer {}", jwt))
            .header(reqwest::header::ORIGIN, APPLE_ORIGIN)
            .header(reqwest::header::REFERER, APPLE_REFERER)
            .send(),
    )
    .await
    .ok()?
    .ok()?;

    if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
        invalidate_webplaykid_jwt(db).await;
        return None;
    }
    if !resp.status().is_success() {
        return None;
    }

    let body = tokio::time::timeout(META_TIMEOUT, resp.text())
        .await
        .ok()?
        .ok()?;
    let media_urls = extract_amp_api_media_urls(&body, kind);

    for mp4_url in media_urls.direct_mp4s.iter().take(2) {
        if let Ok(Some(hit)) =
            download_to_cache(mp4_url, cache_root, cache_key, MediaSource::AppleMusic, "mp4").await
        {
            return Some(hit);
        }
    }
    if !media_urls.hls_masters.is_empty() {
        if let RemoteFetchOutcome::Hit(hit) =
            resolve_apple_hls_masters_to_cache(&media_urls.hls_masters, kind, cache_root, cache_key)
                .await
        {
            return Some(hit);
        }
    }
    None
}

pub(super) async fn fetch_apple_music_animated(
    db: Option<&Database>,
    cache_root: &Path,
    cache_key: &str,
    kind: &str,
    artist: &str,
    album: &str,
    hint: Option<&DirectMediaHint>,
) -> RemoteFetchOutcome {
    let mut had_transient = false;
    let mut candidate_urls: Vec<String> = Vec::new();

    // Direct-ID / override fast path: avoid fuzzy iTunes text search whenever we already
    // have a validated Apple Music URL or numeric iTunes artistId/collectionId.
    if let Some(h) = hint {
        if let Some(ref raw_url) = h.apple_music_url {
            if is_allowed_apple_media_url(raw_url) {
                candidate_urls.push(raw_url.trim().to_string());
            }
        }
        if candidate_urls.is_empty() {
            if let Some(ref iid) = h.itunes_id {
                if let Some(u) = lookup_apple_url_by_itunes_id(kind, iid).await {
                    candidate_urls.push(u);
                }
            }
        }
    }

    if candidate_urls.is_empty() {
        let cleaned_album = if kind == "artist" {
            String::new()
        } else {
            let stripped = crate::library::pairs::strip_edition_suffix(album);
            if stripped.trim().is_empty() {
                album.trim().to_string()
            } else {
                stripped
            }
        };
        let query = if kind == "artist" {
            artist.trim().to_string()
        } else {
            format!("{} {}", artist.trim(), cleaned_album.trim())
                .trim()
                .to_string()
        };
        if query.is_empty() {
            return RemoteFetchOutcome::DefinitiveMiss;
        }

        let entity = if kind == "artist" { "musicArtist" } else { "album" };
        crate::catalog::itunes::shared_itunes_guard().acquire().await;
        let search_url = format!(
            "https://itunes.apple.com/search?term={}&entity={}&limit=10&country=us",
            urlencoding::encode(&query),
            entity
        );

        let search_res = match tokio::time::timeout(META_TIMEOUT, apple_get(&search_url).send()).await {
            Ok(Ok(r)) => r,
            _ => return RemoteFetchOutcome::TransientError,
        };

        if search_res.status().is_server_error() || search_res.status().as_u16() == 429 {
            return RemoteFetchOutcome::TransientError;
        }
        if !search_res.status().is_success() {
            return RemoteFetchOutcome::DefinitiveMiss;
        }
        let json: serde_json::Value =
            match tokio::time::timeout(META_TIMEOUT, search_res.json()).await {
                Ok(Ok(j)) => j,
                _ => return RemoteFetchOutcome::TransientError,
            };
        let results = json
            .get("results")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        let norm_artist = normalize_key_part(artist);
        candidate_urls = if kind == "artist" {
            let mut out = Vec::new();
            for item in &results {
                let Some(url) = item.get("artistLinkUrl").and_then(|v| v.as_str()) else {
                    continue;
                };
                let item_artist = item
                    .get("artistName")
                    .and_then(|v| v.as_str())
                    .map(normalize_key_part)
                    .unwrap_or_default();
                if !norm_artist.is_empty() && !names_compatible(&item_artist, &norm_artist) {
                    continue;
                }
                let s = url.to_string();
                if !out.contains(&s) {
                    out.push(s);
                    if out.len() >= 3 {
                        break;
                    }
                }
            }
            if out.is_empty() {
                if let Some(first_url) = results
                    .iter()
                    .find_map(|item| item.get("artistLinkUrl").and_then(|v| v.as_str()))
                {
                    out.push(first_url.to_string());
                }
            }
            out
        } else {
            let mut out = rank_itunes_album_candidates(&results, artist, album);
            // iTunes album search frequently misses underground/exact albums when artist+album tokens
            // collide with unrelated singles; fall back to Artist -> Albums lookup to find real albums.
            if out.len() < 2 && !norm_artist.is_empty() {
                match lookup_itunes_albums_via_artist(artist, album).await {
                    Ok(via_artist) => {
                        for u in via_artist {
                            if !out.contains(&u) {
                                out.push(u);
                                if out.len() >= 4 {
                                    break;
                                }
                            }
                        }
                    }
                    Err(()) => {
                        had_transient = true;
                    }
                }
            }
            out
        };
    }

    if candidate_urls.is_empty() {
        return if had_transient {
            RemoteFetchOutcome::TransientError
        } else {
            RemoteFetchOutcome::DefinitiveMiss
        };
    }

    candidate_urls.truncate(4);
    for target_url in candidate_urls {
        if !is_allowed_apple_media_url(&target_url) {
            continue;
        }
        // Fast path: cached WebPlayKid JWT -> amp-api editorialVideo.
        // Strictly falls back to the proven Batch 2 HTML parser on any error/expiry/miss.
        if let Some(hit) =
            try_fetch_amp_api_animated(db, &target_url, kind, cache_root, cache_key).await
        {
            return RemoteFetchOutcome::Hit(hit);
        }

        let page_res = match tokio::time::timeout(META_TIMEOUT, apple_get(&target_url).send()).await
        {
            Ok(Ok(r)) => r,
            _ => {
                had_transient = true;
                continue;
            }
        };
        if page_res.status().is_server_error() || page_res.status().as_u16() == 429 {
            had_transient = true;
            continue;
        }
        if !page_res.status().is_success() {
            continue;
        }
        let html = match tokio::time::timeout(META_TIMEOUT, page_res.text()).await {
            Ok(Ok(t)) => t,
            _ => {
                had_transient = true;
                continue;
            }
        };

        let media_urls = extract_apple_media_urls_from_html_for_kind(&html, kind);
        for mp4_url in media_urls.direct_mp4s.iter().take(2) {
            match download_to_cache(mp4_url, cache_root, cache_key, MediaSource::AppleMusic, "mp4")
                .await
            {
                Ok(Some(hit)) => return RemoteFetchOutcome::Hit(hit),
                Err(()) => had_transient = true,
                Ok(None) => {}
            }
        }
        if !media_urls.hls_masters.is_empty() {
            match resolve_apple_hls_masters_to_cache(
                &media_urls.hls_masters,
                kind,
                cache_root,
                cache_key,
            )
            .await
            {
                RemoteFetchOutcome::Hit(hit) => return RemoteFetchOutcome::Hit(hit),
                RemoteFetchOutcome::TransientError => had_transient = true,
                RemoteFetchOutcome::DefinitiveMiss => {}
            }
        }
    }

    if had_transient {
        RemoteFetchOutcome::TransientError
    } else {
        RemoteFetchOutcome::DefinitiveMiss
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_apple_hls_master_and_byterange_mp4_variants() {
        let html = r#"
            {"editorialVideo":{"motionDetailSquare":{"video":"https:\/\/mvod.itunes.apple.com\/itunes-assets\/HLSMusic116\/v4\/aa\/bb\/cc\/P123_default.m3u8"},
            "motionArtistWide16x9":{"video":"https://mvod.itunes.apple.com/itunes-assets/HLSMusic126/v4/dd/ee/ff/P456_default.m3u8"}}}
        "#;
        let urls = extract_apple_media_urls_from_html(html);
        assert!(urls.direct_mp4s.is_empty());
        assert_eq!(urls.hls_masters.len(), 2);
        assert_eq!(
            urls.hls_masters[0],
            "https://mvod.itunes.apple.com/itunes-assets/HLSMusic116/v4/aa/bb/cc/P123_default.m3u8"
        );

        let master = "\
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=175420,CODECS=\"avc1.64001f\",RESOLUTION=486x486,URI=\"https://mvod.itunes.apple.com/iframes.m3u8\"
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=10465734,BANDWIDTH=13632348,VIDEO-RANGE=SDR,CODECS=\"hvc1.2.4.H150.B0\",RESOLUTION=2160x2160
https://mvod.itunes.apple.com/itunes-assets/v4/4k_hevc.m3u8
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=2489991,BANDWIDTH=2638011,VIDEO-RANGE=SDR,CODECS=\"avc1.64001f\",RESOLUTION=960x960
https://mvod.itunes.apple.com/itunes-assets/v4/960_avc.m3u8
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=2125377,BANDWIDTH=2567366,VIDEO-RANGE=SDR,CODECS=\"avc1.64001f\",RESOLUTION=1024x576
https://mvod.itunes.apple.com/itunes-assets/v4/1024x576_avc.m3u8
";
        let variants = parse_hls_master_variants(master, &urls.hls_masters[0]);
        assert_eq!(variants.len(), 3);

        // Album selects square avc1 SDR (960x960) over 4K HEVC or widescreen
        let best_album = select_best_hls_variant(&variants, "album").unwrap();
        assert_eq!(best_album.width, 960);
        assert_eq!(best_album.height, 960);
        assert!(best_album.codecs.contains("avc1"));

        // Artist selects widescreen avc1 SDR (1024x576) over square or 4K HEVC
        let best_artist = select_best_hls_variant(&variants, "artist").unwrap();
        assert_eq!(best_artist.width, 1024);
        assert_eq!(best_artist.height, 576);

        let variant_m3u8 = "\
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MAP:URI=\"P123_Anull_video_gr250_sdr_960x960-.mp4\",BYTERANGE=\"898@0\"
#EXTINF:2.92000,
#EXT-X-BYTERANGE:2088048@898
P123_Anull_video_gr250_sdr_960x960-.mp4
#EXTINF:2.92000,
#EXT-X-BYTERANGE:2224627@2088946
P123_Anull_video_gr250_sdr_960x960-.mp4
#EXT-X-ENDLIST
";
        let resolved = extract_mp4_from_hls_variant(
            variant_m3u8,
            "https://mvod.itunes.apple.com/itunes-assets/HLSMusic126/v4/9f/76/cf/P123_960x960.m3u8",
        );
        assert_eq!(
            resolved,
            Some(HlsVariantMedia::DirectMp4(
                "https://mvod.itunes.apple.com/itunes-assets/HLSMusic126/v4/9f/76/cf/P123_Anull_video_gr250_sdr_960x960-.mp4".to_string()
            ))
        );
    }

    #[test]
    fn extracts_nested_album_video_artwork_and_editorial_video_with_preview_frames() {
        // Real Apple Music album HTML puts nested previewFrame objects BEFORE "video"
        // and often places unrelated .m3u8 URLs earlier on the page.
        let album_html = r#"
            {"relatedTrailer":"https://mvod.itunes.apple.com/itunes-assets/HLSMusic100/v4/00/unrelated_trailer.m3u8",
             "tallVideoArtwork":{"dictionary":{"motionDetailTall":{"previewFrame":{"bgColor":"010001","height":2732,"url":"https://is1-ssl.mzstatic.com/image/thumb/preview.png/{w}x{h}bb.{f}","width":2048},"video":"https://mvod.itunes.apple.com/itunes-assets/HLSMusic122/v4/tall/P999_default.m3u8"}}},
             "videoArtwork":{"dictionary":{"motionDetailSquare":{"previewFrame":{"bgColor":"010001","height":3840,"url":"https://is1-ssl.mzstatic.com/image/thumb/preview_sq.png/{w}x{h}bb.{f}","width":3840},"video":"https:\/\/mvod.itunes.apple.com\/itunes-assets\/HLSMusic112\/v4\/sq\/P471_default.m3u8"}}}}
        "#;

        let extracted = extract_apple_media_urls_from_html_for_kind(album_html, "album");
        assert!(extracted.hls_masters.len() >= 3);
        // motionDetailSquare must be ranked FIRST ahead of tall and unrelated trailer URLs
        assert_eq!(
            extracted.hls_masters[0],
            "https://mvod.itunes.apple.com/itunes-assets/HLSMusic112/v4/sq/P471_default.m3u8"
        );
        assert_eq!(
            extracted.hls_masters[1],
            "https://mvod.itunes.apple.com/itunes-assets/HLSMusic122/v4/tall/P999_default.m3u8"
        );

        // Nested editorialVideo with previewFrame before video must also extract cleanly
        let editorial_html = r#"
            {"editorialVideo":{"motionDetailSquare":{"previewFrame":{"width":1080,"height":1080,"url":"https://is1-ssl.mzstatic.com/p.jpg"},"video":"https://mvod.itunes.apple.com/itunes-assets/HLSMusic126/v4/ed/P777_default.m3u8"}}}
        "#;
        let ed_extracted = extract_apple_media_urls_from_html_for_kind(editorial_html, "album");
        assert_eq!(
            ed_extracted.hls_masters,
            vec!["https://mvod.itunes.apple.com/itunes-assets/HLSMusic126/v4/ed/P777_default.m3u8"]
        );

        // Artist HTML prioritizes wide 16x9 banner ahead of square 1x1
        let artist_html = r#"
            {"videoArtwork":{"dictionary":{"motionArtistSquare1x1":{"previewFrame":{"width":3840},"video":"https://mvod.itunes.apple.com/v4/sq_art.m3u8"}}},
             "tallVideoArtwork":{"dictionary":{"motionArtistWide16x9":{"previewFrame":{"width":3840},"video":"https://mvod.itunes.apple.com/v4/wide_art.m3u8"}}}}
        "#;
        let art_extracted = extract_apple_media_urls_from_html_for_kind(artist_html, "artist");
        assert_eq!(
            art_extracted.hls_masters[0],
            "https://mvod.itunes.apple.com/v4/wide_art.m3u8"
        );
    }

    #[test]
    fn ranks_itunes_album_candidates_and_rejects_wrong_artist_singles() {
        let items = vec![
            serde_json::json!({
                "artistName": "Excision & Juelz",
                "collectionName": "Jump Out - Single",
                "trackCount": 1,
                "collectionExplicitness": "notExplicit",
                "collectionViewUrl": "https://music.apple.com/us/album/jump-out-single/111"
            }),
            serde_json::json!({
                "artistName": "OsamaSon",
                "collectionName": "Jump Out - Single",
                "trackCount": 1,
                "collectionExplicitness": "explicit",
                "collectionViewUrl": "https://music.apple.com/us/album/jump-out-single/222"
            }),
            serde_json::json!({
                "artistName": "OsamaSon",
                "collectionName": "Jump Out",
                "trackCount": 18,
                "collectionExplicitness": "explicit",
                "collectionViewUrl": "https://music.apple.com/us/album/jump-out/333"
            }),
        ];

        let ranked = rank_itunes_album_candidates(&items, "OsamaSon", "Jump Out");
        assert_eq!(
            ranked,
            vec![
                "https://music.apple.com/us/album/jump-out/333".to_string(),
                "https://music.apple.com/us/album/jump-out-single/222".to_string(),
            ]
        );

        // Wrong artist only -> returns empty (never poisons cache with wrong artist!)
        let wrong_only = vec![items[0].clone()];
        assert!(rank_itunes_album_candidates(&wrong_only, "OsamaSon", "Jump Out").is_empty());
    }

    #[test]
    fn webplaykid_jwt_extraction_expiry_and_amp_api_fallback_safety() {
        // Header: {"alg":"ES256","typ":"JWT","kid":"WebPlayKid"}
        // Payload: {"iss":"APPLE","exp":2000000000}
        let header = "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6IldlYlBsYXlLaWQifQ";
        let payload_fresh = "eyJpc3MiOiJBUFBMSSIsImV4cCI6MjAwMDAwMDAwMH0";
        let payload_expired = "eyJpc3MiOiJBUFBMSSIsImV4cCI6MTAwMDAwMDAwMH0";
        let sig = "dGVzdHNpZ25hdHVyZTEyMzQ1Njc4OTA";
        let fresh_jwt = format!("{}.{}.{}", header, payload_fresh, sig);
        let expired_jwt = format!("{}.{}.{}", header, payload_expired, sig);

        let js_bundle = format!("const config={{developerToken:\"{}\"}};", fresh_jwt);
        assert_eq!(
            extract_webplaykid_jwt_from_js(&js_bundle).as_deref(),
            Some(fresh_jwt.as_str())
        );
        assert!(extract_webplaykid_jwt_from_js("const x = 'no-token-here';").is_none());

        assert_eq!(parse_jwt_expiry_unix(&fresh_jwt), Some(2_000_000_000));
        assert!(is_jwt_fresh(&fresh_jwt, 1_700_000_000));
        assert!(!is_jwt_fresh(&expired_jwt, 1_700_000_000));

        assert_eq!(
            parse_apple_catalog_country_and_id(
                "https://music.apple.com/us/album/whole-lotta-red/1546163603",
                "album"
            ),
            Some(("us".to_string(), "1546163603".to_string()))
        );
        assert_eq!(
            parse_apple_catalog_country_and_id(
                "https://music.apple.com/gb/artist/playboi-carti/982372505",
                "artist"
            ),
            Some(("gb".to_string(), "982372505".to_string()))
        );
        // SSRF host rejected cleanly -> triggers fallback
        assert_eq!(
            parse_apple_catalog_country_and_id(
                "https://evil.example.com/us/album/foo/12345",
                "album"
            ),
            None
        );

        let amp_json = r#"{
            "data": [{
                "attributes": {
                    "editorialVideo": {
                        "motionDetailSquare": {
                            "video": "https://mvod.itunes.apple.com/itunes-assets/HLSVideo/master.m3u8"
                        },
                        "motionDetailTall": {
                            "video": "https://evil.example.com/blocked.m3u8"
                        }
                    }
                }
            }]
        }"#;
        let extracted = extract_amp_api_media_urls(amp_json, "album");
        assert_eq!(
            extracted.hls_masters,
            vec!["https://mvod.itunes.apple.com/itunes-assets/HLSVideo/master.m3u8".to_string()]
        );

        // Malformed / empty amp-api payload yields empty cleanly so Batch 2 HTML fallback runs
        let empty = extract_amp_api_media_urls("{\"errors\":[{\"status\":\"401\"}]}", "album");
        assert!(empty.direct_mp4s.is_empty());
        assert!(empty.hls_masters.is_empty());
    }
}
