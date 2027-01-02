use super::local::classify_media_path;
use super::{
    files_dir, misses_dir, now_unix_secs, parse_source_from_filename, CachedMediaEntry,
    MAX_DOWNLOAD_BYTES, MAX_MEDIA_CACHE_BYTES, MAX_MISS_FILES, NEGATIVE_CACHE_PREFIX,
    NEGATIVE_CACHE_TTL_SECS,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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

pub(super) async fn fetch_ytdlp_backdrop(
    cache_root: &Path,
    cache_key: &str,
    kind: &str,
    artist: &str,
    album_or_title: &str,
) -> Option<CachedMediaEntry> {
    let ytdlp_ok = tokio::task::spawn_blocking(is_ytdlp_available)
        .await
        .unwrap_or(false);
    if !ytdlp_ok {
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
    cmd.kill_on_drop(true);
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
        "--",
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
