use crate::config::{crate_trash_dir, AppConfig};
use crate::db::{Database, DownloadJob};
use crate::forensics::ForensicsReport;
use crate::library::sanitizer::{
    canonical_folder_key, resolve_existing_album_dir, resolve_existing_artist_dir,
    sanitize_audio_extension, sanitize_windows_component, verify_canonical_containment,
};
use anyhow::{Context, Result};
use chrono::Utc;
use lofty::config::WriteOptions;
use lofty::file::TaggedFileExt;
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey, ItemValue, Tag, TagExt};
use rusqlite::params;
use std::io::Write;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

const MAX_COVER_BYTES: usize = 10 * 1024 * 1024; // 10 MiB hard streaming cap
const COVER_TIMEOUT: Duration = Duration::from_secs(10);

const ALLOWED_ARTWORK_DOMAINS: &[&str] = &[
    "dzcdn.net",
    "deezer.com",
    "mzstatic.com",
    "scdn.co",
    "spotifycdn.com",
    "coverartarchive.org",
    "archive.org",
];

fn host_matches_allowed_domain(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    ALLOWED_ARTWORK_DOMAINS
        .iter()
        .any(|d| lower == *d || lower.ends_with(&format!(".{}", d)))
}

pub fn validate_cover_url(raw: &str) -> Result<reqwest::Url> {
    let parsed = reqwest::Url::parse(raw.trim()).context("invalid cover URL")?;
    if parsed.scheme() != "https" {
        anyhow::bail!("cover URL must use https");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        anyhow::bail!("cover URL must not contain credentials");
    }
    if let Some(port) = parsed.port() {
        if port != 443 {
            anyhow::bail!("cover URL must use default HTTPS port");
        }
    }
    let host = parsed
        .host_str()
        .context("cover URL missing host")?;
    if host.parse::<IpAddr>().is_ok()
        || host.starts_with('[')
        || host.eq_ignore_ascii_case("localhost")
        || host.to_ascii_lowercase().ends_with(".local")
        || host.to_ascii_lowercase().ends_with(".internal")
        || host.to_ascii_lowercase().ends_with(".localhost")
    {
        anyhow::bail!("cover URL host is private or loopback");
    }
    if !host_matches_allowed_domain(host) {
        anyhow::bail!("cover URL host '{}' is not an allowed artwork CDN", host);
    }
    Ok(parsed)
}

fn shared_cover_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(COVER_TIMEOUT)
            .connect_timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 5 {
                    return attempt.error("too many cover redirects");
                }
                if validate_cover_url(attempt.url().as_str()).is_ok() {
                    attempt.follow()
                } else {
                    attempt.error("cover redirect target blocked")
                }
            }))
            .build()
            .unwrap_or_default()
    })
}

pub async fn fetch_validated_cover_bytes(raw_url: &str) -> Result<(Vec<u8>, MimeType)> {
    let url = validate_cover_url(raw_url)?;
    let client = shared_cover_http_client();

    let mut res = client
        .get(url)
        .send()
        .await
        .context("fetch cover artwork")?
        .error_for_status()
        .context("cover artwork HTTP error")?;

    if let Some(len) = res.content_length() {
        if len == 0 || (len as usize) > MAX_COVER_BYTES {
            anyhow::bail!("cover artwork exceeds {} byte cap", MAX_COVER_BYTES);
        }
    }

    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.context("read cover chunk")? {
        if buf.len().saturating_add(chunk.len()) > MAX_COVER_BYTES {
            anyhow::bail!("cover artwork exceeds {} byte cap", MAX_COVER_BYTES);
        }
        buf.extend_from_slice(&chunk);
    }
    if buf.is_empty() {
        anyhow::bail!("cover artwork response was empty");
    }

    // Verify decoded image bytes before embedding
    let verified = tokio::task::spawn_blocking(move || -> Result<(Vec<u8>, MimeType)> {
        let fmt = image::guess_format(&buf).context("unrecognized cover image format")?;
        let _decoded = image::load_from_memory_with_format(&buf, fmt)
            .context("cover bytes failed image decode verification")?;
        let mime = match fmt {
            image::ImageFormat::Jpeg => MimeType::Jpeg,
            image::ImageFormat::Png => MimeType::Png,
            image::ImageFormat::WebP => MimeType::Unknown("image/webp".to_string()),
            image::ImageFormat::Gif => MimeType::Gif,
            image::ImageFormat::Bmp => MimeType::Bmp,
            image::ImageFormat::Tiff => MimeType::Tiff,
            _ => anyhow::bail!("unsupported cover image format {:?}", fmt),
        };
        Ok((buf, mime))
    })
    .await
    .context("cover decode task panicked")??;

    Ok(verified)
}

/// Atomically move a file from `src` to `dest`, falling back to a unique hidden
/// sibling temp file + `sync_all()` + byte-count verification + atomic rename on
/// cross-volume moves. Removes `src` only after `dest` is safely in place.
pub fn move_file_atomic(src: &Path, dest: &Path) -> Result<()> {
    if std::fs::rename(src, dest).is_ok() {
        return Ok(());
    }
    let parent = dest
        .parent()
        .context("destination path has no parent directory")?;
    let expected_len = std::fs::metadata(src)
        .with_context(|| format!("stat source file {:?}", src))?
        .len();
    let tmp_path = parent.join(format!(".crate_tmp_{}.tmp", uuid::Uuid::new_v4()));

    let copy_res = (|| -> Result<()> {
        let mut reader = std::fs::File::open(src)
            .with_context(|| format!("open source file {:?}", src))?;
        let mut writer = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .with_context(|| format!("create sibling temp file {:?}", tmp_path))?;
        let copied = std::io::copy(&mut reader, &mut writer)
            .with_context(|| format!("copy {:?} to {:?}", src, tmp_path))?;
        writer.flush()?;
        writer.sync_all().context("sync sibling temp file")?;
        drop(writer);

        let actual_len = std::fs::metadata(&tmp_path)?.len();
        if copied != expected_len || actual_len != expected_len {
            anyhow::bail!(
                "short copy: expected {} bytes, copied {}, on disk {}",
                expected_len,
                copied,
                actual_len
            );
        }
        std::fs::rename(&tmp_path, dest)
            .with_context(|| format!("rename {:?} to {:?}", tmp_path, dest))?;
        Ok(())
    })();

    if let Err(e) = copy_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }

    std::fs::remove_file(src)
        .with_context(|| format!("remove source file {:?} after verified copy", src))?;
    Ok(())
}

/// Safely move a library file into `target_trash_dir` (outside the Music library)
/// with canonicalized library-root containment verification, collision-free naming,
/// and verified copy-sync-rename-delete fallback.
pub fn move_file_to_trash_in(
    src: &Path,
    library_root: &Path,
    target_trash_dir: &Path,
) -> Result<PathBuf> {
    let canon_root = std::fs::canonicalize(library_root)
        .with_context(|| format!("canonicalize library root {:?}", library_root))?;
    let canon_src = std::fs::canonicalize(src)
        .with_context(|| format!("canonicalize source file {:?}", src))?;
    if !canon_src.starts_with(&canon_root) {
        anyhow::bail!(
            "Refusing to move file outside library root to trash: {:?}",
            src
        );
    }
    if !canon_src.is_file() {
        anyhow::bail!("Refusing to move non-file path to trash: {:?}", src);
    }

    std::fs::create_dir_all(target_trash_dir).context("create trash directory")?;
    let fname = canon_src
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "trashed.bin".to_string());
    let uniq = uuid::Uuid::new_v4().to_string();
    let short_id = &uniq[..8];
    let trash_dest = target_trash_dir.join(format!("{}_{}_{}", Utc::now().timestamp(), short_id, fname));

    move_file_atomic(&canon_src, &trash_dest).context("move file to trash")?;
    Ok(trash_dest)
}

/// Safely move a library file into Crate's AppData trash directory (`app_data_dir/trash`),
/// keeping the Music library clean and invisible to external players like Noctis.
pub fn move_file_to_trash(src: &Path, library_root: &Path) -> Result<PathBuf> {
    let tdir = crate_trash_dir();
    move_file_to_trash_in(src, library_root, &tdir)
}

/// Safely moves a rejected candidate file (from staging, `.incoming`, or the library root)
/// into `target_trash_dir` without permanently unlinking it, verifying canonical
/// containment inside at least one caller-supplied `allowed_roots` directory.
pub fn move_staging_file_to_trash_in(
    src: &Path,
    allowed_roots: &[&Path],
    target_trash_dir: &Path,
) -> Result<PathBuf> {
    let canon_src = std::fs::canonicalize(src)
        .with_context(|| format!("canonicalize candidate file {:?}", src))?;
    if !canon_src.is_file() {
        anyhow::bail!("Refusing to move non-file path to trash: {:?}", src);
    }
    let contained = allowed_roots.iter().any(|root| {
        std::fs::canonicalize(root)
            .map(|cr| canon_src.starts_with(&cr))
            .unwrap_or(false)
    });
    if !contained {
        anyhow::bail!(
            "Refusing to move file outside allowed staging/library roots to trash: {:?}",
            src
        );
    }
    std::fs::create_dir_all(target_trash_dir).context("create trash directory")?;
    let fname = canon_src
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "rejected.bin".to_string());
    let uniq = uuid::Uuid::new_v4().to_string();
    let short_id = &uniq[..8];
    let trash_dest = target_trash_dir.join(format!("{}_{}_{}", Utc::now().timestamp(), short_id, fname));

    move_file_atomic(&canon_src, &trash_dest).context("move rejected candidate to trash")?;
    Ok(trash_dest)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TrashDirStats {
    pub file_count: usize,
    pub total_bytes: u64,
}

/// Counts files and total byte size inside a trash directory without following symlinks.
pub fn compute_trash_dir_stats(dir: &Path) -> TrashDirStats {
    if !dir.is_dir() {
        return TrashDirStats::default();
    }
    let mut stats = TrashDirStats::default();
    for entry in walkdir::WalkDir::new(dir)
        .follow_links(false)
        .into_iter()
        .flatten()
    {
        if entry.file_type().is_file() {
            stats.file_count += 1;
            stats.total_bytes = stats
                .total_bytes
                .saturating_add(entry.metadata().map(|m| m.len()).unwrap_or(0));
        }
    }
    stats
}

fn remove_empty_subdirs(root: &Path, canon_root: &Path) {
    let mut dirs: Vec<PathBuf> = walkdir::WalkDir::new(root)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .flatten()
        .filter(|e| e.file_type().is_dir())
        .map(|e| e.into_path())
        .collect();
    // Deepest subdirectories first so nested empty trees collapse cleanly
    dirs.sort_by(|a, b| b.components().count().cmp(&a.components().count()));
    for d in dirs {
        if let Ok(cd) = std::fs::canonicalize(&d) {
            if cd.starts_with(canon_root) && cd != *canon_root {
                let _ = std::fs::remove_dir(&cd);
            }
        }
    }
}

/// Prunes files older than `retention_days` (when `> 0`) from `trash_root` and removes
/// empty subdirectories. Never touches files outside `trash_root` and never deletes `trash_root`.
pub fn purge_expired_trash_files(trash_root: &Path, retention_days: u32) -> (usize, u64) {
    if retention_days == 0 || !trash_root.is_dir() {
        return (0, 0);
    }
    let Ok(canon_root) = std::fs::canonicalize(trash_root) else {
        return (0, 0);
    };
    let max_age = Duration::from_secs(u64::from(retention_days).saturating_mul(86_400));
    let Some(cutoff) = SystemTime::now().checked_sub(max_age) else {
        return (0, 0);
    };

    let mut removed_files = 0usize;
    let mut freed_bytes = 0u64;

    for entry in walkdir::WalkDir::new(&canon_root)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .flatten()
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let file_time = meta.modified().or_else(|_| meta.created());
        let Ok(ts) = file_time else {
            continue;
        };
        if ts >= cutoff {
            continue;
        }
        let Ok(canon_file) = std::fs::canonicalize(entry.path()) else {
            continue;
        };
        if !canon_file.starts_with(&canon_root) || !canon_file.is_file() {
            continue;
        }
        let sz = meta.len();
        if std::fs::remove_file(&canon_file).is_ok() {
            removed_files += 1;
            freed_bytes = freed_bytes.saturating_add(sz);
        }
    }

    remove_empty_subdirs(&canon_root, &canon_root);
    (removed_files, freed_bytes)
}

/// Safely empties all files inside `trash_root` after verifying canonical containment.
/// When `remove_root_if_empty` is true (used for legacy `<library>/.trash`), removes the
/// empty directory itself so external players never see a stale `.trash` folder.
pub fn empty_trash_directory(
    trash_root: &Path,
    remove_root_if_empty: bool,
) -> Result<(usize, u64)> {
    if !trash_root.is_dir() {
        return Ok((0, 0));
    }
    let canon_root = std::fs::canonicalize(trash_root)
        .with_context(|| format!("canonicalize trash root {:?}", trash_root))?;

    let mut removed_files = 0usize;
    let mut freed_bytes = 0u64;

    for entry in walkdir::WalkDir::new(&canon_root)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .flatten()
    {
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(canon_file) = std::fs::canonicalize(entry.path()) else {
            continue;
        };
        if !canon_file.starts_with(&canon_root) || !canon_file.is_file() {
            continue;
        }
        let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
        if std::fs::remove_file(&canon_file).is_ok() {
            removed_files += 1;
            freed_bytes = freed_bytes.saturating_add(sz);
        }
    }

    remove_empty_subdirs(&canon_root, &canon_root);
    if remove_root_if_empty {
        let _ = std::fs::remove_dir(&canon_root);
    }
    Ok((removed_files, freed_bytes))
}

pub fn render_filename_stem(
    template: &str,
    artist: &str,
    album: &str,
    title: &str,
    track_number: Option<u32>,
    disc_number: Option<u32>,
    disc_total: Option<u32>,
) -> String {
    let tpl = if template.trim().is_empty() {
        "{track} - {title}"
    } else {
        template.trim()
    };
    let is_multi_disc = disc_total.unwrap_or(0) > 1 || disc_number.unwrap_or(0) > 1;
    let template_has_disc = tpl.contains("{disc");
    let effective_disc = disc_number.filter(|&d| d > 0).unwrap_or(1);

    let track_str = match track_number.filter(|&n| n > 0) {
        Some(n) if is_multi_disc && !template_has_disc => format!("{}-{:02}", effective_disc, n),
        Some(n) => format!("{:02}", n),
        None => String::new(),
    };
    let disc_str = disc_number
        .filter(|&d| d > 0)
        .map(|n| format!("{}", n))
        .unwrap_or_default();

    let mut rendered = tpl
        .replace("{track}", &track_str)
        .replace("{disc}", &disc_str)
        .replace("{artist}", artist.trim())
        .replace("{album}", album.trim())
        .replace("{title}", title.trim());

    // Clean dangling separators left behind when {track} / {disc} is empty
    rendered = rendered.trim().to_string();
    while let Some(rest) = rendered
        .strip_prefix('-')
        .or_else(|| rendered.strip_prefix('.'))
    {
        rendered = rest.trim().to_string();
    }
    while rendered.contains(" -  - ") {
        rendered = rendered.replace(" -  - ", " - ");
    }

    let safe = sanitize_windows_component(&rendered);
    if safe.is_empty() {
        sanitize_windows_component(title)
    } else {
        safe
    }
}

fn unique_dest_path(dest_dir: &Path, file_stem: &str, ext: &str) -> PathBuf {
    let base = dest_dir.join(format!("{}.{}", file_stem, ext));
    if !base.exists() {
        return base;
    }
    let ts = Utc::now().timestamp();
    let candidate = dest_dir.join(format!("{} ({}).{}", file_stem, ts, ext));
    if !candidate.exists() {
        return candidate;
    }
    let mut counter: u32 = 1;
    loop {
        let next = dest_dir.join(format!("{} ({}-{}).{}", file_stem, ts, counter, ext));
        if !next.exists() {
            return next;
        }
        counter += 1;
    }
}

#[derive(Debug, Clone, Default)]
pub struct CatalogAlbumImportHints {
    pub album_artist: Option<String>,
    pub track_total: Option<u32>,
    pub disc_total: Option<u32>,
    pub release_year: Option<u32>,
}

/// Looks up canonical album artist, track/disc totals, and release year from
/// `catalog_cache` and `local_albums` so imported tracks inherit complete album metadata.
pub async fn resolve_catalog_album_import_hints(
    db: &Database,
    job: &DownloadJob,
) -> CatalogAlbumImportHints {
    let cat_album_id = job.catalog_album_id.clone();
    let replace_id = job.replace_local_track_id;
    let target_album = job.target_album.clone();
    let primary_artist = extract_primary_album_artist(&job.target_artist);

    db.run_read(move |conn| {
        let mut hints = CatalogAlbumImportHints::default();

        if let Some(ref cid) = cat_album_id {
            let trimmed = cid.trim();
            if !trimmed.is_empty() {
                let lower = trimmed.to_ascii_lowercase();
                let detail_pattern = format!("album_detail:%:{}", lower);
                let legacy_pattern = format!("album:%:{}", trimmed);
                let payload_opt: Option<String> = conn
                    .query_row(
                        "SELECT payload_json FROM catalog_cache
                         WHERE cache_key = ?1 OR cache_key LIKE ?2 OR cache_key LIKE ?3
                         ORDER BY expires_at DESC
                         LIMIT 1",
                        params![trimmed, detail_pattern, legacy_pattern],
                        |r| r.get(0),
                    )
                    .ok();
                if let Some(payload) = payload_opt {
                    if let Ok(val) = serde_json::from_str::<serde_json::Value>(&payload) {
                        let album_obj = val.get("album");
                        if let Some(art) = album_obj
                            .and_then(|a| a.get("artist_name"))
                            .or_else(|| val.get("artist_name"))
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            hints.album_artist = Some(art.to_string());
                        }
                        if let Some(tracks) = val.get("tracks").and_then(|v| v.as_array()) {
                            let max_track = tracks
                                .iter()
                                .filter_map(|t| t.get("track_number").and_then(|n| n.as_u64()))
                                .max()
                                .unwrap_or(0) as u32;
                            let count = tracks.len() as u32;
                            let total = count.max(max_track);
                            if total > 0 {
                                hints.track_total = Some(total);
                            }
                            let max_disc = tracks
                                .iter()
                                .filter_map(|t| t.get("disc_number").and_then(|n| n.as_u64()))
                                .max()
                                .unwrap_or(0) as u32;
                            if max_disc > 0 {
                                hints.disc_total = Some(max_disc);
                            }
                        }
                        if let Some(rd) = album_obj
                            .and_then(|a| a.get("release_date"))
                            .or_else(|| val.get("release_date"))
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                        {
                            if rd.len() >= 4 {
                                if let Ok(yr) = rd[..4].parse::<u32>() {
                                    if (1000..=9999).contains(&yr) {
                                        hints.release_year = Some(yr);
                                    }
                                }
                            }
                        }
                    }
                }
                if hints.disc_total.is_none() {
                    if let Ok(Some(max_job_disc)) = conn.query_row(
                        "SELECT MAX(target_disc_number) FROM download_jobs WHERE catalog_album_id = ?1",
                        params![trimmed],
                        |r| r.get::<_, Option<i64>>(0),
                    ) {
                        if let Ok(dt) = u32::try_from(max_job_disc) {
                            if dt > 0 {
                                hints.disc_total = Some(dt);
                            }
                        }
                    }
                }
            }
        }

        if let Some(tid) = replace_id {
            if let Ok((alb_id, aa, exp, yr)) = conn.query_row(
                "SELECT al.id,
                        COALESCE(NULLIF(TRIM(al.album_artist), ''), ar.display_name),
                        al.expected_tracks, al.release_year
                 FROM local_tracks t
                 JOIN local_albums al ON al.id = t.album_id
                 JOIN local_artists ar ON ar.id = al.artist_id
                 WHERE t.id = ?1",
                params![tid],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<i64>>(2)?,
                        r.get::<_, Option<i64>>(3)?,
                    ))
                },
            ) {
                if hints.album_artist.is_none() && !aa.trim().is_empty() {
                    hints.album_artist = Some(aa);
                }
                if hints.track_total.is_none() {
                    hints.track_total = exp.and_then(|n| u32::try_from(n).ok()).filter(|&n| n > 0);
                }
                if hints.release_year.is_none() {
                    hints.release_year = yr
                        .and_then(|n| u32::try_from(n).ok())
                        .filter(|y| (1000..=9999).contains(y));
                }
                if hints.disc_total.is_none() {
                    if let Ok(Some(max_disc)) = conn.query_row(
                        "SELECT MAX(disc_number) FROM local_tracks WHERE album_id = ?1",
                        params![alb_id],
                        |r| r.get::<_, Option<i64>>(0),
                    ) {
                        hints.disc_total = u32::try_from(max_disc).ok().filter(|&n| n > 0);
                    }
                }
            }
        }

        if (hints.album_artist.is_none()
            || hints.release_year.is_none()
            || hints.track_total.is_none()
            || hints.disc_total.is_none())
            && !target_album.trim().is_empty()
        {
            let target_alb_key = canonical_folder_key(&target_album);
            let target_art_key = canonical_folder_key(&primary_artist);
            if let Ok(mut stmt) = conn.prepare(
                "SELECT al.id,
                        al.title,
                        COALESCE(NULLIF(TRIM(al.album_artist), ''), ar.display_name),
                        al.expected_tracks,
                        al.release_year
                 FROM local_albums al
                 JOIN local_artists ar ON ar.id = al.artist_id",
            ) {
                if let Ok(rows) = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<i64>>(3)?,
                        r.get::<_, Option<i64>>(4)?,
                    ))
                }) {
                    for (alb_id, alb_title, alb_artist, exp, yr) in rows.flatten() {
                        if canonical_folder_key(&alb_title) == target_alb_key
                            && canonical_folder_key(&alb_artist) == target_art_key
                        {
                            if hints.album_artist.is_none() && !alb_artist.trim().is_empty() {
                                hints.album_artist = Some(alb_artist);
                            }
                            if hints.track_total.is_none() {
                                hints.track_total =
                                    exp.and_then(|n| u32::try_from(n).ok()).filter(|&n| n > 0);
                            }
                            if hints.release_year.is_none() {
                                hints.release_year = yr
                                    .and_then(|n| u32::try_from(n).ok())
                                    .filter(|y| (1000..=9999).contains(y));
                            }
                            if hints.disc_total.is_none() {
                                if let Ok(Some(max_disc)) = conn.query_row(
                                    "SELECT MAX(disc_number) FROM local_tracks WHERE album_id = ?1",
                                    params![alb_id],
                                    |r| r.get::<_, Option<i64>>(0),
                                ) {
                                    hints.disc_total =
                                        u32::try_from(max_disc).ok().filter(|&n| n > 0);
                                }
                            }
                            break;
                        }
                    }
                }
            }
        }

        Ok(hints)
    })
    .await
    .unwrap_or_default()
}

/// Extracts the canonical primary album artist from a track credit string
/// (e.g. `"PinkPantheress & Ice Spice"` -> `"PinkPantheress"`), while preserving
/// real multi-part artist names such as `"Tyler, The Creator"` or `"Simon & Garfunkel"`.
pub fn extract_primary_album_artist(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let (primary, _) = crate::server::routes::stats::extract_collaborators(trimmed, "");
    let candidate = if primary.trim().is_empty() {
        trimmed.to_string()
    } else {
        primary
    };
    // Also split comma-separated featured artist lists ("Artist A, Artist B") when not a
    // protected name or ", The ..." moniker.
    let lower = candidate.to_ascii_lowercase();
    if candidate.contains(", ") && !lower.contains(", the ") {
        if let Some((head, _)) = candidate.split_once(", ") {
            let head_t = head.trim();
            if !head_t.is_empty() {
                return head_t.to_string();
            }
        }
    }
    candidate
}

/// Returns true when a Soulseek comment/promo tag value contains spammy URLs or ripper tags.
pub fn is_spammy_soulseek_comment(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower.contains("http://")
        || lower.contains("https://")
        || lower.contains("ripped by")
        || lower.contains("downloaded from")
        || lower.contains("soulseek")
        || lower.contains("slsk")
}

fn strip_spammy_tags(tag: &mut Tag) {
    let mut clean_comments: Vec<String> = Vec::new();
    let mut had_spam_comment = false;
    for val in tag.get_strings(&ItemKey::Comment) {
        if is_spammy_soulseek_comment(val) {
            had_spam_comment = true;
        } else if !val.trim().is_empty() {
            clean_comments.push(val.to_string());
        }
    }
    if had_spam_comment {
        tag.remove_key(&ItemKey::Comment);
        for c in clean_comments {
            tag.insert_text(ItemKey::Comment, c);
        }
    }

    let mut keys_to_remove: Vec<ItemKey> = Vec::new();
    for item in tag.items() {
        let key = item.key();
        let is_promo_candidate = matches!(
            key,
            ItemKey::Description | ItemKey::EncoderSettings | ItemKey::Unknown(_)
        );
        if !is_promo_candidate {
            continue;
        }
        if let ItemValue::Text(txt) | ItemValue::Locator(txt) = item.value() {
            if is_spammy_soulseek_comment(txt) {
                keys_to_remove.push(key.clone());
            }
        }
    }
    for key in keys_to_remove {
        tag.remove_key(&key);
    }
}

fn read_sibling_album_tags(album_dir: &Path) -> (Option<String>, Option<String>) {
    let Ok(entries) = std::fs::read_dir(album_dir) else {
        return (None, None);
    };
    let mut paths: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .map(|ext| {
                        matches!(
                            ext.to_ascii_lowercase().as_str(),
                            "flac" | "mp3" | "m4a" | "wav" | "aiff" | "aif" | "ogg" | "opus" | "wv"
                        )
                    })
                    .unwrap_or(false)
        })
        .collect();
    paths.sort();

    for path in paths.into_iter().take(5) {
        let Ok(probe) = Probe::open(&path) else {
            continue;
        };
        let Ok(tagged) = probe.read() else {
            continue;
        };
        if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
            let alb = tag
                .album()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            let aa = tag
                .get_string(&ItemKey::AlbumArtist)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            if alb.is_some() || aa.is_some() {
                return (alb, aa);
            }
        }
    }
    (None, None)
}

#[derive(Debug, Clone)]
struct ResolvedImportTarget {
    artist_dir_name: String,
    album_dir_name: String,
    album_artist_tag: String,
    album_tag: String,
    track_artist_tag: String,
}

async fn resolve_import_target_identity(
    lib_root: &Path,
    db: &Database,
    meta: &ImportMetadata,
) -> ResolvedImportTarget {
    let track_artist_tag = meta.artist.trim().to_string();
    let explicit_album_artist = meta
        .album_artist
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let derived_primary = explicit_album_artist
        .clone()
        .unwrap_or_else(|| extract_primary_album_artist(&track_artist_tag));
    let canonical_seed = if derived_primary.is_empty() {
        track_artist_tag.clone()
    } else {
        derived_primary
    };

    // Check SQLite local_albums for an existing sibling album under this artist
    let db_sibling: Option<(String, String, Option<String>)> = {
        let target_alb_key = canonical_folder_key(&meta.album);
        let target_art_key = canonical_folder_key(&canonical_seed);
        let lib_root_s = lib_root.to_path_buf();
        db.run_read(move |conn| {
            if target_alb_key.is_empty() {
                return Ok(None);
            }
            let mut stmt = conn.prepare(
                "SELECT al.folder_path, al.title,
                        COALESCE(NULLIF(TRIM(al.album_artist), ''), ar.display_name)
                 FROM local_albums al
                 JOIN local_artists ar ON ar.id = al.artist_id",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            for (folder_path, title, alb_artist) in rows.flatten() {
                if canonical_folder_key(&title) == target_alb_key
                    && (target_art_key.is_empty()
                        || canonical_folder_key(&alb_artist) == target_art_key)
                {
                    let fp = PathBuf::from(&folder_path);
                    let under_lib = fp.starts_with(&lib_root_s);
                    let folder_name = fp
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .filter(|s| !s.is_empty());
                    if under_lib && fp.is_dir() {
                        return Ok(Some((
                            title,
                            alb_artist,
                            folder_name,
                        )));
                    }
                    return Ok(Some((title, alb_artist, None)));
                }
            }
            Ok(None)
        })
        .await
        .ok()
        .flatten()
    };

    let lib_root_c = lib_root.to_path_buf();
    let album_raw = meta.album.trim().to_string();
    let canonical_seed_bg = canonical_seed.clone();
    tokio::task::spawn_blocking(move || {
        let preferred_album_artist = explicit_album_artist
            .or_else(|| db_sibling.as_ref().map(|(_, aa, _)| aa.clone()))
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| canonical_seed_bg.clone());

        let artist_dir_name = resolve_existing_artist_dir(&lib_root_c, &preferred_album_artist);
        let artist_dir_path = lib_root_c.join(&artist_dir_name);

        let disk_sibling_album_dir = resolve_existing_album_dir(&artist_dir_path, &album_raw)
            .or_else(|| {
                db_sibling
                    .as_ref()
                    .and_then(|(_, _, folder)| folder.clone())
                    .filter(|f| artist_dir_path.join(f).is_dir())
            });

        if let Some(existing_album_dir) = disk_sibling_album_dir {
            let sibling_dir_path = artist_dir_path.join(&existing_album_dir);
            let (sibling_album_tag, sibling_aa_tag) = read_sibling_album_tags(&sibling_dir_path);

            let album_key = canonical_folder_key(&album_raw);
            let locked_album_tag = sibling_album_tag
                .filter(|t| canonical_folder_key(t) == album_key)
                .or_else(|| db_sibling.as_ref().map(|(t, _, _)| t.clone()))
                .unwrap_or_else(|| existing_album_dir.clone());

            let aa_key = canonical_folder_key(&preferred_album_artist);
            let locked_aa_tag = sibling_aa_tag
                .filter(|aa| canonical_folder_key(aa) == aa_key)
                .or_else(|| {
                    db_sibling
                        .as_ref()
                        .map(|(_, aa, _)| aa.clone())
                        .filter(|aa| canonical_folder_key(aa) == aa_key)
                })
                .unwrap_or_else(|| {
                    if artist_dir_name.eq_ignore_ascii_case(&preferred_album_artist) {
                        artist_dir_name.clone()
                    } else {
                        preferred_album_artist.clone()
                    }
                });

            ResolvedImportTarget {
                artist_dir_name,
                album_dir_name: existing_album_dir,
                album_artist_tag: locked_aa_tag,
                album_tag: locked_album_tag,
                track_artist_tag,
            }
        } else {
            let album_dir_name = sanitize_windows_component(&album_raw);
            let locked_aa_tag = if artist_dir_name.eq_ignore_ascii_case(&preferred_album_artist) {
                artist_dir_name.clone()
            } else {
                preferred_album_artist
            };
            let locked_album_tag = db_sibling
                .as_ref()
                .map(|(t, _, _)| t.clone())
                .unwrap_or(album_raw);
            ResolvedImportTarget {
                artist_dir_name,
                album_dir_name,
                album_artist_tag: locked_aa_tag,
                album_tag: locked_album_tag,
                track_artist_tag,
            }
        }
    })
    .await
    .unwrap_or_else(|_| ResolvedImportTarget {
        artist_dir_name: sanitize_windows_component(&canonical_seed),
        album_dir_name: sanitize_windows_component(&meta.album),
        album_artist_tag: canonical_seed,
        album_tag: meta.album.trim().to_string(),
        track_artist_tag: meta.artist.trim().to_string(),
    })
}

pub struct ImportMetadata {
    pub artist: String,
    pub album_artist: Option<String>,
    pub album: String,
    pub title: String,
    pub track_number: Option<u32>,
    pub track_total: Option<u32>,
    pub disc_number: Option<u32>,
    pub disc_total: Option<u32>,
    pub release_year: Option<u32>,
    pub isrc: Option<String>,
    pub cover_url: Option<String>,
    pub replace_local_track_id: Option<i64>,
}

/// Tags a verified audio file inside staging, embeds cover art if provided,
/// moves any replaced file safely into Crate's AppData trash, and atomically moves
/// the new file into `<library_root>\<Artist>\<Album>\<NN> - <Track>.<ext>`.
/// NEVER touches `.lrc` / `.elrc` files (managed by Noctis).
pub async fn tag_and_import_file(
    cfg: &AppConfig,
    db: &Database,
    staging_file: &Path,
    meta: ImportMetadata,
    report: &ForensicsReport,
) -> Result<PathBuf> {
    let tdir = crate_trash_dir();
    tag_and_import_file_with_trash_dir(cfg, db, staging_file, meta, report, &tdir).await
}

pub async fn tag_and_import_file_with_trash_dir(
    cfg: &AppConfig,
    db: &Database,
    staging_file: &Path,
    meta: ImportMetadata,
    report: &ForensicsReport,
    target_trash_dir: &Path,
) -> Result<PathBuf> {
    let cover_data = if let Some(url) = meta.cover_url.as_deref() {
        if !url.trim().is_empty() {
            match fetch_validated_cover_bytes(url).await {
                Ok(pair) => Some(pair),
                Err(e) => {
                    tracing::warn!("Skipping cover embed for '{}': {}", url, e);
                    None
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    let lib_root = PathBuf::from(&cfg.library_path);
    let ext = staging_file
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("flac")
        .to_ascii_lowercase();

    // 0. Lock canonical ALBUMARTIST, sibling album folder, and tag casing BEFORE writing tags
    let resolved = resolve_import_target_identity(&lib_root, db, &meta).await;

    // 1. Sanitize Soulseek tags & write canonical metadata + cover art IN STAGING
    let staging_clone = staging_file.to_path_buf();
    let track_artist_c = resolved.track_artist_tag.clone();
    let album_artist_c = resolved.album_artist_tag.clone();
    let album_c = resolved.album_tag.clone();
    let title_c = meta.title.trim().to_string();
    let track_no = meta.track_number;
    let track_total = meta.track_total;
    let disc_no = meta.disc_number;
    let disc_total = meta.disc_total;
    let release_year = meta.release_year;
    let isrc_c = meta.isrc.clone();
    let tier = report.recommended_quality_tier().to_string();

    let (effective_track_no, effective_disc_no, effective_disc_total) =
        tokio::task::spawn_blocking(move || -> Result<(Option<u32>, Option<u32>, Option<u32>)> {
            let mut tagged = crate::forensics::integrity::run_parser_guarded(
                "lofty-import-tag",
                &staging_clone,
                || {
                    let probe = Probe::open(&staging_clone).map_err(anyhow::Error::from)?;
                    probe.read().map_err(anyhow::Error::from)
                },
            )?;
            let existing_tag_types: Vec<_> = tagged.tags().iter().map(|t| t.tag_type()).collect();
            for tt in existing_tag_types {
                if let Some(extra_tag) = tagged.tag_mut(tt) {
                    strip_spammy_tags(extra_tag);
                }
            }
            let tag_type = tagged.primary_tag_type();
            if tagged.primary_tag().is_none() {
                tagged.insert_tag(Tag::new(tag_type));
            }
            let mut eff_tn = track_no.filter(|&n| n > 0);
            let mut eff_dn = disc_no.filter(|&n| n > 0);
            let mut eff_dt = disc_total.filter(|&n| n > 0);
            if let Some(tag) = tagged.primary_tag_mut() {
                strip_spammy_tags(tag);
                tag.set_title(title_c);
                tag.set_artist(track_artist_c);
                tag.insert_text(ItemKey::AlbumArtist, album_artist_c);
                tag.set_album(album_c);

                if let Some(tn) = eff_tn.or_else(|| tag.track().filter(|&n| n > 0)) {
                    tag.set_track(tn);
                    eff_tn = Some(tn);
                }
                if let Some(tt) = track_total
                    .filter(|&n| n > 0)
                    .or_else(|| tag.track_total().filter(|&n| n > 0))
                {
                    tag.set_track_total(tt);
                }
                if let Some(dn) = eff_dn.or_else(|| tag.disk().filter(|&n| n > 0)) {
                    tag.set_disk(dn);
                    eff_dn = Some(dn);
                }
                if let Some(dt) = eff_dt.or_else(|| tag.disk_total().filter(|&n| n > 0)) {
                    tag.set_disk_total(dt);
                    eff_dt = Some(dt);
                }
                if let Some(yr) = release_year
                    .filter(|y| (1000..=9999).contains(y))
                    .or_else(|| tag.year().filter(|y| (1000..=9999).contains(y)))
                {
                    tag.set_year(yr);
                }
                if let Some(code) = isrc_c {
                    tag.insert_text(ItemKey::Isrc, code);
                }
                tag.insert_text(
                    ItemKey::Unknown("MUSICMANAGER_QUALITY".to_string()),
                    tier,
                );
                if let Some((bytes, mime)) = cover_data {
                    tag.remove_picture_type(PictureType::CoverFront);
                    let pic = Picture::new_unchecked(
                        PictureType::CoverFront,
                        Some(mime),
                        None,
                        bytes,
                    );
                    tag.push_picture(pic);
                } else {
                    // Keep single-CoverFront protection intact even when retaining embedded art
                    let front_pics: Vec<Picture> = tag
                        .pictures()
                        .iter()
                        .filter(|p| p.pic_type() == PictureType::CoverFront)
                        .cloned()
                        .collect();
                    if front_pics.len() > 1 {
                        tag.remove_picture_type(PictureType::CoverFront);
                        if let Some(first) = front_pics.into_iter().next() {
                            tag.push_picture(first);
                        }
                    }
                }
                tag.save_to_path(&staging_clone, WriteOptions::default())?;
            }
            Ok((eff_tn, eff_dn, eff_dt))
        })
        .await??;

    // 2. Build clean Noctis-compatible path anchored on canonical ALBUMARTIST + locked sibling album folder
    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let lib_root_move = lib_root.clone();
    let staging_move = staging_file.to_path_buf();
    let artist_dir_move = resolved.artist_dir_name.clone();
    let album_dir_move = resolved.album_dir_name.clone();
    let artist_stem_move = resolved.album_artist_tag.clone();
    let album_stem_move = resolved.album_tag.clone();
    let title_move = meta.title.clone();
    let tpl_move = cfg.filename_template.clone();
    let tn_move = effective_track_no;
    let dn_move = effective_disc_no;
    let dt_move = effective_disc_total;
    let ext_move = ext.clone();

    let dest_file = tokio::task::spawn_blocking(move || -> Result<PathBuf> {
        let safe_artist_dir = sanitize_windows_component(&artist_dir_move);
        let safe_album_dir = sanitize_windows_component(&album_dir_move);
        let safe_ext = sanitize_audio_extension(&ext_move);
        let file_stem = render_filename_stem(
            &tpl_move,
            &artist_stem_move,
            &album_stem_move,
            &title_move,
            tn_move,
            dn_move,
            dt_move,
        );

        std::fs::create_dir_all(&lib_root_move).context("ensure library root exists")?;
        let dest_dir = lib_root_move.join(&safe_artist_dir).join(&safe_album_dir);
        std::fs::create_dir_all(&dest_dir).context("create destination album directory")?;
        let _canon_dest_dir = verify_canonical_containment(&lib_root_move, &dest_dir)
            .context("verify destination album directory inside library root")?;
        let dest_file = unique_dest_path(&dest_dir, &file_stem, &safe_ext);
        if dest_file.parent() != Some(dest_dir.as_path()) {
            anyhow::bail!("Refusing import path escaping canonical album directory");
        }
        move_file_atomic(&staging_move, &dest_file).context("move staging file to library")?;
        let _ = verify_canonical_containment(&lib_root_move, &dest_file)
            .context("verify imported file inside library root")?;
        Ok(dest_file)
    })
    .await
    .context("library import move task panicked")??;

    // 3. Only after the new file is safely placed, move any replaced old file to Crate Trash
    //    (keeping any .lrc/.elrc sidecars untouched!).
    if let Some(old_id) = meta.replace_local_track_id {
        let old_path_opt: Option<String> = db
            .run(move |conn| {
                let p = conn.query_row(
                    "SELECT file_path FROM local_tracks WHERE id = ?1",
                    params![old_id],
                    |r| r.get::<_, String>(0),
                );
                Ok(p.ok())
            })
            .await?;

        if let Some(old_path_str) = old_path_opt {
            let old_path = PathBuf::from(&old_path_str);
            if old_path.exists() && old_path != dest_file {
                let lib_root_trash = lib_root.clone();
                let tdir_owned = target_trash_dir.to_path_buf();
                tokio::task::spawn_blocking(move || {
                    move_file_to_trash_in(&old_path, &lib_root_trash, &tdir_owned)
                })
                .await
                .context("trash move task panicked")??;
            }
        }
    }

    Ok(dest_file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::forensics::{ForensicsReport, VerdictKind};

    fn write_minimal_wav(path: &Path) {
        use std::io::Write;
        let mut f = std::fs::File::create(path).unwrap();
        f.write_all(b"RIFF").unwrap();
        f.write_all(&44u32.to_le_bytes()).unwrap();
        f.write_all(b"WAVEfmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap();
        f.write_all(&44100u32.to_le_bytes()).unwrap();
        f.write_all(&88200u32.to_le_bytes()).unwrap();
        f.write_all(&2u16.to_le_bytes()).unwrap();
        f.write_all(&16u16.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&8u32.to_le_bytes()).unwrap();
        f.write_all(&[0u8; 8]).unwrap();
    }

    fn mk_pass_wav_report() -> ForensicsReport {
        ForensicsReport {
            verdict: VerdictKind::Pass,
            reason: None,
            codec: "wav".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            md5_valid: None,
            zero_padded_ratio: None,
            detected_cutoff_hz: None,
            cliff_drop_db: None,
            upper_floor_db: None,
            spectrum_bins_db: vec![],
            max_freq_hz: 22050.0,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn atomic_importer_preserves_lrc_and_trashes_replaced_file() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("music");
        let app_data = tmp.path().join("appdata");
        let staging = crate::config::staging_dir_in(&app_data);
        let trash = crate::config::trash_dir_in(&app_data);
        let artist_dir = root.join("Kendrick Lamar").join("GNX");
        std::fs::create_dir_all(&artist_dir).unwrap();
        std::fs::create_dir_all(&staging).unwrap();

        // Existing MP3 + Noctis .lrc sidecar
        let old_mp3 = artist_dir.join("01 - wacced out murals.mp3");
        let lrc_sidecar = artist_dir.join("01 - wacced out murals.lrc");
        std::fs::write(&old_mp3, b"old-mp3-bytes").unwrap();
        std::fs::write(&lrc_sidecar, b"[00:01.00] Noctis lyric").unwrap();

        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        let old_id = db
            .run({
                let old_mp3_s = old_mp3.to_string_lossy().to_string();
                let alb_s = artist_dir.to_string_lossy().to_string();
                move |conn| {
                    conn.execute(
                        "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Kendrick Lamar', 'Kendrick Lamar', ?1)",
                        params![now],
                    )?;
                    let ar_id = conn.last_insert_rowid();
                    conn.execute(
                        "INSERT INTO local_albums (artist_id, folder_path, title, updated_at) VALUES (?1, ?2, 'GNX', ?3)",
                        params![ar_id, alb_s, now],
                    )?;
                    let al_id = conn.last_insert_rowid();
                    conn.execute(
                        "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, updated_at)
                         VALUES (?1, ?2, ?3, '01 - wacced out murals.mp3', ?4, 13, 'mp3', 'wacced out murals', ?4)",
                        params![al_id, ar_id, old_mp3_s, now],
                    )?;
                    Ok(conn.last_insert_rowid())
                }
            })
            .await
            .unwrap();

        let staging_wav = staging.join("temp_dl.wav");
        write_minimal_wav(&staging_wav);

        let mut cfg = AppConfig::default();
        cfg.library_path = root.to_string_lossy().to_string();
        let report = mk_pass_wav_report();

        let dest = tag_and_import_file_with_trash_dir(
            &cfg,
            &db,
            &staging_wav,
            ImportMetadata {
                artist: "kendrick lamar".to_string(),
                album_artist: Some("Kendrick Lamar".to_string()),
                album: "GNX".to_string(),
                title: "wacced out murals".to_string(),
                track_number: Some(1),
                track_total: Some(12),
                disc_number: Some(1),
                disc_total: Some(1),
                release_year: Some(2024),
                isrc: None,
                cover_url: None,
                replace_local_track_id: Some(old_id),
            },
            &report,
            &trash,
        )
        .await
        .unwrap();

        assert!(dest.exists());
        assert!(!old_mp3.exists());
        assert!(lrc_sidecar.exists(), "Noctis .lrc must stay untouched!");
        assert!(
            !root.join(".trash").exists(),
            "Music library must never accumulate a .trash folder"
        );
        assert_eq!(
            std::fs::read_dir(&trash).unwrap().count(),
            1,
            "Replaced file must move to AppData trash"
        );
    }

    #[tokio::test]
    async fn featured_track_anchors_on_canonical_album_artist_and_sanitizes_soulseek_tags() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("music");
        let app_data = tmp.path().join("appdata");
        let staging = crate::config::staging_dir_in(&app_data);
        let trash = crate::config::trash_dir_in(&app_data);
        let existing_album_dir = root.join("PinkPantheress").join("Heaven knows");
        std::fs::create_dir_all(&existing_album_dir).unwrap();
        std::fs::create_dir_all(&staging).unwrap();

        let staging_wav = staging.join("boys_a_liar_pt2.wav");
        write_minimal_wav(&staging_wav);

        // Seed spammy Soulseek comment + duplicate CoverFront pictures in staging file
        {
            let mut tagged = Probe::open(&staging_wav).unwrap().read().unwrap();
            let tt = tagged.primary_tag_type();
            if tagged.primary_tag().is_none() {
                tagged.insert_tag(Tag::new(tt));
            }
            let tag = tagged.primary_tag_mut().unwrap();
            tag.insert_text(
                ItemKey::Comment,
                "Downloaded from Soulseek https://slsknet.org ripped by user123".to_string(),
            );
            tag.insert_text(
                ItemKey::Unknown("PROMO_TAG".to_string()),
                "ripped by slsk uploader".to_string(),
            );
            tag.save_to_path(&staging_wav, WriteOptions::default())
                .unwrap();
        }

        let db = Database::open_in_memory().unwrap();
        let mut cfg = AppConfig::default();
        cfg.library_path = root.to_string_lossy().to_string();
        let report = mk_pass_wav_report();

        // Import featured track WITHOUT explicit album_artist to prove fallback also anchors cleanly
        let dest = tag_and_import_file_with_trash_dir(
            &cfg,
            &db,
            &staging_wav,
            ImportMetadata {
                artist: "PinkPantheress & Ice Spice".to_string(),
                album_artist: None,
                album: "Heaven knows".to_string(),
                title: "Boy's a liar, Pt. 2".to_string(),
                track_number: Some(13),
                track_total: Some(13),
                disc_number: Some(1),
                disc_total: Some(1),
                release_year: Some(2023),
                isrc: None,
                cover_url: None,
                replace_local_track_id: None,
            },
            &report,
            &trash,
        )
        .await
        .unwrap();

        assert!(dest.exists());
        assert_eq!(
            dest.parent().unwrap(),
            existing_album_dir,
            "Featured track must land inside canonical PinkPantheress\\Heaven knows\\"
        );
        assert!(
            !root.join("PinkPantheress & Ice Spice").exists(),
            "Must never spawn a separate Artist & Feature folder"
        );

        let tagged = Probe::open(&dest).unwrap().read().unwrap();
        let tag = tagged.primary_tag().unwrap();
        assert_eq!(
            tag.get_string(&ItemKey::AlbumArtist),
            Some("PinkPantheress")
        );
        assert_eq!(tag.artist().as_deref(), Some("PinkPantheress & Ice Spice"));
        assert_eq!(tag.album().as_deref(), Some("Heaven knows"));
        assert_eq!(tag.track(), Some(13));
        assert_eq!(tag.track_total(), Some(13));
        assert_eq!(tag.disk(), Some(1));
        assert_eq!(tag.disk_total(), Some(1));
        assert_eq!(tag.year(), Some(2023));
        assert!(
            tag.get_strings(&ItemKey::Comment).next().is_none(),
            "Spammy Soulseek COMMENT tag must be stripped"
        );
        assert!(
            tag.get_string(&ItemKey::Unknown("PROMO_TAG".to_string())).is_none(),
            "Spammy Soulseek promo tag must be stripped"
        );
    }

    #[tokio::test]
    async fn sibling_album_casing_lock_matches_existing_folder_and_tags_character_for_character() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("music");
        let app_data = tmp.path().join("appdata");
        let staging = crate::config::staging_dir_in(&app_data);
        let trash = crate::config::trash_dir_in(&app_data);
        let existing_album_dir = root.join("PinkPantheress").join("Heaven knows");
        std::fs::create_dir_all(&existing_album_dir).unwrap();
        std::fs::create_dir_all(&staging).unwrap();

        // Create an existing sibling track with exact lowercase 'Heaven knows' tags
        let sibling_wav = existing_album_dir.join("01 - Another life.wav");
        write_minimal_wav(&sibling_wav);
        {
            let mut tagged = Probe::open(&sibling_wav).unwrap().read().unwrap();
            let tt = tagged.primary_tag_type();
            if tagged.primary_tag().is_none() {
                tagged.insert_tag(Tag::new(tt));
            }
            let tag = tagged.primary_tag_mut().unwrap();
            tag.set_title("Another life".to_string());
            tag.set_artist("PinkPantheress".to_string());
            tag.insert_text(ItemKey::AlbumArtist, "PinkPantheress".to_string());
            tag.set_album("Heaven knows".to_string());
            tag.save_to_path(&sibling_wav, WriteOptions::default())
                .unwrap();
        }

        let staging_wav = staging.join("track_13.wav");
        write_minimal_wav(&staging_wav);

        let db = Database::open_in_memory().unwrap();
        let mut cfg = AppConfig::default();
        cfg.library_path = root.to_string_lossy().to_string();
        let report = mk_pass_wav_report();

        // Incoming metadata uses capital K ("Heaven Knows") and mixed case artist
        let dest = tag_and_import_file_with_trash_dir(
            &cfg,
            &db,
            &staging_wav,
            ImportMetadata {
                artist: "PinkPantheress & Ice Spice".to_string(),
                album_artist: Some("pinkpantheress".to_string()),
                album: "Heaven Knows".to_string(),
                title: "Boy's a liar, Pt. 2".to_string(),
                track_number: Some(13),
                track_total: Some(13),
                disc_number: Some(1),
                disc_total: Some(1),
                release_year: Some(2023),
                isrc: None,
                cover_url: None,
                replace_local_track_id: None,
            },
            &report,
            &trash,
        )
        .await
        .unwrap();

        assert_eq!(
            dest.parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str()),
            Some("Heaven knows"),
            "Destination folder name must lock onto existing 'Heaven knows' casing"
        );
        let tagged = Probe::open(&dest).unwrap().read().unwrap();
        let tag = tagged.primary_tag().unwrap();
        assert_eq!(
            tag.album().as_deref(),
            Some("Heaven knows"),
            "ALBUM tag must lock character-for-character to sibling 'Heaven knows'"
        );
        assert_eq!(
            tag.get_string(&ItemKey::AlbumArtist),
            Some("PinkPantheress"),
            "ALBUMARTIST tag must lock character-for-character to sibling 'PinkPantheress'"
        );
    }

    #[test]
    fn app_data_staging_and_trash_stay_outside_library_and_retention_prunes_old_files_only() {
        let tmp = tempfile::tempdir().unwrap();
        let lib_root = tmp.path().join("Music");
        let app_data = tmp.path().join("AppData").join("music-manager");
        std::fs::create_dir_all(&lib_root).unwrap();

        let staging = crate::config::staging_dir_in(&app_data);
        let trash = crate::config::trash_dir_in(&app_data);
        assert!(staging.starts_with(&app_data) && !staging.starts_with(&lib_root));
        assert!(trash.starts_with(&app_data) && !trash.starts_with(&lib_root));

        let nested_old_dir = trash.join("nested_old");
        std::fs::create_dir_all(&nested_old_dir).unwrap();
        let old_file = nested_old_dir.join("expired.flac");
        let fresh_file = trash.join("recent.flac");
        std::fs::write(&old_file, b"old-expired-bytes").unwrap();
        std::fs::write(&fresh_file, b"fresh-bytes").unwrap();

        // Backdate old_file to 20 days ago
        let twenty_days_ago = SystemTime::now() - Duration::from_secs(20 * 86_400);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&old_file)
            .unwrap()
            .set_modified(twenty_days_ago)
            .unwrap();

        // retention_days = 0 ("Never auto-delete") must prune nothing
        assert_eq!(purge_expired_trash_files(&trash, 0), (0, 0));
        assert!(old_file.exists());
        assert!(fresh_file.exists());

        // retention_days = 14 must delete old_file & empty nested_old_dir while keeping fresh_file
        let (removed, freed) = purge_expired_trash_files(&trash, 14);
        assert_eq!(removed, 1);
        assert_eq!(freed, b"old-expired-bytes".len() as u64);
        assert!(!old_file.exists(), "20-day-old file must be pruned at 14d retention");
        assert!(!nested_old_dir.exists(), "empty trash subdirectory must be removed");
        assert!(fresh_file.exists(), "fresh file must be preserved");
        assert!(trash.exists(), "trash root directory itself must remain");
    }

    #[test]
    fn render_filename_stem_supports_templates_and_missing_track_num() {
        assert_eq!(
            render_filename_stem("{track} - {title}", "Artist", "Album", "Song", Some(4), Some(1), Some(1)),
            "04 - Song"
        );
        assert_eq!(
            render_filename_stem("{track} - {title}", "Artist", "Album", "Song", None, None, None),
            "Song"
        );
        assert_eq!(
            render_filename_stem("{artist} - {title}", "Pz'", "Album", "First Date", Some(2), None, None),
            "Pz' - First Date"
        );
        assert_eq!(
            render_filename_stem("{title}", "Artist", "Album", "Solo: Cut?", Some(2), None, None),
            "Solo Cut"
        );
    }

    #[tokio::test]
    async fn single_disc_import_uses_standard_track_prefix() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("music");
        let app_data = tmp.path().join("appdata");
        let staging = crate::config::staging_dir_in(&app_data);
        let trash = crate::config::trash_dir_in(&app_data);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&staging).unwrap();

        let db = Database::open_in_memory().unwrap();
        let report = mk_pass_wav_report();
        let cfg = AppConfig {
            library_path: root.to_string_lossy().to_string(),
            ..Default::default()
        };

        let single_src = staging.join("single.wav");
        write_minimal_wav(&single_src);
        let single_dest = tag_and_import_file_with_trash_dir(
            &cfg,
            &db,
            &single_src,
            ImportMetadata {
                artist: "PinkPantheress".to_string(),
                album_artist: Some("PinkPantheress".to_string()),
                album: "Heaven knows".to_string(),
                title: "Title".to_string(),
                track_number: Some(1),
                track_total: Some(13),
                disc_number: Some(1),
                disc_total: Some(1),
                release_year: Some(2023),
                isrc: None,
                cover_url: None,
                replace_local_track_id: None,
            },
            &report,
            &trash,
        )
        .await
        .unwrap();
        assert_eq!(
            single_dest.file_name().and_then(|n| n.to_str()),
            Some("01 - Title.wav")
        );
    }

    #[tokio::test]
    async fn multidisc_import_prefixes_disc_and_track_in_single_album_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("music");
        let app_data = tmp.path().join("appdata");
        let staging = crate::config::staging_dir_in(&app_data);
        let trash = crate::config::trash_dir_in(&app_data);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&staging).unwrap();

        let db = Database::open_in_memory().unwrap();
        let report = mk_pass_wav_report();
        let cfg = AppConfig {
            library_path: root.to_string_lossy().to_string(),
            ..Default::default()
        };

        let expected_album_dir = root.join("PinkPantheress").join("Fancy Some More");
        for disc in 1u32..=3 {
            let src = staging.join(format!("disc_{}.wav", disc));
            write_minimal_wav(&src);
            let dest = tag_and_import_file_with_trash_dir(
                &cfg,
                &db,
                &src,
                ImportMetadata {
                    artist: "PinkPantheress".to_string(),
                    album_artist: Some("PinkPantheress".to_string()),
                    album: "Fancy Some More".to_string(),
                    title: "Title".to_string(),
                    track_number: Some(1),
                    track_total: Some(9),
                    disc_number: Some(disc),
                    disc_total: Some(3),
                    release_year: Some(2025),
                    isrc: None,
                    cover_url: None,
                    replace_local_track_id: None,
                },
                &report,
                &trash,
            )
            .await
            .unwrap();
            assert_eq!(
                dest.parent(),
                Some(expected_album_dir.as_path()),
                "All discs must stay inside a single album folder without Disc subfolders"
            );
            assert_eq!(
                dest.file_name().and_then(|n| n.to_str()),
                Some(format!("{}-01 - Title.wav", disc)).as_deref()
            );
        }
    }

    #[tokio::test]
    async fn multidisc_fallback_prefixes_when_disc_number_gt_one_without_disc_total() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("music");
        let app_data = tmp.path().join("appdata");
        let staging = crate::config::staging_dir_in(&app_data);
        let trash = crate::config::trash_dir_in(&app_data);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&staging).unwrap();

        let db = Database::open_in_memory().unwrap();
        let report = mk_pass_wav_report();
        let cfg = AppConfig {
            library_path: root.to_string_lossy().to_string(),
            ..Default::default()
        };

        let fallback_src = staging.join("fallback_d2.wav");
        write_minimal_wav(&fallback_src);
        let fallback_dest = tag_and_import_file_with_trash_dir(
            &cfg,
            &db,
            &fallback_src,
            ImportMetadata {
                artist: "Artist".to_string(),
                album_artist: Some("Artist".to_string()),
                album: "Fallback Anthology".to_string(),
                title: "Title".to_string(),
                track_number: Some(1),
                track_total: None,
                disc_number: Some(2),
                disc_total: None,
                release_year: None,
                isrc: None,
                cover_url: None,
                replace_local_track_id: None,
            },
            &report,
            &trash,
        )
        .await
        .unwrap();
        assert_eq!(
            fallback_dest.file_name().and_then(|n| n.to_str()),
            Some("2-01 - Title.wav")
        );
    }

    #[tokio::test]
    async fn multidisc_custom_template_with_disc_token_avoids_double_prefix() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("music");
        let app_data = tmp.path().join("appdata");
        let staging = crate::config::staging_dir_in(&app_data);
        let trash = crate::config::trash_dir_in(&app_data);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&staging).unwrap();

        let db = Database::open_in_memory().unwrap();
        let report = mk_pass_wav_report();
        let cfg = AppConfig {
            library_path: root.to_string_lossy().to_string(),
            filename_template: "{disc}-{track} - {title}".to_string(),
            ..Default::default()
        };

        let custom_src = staging.join("custom_tpl.wav");
        write_minimal_wav(&custom_src);
        let custom_dest = tag_and_import_file_with_trash_dir(
            &cfg,
            &db,
            &custom_src,
            ImportMetadata {
                artist: "Artist".to_string(),
                album_artist: Some("Artist".to_string()),
                album: "Custom Template Album".to_string(),
                title: "Title".to_string(),
                track_number: Some(1),
                track_total: Some(10),
                disc_number: Some(2),
                disc_total: Some(3),
                release_year: None,
                isrc: None,
                cover_url: None,
                replace_local_track_id: None,
            },
            &report,
            &trash,
        )
        .await
        .unwrap();
        assert_eq!(
            custom_dest.file_name().and_then(|n| n.to_str()),
            Some("2-01 - Title.wav")
        );
    }

    #[tokio::test]
    async fn resolve_catalog_album_import_hints_reads_disc_total_from_album_detail_cache() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        let payload = serde_json::json!({
            "album": {
                "provider": "deezer",
                "id": "999888",
                "title": "Fancy Some More?",
                "artist_id": "123",
                "artist_name": "PinkPantheress",
                "release_date": "2025-10-10"
            },
            "tracks": [
                { "track_number": 1, "disc_number": 1, "title": "Illegal" },
                { "track_number": 1, "disc_number": 2, "title": "Illegal (Remix)" },
                { "track_number": 1, "disc_number": 3, "title": "Illegal (Instrumental)" }
            ]
        })
        .to_string();

        db.run(move |conn| {
            conn.execute(
                "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at)
                 VALUES ('album_detail:deezer:999888', 'deezer', ?1, ?2)",
                params![payload, now + 3600],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let job = DownloadJob {
            id: "job-1".to_string(),
            target_artist: "PinkPantheress".to_string(),
            target_album: "Fancy Some More?".to_string(),
            target_track: "Illegal".to_string(),
            target_track_number: Some(1),
            target_disc_number: Some(1),
            target_duration_ms: None,
            target_isrc: None,
            catalog_album_id: Some("999888".to_string()),
            catalog_track_id: None,
            cover_url: None,
            replace_local_track_id: None,
            status: "queued".to_string(),
            chosen_peer: None,
            chosen_remote_path: None,
            staging_path: None,
            imported_path: None,
            forensics_json: None,
            quality_ceiling_json: None,
            candidates_json: None,
            explicit_pick: false,
            error_msg: None,
            progress: 0.0,
            speed_bps: 0,
            attempts: 0,
            created_at: now,
            updated_at: now,
        };

        let hints = resolve_catalog_album_import_hints(&db, &job).await;
        assert_eq!(hints.album_artist.as_deref(), Some("PinkPantheress"));
        assert_eq!(hints.disc_total, Some(3));
        assert_eq!(hints.release_year, Some(2025));
    }

    #[test]
    fn unique_dest_path_avoids_same_second_collisions() {
        let dir = std::env::temp_dir().join(format!("mm_uniq_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();

        let p1 = unique_dest_path(&dir, "01 - Track", "flac");
        std::fs::write(&p1, b"a").unwrap();

        let p2 = unique_dest_path(&dir, "01 - Track", "flac");
        assert_ne!(p1, p2);
        std::fs::write(&p2, b"b").unwrap();

        let p3 = unique_dest_path(&dir, "01 - Track", "flac");
        assert_ne!(p1, p3);
        assert_ne!(p2, p3);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_cover_url_blocks_ssrf_and_allows_known_artwork_cdns() {
        for good in [
            "https://is1-ssl.mzstatic.com/image/thumb/Music/cover.jpg",
            "https://e-cdns-images.dzcdn.net/images/cover/abc123/1000x1000.jpg",
            "https://i.scdn.co/image/ab67616d0000b273123456",
            "https://coverartarchive.org/release/abc/front-500.jpg",
        ] {
            assert!(
                validate_cover_url(good).is_ok(),
                "expected artwork URL to be allowed: {}",
                good
            );
        }

        for bad in [
            "http://is1-ssl.mzstatic.com/image/cover.jpg",
            "https://127.0.0.1/cover.jpg",
            "https://169.254.169.254/latest/meta-data/",
            "https://[::1]/cover.jpg",
            "https://localhost/cover.jpg",
            "https://internal.local/cover.jpg",
            "https://evil.example.com/cover.jpg",
            "https://user:pass@is1-ssl.mzstatic.com/cover.jpg",
            "https://is1-ssl.mzstatic.com:8443/cover.jpg",
            "file:///C:/Windows/win.ini",
        ] {
            assert!(
                validate_cover_url(bad).is_err(),
                "expected cover URL to be rejected: {}",
                bad
            );
        }
    }
}
