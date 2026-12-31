use crate::config::{trash_dir, AppConfig};
use crate::db::Database;
use crate::forensics::ForensicsReport;
use crate::library::sanitizer::{resolve_existing_artist_dir, sanitize_windows_component};
use anyhow::{Context, Result};
use chrono::Utc;
use lofty::config::WriteOptions;
use lofty::file::TaggedFileExt;
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey, Tag, TagExt};
use rusqlite::params;
use std::io::Write;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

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

/// Safely move a library file into `<library_root>/.trash/` with canonicalized
/// library-root containment verification, collision-free naming, and verified
/// copy-sync-rename-delete fallback.
pub fn move_file_to_trash(src: &Path, library_root: &Path) -> Result<PathBuf> {
    let canon_root = std::fs::canonicalize(library_root)
        .with_context(|| format!("canonicalize library root {:?}", library_root))?;
    let canon_src = std::fs::canonicalize(src)
        .with_context(|| format!("canonicalize source file {:?}", src))?;
    if !canon_src.starts_with(&canon_root) {
        anyhow::bail!(
            "Refusing to move file outside library root to .trash: {:?}",
            src
        );
    }
    if !canon_src.is_file() {
        anyhow::bail!("Refusing to move non-file path to .trash: {:?}", src);
    }

    let tdir = trash_dir(&canon_root);
    std::fs::create_dir_all(&tdir).context("create .trash directory")?;
    let fname = canon_src
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "trashed.bin".to_string());
    let uniq = uuid::Uuid::new_v4().to_string();
    let short_id = &uniq[..8];
    let trash_dest = tdir.join(format!("{}_{}_{}", Utc::now().timestamp(), short_id, fname));

    move_file_atomic(&canon_src, &trash_dest).context("move file to .trash")?;
    Ok(trash_dest)
}

/// Safely moves a rejected candidate file (from staging, `.incoming`, or the library root)
/// into `<library_root>/.trash/` without permanently unlinking it, verifying canonical
/// containment inside at least one caller-supplied `allowed_roots` directory.
pub fn move_staging_file_to_trash(
    src: &Path,
    allowed_roots: &[&Path],
    library_root: &Path,
) -> Result<PathBuf> {
    let canon_src = std::fs::canonicalize(src)
        .with_context(|| format!("canonicalize candidate file {:?}", src))?;
    if !canon_src.is_file() {
        anyhow::bail!("Refusing to move non-file path to .trash: {:?}", src);
    }
    let contained = allowed_roots.iter().any(|root| {
        std::fs::canonicalize(root)
            .map(|cr| canon_src.starts_with(&cr))
            .unwrap_or(false)
    });
    if !contained {
        anyhow::bail!(
            "Refusing to move file outside allowed staging/library roots to .trash: {:?}",
            src
        );
    }
    std::fs::create_dir_all(library_root)
        .with_context(|| format!("ensure library root {:?}", library_root))?;
    let canon_lib = std::fs::canonicalize(library_root)
        .with_context(|| format!("canonicalize library root {:?}", library_root))?;
    let tdir = trash_dir(&canon_lib);
    std::fs::create_dir_all(&tdir).context("create .trash directory")?;
    let fname = canon_src
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "rejected.bin".to_string());
    let uniq = uuid::Uuid::new_v4().to_string();
    let short_id = &uniq[..8];
    let trash_dest = tdir.join(format!("{}_{}_{}", Utc::now().timestamp(), short_id, fname));

    move_file_atomic(&canon_src, &trash_dest).context("move rejected candidate to .trash")?;
    Ok(trash_dest)
}

pub fn render_filename_stem(
    template: &str,
    artist: &str,
    album: &str,
    title: &str,
    track_number: Option<u32>,
    disc_number: Option<u32>,
) -> String {
    let tpl = if template.trim().is_empty() {
        "{track} - {title}"
    } else {
        template.trim()
    };
    let track_str = track_number.map(|n| format!("{:02}", n)).unwrap_or_default();
    let disc_str = disc_number.map(|n| format!("{}", n)).unwrap_or_default();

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

pub struct ImportMetadata {
    pub artist: String,
    pub album: String,
    pub title: String,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub isrc: Option<String>,
    pub cover_url: Option<String>,
    pub replace_local_track_id: Option<i64>,
}

/// Tags a verified audio file inside `.incoming`, embeds cover art if provided,
/// moves any replaced file safely into `.trash`, and atomically moves the new file
/// into `C:\Users\roblo\Music\<Artist>\<Album>\<NN> - <Track>.<ext>`.
/// NEVER touches `.lrc` / `.elrc` files (managed by Noctis).
pub async fn tag_and_import_file(
    cfg: &AppConfig,
    db: &Database,
    staging_file: &Path,
    meta: ImportMetadata,
    report: &ForensicsReport,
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

    // 1. Write tags & cover art IN STAGING before atomic move so Noctis never sees half-tagged files
    let staging_clone = staging_file.to_path_buf();
    let artist_c = meta.artist.clone();
    let album_c = meta.album.clone();
    let title_c = meta.title.clone();
    let track_no = meta.track_number;
    let disc_no = meta.disc_number;
    let isrc_c = meta.isrc.clone();
    let tier = report.recommended_quality_tier().to_string();

    tokio::task::spawn_blocking(move || -> Result<()> {
        let mut tagged = Probe::open(&staging_clone)?.read()?;
        let tag_type = tagged.primary_tag_type();
        if tagged.primary_tag().is_none() {
            tagged.insert_tag(Tag::new(tag_type));
        }
        if let Some(tag) = tagged.primary_tag_mut() {
            tag.set_title(title_c);
            tag.set_artist(artist_c.clone());
            tag.insert_text(ItemKey::AlbumArtist, artist_c);
            tag.set_album(album_c);
            if let Some(tn) = track_no {
                tag.set_track(tn);
            }
            if let Some(dn) = disc_no {
                tag.set_disk(dn);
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
            }
            tag.save_to_path(&staging_clone, WriteOptions::default())?;
        }
        Ok(())
    })
    .await??;

    // 2. Build clean Noctis-compatible path and atomically move from .incoming -> Library FIRST
    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let lib_root_move = lib_root.clone();
    let staging_move = staging_file.to_path_buf();
    let artist_move = meta.artist.clone();
    let album_move = meta.album.clone();
    let title_move = meta.title.clone();
    let tpl_move = cfg.filename_template.clone();
    let tn_move = meta.track_number;
    let dn_move = meta.disc_number;
    let ext_move = ext.clone();

    let dest_file = tokio::task::spawn_blocking(move || -> Result<PathBuf> {
        let artist_dir_name = resolve_existing_artist_dir(&lib_root_move, &artist_move);
        let album_dir_name = sanitize_windows_component(&album_move);
        let file_stem = render_filename_stem(
            &tpl_move,
            &artist_move,
            &album_move,
            &title_move,
            tn_move,
            dn_move,
        );

        let dest_dir = lib_root_move.join(artist_dir_name).join(album_dir_name);
        std::fs::create_dir_all(&dest_dir).context("create destination album directory")?;
        let dest_file = unique_dest_path(&dest_dir, &file_stem, &ext_move);
        move_file_atomic(&staging_move, &dest_file).context("move staging file to library")?;
        Ok(dest_file)
    })
    .await
    .context("library import move task panicked")??;

    // 3. Only after the new file is safely placed, move any replaced old file to .trash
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
                tokio::task::spawn_blocking(move || move_file_to_trash(&old_path, &lib_root_trash))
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

    #[tokio::test]
    async fn atomic_importer_preserves_lrc_and_trashes_replaced_file() {
        let root = std::env::temp_dir().join(format!("mm_import_{}", uuid::Uuid::new_v4()));
        let artist_dir = root.join("Kendrick Lamar").join("GNX");
        let incoming = root.join(".incoming");
        std::fs::create_dir_all(&artist_dir).unwrap();
        std::fs::create_dir_all(&incoming).unwrap();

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

        // Create a minimal valid WAV file in .incoming
        let staging_wav = incoming.join("temp_dl.wav");
        {
            use std::io::Write;
            let mut f = std::fs::File::create(&staging_wav).unwrap();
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

        let mut cfg = AppConfig::default();
        cfg.library_path = root.to_string_lossy().to_string();

        let report = ForensicsReport {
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
        };

        let dest = tag_and_import_file(
            &cfg,
            &db,
            &staging_wav,
            ImportMetadata {
                artist: "kendrick lamar".to_string(),
                album: "GNX".to_string(),
                title: "wacced out murals".to_string(),
                track_number: Some(1),
                disc_number: Some(1),
                isrc: None,
                cover_url: None,
                replace_local_track_id: Some(old_id),
            },
            &report,
        )
        .await
        .unwrap();

        assert!(dest.exists());
        assert!(!old_mp3.exists());
        assert!(lrc_sidecar.exists(), "Noctis .lrc must stay untouched!");
        assert!(
            std::fs::read_dir(root.join(".trash")).unwrap().count() == 1,
            "Replaced file must move to .trash"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn render_filename_stem_supports_templates_and_missing_track_num() {
        assert_eq!(
            render_filename_stem("{track} - {title}", "Artist", "Album", "Song", Some(4), Some(1)),
            "04 - Song"
        );
        assert_eq!(
            render_filename_stem("{track} - {title}", "Artist", "Album", "Song", None, None),
            "Song"
        );
        assert_eq!(
            render_filename_stem("{artist} - {title}", "Pz'", "Album", "First Date", Some(2), None),
            "Pz' - First Date"
        );
        assert_eq!(
            render_filename_stem("{title}", "Artist", "Album", "Solo: Cut?", Some(2), None),
            "Solo Cut"
        );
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
