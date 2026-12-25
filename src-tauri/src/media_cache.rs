use crate::config::AppConfig;
use md5::{Digest, Md5};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const NEGATIVE_CACHE_TTL_SECS: u64 = 24 * 60 * 60;
const MAX_DOWNLOAD_BYTES: usize = 25 * 1024 * 1024; // 25 MiB cap for cached loops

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
    let Ok(ts) = raw.trim().parse::<u64>() else {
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
            now_unix_secs().to_string(),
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

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
            .timeout(Duration::from_secs(6))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

async fn download_to_cache(
    url: &str,
    cache_root: &Path,
    cache_key: &str,
    source: MediaSource,
    default_ext: &str,
) -> Option<CachedMediaEntry> {
    let res = tokio::time::timeout(Duration::from_secs(10), http_client().get(url).send())
        .await
        .ok()?
        .ok()?;
    if !res.status().is_success() {
        return None;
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

    if let Some(len) = res.content_length() {
        if len == 0 || (len as usize) > MAX_DOWNLOAD_BYTES {
            return None;
        }
    }

    let bytes = tokio::time::timeout(Duration::from_secs(10), res.bytes())
        .await
        .ok()?
        .ok()?;
    if bytes.is_empty() || bytes.len() > MAX_DOWNLOAD_BYTES {
        return None;
    }

    let dir = files_dir(cache_root);
    fs::create_dir_all(&dir).ok()?;
    let filename = format!("{}_{}.{}", cache_key, source_tag(source), ext);
    let tmp_path = dir.join(format!("{}.tmp", filename));
    let final_path = dir.join(&filename);
    fs::write(&tmp_path, &bytes).ok()?;
    if fs::rename(&tmp_path, &final_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return None;
    }

    let (mime, media_kind) = classify_media_path(&final_path)?;
    Some(CachedMediaEntry {
        filename,
        path: final_path,
        mime,
        media_kind,
        source,
    })
}

fn extract_apple_video_url_from_html(html: &str) -> Option<String> {
    // 1. Direct progressive MP4/M4V editorial motion URLs on Apple CDN
    let direct_re = Regex::new(
        r#"https://(?:mvod\.itunes\.apple\.com|is\d+-ssl\.mzstatic\.com)/[^"'\s\\<>]+?\.(?:mp4|m4v)(?:\?[^"'\s\\<>]*)?"#,
    )
    .ok()?;
    if let Some(m) = direct_re.find(html) {
        return Some(m.as_str().replace("\\u002F", "/").replace("\\/", "/"));
    }

    // 2. Unescaped or JSON-escaped editorialVideo mp4 references
    let unescaped = html.replace("\\u002F", "/").replace("\\/", "/");
    if let Some(m) = direct_re.find(&unescaped) {
        return Some(m.as_str().to_string());
    }
    None
}

async fn fetch_apple_music_animated(
    cache_root: &Path,
    cache_key: &str,
    kind: &str,
    artist: &str,
    album: &str,
) -> Option<CachedMediaEntry> {
    let query = if kind == "artist" {
        artist.trim().to_string()
    } else {
        format!("{} {}", artist.trim(), album.trim()).trim().to_string()
    };
    if query.is_empty() {
        return None;
    }

    let entity = if kind == "artist" { "musicArtist" } else { "album" };
    let search_url = format!(
        "https://itunes.apple.com/search?term={}&entity={}&limit=3&country=us",
        urlencoding::encode(&query),
        entity
    );

    let search_res = tokio::time::timeout(
        Duration::from_secs(4),
        http_client().get(&search_url).send(),
    )
    .await
    .ok()?
    .ok()?;

    if !search_res.status().is_success() {
        return None;
    }
    let json: serde_json::Value = tokio::time::timeout(Duration::from_secs(4), search_res.json())
        .await
        .ok()?
        .ok()?;
    let results = json.get("results")?.as_array()?;
    let target_url = results.iter().find_map(|item| {
        if kind == "artist" {
            item.get("artistLinkUrl").and_then(|v| v.as_str())
        } else {
            item.get("collectionViewUrl").and_then(|v| v.as_str())
        }
    })?;

    let page_res = tokio::time::timeout(
        Duration::from_secs(5),
        http_client().get(target_url).send(),
    )
    .await
    .ok()?
    .ok()?;
    if !page_res.status().is_success() {
        return None;
    }
    let html = tokio::time::timeout(Duration::from_secs(5), page_res.text())
        .await
        .ok()?
        .ok()?;

    let video_url = extract_apple_video_url_from_html(&html)?;
    download_to_cache(&video_url, cache_root, cache_key, MediaSource::AppleMusic, "mp4").await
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
    fs::create_dir_all(&dir).ok()?;
    let filename = format!("{}_ytdlp.mp4", cache_key);
    let final_path = dir.join(&filename);
    let tmp_path = dir.join(format!("{}.tmp.mp4", cache_key));
    let _ = fs::remove_file(&tmp_path);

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

    if !status.success() || !tmp_path.is_file() {
        let _ = fs::remove_file(&tmp_path);
        return None;
    }

    let size = fs::metadata(&tmp_path).map(|m| m.len()).unwrap_or(0);
    if size == 0 || (size as usize) > MAX_DOWNLOAD_BYTES {
        let _ = fs::remove_file(&tmp_path);
        return None;
    }

    if fs::rename(&tmp_path, &final_path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return None;
    }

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

    // 1. Instant local cache hit
    if let Some(hit) = find_cached_media(cache_root, &cache_key, allow_apple, allow_ytdlp) {
        return Some(hit);
    }

    // 2. Apple Music Animated Artwork
    if allow_apple
        && !is_negative_cached(
            cache_root,
            &cache_key,
            MediaSource::AppleMusic,
            NEGATIVE_CACHE_TTL_SECS,
        )
    {
        if let Some(entry) =
            fetch_apple_music_animated(cache_root, &cache_key, kind, artist, album_or_title).await
        {
            return Some(entry);
        }
        write_negative_cache(cache_root, &cache_key, MediaSource::AppleMusic);
    }

    // 3. Optional Music Video Backdrops (via local yt-dlp if installed & enabled)
    if allow_ytdlp
        && !is_negative_cached(
            cache_root,
            &cache_key,
            MediaSource::YtDlp,
            NEGATIVE_CACHE_TTL_SECS,
        )
    {
        if let Some(entry) =
            fetch_ytdlp_backdrop(cache_root, &cache_key, kind, artist, album_or_title).await
        {
            return Some(entry);
        }
        write_negative_cache(cache_root, &cache_key, MediaSource::YtDlp);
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

        let _ = fs::remove_dir_all(&cache_root);
    }
}
