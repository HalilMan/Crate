mod apple;
mod local;
mod ytdlp;

pub use local::{classify_media_path, detect_local_album_media, detect_local_artist_media};

use apple::fetch_apple_music_animated;
use ytdlp::{enforce_media_cache_cap, fetch_ytdlp_backdrop, is_ytdlp_available};

use crate::config::AppConfig;
use crate::db::Database;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) const NEGATIVE_CACHE_TTL_SECS: u64 = 24 * 60 * 60;
pub(super) const NEGATIVE_CACHE_PREFIX: &str = "v4:";
pub(super) const MAX_DOWNLOAD_BYTES: usize = 25 * 1024 * 1024; // 25 MiB cap for cached loops
pub(super) const MAX_MEDIA_CACHE_BYTES: u64 = 500 * 1024 * 1024; // 500 MiB LRU disk cap
pub(super) const MAX_MISS_FILES: usize = 5000;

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

pub(super) fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(super) fn normalize_key_part(raw: &str) -> String {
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

pub(super) fn source_tag(source: MediaSource) -> &'static str {
    match source {
        MediaSource::Local => "local",
        MediaSource::AppleMusic => "apple",
        MediaSource::YtDlp => "ytdlp",
    }
}

pub(super) fn parse_source_from_filename(filename: &str) -> MediaSource {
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

pub fn invalidate_negative_cache(cache_root: &Path, cache_key: &str, source: MediaSource) -> bool {
    let path = miss_marker_path(cache_root, cache_key, source);
    if path.is_file() {
        fs::remove_file(&path).is_ok()
    } else {
        false
    }
}

/// Remove any `v4:` negative `.miss` markers and stale cached media files for an entity
/// (used when a user saves or clears a manual Apple Music / catalog match override).
pub fn invalidate_entity_media_cache(
    cache_root: &Path,
    kind: &str,
    artist: &str,
    album_or_title: &str,
) -> usize {
    let key = build_cache_key(kind, artist, album_or_title);
    let mut removed = 0usize;
    for source in [MediaSource::AppleMusic, MediaSource::YtDlp] {
        if invalidate_negative_cache(cache_root, &key, source) {
            removed += 1;
        }
    }
    let dir = files_dir(cache_root);
    for source in [MediaSource::AppleMusic, MediaSource::YtDlp] {
        for ext in ["mp4", "webm", "gif"] {
            let p = dir.join(format!("{}_{}.{}", key, source_tag(source), ext));
            if p.is_file() && fs::remove_file(&p).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

#[derive(Debug, Clone, Default)]
pub struct DirectMediaHint {
    pub apple_music_url: Option<String>,
    pub itunes_id: Option<String>,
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


pub(super) enum RemoteFetchOutcome {
    Hit(CachedMediaEntry),
    DefinitiveMiss,
    TransientError,
}

/// Resolve remote live media (Apple Music Animated Artwork, then optional `yt-dlp`),
/// checking local cache and negative-cache markers first so misses never stall playback.
#[cfg(test)]
pub async fn resolve_remote_media(
    cache_root: &Path,
    cfg: &AppConfig,
    kind: &str,
    artist: &str,
    album_or_title: &str,
) -> Option<CachedMediaEntry> {
    resolve_remote_media_with_hint(cache_root, cfg, kind, artist, album_or_title, None).await
}

#[cfg(test)]
pub async fn resolve_remote_media_with_hint(
    cache_root: &Path,
    cfg: &AppConfig,
    kind: &str,
    artist: &str,
    album_or_title: &str,
    hint: Option<&DirectMediaHint>,
) -> Option<CachedMediaEntry> {
    resolve_remote_media_with_hint_and_db(cache_root, cfg, kind, artist, album_or_title, hint, None)
        .await
}

pub async fn resolve_remote_media_with_hint_and_db(
    cache_root: &Path,
    cfg: &AppConfig,
    kind: &str,
    artist: &str,
    album_or_title: &str,
    hint: Option<&DirectMediaHint>,
    db: Option<&Database>,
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
        match fetch_apple_music_animated(db, cache_root, &cache_key, kind, artist, album_or_title, hint).await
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
        // Invalidating v4: negative cache marker clears it immediately
        assert!(invalidate_negative_cache(&cache_root, &key, MediaSource::AppleMusic));
        assert!(!is_negative_cached(
            &cache_root,
            &key,
            MediaSource::AppleMusic,
            NEGATIVE_CACHE_TTL_SECS
        ));
        // Re-write for the clear_cache check below
        write_negative_cache(&cache_root, &key, MediaSource::AppleMusic);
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
