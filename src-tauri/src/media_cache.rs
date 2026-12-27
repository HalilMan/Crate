use crate::config::AppConfig;
use md5::{Digest, Md5};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const NEGATIVE_CACHE_TTL_SECS: u64 = 24 * 60 * 60;
const NEGATIVE_CACHE_PREFIX: &str = "v3:";
const MAX_DOWNLOAD_BYTES: usize = 25 * 1024 * 1024; // 25 MiB cap for cached loops
const MAX_MEDIA_CACHE_BYTES: u64 = 500 * 1024 * 1024; // 500 MiB LRU disk cap
const MAX_MISS_FILES: usize = 5000;
const APPLE_REFERER: &str = "https://music.apple.com/";
const META_TIMEOUT: Duration = Duration::from_secs(8);
const BINARY_TRANSFER_TIMEOUT: Duration = Duration::from_secs(25);

const LOCAL_ALBUM_CANDIDATES: [&str; 3] = ["cover.mp4", "cover.webm", "cover.gif"];
const LOCAL_ARTIST_CANDIDATES: [&str; 6] = [
    "banner.mp4",
    "banner.webm",
    "artist.mp4",
    "artist.webm",
    "banner.gif",
    "artist.gif",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaKind {
    Video,
    Gif,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaSource {
    Local,
    AppleMusic,
    YtDlp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalDetectedMedia {
    pub path: PathBuf,
    pub mime: String,
    pub media_kind: MediaKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedMediaEntry {
    pub filename: String,
    pub path: PathBuf,
    pub mime: String,
    pub media_kind: MediaKind,
    pub source: MediaSource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaCacheStats {
    pub file_count: usize,
    pub total_bytes: u64,
    pub miss_count: usize,
    pub ytdlp_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClearCacheResult {
    pub removed_files: usize,
    pub freed_bytes: u64,
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn classify_media_path(path: &Path) -> Option<(String, MediaKind)> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "mp4" | "m4v" => Some(("video/mp4".to_string(), MediaKind::Video)),
        "webm" => Some(("video/webm".to_string(), MediaKind::Video)),
        "gif" => Some(("image/gif".to_string(), MediaKind::Gif)),
        _ => None,
    }
}

fn find_matching_file_in_dir(dir: &Path, candidates: &[&str]) -> Option<LocalDetectedMedia> {
    if !dir.is_dir() {
        return None;
    }
    let entries: Vec<(String, PathBuf)> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.is_file() {
                let name = e.file_name().to_string_lossy().to_ascii_lowercase();
                Some((name, p))
            } else {
                None
            }
        })
        .collect();

    for cand in candidates {
        if let Some((_, path)) = entries.iter().find(|(name, _)| name == cand) {
            if let Some((mime, media_kind)) = classify_media_path(path) {
                if fs::metadata(path).map(|m| m.len() > 0).unwrap_or(false) {
                    return Some(LocalDetectedMedia {
                        path: path.clone(),
                        mime,
                        media_kind,
                    });
                }
            }
        }
    }
    None
}

/// Detect local animated/video cover inside an album folder without modifying any library files.
pub fn detect_local_album_media(album_folder: &Path) -> Option<LocalDetectedMedia> {
    find_matching_file_in_dir(album_folder, &LOCAL_ALBUM_CANDIDATES)
}

/// Detect local animated/video banner inside an artist folder without modifying any library files.
pub fn detect_local_artist_media(artist_folder: &Path) -> Option<LocalDetectedMedia> {
    find_matching_file_in_dir(artist_folder, &LOCAL_ARTIST_CANDIDATES)
}

fn normalize_key_part(raw: &str) -> String {
    raw.trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn build_cache_key(kind: &str, artist: &str, album_or_title: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(kind.trim().to_ascii_lowercase().as_bytes());
    hasher.update(b"|");
    hasher.update(normalize_key_part(artist).as_bytes());
    hasher.update(b"|");
    hasher.update(normalize_key_part(album_or_title).as_bytes());
    format!("{:x}", hasher.finalize())
}

pub fn files_dir(cache_root: &Path) -> PathBuf {
    cache_root.join("files")
}

pub fn misses_dir(cache_root: &Path) -> PathBuf {
    cache_root.join("misses")
}

fn source_tag(source: MediaSource) -> &'static str {
    match source {
        MediaSource::Local => "local",
        MediaSource::AppleMusic => "apple",
        MediaSource::YtDlp => "ytdlp",
    }
}

fn parse_source_from_filename(filename: &str) -> MediaSource {
    if filename.contains("_ytdlp.") {
        MediaSource::YtDlp
    } else {
        MediaSource::AppleMusic
    }
}

/// Look up an existing cached media file in `cache_root/files/` for the given key.
pub fn find_cached_media(
    cache_root: &Path,
    cache_key: &str,
    allow_apple: bool,
    allow_ytdlp: bool,
) -> Option<CachedMediaEntry> {
    let dir = files_dir(cache_root);
    if !dir.is_dir() {
        return None;
    }

    let mut prefixes: Vec<(MediaSource, String)> = Vec::new();
    if allow_apple {
        prefixes.push((MediaSource::AppleMusic, format!("{}_apple", cache_key)));
    }
    if allow_ytdlp {
        prefixes.push((MediaSource::YtDlp, format!("{}_ytdlp", cache_key)));
    }

    for (source, prefix) in prefixes {
        for ext in ["mp4", "webm", "gif"] {
            let filename = format!("{}.{}", prefix, ext);
            let path = dir.join(&filename);
            if path.is_file() && fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false) {
                if let Some((mime, media_kind)) = classify_media_path(&path) {
                    return Some(CachedMediaEntry {
                        filename,
                        path,
                        mime,
                        media_kind,
                        source,
                    });
                }
            }
        }
    }
    None
}

fn miss_marker_path(cache_root: &Path, cache_key: &str, source: MediaSource) -> PathBuf {
    misses_dir(cache_root).join(format!("{}_{}.miss", cache_key, source_tag(source)))
}

pub fn is_negative_cached(
    cache_root: &Path,
    cache_key: &str,
    source: MediaSource,
    ttl_secs: u64,
) -> bool {
    let path = miss_marker_path(cache_root, cache_key, source);
    let Ok(raw) = fs::read_to_string(&path) else {
        return false;
    };
    let trimmed = raw.trim();
    // Invalidate legacy pre-v2 negative cache markers created before HLS resolution support.
    let Some(ts_str) = trimmed.strip_prefix(NEGATIVE_CACHE_PREFIX) else {
        let _ = fs::remove_file(&path);
        return false;
    };
    let Ok(ts) = ts_str.parse::<u64>() else {
        let _ = fs::remove_file(&path);
        return false;
    };
    let now = now_unix_secs();
    if now.saturating_sub(ts) < ttl_secs {
        true
    } else {
        let _ = fs::remove_file(&path);
        false
    }
}

pub fn write_negative_cache(cache_root: &Path, cache_key: &str, source: MediaSource) {
    let dir = misses_dir(cache_root);
    if fs::create_dir_all(&dir).is_ok() {
        let _ = fs::write(
            miss_marker_path(cache_root, cache_key, source),
            format!("{}{}", NEGATIVE_CACHE_PREFIX, now_unix_secs()),
        );
    }
}

pub fn is_valid_cache_filename(filename: &str) -> bool {
    if filename.is_empty() || filename.len() > 128 {
        return false;
    }
    if filename.contains('/') || filename.contains('\\') || filename.contains("..") {
        return false;
    }
    filename
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.')
}

pub fn is_ytdlp_available() -> bool {
    static DETECTED: OnceLock<bool> = OnceLock::new();
    *DETECTED.get_or_init(|| {
        let mut cmd = std::process::Command::new("yt-dlp");
        cmd.arg("--version")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd.status().map(|s| s.success()).unwrap_or(false)
    })
}

pub fn get_cache_stats(cache_root: &Path) -> MediaCacheStats {
    let mut file_count = 0usize;
    let mut total_bytes = 0u64;
    if let Ok(entries) = fs::read_dir(files_dir(cache_root)) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_file() {
                file_count += 1;
                total_bytes += fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    let mut miss_count = 0usize;
    if let Ok(entries) = fs::read_dir(misses_dir(cache_root)) {
        for entry in entries.flatten() {
            if entry.path().is_file() {
                miss_count += 1;
            }
        }
    }
    MediaCacheStats {
        file_count,
        total_bytes,
        miss_count,
        ytdlp_available: is_ytdlp_available(),
    }
}

pub fn clear_cache(cache_root: &Path) -> ClearCacheResult {
    let mut removed_files = 0usize;
    let mut freed_bytes = 0u64;

    for sub in [files_dir(cache_root), misses_dir(cache_root)] {
        if let Ok(entries) = fs::read_dir(&sub) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_file() {
                    let sz = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                    if fs::remove_file(&p).is_ok() {
                        removed_files += 1;
                        freed_bytes += sz;
                    }
                }
            }
        }
    }

    ClearCacheResult {
        removed_files,
        freed_bytes,
    }
}

pub fn enforce_media_cache_cap(cache_root: &Path, max_bytes: u64) {
    // 1. LRU eviction on cached media files
    let fdir = files_dir(cache_root);
    if let Ok(rd) = fs::read_dir(&fdir) {
        let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
        let mut total: u64 = 0;
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                let len = meta.len();
                let mtime = meta.modified().unwrap_or(UNIX_EPOCH);
                total = total.saturating_add(len);
                files.push((p, len, mtime));
            }
        }
        if total > max_bytes {
            files.sort_by_key(|(_, _, mtime)| *mtime);
            for (p, len, _) in files {
                if total <= max_bytes {
                    break;
                }
                if fs::remove_file(&p).is_ok() {
                    total = total.saturating_sub(len);
                }
            }
        }
    }

    // 2. Prune expired, malformed, or excess .miss markers
    let mdir = misses_dir(cache_root);
    if let Ok(rd) = fs::read_dir(&mdir) {
        let now = now_unix_secs();
        let mut valid_misses: Vec<(PathBuf, u64)> = Vec::new();
        for entry in rd.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let keep = fs::read_to_string(&p)
                .ok()
                .and_then(|raw| raw.trim().strip_prefix(NEGATIVE_CACHE_PREFIX).map(str::to_string))
                .and_then(|ts_s| ts_s.parse::<u64>().ok())
                .filter(|ts| now.saturating_sub(*ts) < NEGATIVE_CACHE_TTL_SECS);
            if let Some(ts) = keep {
                valid_misses.push((p, ts));
            } else {
                let _ = fs::remove_file(&p);
            }
        }
        if valid_misses.len() > MAX_MISS_FILES {
            valid_misses.sort_by_key(|(_, ts)| *ts);
            let excess = valid_misses.len() - MAX_MISS_FILES;
            for (p, _) in valid_misses.into_iter().take(excess) {
                let _ = fs::remove_file(&p);
            }
        }
    }
}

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

enum RemoteFetchOutcome {
    Hit(CachedMediaEntry),
    DefinitiveMiss,
    TransientError,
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

pub fn extract_apple_media_urls_from_html(html: &str) -> AppleHtmlMediaUrls {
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

    // 1. Prioritize explicit editorialVideo keys first (animated artwork / artist motion banners)
    if let Ok(ed_re) = Regex::new(
        r#""editorialVideo"\s*:\s*\{.{0,12000}?\}"#,
    ) {
        if let Ok(url_re) = Regex::new(
            r#"https://(?:mvod\.itunes\.apple\.com|is\d+-ssl\.mzstatic\.com)/[^"'\s\\<>]+?\.(?:m3u8|mp4|m4v)(?:\?[^"'\s\\<>]*)?"#,
        ) {
            for block in ed_re.find_iter(&unescaped) {
                for m in url_re.find_iter(block.as_str()) {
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

    if let Ok(mp4_re) = Regex::new(
        r#"https://(?:mvod\.itunes\.apple\.com|is\d+-ssl\.mzstatic\.com)/[^"'\s\\<>]+?\.(?:mp4|m4v)(?:\?[^"'\s\\<>]*)?"#,
    ) {
        for m in mp4_re.find_iter(&unescaped) {
            push_unique(&mut direct_mp4s, m.as_str().to_string());
        }
    }

    if let Ok(m3u8_re) = Regex::new(
        r#"https://(?:mvod\.itunes\.apple\.com|is\d+-ssl\.mzstatic\.com)/[^"'\s\\<>]+?\.m3u8(?:\?[^"'\s\\<>]*)?"#,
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

    for master_url in master_urls.iter().take(3) {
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

async fn fetch_apple_music_animated(
    cache_root: &Path,
    cache_key: &str,
    kind: &str,
    artist: &str,
    album: &str,
) -> RemoteFetchOutcome {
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
    let search_url = format!(
        "https://itunes.apple.com/search?term={}&entity={}&limit=6&country=us",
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
    let Some(results) = json.get("results").and_then(|v| v.as_array()) else {
        return RemoteFetchOutcome::DefinitiveMiss;
    };

    let norm_artist = normalize_key_part(artist);
    let norm_album = normalize_key_part(&cleaned_album);

    let mut candidate_urls: Vec<String> = Vec::new();
    for item in results {
        let Some(url) = (if kind == "artist" {
            item.get("artistLinkUrl").and_then(|v| v.as_str())
        } else {
            item.get("collectionViewUrl").and_then(|v| v.as_str())
        }) else {
            continue;
        };

        let item_artist = item
            .get("artistName")
            .and_then(|v| v.as_str())
            .map(normalize_key_part)
            .unwrap_or_default();
        let item_album = item
            .get("collectionName")
            .and_then(|v| v.as_str())
            .map(normalize_key_part)
            .unwrap_or_default();

        if !norm_artist.is_empty()
            && !item_artist.is_empty()
            && !item_artist.contains(&norm_artist)
            && !norm_artist.contains(&item_artist)
        {
            continue;
        }
        if kind == "album"
            && !norm_album.is_empty()
            && !item_album.is_empty()
            && !item_album.contains(&norm_album)
            && !norm_album.contains(&item_album)
        {
            continue;
        }

        let s = url.to_string();
        if !candidate_urls.contains(&s) {
            candidate_urls.push(s);
            if candidate_urls.len() >= 3 {
                break;
            }
        }
    }

    if candidate_urls.is_empty() {
        if let Some(first_url) = results.iter().find_map(|item| {
            if kind == "artist" {
                item.get("artistLinkUrl").and_then(|v| v.as_str())
            } else {
                item.get("collectionViewUrl").and_then(|v| v.as_str())
            }
        }) {
            candidate_urls.push(first_url.to_string());
        }
    }

    let mut had_transient = false;
    for target_url in candidate_urls {
        if !is_allowed_apple_media_url(&target_url) {
            continue;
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

        let media_urls = extract_apple_media_urls_from_html(&html);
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

async fn fetch_ytdlp_backdrop(
    cache_root: &Path,
    cache_key: &str,
    kind: &str,
    artist: &str,
    album_or_title: &str,
) -> Option<CachedMediaEntry> {
    if !is_ytdlp_available() {
        return None;
    }
    let query = if kind == "artist" {
        format!("ytsearch1:{} official music video", artist.trim())
    } else {
        format!(
            "ytsearch1:{} {} official visualizer OR music video",
            artist.trim(),
            album_or_title.trim()
        )
    };
    if artist.trim().is_empty() {
        return None;
    }

    let dir = files_dir(cache_root);
    tokio::fs::create_dir_all(&dir).await.ok()?;
    let filename = format!("{}_ytdlp.mp4", cache_key);
    let final_path = dir.join(&filename);
    let tmp_path = dir.join(format!(".{}.{}.tmp.mp4", cache_key, uuid::Uuid::new_v4()));

    let mut cmd = tokio::process::Command::new("yt-dlp");
    cmd.args([
        "--no-playlist",
        "--no-warnings",
        "--quiet",
        "--max-filesize",
        "18M",
        "-f",
        "bv[ext=mp4][height<=720][filesize<=18M]/b[ext=mp4][height<=720]/b[ext=mp4]",
        "-o",
        &tmp_path.to_string_lossy(),
        &query,
    ])
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::null());

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let status = tokio::time::timeout(Duration::from_secs(18), cmd.status())
        .await
        .ok()?
        .ok()?;

    let meta = tokio::fs::metadata(&tmp_path).await.ok();
    if !status.success() || !meta.as_ref().map(|m| m.is_file()).unwrap_or(false) {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return None;
    }

    let size = meta.map(|m| m.len()).unwrap_or(0);
    if size == 0 || (size as usize) > MAX_DOWNLOAD_BYTES {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return None;
    }

    if tokio::fs::rename(&tmp_path, &final_path).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return None;
    }

    let cap_root = cache_root.to_path_buf();
    tokio::task::spawn_blocking(move || enforce_media_cache_cap(&cap_root, MAX_MEDIA_CACHE_BYTES));

    let (mime, media_kind) = classify_media_path(&final_path)?;
    Some(CachedMediaEntry {
        filename,
        path: final_path,
        mime,
        media_kind,
        source: parse_source_from_filename(&format!("{}_ytdlp.mp4", cache_key)),
    })
}

/// Resolve remote live media (Apple Music Animated Artwork, then optional `yt-dlp`),
/// checking local cache and negative-cache markers first so misses never stall playback.
pub async fn resolve_remote_media(
    cache_root: &Path,
    cfg: &AppConfig,
    kind: &str,
    artist: &str,
    album_or_title: &str,
) -> Option<CachedMediaEntry> {
    let allow_apple = cfg.live_media_apple_enabled;
    let allow_ytdlp = cfg.live_media_ytdlp_enabled && is_ytdlp_available();
    if !allow_apple && !allow_ytdlp {
        return None;
    }

    let cache_key = build_cache_key(kind, artist, album_or_title);

    // 1. Instant local cache hit (offloaded to blocking pool)
    let hit = {
        let root = cache_root.to_path_buf();
        let key = cache_key.clone();
        tokio::task::spawn_blocking(move || find_cached_media(&root, &key, allow_apple, allow_ytdlp))
            .await
            .ok()
            .flatten()
    };
    if let Some(hit) = hit {
        return Some(hit);
    }

    // 2. Apple Music Animated Artwork
    let apple_neg = if allow_apple {
        let root = cache_root.to_path_buf();
        let key = cache_key.clone();
        tokio::task::spawn_blocking(move || {
            is_negative_cached(&root, &key, MediaSource::AppleMusic, NEGATIVE_CACHE_TTL_SECS)
        })
        .await
        .unwrap_or(false)
    } else {
        true
    };
    if allow_apple && !apple_neg {
        match fetch_apple_music_animated(cache_root, &cache_key, kind, artist, album_or_title).await
        {
            RemoteFetchOutcome::Hit(entry) => return Some(entry),
            RemoteFetchOutcome::DefinitiveMiss => {
                let root = cache_root.to_path_buf();
                let key = cache_key.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    write_negative_cache(&root, &key, MediaSource::AppleMusic);
                    enforce_media_cache_cap(&root, MAX_MEDIA_CACHE_BYTES);
                })
                .await;
            }
            RemoteFetchOutcome::TransientError => {
                // Never poison the 24h miss cache on transient timeouts or 5xx/network errors
            }
        }
    }

    // 3. Optional Music Video Backdrops (via local yt-dlp if installed & enabled)
    let ytdlp_neg = if allow_ytdlp {
        let root = cache_root.to_path_buf();
        let key = cache_key.clone();
        tokio::task::spawn_blocking(move || {
            is_negative_cached(&root, &key, MediaSource::YtDlp, NEGATIVE_CACHE_TTL_SECS)
        })
        .await
        .unwrap_or(false)
    } else {
        true
    };
    if allow_ytdlp && !ytdlp_neg {
        if let Some(entry) =
            fetch_ytdlp_backdrop(cache_root, &cache_key, kind, artist, album_or_title).await
        {
            return Some(entry);
        }
        let root = cache_root.to_path_buf();
        let key = cache_key.clone();
        let _ = tokio::task::spawn_blocking(move || {
            write_negative_cache(&root, &key, MediaSource::YtDlp);
            enforce_media_cache_cap(&root, MAX_MEDIA_CACHE_BYTES);
        })
        .await;
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("crate_media_test_{}_{}", label, Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn detects_local_album_and_artist_media_with_priority_and_without_mutating() {
        let album_dir = make_temp_dir("album");
        let artist_dir = make_temp_dir("artist");

        // Empty folders return None
        assert!(detect_local_album_media(&album_dir).is_none());
        assert!(detect_local_artist_media(&artist_dir).is_none());

        // Write cover.gif and cover.mp4 -> cover.mp4 should win priority
        fs::write(album_dir.join("cover.gif"), b"GIF89a...").unwrap();
        fs::write(album_dir.join("COVER.MP4"), b"\x00\x00\x00\x18ftypmp42").unwrap();
        let album_hit = detect_local_album_media(&album_dir).expect("should detect cover.mp4");
        assert_eq!(album_hit.mime, "video/mp4");
        assert_eq!(album_hit.media_kind, MediaKind::Video);

        // Zero-byte files are ignored; artist.mp4 detected when banner.mp4 is absent
        fs::write(artist_dir.join("banner.mp4"), b"").unwrap();
        fs::write(artist_dir.join("artist.webm"), b"\x1a\x45\xdf\xa3webm").unwrap();
        let artist_hit =
            detect_local_artist_media(&artist_dir).expect("should detect artist.webm");
        assert_eq!(artist_hit.mime, "video/webm");
        assert_eq!(artist_hit.media_kind, MediaKind::Video);

        let _ = fs::remove_dir_all(&album_dir);
        let _ = fs::remove_dir_all(&artist_dir);
    }

    #[test]
    fn negative_cache_and_cache_clear_work_cleanly() {
        let cache_root = make_temp_dir("cache");
        let key = build_cache_key("album", "Madvillain", "Madvillainy");

        // Not negative cached initially
        assert!(!is_negative_cached(
            &cache_root,
            &key,
            MediaSource::AppleMusic,
            NEGATIVE_CACHE_TTL_SECS
        ));

        // Write negative cache marker -> immediately hits within TTL
        write_negative_cache(&cache_root, &key, MediaSource::AppleMusic);
        assert!(is_negative_cached(
            &cache_root,
            &key,
            MediaSource::AppleMusic,
            NEGATIVE_CACHE_TTL_SECS
        ));
        // Independent per source (YtDlp not poisoned by AppleMusic miss)
        assert!(!is_negative_cached(
            &cache_root,
            &key,
            MediaSource::YtDlp,
            NEGATIVE_CACHE_TTL_SECS
        ));

        // Populate a cached mp4 file and verify lookup + stats + clear
        let files = files_dir(&cache_root);
        fs::create_dir_all(&files).unwrap();
        let cached_file = files.join(format!("{}_apple.mp4", key));
        fs::write(&cached_file, vec![0u8; 4096]).unwrap();

        let hit = find_cached_media(&cache_root, &key, true, false).expect("expected cache hit");
        assert_eq!(hit.source, MediaSource::AppleMusic);
        assert_eq!(hit.mime, "video/mp4");
        // Disabling apple source respects per-source toggle even on cached file
        assert!(find_cached_media(&cache_root, &key, false, false).is_none());

        let stats = get_cache_stats(&cache_root);
        assert_eq!(stats.file_count, 1);
        assert_eq!(stats.total_bytes, 4096);
        assert_eq!(stats.miss_count, 1);

        let cleared = clear_cache(&cache_root);
        assert_eq!(cleared.removed_files, 2);
        assert!(cleared.freed_bytes >= 4096);

        let after = get_cache_stats(&cache_root);
        assert_eq!(after.file_count, 0);
        assert_eq!(after.miss_count, 0);

        // Legacy pre-v2 negative cache marker (plain timestamp without "v2:" prefix) is auto-invalidated
        let misses = misses_dir(&cache_root);
        fs::create_dir_all(&misses).unwrap();
        let legacy_path = miss_marker_path(&cache_root, &key, MediaSource::AppleMusic);
        fs::write(&legacy_path, now_unix_secs().to_string()).unwrap();
        assert!(!is_negative_cached(
            &cache_root,
            &key,
            MediaSource::AppleMusic,
            NEGATIVE_CACHE_TTL_SECS
        ));
        assert!(!legacy_path.exists());

        let _ = fs::remove_dir_all(&cache_root);
    }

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

    #[tokio::test]
    #[ignore]
    async fn live_apple_music_album_and_artist_resolve_to_mp4() {
        let cache_root = make_temp_dir("live_apple");
        let cfg = AppConfig::default();

        let album_hit = resolve_remote_media(&cache_root, &cfg, "album", "The Weeknd", "After Hours")
            .await
            .expect("expected live Apple Music animated cover for The Weeknd - After Hours");
        assert_eq!(album_hit.source, MediaSource::AppleMusic);
        assert_eq!(album_hit.mime, "video/mp4");
        assert!(fs::metadata(&album_hit.path).unwrap().len() > 100_000);

        let artist_hit = resolve_remote_media(&cache_root, &cfg, "artist", "Travis Scott", "")
            .await
            .expect("expected live Apple Music artist video banner for Travis Scott");
        assert_eq!(artist_hit.source, MediaSource::AppleMusic);
        assert_eq!(artist_hit.mime, "video/mp4");
        assert!(fs::metadata(&artist_hit.path).unwrap().len() > 100_000);

        let _ = fs::remove_dir_all(&cache_root);
    }
}
