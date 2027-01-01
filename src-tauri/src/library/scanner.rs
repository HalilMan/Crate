use crate::config::AppConfig;
use crate::db::Database;
use anyhow::Result;
use chrono::Utc;
use lofty::config::ParseOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::probe::Probe;
use lofty::tag::Accessor;
use rayon::prelude::*;
use rusqlite::params;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::UNIX_EPOCH;
use tokio::sync::{broadcast, Mutex};
use walkdir::WalkDir;

static SCAN_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub(crate) const AUDIO_EXTS: &[&str] = &["flac", "mp3", "wav", "m4a", "alac", "aac", "ogg", "opus", "aiff"];
const SKIP_TOP_DIRS: &[&str] = &[".incoming", ".trash", "Downloads", "_Playlists", "staging"];

#[derive(Debug, Clone, Serialize)]
pub struct ScanProgressEvent {
    pub scanned: usize,
    pub total_estimate: usize,
    pub current_folder: String,
}

#[derive(Debug, Clone)]
struct ExtractedTrack {
    artist_folder: String,
    album_folder_path: String,
    file_path: String,
    filename: String,
    mtime: i64,
    file_size: i64,
    codec: String,
    bit_depth: Option<i64>,
    sample_rate: Option<i64>,
    bitrate_kbps: Option<i64>,
    duration_ms: Option<i64>,
    title: String,
    album_title: String,
    artist_display: String,
    album_artist: Option<String>,
    is_compilation: bool,
    track_number: Option<i64>,
    disc_number: Option<i64>,
    isrc: Option<String>,
    genre: Option<String>,
    release_year: Option<i64>,
    release_date: Option<String>,
    quality_tier: String,
}

pub const LOOSE_TRACKS_ALBUM_TITLE: &str = "Loose Tracks";

/// Normalizes a raw date tag (e.g. `2015-07-17`, `2015-07-17T00:00:00Z`, `2015/07/17`)
/// into a validated `YYYY-MM-DD` string.
pub fn parse_iso_release_date(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() < 10 {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let sep1 = bytes[4] as char;
    let sep2 = bytes[7] as char;
    if (sep1 != '-' && sep1 != '/') || sep1 != sep2 {
        return None;
    }
    let year: i32 = trimmed[0..4].parse().ok()?;
    let month: u32 = trimmed[5..7].parse().ok()?;
    let day: u32 = trimmed[8..10].parse().ok()?;
    chrono::NaiveDate::from_ymd_opt(year, month, day)?;
    Some(format!("{:04}-{:02}-{:02}", year, month, day))
}

/// Resolves deterministic `(artist_folder, album_title)` for loose and nested files.
/// - Dedicated album subfolder (`Artist/Album/track.flac`): uses tag album, else subfolder name, else `"Loose Tracks"`.
/// - Directly in artist folder (`Artist/track.flac`): uses tag album, else `"Loose Tracks"`.
/// - Directly in library root (`track.flac`): uses tag album_artist/artist (else `"Unknown Artist"`), and tag album (else `"Loose Tracks"`).
pub fn resolve_loose_track_identity(
    rel_components: &[String],
    tag_album: Option<&str>,
    tag_artist: Option<&str>,
    tag_album_artist: Option<&str>,
) -> (String, String) {
    let clean_album = tag_album.map(str::trim).filter(|s| !s.is_empty());
    let clean_aa = tag_album_artist.map(str::trim).filter(|s| !s.is_empty());
    let clean_artist = tag_artist.map(str::trim).filter(|s| !s.is_empty());

    if rel_components.len() >= 3 {
        let artist = rel_components[0].trim();
        let artist_name = if artist.is_empty() {
            clean_aa.or(clean_artist).unwrap_or("Unknown Artist").to_string()
        } else {
            artist.to_string()
        };
        let folder_album = rel_components[1].trim();
        let album_title = clean_album
            .or_else(|| (!folder_album.is_empty()).then_some(folder_album))
            .unwrap_or(LOOSE_TRACKS_ALBUM_TITLE)
            .to_string();
        (artist_name, album_title)
    } else if rel_components.len() == 2 {
        let artist = rel_components[0].trim();
        let artist_name = if artist.is_empty() {
            clean_aa.or(clean_artist).unwrap_or("Unknown Artist").to_string()
        } else {
            artist.to_string()
        };
        let album_title = clean_album.unwrap_or(LOOSE_TRACKS_ALBUM_TITLE).to_string();
        (artist_name, album_title)
    } else {
        let artist_name = clean_aa
            .or(clean_artist)
            .unwrap_or("Unknown Artist")
            .to_string();
        let album_title = clean_album.unwrap_or(LOOSE_TRACKS_ALBUM_TITLE).to_string();
        (artist_name, album_title)
    }
}

fn is_various_artists_label(raw: &str) -> bool {
    matches!(
        normalize_key_part(raw).as_str(),
        "various artists" | "va" | "v.a." | "various"
    )
}

fn is_audio_file(path: &Path) -> bool {
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if name.starts_with('.') || name.starts_with("~$") {
            return false;
        }
    }
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn should_skip_entry(entry: &walkdir::DirEntry, root: &Path) -> bool {
    if !entry.file_type().is_dir() {
        return false;
    }
    if let Ok(rel) = entry.path().strip_prefix(root) {
        if let Some(first) = rel.components().next() {
            let name = first.as_os_str().to_string_lossy();
            if name.starts_with('.') || SKIP_TOP_DIRS.iter().any(|s| s.eq_ignore_ascii_case(&name)) {
                return true;
            }
        }
    }
    false
}

fn extract_track_readonly(root: &Path, path: &Path) -> Option<ExtractedTrack> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let file_size = meta.len() as i64;
    let filename = path.file_name()?.to_string_lossy().to_string();
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();

    let rel = path.strip_prefix(root).ok()?;
    let comps: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    let album_dir = path.parent().unwrap_or(root);

    let mut codec = ext.clone();
    let mut bit_depth = None;
    let mut sample_rate = None;
    let mut bitrate_kbps = None;
    let mut duration_ms = None;
    let mut title = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| filename.clone());
    let mut tag_album: Option<String> = None;
    let mut tag_artist: Option<String> = None;
    let mut album_artist: Option<String> = None;
    let mut is_compilation = false;
    let mut track_number = parse_leading_track_num(&filename);
    let mut disc_number = None;
    let mut isrc = None;
    let mut genre: Option<String> = None;
    let mut release_year = None;
    let mut release_date: Option<String> = None;

    if let Ok(tagged) = crate::forensics::integrity::run_parser_guarded("lofty-scan", path, || {
        let probe = Probe::open(path).map_err(anyhow::Error::from)?;
        let opts = ParseOptions::new().read_cover_art(false);
        probe.options(opts).read().map_err(anyhow::Error::from)
    }) {
        let _ = crate::forensics::integrity::run_parser_guarded("lofty-scan-tags", path, || {
            let props = tagged.properties();
            duration_ms = Some(props.duration().as_millis() as i64);
            sample_rate = props.sample_rate().map(|v| v as i64);
            bit_depth = props.bit_depth().map(|v| v as i64);
            bitrate_kbps = props.audio_bitrate().map(|v| v as i64);

            let ft_str = format!("{:?}", tagged.file_type()).to_ascii_lowercase();
            if !ft_str.is_empty() && ext.is_empty() {
                codec = ft_str;
            }

            if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
                if let Some(t) = tag.title() {
                    if !t.trim().is_empty() {
                        title = t.trim().to_string();
                    }
                }
                if let Some(a) = tag.album() {
                    if !a.trim().is_empty() {
                        tag_album = Some(a.trim().to_string());
                    }
                }
                if let Some(ar) = tag.artist() {
                    if !ar.trim().is_empty() {
                        tag_artist = Some(ar.trim().to_string());
                    }
                }
                if let Some(aa) = tag.get_string(&lofty::tag::ItemKey::AlbumArtist) {
                    let trimmed = aa.trim();
                    if !trimmed.is_empty() {
                        album_artist = Some(trimmed.to_string());
                    }
                }
                if let Some(comp) = tag.get_string(&lofty::tag::ItemKey::FlagCompilation) {
                    let val = comp.trim();
                    if val == "1"
                        || val.eq_ignore_ascii_case("true")
                        || val.eq_ignore_ascii_case("yes")
                    {
                        is_compilation = true;
                    }
                }
                if let Some(tn) = tag.track() {
                    track_number = Some(tn as i64);
                }
                if let Some(dn) = tag.disk() {
                    disc_number = Some(dn as i64);
                }
                if let Some(y) = tag.year() {
                    release_year = Some(y as i64);
                }
                for key in [
                    lofty::tag::ItemKey::RecordingDate,
                    lofty::tag::ItemKey::ReleaseDate,
                    lofty::tag::ItemKey::OriginalReleaseDate,
                ] {
                    if release_date.is_none() {
                        if let Some(raw_d) = tag.get_string(&key) {
                            if let Some(iso) = parse_iso_release_date(raw_d) {
                                if release_year.is_none() {
                                    release_year = iso[0..4].parse::<i64>().ok();
                                }
                                release_date = Some(iso);
                            }
                        }
                    }
                }
                if let Some(code) = tag.get_string(&lofty::tag::ItemKey::Isrc) {
                    isrc = Some(code.trim().to_string());
                }
                if let Some(g) = tag.genre() {
                    let trimmed = g.trim();
                    if !trimmed.is_empty() {
                        genre = Some(trimmed.to_string());
                    }
                }
            }
            Ok(())
        });
    }

    let (artist_folder, album_title) = resolve_loose_track_identity(
        &comps,
        tag_album.as_deref(),
        tag_artist.as_deref(),
        album_artist.as_deref(),
    );
    let artist_display = artist_folder.clone();
    let album_folder_path = if comps.len() >= 3 {
        album_dir.to_string_lossy().to_string()
    } else if comps.len() == 2 {
        if album_title == LOOSE_TRACKS_ALBUM_TITLE {
            album_dir.to_string_lossy().to_string()
        } else {
            format!(
                "{}::{}",
                album_dir.to_string_lossy(),
                normalize_key_part(&album_title)
            )
        }
    } else {
        format!(
            "{}::__loose__::{}::{}",
            root.to_string_lossy(),
            normalize_key_part(&artist_folder),
            normalize_key_part(&album_title)
        )
    };

    let quality_tier = if codec == "mp3" || codec == "aac" || codec == "ogg" || codec == "opus" {
        "lossy_upgradeable".to_string()
    } else {
        "unverified".to_string()
    };

    Some(ExtractedTrack {
        artist_folder,
        album_folder_path,
        file_path: path.to_string_lossy().to_string(),
        filename,
        mtime,
        file_size,
        codec,
        bit_depth,
        sample_rate,
        bitrate_kbps,
        duration_ms,
        title,
        album_title,
        artist_display,
        album_artist,
        is_compilation,
        track_number,
        disc_number,
        isrc,
        genre,
        release_year,
        release_date,
        quality_tier,
    })
}

fn parse_leading_track_num(filename: &str) -> Option<i64> {
    let prefix: String = filename.chars().take_while(|c| c.is_ascii_digit()).collect();
    if prefix.is_empty() {
        None
    } else {
        prefix.parse::<i64>().ok()
    }
}

pub fn normalize_key_part(s: &str) -> String {
    s.trim()
        .to_ascii_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Computes a safe compilation `group_key` for an album.
/// Only returns `Some` when `is_compilation` is explicitly set (e.g. `COMPILATION=1`)
/// OR when `album_artist` is explicitly set AND the same `(album_artist, album_title)`
/// spans multiple distinct artist folders.
/// Never groups by album title alone.
pub fn compute_compilation_group_key(
    album_title: &str,
    album_artist: Option<&str>,
    is_compilation: bool,
    appears_across_multiple_artists: bool,
) -> Option<String> {
    let title_norm = normalize_key_part(album_title);
    if title_norm.is_empty() {
        return None;
    }
    let aa_trimmed = album_artist.map(str::trim).filter(|s| !s.is_empty());
    if is_compilation {
        let artist_norm = aa_trimmed
            .map(normalize_key_part)
            .unwrap_or_else(|| "various artists".to_string());
        Some(format!("{}::{}", artist_norm, title_norm))
    } else if let Some(aa) = aa_trimmed {
        if is_various_artists_label(aa) {
            Some(format!("various artists::{}", title_norm))
        } else if appears_across_multiple_artists {
            Some(format!("{}::{}", normalize_key_part(aa), title_norm))
        } else {
            None
        }
    } else {
        None
    }
}

fn find_artist_banner(artist_dir: &Path) -> Option<String> {
    for name in ["banner.jpeg", "banner.jpg", "banner.png", "folder.jpg", "artist.jpg"] {
        let p = artist_dir.join(name);
        if p.exists() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

fn find_album_cover(album_dir: &Path) -> Option<String> {
    for name in ["cover.jpg", "cover.jpeg", "cover.png", "folder.jpg", "folder.png"] {
        let p = album_dir.join(name);
        if p.exists() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

pub async fn scan_library(
    db: Database,
    cfg: AppConfig,
    events: broadcast::Sender<serde_json::Value>,
) -> Result<usize> {
    let _scan_lock = SCAN_LOCK.get_or_init(|| Mutex::new(())).lock().await;
    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let _ = events.send(serde_json::json!({ "type": "scan_started", "data": {} }));
    let root = PathBuf::from(&cfg.library_path);
    let local_only_set: HashSet<String> = cfg
        .local_only_folders
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();

    let audio_paths: Vec<PathBuf> = tokio::task::spawn_blocking({
        let root = root.clone();
        move || {
            let mut list = Vec::new();
            if !root.exists() {
                return list;
            }
            let walker = WalkDir::new(&root)
                .into_iter()
                .filter_entry(|e| !should_skip_entry(e, &root));
            for entry in walker.flatten() {
                if entry.file_type().is_file() && is_audio_file(entry.path()) {
                    list.push(entry.into_path());
                }
            }
            list
        }
    })
    .await?;

    let total_estimate = audio_paths.len();
    let _ = events.send(serde_json::json!({
        "type": "scan_progress",
        "data": ScanProgressEvent {
            scanned: 0,
            total_estimate,
            current_folder: "Reading tags...".to_string(),
        }
    }));

    let extracted: Vec<ExtractedTrack> = tokio::task::spawn_blocking({
        let root = root.clone();
        move || {
            audio_paths
                .par_iter()
                .filter_map(|p| extract_track_readonly(&root, p))
                .collect()
        }
    })
    .await?;

    let count = extracted.len();
    let now = Utc::now().timestamp();

    db.run(move |conn| {
        let tx = conn.transaction()?;

        let mut artist_ids: HashMap<String, i64> = HashMap::new();
        let mut album_ids: HashMap<String, i64> = HashMap::new();
        let mut album_meta: HashMap<i64, (i64, String, Option<String>, bool)> = HashMap::new();
        let mut seen_paths: HashSet<String> = HashSet::with_capacity(extracted.len());

        // Preserve existing artist flags & catalog bindings
        let mut existing_artists: HashMap<String, (i64, bool, bool)> = HashMap::new();
        {
            let mut stmt = tx.prepare(
                "SELECT id, folder_name, track_discography, is_local_only FROM local_artists",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? != 0,
                    r.get::<_, i64>(3)? != 0,
                ))
            })?;
            for row in rows.flatten() {
                existing_artists.insert(row.1.clone(), (row.0, row.2, row.3));
            }
        }

        // Preserve existing track audit_json and quality_tier if mtime+size unchanged
        let mut existing_tracks: HashMap<String, (i64, i64, String, Option<String>)> = HashMap::new();
        {
            let mut stmt = tx.prepare(
                "SELECT file_path, mtime, file_size, quality_tier, audit_json FROM local_tracks",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            })?;
            for row in rows.flatten() {
                existing_tracks.insert(row.0, (row.1, row.2, row.3, row.4));
            }
        }

        // Pre-pass: detect multi-artist compilation anchors so compilations
        // (e.g. JACKBOYS 2 across Travis Scott & Don Toliver folders, or Various Artists)
        // anchor on `album_artist` and never spawn duplicate artist cards.
        let mut aa_title_folders: HashMap<(String, String), HashSet<String>> = HashMap::new();
        for tr in &extracted {
            if let Some(aa_str) = tr.album_artist.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let key = (normalize_key_part(aa_str), normalize_key_part(&tr.album_title));
                aa_title_folders
                    .entry(key)
                    .or_default()
                    .insert(normalize_key_part(&tr.artist_folder));
            }
        }

        for tr in &extracted {
            seen_paths.insert(tr.file_path.clone());

            let aa_trimmed = tr.album_artist.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let spans_multiple_folders = aa_trimmed
                .map(|aa| {
                    let key = (normalize_key_part(aa), normalize_key_part(&tr.album_title));
                    aa_title_folders
                        .get(&key)
                        .map(|s| s.len() > 1)
                        .unwrap_or(false)
                })
                .unwrap_or(false);
            let anchor_as_compilation = tr.is_compilation
                || aa_trimmed.map(is_various_artists_label).unwrap_or(false)
                || spans_multiple_folders;

            let effective_artist_folder = if anchor_as_compilation {
                aa_trimmed.unwrap_or("Various Artists").to_string()
            } else {
                tr.artist_folder.clone()
            };
            let effective_artist_display = if anchor_as_compilation {
                effective_artist_folder.clone()
            } else {
                tr.artist_display.clone()
            };

            let artist_id = if let Some(&id) = artist_ids.get(&effective_artist_folder) {
                id
            } else {
                let banner = find_artist_banner(&root.join(&effective_artist_folder));
                let default_local_only =
                    local_only_set.contains(&effective_artist_folder.to_ascii_lowercase());
                let (track_disc, local_only) = existing_artists
                    .get(&effective_artist_folder)
                    .map(|(_, td, lo)| (*td, *lo))
                    .unwrap_or((false, default_local_only));

                tx.execute(
                    "INSERT INTO local_artists (folder_name, display_name, banner_path, track_discography, is_local_only, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(folder_name) DO UPDATE SET
                        banner_path = COALESCE(excluded.banner_path, local_artists.banner_path),
                        updated_at = excluded.updated_at",
                    params![
                        effective_artist_folder,
                        effective_artist_display,
                        banner,
                        if track_disc { 1 } else { 0 },
                        if local_only { 1 } else { 0 },
                        now
                    ],
                )?;
                let id: i64 = tx.query_row(
                    "SELECT id FROM local_artists WHERE folder_name = ?1",
                    params![effective_artist_folder],
                    |r| r.get(0),
                )?;
                artist_ids.insert(effective_artist_folder.clone(), id);
                id
            };

            let album_id = if let Some(&id) = album_ids.get(&tr.album_folder_path) {
                if let Some(entry) = album_meta.get_mut(&id) {
                    if entry.2.is_none() && tr.album_artist.is_some() {
                        entry.2 = tr.album_artist.clone();
                    }
                    if tr.is_compilation || spans_multiple_folders {
                        entry.3 = true;
                    }
                }
                if let Some(ref rd) = tr.release_date {
                    let _ = tx.execute(
                        "UPDATE local_albums SET release_date = COALESCE(release_date, ?1) WHERE id = ?2",
                        params![rd, id],
                    );
                }
                id
            } else {
                let cover = find_album_cover(Path::new(&tr.album_folder_path));
                tx.execute(
                    "INSERT INTO local_albums (artist_id, folder_path, title, release_year, release_date, cover_path, album_artist, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(folder_path) DO UPDATE SET
                        artist_id = excluded.artist_id,
                        title = excluded.title,
                        cover_path = COALESCE(excluded.cover_path, local_albums.cover_path),
                        release_year = COALESCE(local_albums.release_year, excluded.release_year),
                        release_date = COALESCE(local_albums.release_date, excluded.release_date),
                        album_artist = COALESCE(excluded.album_artist, local_albums.album_artist),
                        updated_at = excluded.updated_at",
                    params![
                        artist_id,
                        tr.album_folder_path,
                        tr.album_title,
                        tr.release_year,
                        tr.release_date,
                        cover,
                        tr.album_artist,
                        now
                    ],
                )?;
                let id: i64 = tx.query_row(
                    "SELECT id FROM local_albums WHERE folder_path = ?1",
                    params![tr.album_folder_path],
                    |r| r.get(0),
                )?;
                album_ids.insert(tr.album_folder_path.clone(), id);
                album_meta.insert(
                    id,
                    (
                        artist_id,
                        tr.album_title.clone(),
                        tr.album_artist.clone(),
                        tr.is_compilation || spans_multiple_folders,
                    ),
                );
                id
            };

            let (quality_tier, audit_json) = match existing_tracks.get(&tr.file_path) {
                Some((old_m, old_s, old_tier, old_audit))
                    if *old_m == tr.mtime && *old_s == tr.file_size =>
                {
                    (old_tier.clone(), old_audit.clone())
                }
                _ => (tr.quality_tier.clone(), None),
            };

            tx.execute(
                "INSERT INTO local_tracks (
                    album_id, artist_id, file_path, filename, mtime, file_size,
                    codec, bit_depth, sample_rate, bitrate_kbps, duration_ms,
                    title, track_number, disc_number, isrc, genre, quality_tier, audit_json, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
                 ON CONFLICT(file_path) DO UPDATE SET
                    album_id = excluded.album_id,
                    artist_id = excluded.artist_id,
                    filename = excluded.filename,
                    mtime = excluded.mtime,
                    file_size = excluded.file_size,
                    codec = excluded.codec,
                    bit_depth = excluded.bit_depth,
                    sample_rate = excluded.sample_rate,
                    bitrate_kbps = excluded.bitrate_kbps,
                    duration_ms = excluded.duration_ms,
                    title = excluded.title,
                    track_number = excluded.track_number,
                    disc_number = excluded.disc_number,
                    isrc = excluded.isrc,
                    genre = COALESCE(excluded.genre, local_tracks.genre),
                    quality_tier = excluded.quality_tier,
                    audit_json = excluded.audit_json,
                    first_64kb_hash = CASE WHEN local_tracks.mtime = excluded.mtime AND local_tracks.file_size = excluded.file_size THEN local_tracks.first_64kb_hash ELSE NULL END,
                    integrity_status = CASE WHEN local_tracks.mtime = excluded.mtime AND local_tracks.file_size = excluded.file_size THEN local_tracks.integrity_status ELSE NULL END,
                    lufs = CASE WHEN local_tracks.mtime = excluded.mtime AND local_tracks.file_size = excluded.file_size THEN local_tracks.lufs ELSE NULL END,
                    true_peak_db = CASE WHEN local_tracks.mtime = excluded.mtime AND local_tracks.file_size = excluded.file_size THEN local_tracks.true_peak_db ELSE NULL END,
                    dr_score = CASE WHEN local_tracks.mtime = excluded.mtime AND local_tracks.file_size = excluded.file_size THEN local_tracks.dr_score ELSE NULL END,
                    fake_24bit = CASE WHEN local_tracks.mtime = excluded.mtime AND local_tracks.file_size = excluded.file_size THEN local_tracks.fake_24bit ELSE 0 END,
                    upsampled = CASE WHEN local_tracks.mtime = excluded.mtime AND local_tracks.file_size = excluded.file_size THEN local_tracks.upsampled ELSE 0 END,
                    soft_high_end = CASE WHEN local_tracks.mtime = excluded.mtime AND local_tracks.file_size = excluded.file_size THEN local_tracks.soft_high_end ELSE 0 END,
                    audit_fingerprint_verified_at = CASE WHEN local_tracks.mtime = excluded.mtime AND local_tracks.file_size = excluded.file_size THEN local_tracks.audit_fingerprint_verified_at ELSE NULL END,
                    updated_at = excluded.updated_at",
                params![
                    album_id,
                    artist_id,
                    tr.file_path,
                    tr.filename,
                    tr.mtime,
                    tr.file_size,
                    tr.codec,
                    tr.bit_depth,
                    tr.sample_rate,
                    tr.bitrate_kbps,
                    tr.duration_ms,
                    tr.title,
                    tr.track_number,
                    tr.disc_number,
                    tr.isrc,
                    tr.genre,
                    quality_tier,
                    audit_json,
                    now
                ],
            )?;
        }

        // Remove DB rows for files that no longer exist on disk
        for old_path in existing_tracks.keys() {
            if !seen_paths.contains(old_path) {
                tx.execute("DELETE FROM local_tracks WHERE file_path = ?1", params![old_path])?;
            }
        }

        tx.execute(
            "DELETE FROM local_albums WHERE id NOT IN (SELECT DISTINCT album_id FROM local_tracks)",
            [],
        )?;
        tx.execute(
            "DELETE FROM local_artists WHERE track_discography = 0 AND id NOT IN (SELECT DISTINCT artist_id FROM local_tracks)",
            [],
        )?;

        tx.execute(
            "UPDATE local_albums SET owned_tracks = (
                SELECT COUNT(*) FROM local_tracks WHERE local_tracks.album_id = local_albums.id
            )",
            [],
        )?;

        // Compute safe compilation group keys across distinct artist folders
        let mut aa_title_artists: HashMap<(String, String), HashSet<i64>> = HashMap::new();
        for (art_id, title, aa, _is_comp) in album_meta.values() {
            if let Some(aa_str) = aa.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let key = (normalize_key_part(aa_str), normalize_key_part(title));
                aa_title_artists.entry(key).or_default().insert(*art_id);
            }
        }
        for (alb_id, (_art_id, title, aa, is_comp)) in &album_meta {
            let multi = aa
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|aa_str| {
                    let key = (normalize_key_part(aa_str), normalize_key_part(title));
                    aa_title_artists
                        .get(&key)
                        .map(|set| set.len() > 1)
                        .unwrap_or(false)
                })
                .unwrap_or(false);
            let group_key = compute_compilation_group_key(title, aa.as_deref(), *is_comp, multi);
            tx.execute(
                "UPDATE local_albums SET album_artist = ?1, group_key = ?2 WHERE id = ?3",
                params![aa, group_key, alb_id],
            )?;
        }

        // Rebuild trigram library_search_fts index cleanly (legacy tracks_fts writes removed)
        crate::db::local_search::rebuild_library_search_fts(&tx)?;

        tx.commit()?;
        Ok(())
    })
    .await?;

    let _ = events.send(serde_json::json!({
        "type": "scan_complete",
        "data": { "tracks": count }
    }));
    let _ = events.send(serde_json::json!({
        "type": "library_updated",
        "data": { "tracks": count, "source": "scan" }
    }));

    Ok(count)
}

/// Incrementally indexes a single newly imported (or replaced) file into SQLite and FTS5
/// in milliseconds without walking the entire library folder, persisting structured DSP
/// forensics columns and composite fingerprint when available.
pub async fn upsert_single_local_file(
    db: Database,
    cfg: AppConfig,
    dest_path: PathBuf,
    replaced_track_id: Option<i64>,
    forensics: Option<(&crate::forensics::ForensicsReport, &crate::forensics::FileFingerprint)>,
    events: broadcast::Sender<serde_json::Value>,
) -> Result<Option<i64>> {
    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let root = PathBuf::from(&cfg.library_path);
    let path_clone = dest_path.clone();
    let root_clone = root.clone();
    let extracted = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        tokio::task::spawn_blocking(move || extract_track_readonly(&root_clone, &path_clone)),
    )
    .await
    .map_err(|_| anyhow::anyhow!("AUDIO_SCAN_TIMEOUT: single-file tag scan exceeded 15s"))??;
    let Some(tr) = extracted else {
        return Ok(None);
    };

    let forensics_owned = forensics.map(|(rep, fp)| (rep.clone(), fp.clone()));

    let local_only_set: HashSet<String> = cfg
        .local_only_folders
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let now = Utc::now().timestamp();

    let track_id = db
        .run(move |conn| {
            let tx = conn.transaction()?;

            let mut old_album_artist: Option<(i64, i64)> = None;
            if let Some(old_id) = replaced_track_id {
                if let Ok((old_path, old_alb, old_art)) = tx.query_row(
                    "SELECT file_path, album_id, artist_id FROM local_tracks WHERE id = ?1",
                    params![old_id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)),
                ) {
                    if old_path != tr.file_path {
                        let _ = crate::db::local_search::delete_local_entity_fts(&tx, "track", old_id);
                        tx.execute("DELETE FROM local_tracks WHERE id = ?1", params![old_id])?;
                        old_album_artist = Some((old_alb, old_art));
                    }
                }
            }

            let banner = find_artist_banner(&root.join(&tr.artist_folder));
            let default_local_only = local_only_set.contains(&tr.artist_folder.to_ascii_lowercase());
            tx.execute(
                "INSERT INTO local_artists (folder_name, display_name, banner_path, track_discography, is_local_only, updated_at)
                 VALUES (?1, ?2, ?3, 0, ?4, ?5)
                 ON CONFLICT(folder_name) DO UPDATE SET
                    banner_path = COALESCE(excluded.banner_path, local_artists.banner_path),
                    updated_at = excluded.updated_at",
                params![
                    tr.artist_folder,
                    tr.artist_display,
                    banner,
                    if default_local_only { 1 } else { 0 },
                    now
                ],
            )?;
            let artist_id: i64 = tx.query_row(
                "SELECT id FROM local_artists WHERE folder_name = ?1",
                params![tr.artist_folder],
                |r| r.get(0),
            )?;

            let cover = find_album_cover(Path::new(&tr.album_folder_path));
            let inc_group_key = if tr.is_compilation {
                compute_compilation_group_key(&tr.album_title, tr.album_artist.as_deref(), true, false)
            } else if let Some(aa_str) = tr.album_artist.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let aa_norm = normalize_key_part(aa_str);
                let title_norm = normalize_key_part(&tr.album_title);
                let other_count: i64 = tx
                    .query_row(
                        "SELECT COUNT(DISTINCT artist_id) FROM local_albums
                         WHERE LOWER(TRIM(COALESCE(album_artist, ''))) = ?1
                           AND LOWER(TRIM(title)) = ?2
                           AND artist_id != ?3",
                        params![aa_norm, title_norm, artist_id],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                if other_count > 0 {
                    compute_compilation_group_key(&tr.album_title, Some(aa_str), false, true)
                } else {
                    None
                }
            } else {
                None
            };
            tx.execute(
                "INSERT INTO local_albums (artist_id, folder_path, title, release_year, release_date, cover_path, album_artist, group_key, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(folder_path) DO UPDATE SET
                    title = excluded.title,
                    cover_path = COALESCE(excluded.cover_path, local_albums.cover_path),
                    release_year = COALESCE(local_albums.release_year, excluded.release_year),
                    release_date = COALESCE(local_albums.release_date, excluded.release_date),
                    album_artist = COALESCE(excluded.album_artist, local_albums.album_artist),
                    group_key = COALESCE(excluded.group_key, local_albums.group_key),
                    updated_at = excluded.updated_at",
                params![
                    artist_id,
                    tr.album_folder_path,
                    tr.album_title,
                    tr.release_year,
                    tr.release_date,
                    cover,
                    tr.album_artist,
                    inc_group_key,
                    now
                ],
            )?;
            let album_id: i64 = tx.query_row(
                "SELECT id FROM local_albums WHERE folder_path = ?1",
                params![tr.album_folder_path],
                |r| r.get(0),
            )?;

            let (
                quality_tier,
                audit_json,
                first_64kb_hash,
                integrity_status,
                lufs,
                true_peak_db,
                dr_score,
                fake_24bit,
                upsampled,
                soft_high_end,
                audit_verified_at,
                final_mtime,
                final_file_size,
            ) = match forensics_owned {
                Some((rep, fp)) => (
                    rep.recommended_quality_tier().to_string(),
                    serde_json::to_string(&rep).ok(),
                    Some(fp.first_64kb_hash),
                    rep.integrity_status,
                    rep.lufs.map(|v| v as f64),
                    rep.true_peak_db.map(|v| v as f64),
                    rep.dr_score.map(|v| v as f64),
                    if rep.fake_24bit == Some(true) { 1i64 } else { 0i64 },
                    if rep.upsampled == Some(true) { 1i64 } else { 0i64 },
                    if rep.soft_high_end == Some(true) { 1i64 } else { 0i64 },
                    Some(now),
                    fp.mtime,
                    fp.file_size,
                ),
                None => (
                    tr.quality_tier.clone(),
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    0i64,
                    0i64,
                    0i64,
                    None,
                    tr.mtime,
                    tr.file_size,
                ),
            };

            tx.execute(
                "INSERT INTO local_tracks (
                    album_id, artist_id, file_path, filename, mtime, file_size,
                    codec, bit_depth, sample_rate, bitrate_kbps, duration_ms,
                    title, track_number, disc_number, isrc, genre, quality_tier, audit_json,
                    first_64kb_hash, integrity_status, lufs, true_peak_db, dr_score,
                    fake_24bit, upsampled, soft_high_end, audit_fingerprint_verified_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28)
                 ON CONFLICT(file_path) DO UPDATE SET
                    album_id = excluded.album_id,
                    artist_id = excluded.artist_id,
                    filename = excluded.filename,
                    mtime = excluded.mtime,
                    file_size = excluded.file_size,
                    codec = excluded.codec,
                    bit_depth = excluded.bit_depth,
                    sample_rate = excluded.sample_rate,
                    bitrate_kbps = excluded.bitrate_kbps,
                    duration_ms = excluded.duration_ms,
                    title = excluded.title,
                    track_number = excluded.track_number,
                    disc_number = excluded.disc_number,
                    isrc = excluded.isrc,
                    genre = COALESCE(excluded.genre, local_tracks.genre),
                    quality_tier = excluded.quality_tier,
                    audit_json = COALESCE(excluded.audit_json, local_tracks.audit_json),
                    first_64kb_hash = COALESCE(excluded.first_64kb_hash, local_tracks.first_64kb_hash),
                    integrity_status = COALESCE(excluded.integrity_status, local_tracks.integrity_status),
                    lufs = COALESCE(excluded.lufs, local_tracks.lufs),
                    true_peak_db = COALESCE(excluded.true_peak_db, local_tracks.true_peak_db),
                    dr_score = COALESCE(excluded.dr_score, local_tracks.dr_score),
                    fake_24bit = CASE WHEN excluded.audit_fingerprint_verified_at IS NOT NULL THEN excluded.fake_24bit ELSE local_tracks.fake_24bit END,
                    upsampled = CASE WHEN excluded.audit_fingerprint_verified_at IS NOT NULL THEN excluded.upsampled ELSE local_tracks.upsampled END,
                    soft_high_end = CASE WHEN excluded.audit_fingerprint_verified_at IS NOT NULL THEN excluded.soft_high_end ELSE local_tracks.soft_high_end END,
                    audit_fingerprint_verified_at = COALESCE(excluded.audit_fingerprint_verified_at, local_tracks.audit_fingerprint_verified_at),
                    updated_at = excluded.updated_at",
                params![
                    album_id,
                    artist_id,
                    tr.file_path,
                    tr.filename,
                    final_mtime,
                    final_file_size,
                    tr.codec,
                    tr.bit_depth,
                    tr.sample_rate,
                    tr.bitrate_kbps,
                    tr.duration_ms,
                    tr.title,
                    tr.track_number,
                    tr.disc_number,
                    tr.isrc,
                    tr.genre,
                    quality_tier,
                    audit_json,
                    first_64kb_hash,
                    integrity_status,
                    lufs,
                    true_peak_db,
                    dr_score,
                    fake_24bit,
                    upsampled,
                    soft_high_end,
                    audit_verified_at,
                    now
                ],
            )?;

            let track_id: i64 = tx.query_row(
                "SELECT id FROM local_tracks WHERE file_path = ?1",
                params![tr.file_path],
                |r| r.get(0),
            )?;

            let _ = crate::db::local_search::sync_local_artist_fts(&tx, artist_id);
            let _ = crate::db::local_search::sync_local_album_fts(&tx, album_id);
            let _ = crate::db::local_search::sync_local_track_fts(&tx, track_id);

            tx.execute(
                "UPDATE local_albums SET owned_tracks = (
                    SELECT COUNT(*) FROM local_tracks WHERE album_id = ?1
                 ), updated_at = ?2 WHERE id = ?1",
                params![album_id, now],
            )?;

            if let Some((old_alb, old_art)) = old_album_artist {
                if old_alb != album_id {
                    let rem_alb: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM local_tracks WHERE album_id = ?1",
                        params![old_alb],
                        |r| r.get(0),
                    )?;
                    if rem_alb == 0 {
                        let _ = crate::db::local_search::delete_local_entity_fts(&tx, "album", old_alb);
                        tx.execute("DELETE FROM local_albums WHERE id = ?1", params![old_alb])?;
                    } else {
                        tx.execute(
                            "UPDATE local_albums SET owned_tracks = ?2 WHERE id = ?1",
                            params![old_alb, rem_alb],
                        )?;
                    }
                }
                if old_art != artist_id {
                    let rem_art: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM local_tracks WHERE artist_id = ?1",
                        params![old_art],
                        |r| r.get(0),
                    )?;
                    if rem_art == 0 {
                        let deleted_art = tx.execute(
                            "DELETE FROM local_artists WHERE id = ?1 AND track_discography = 0",
                            params![old_art],
                        )?;
                        if deleted_art > 0 {
                            let _ = crate::db::local_search::delete_local_entity_fts(&tx, "artist", old_art);
                        }
                    }
                }
            }

            tx.commit()?;
            Ok(track_id)
        })
        .await?;

    let _ = events.send(serde_json::json!({
        "type": "scan_complete",
        "data": { "incremental": true, "track_id": track_id }
    }));
    let _ = events.send(serde_json::json!({
        "type": "library_updated",
        "data": { "incremental": true, "track_id": track_id, "source": "import" }
    }));

    Ok(Some(track_id))
}

#[cfg(test)]
mod tests {
    use super::upsert_single_local_file;
    use crate::config::AppConfig;
    use crate::db::Database;
    use rusqlite::params;
    use tokio::sync::broadcast;

    #[tokio::test]
    async fn upsert_single_local_file_indexes_incrementally_and_cleans_replaced_track() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let alb_dir = root.join("Test Artist").join("Test Album");
        std::fs::create_dir_all(&alb_dir).unwrap();

        let old_file = alb_dir.join("01 - Song.mp3");
        let new_file = alb_dir.join("01 - Song.flac");
        std::fs::write(&new_file, b"not-real-flac-bytes-still-indexes-path").unwrap();

        let db = Database::open_in_memory().unwrap();
        let old_id: i64 = db
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Test Artist', 'Test Artist', 1)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at) VALUES (1, 1, ?1, 'Test Album', 1, 1)",
                    params![alb_dir.to_string_lossy().to_string()],
                )?;
                conn.execute(
                    "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, title, quality_tier, updated_at)
                     VALUES (10, 1, 1, ?1, '01 - Song.mp3', 1, 100, 'mp3', 'Song', 'lossy_upgradeable', 1)",
                    params![old_file.to_string_lossy().to_string()],
                )?;
                conn.execute(
                    "INSERT INTO tracks_fts (title, artist, album, track_id) VALUES ('Song', 'Test Artist', 'Test Album', 10)",
                    [],
                )?;
                Ok(10)
            })
            .unwrap();

        let mut cfg = AppConfig::default();
        cfg.library_path = root.to_string_lossy().to_string();
        let (tx, _) = broadcast::channel(8);

        let rep = crate::forensics::ForensicsReport {
            verdict: crate::forensics::VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            lufs: Some(-11.4),
            true_peak_db: Some(-0.8),
            dr_score: Some(9.5),
            fake_24bit: Some(false),
            upsampled: Some(false),
            soft_high_end: Some(true),
            ..Default::default()
        };
        let fp = crate::forensics::compute_file_fingerprint(&new_file).unwrap();

        let inserted = upsert_single_local_file(
            db.clone(),
            cfg,
            new_file.clone(),
            Some(old_id),
            Some((&rep, &fp)),
            tx,
        )
        .await
        .unwrap()
        .expect("should return new track id");

        db.with_conn(|conn| {
            let old_exists: i64 = conn.query_row(
                "SELECT COUNT(*) FROM local_tracks WHERE id = ?1",
                params![old_id],
                |r| r.get(0),
            )?;
            assert_eq!(old_exists, 0);

            struct UpsertRow {
                codec: String,
                tier: String,
                integrity: Option<String>,
                lufs: Option<f64>,
                tp: Option<f64>,
                dr: Option<f64>,
                fake24: i64,
                upsampled: i64,
                soft_hi: i64,
                hash: Option<String>,
            }
            let row = conn.query_row(
                "SELECT codec, quality_tier, integrity_status, lufs, true_peak_db, dr_score,
                        fake_24bit, upsampled, soft_high_end, first_64kb_hash
                 FROM local_tracks WHERE id = ?1",
                params![inserted],
                |r| {
                    Ok(UpsertRow {
                        codec: r.get(0)?,
                        tier: r.get(1)?,
                        integrity: r.get(2)?,
                        lufs: r.get(3)?,
                        tp: r.get(4)?,
                        dr: r.get(5)?,
                        fake24: r.get(6)?,
                        upsampled: r.get(7)?,
                        soft_hi: r.get(8)?,
                        hash: r.get(9)?,
                    })
                },
            )?;
            assert_eq!(row.codec, "flac");
            assert_eq!(row.tier, "cd_verified");
            assert_eq!(row.integrity.as_deref(), Some("ok"));
            assert!((row.lufs.unwrap() - (-11.4)).abs() < 0.01);
            assert!((row.tp.unwrap() - (-0.8)).abs() < 0.01);
            assert!((row.dr.unwrap() - 9.5).abs() < 0.01);
            assert_eq!(row.fake24, 0);
            assert_eq!(row.upsampled, 0);
            assert_eq!(row.soft_hi, 1);
            assert_eq!(row.hash.as_deref(), Some(fp.first_64kb_hash.as_str()));

            let owned: i64 = conn.query_row(
                "SELECT owned_tracks FROM local_albums WHERE id = 1",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(owned, 1);

            let fts_hits: i64 = conn.query_row(
                "SELECT COUNT(*) FROM library_search_fts WHERE entity_type = 'track' AND entity_id = ?1",
                params![inserted],
                |r| r.get(0),
            )?;
            assert_eq!(fts_hits, 1);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn compilation_across_multiple_artist_folders_groups_into_one_entry() {
        use super::compute_compilation_group_key;
        use crate::server::routes::library::query_library_albums;

        let gk_aa = compute_compilation_group_key("JACKBOYS 2", Some("JACKBOYS"), false, true);
        assert_eq!(gk_aa.as_deref(), Some("jackboys::jackboys 2"));

        let gk_comp = compute_compilation_group_key("Summer Mix", None, true, false);
        assert_eq!(gk_comp.as_deref(), Some("various artists::summer mix"));

        let db = Database::open_in_memory().unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Travis Scott', 'Travis Scott', 1), (2, 'Don Toliver', 'Don Toliver', 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, album_artist, group_key, updated_at)
                 VALUES (1, 1, 'C:/Music/Travis Scott/JACKBOYS 2', 'JACKBOYS 2', 3, 'JACKBOYS', 'jackboys::jackboys 2', 10),
                        (2, 2, 'C:/Music/Don Toliver/JACKBOYS 2', 'JACKBOYS 2', 2, 'JACKBOYS', 'jackboys::jackboys 2', 20)",
                [],
            )?;
            let albums = query_library_albums(conn, "", "recent", None)?;
            assert_eq!(albums.len(), 1);
            assert_eq!(albums[0].title, "JACKBOYS 2");
            assert_eq!(albums[0].artist_name, "JACKBOYS");
            assert_eq!(albums[0].owned_tracks, 5);
            assert_eq!(albums[0].grouped_album_ids.len(), 2);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn same_album_title_without_album_artist_or_compilation_stays_separate() {
        use super::compute_compilation_group_key;
        use crate::server::routes::library::query_library_albums;

        assert_eq!(
            compute_compilation_group_key("Greatest Hits", None, false, false),
            None
        );
        assert_eq!(
            compute_compilation_group_key("Greatest Hits", Some("Queen"), false, false),
            None
        );

        let db = Database::open_in_memory().unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Queen', 'Queen', 1), (2, 'ABBA', 'ABBA', 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, album_artist, group_key, updated_at)
                 VALUES (1, 1, 'C:/Music/Queen/Greatest Hits', 'Greatest Hits', 17, NULL, NULL, 10),
                        (2, 2, 'C:/Music/ABBA/Greatest Hits', 'Greatest Hits', 15, NULL, NULL, 20)",
                [],
            )?;
            let albums = query_library_albums(conn, "", "recent", None)?;
            assert_eq!(albums.len(), 2);
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn loose_tracks_fallback_groups_cleanly_and_dedicated_folder_preserves_name() {
        use super::{
            compute_compilation_group_key, parse_iso_release_date, resolve_loose_track_identity,
            LOOSE_TRACKS_ALBUM_TITLE,
        };

        // 1. Track directly inside Artist/ without album tag -> "Loose Tracks"
        let (art, alb) = resolve_loose_track_identity(
            &["Sade".to_string(), "demo.flac".to_string()],
            None,
            None,
            None,
        );
        assert_eq!(art, "Sade");
        assert_eq!(alb, LOOSE_TRACKS_ALBUM_TITLE);

        // 2. Track inside Artist/Dedicated Folder/ without album tag -> folder name
        let (art2, alb2) = resolve_loose_track_identity(
            &[
                "Sade".to_string(),
                "Unreleased Sessions".to_string(),
                "01.flac".to_string(),
            ],
            Some("   "),
            None,
            None,
        );
        assert_eq!(art2, "Sade");
        assert_eq!(alb2, "Unreleased Sessions");

        // 3. Track directly at library root -> uses tag artist / "Unknown Artist" + "Loose Tracks"
        let (art3, alb3) = resolve_loose_track_identity(
            &["orphan.mp3".to_string()],
            None,
            Some("Nujabes"),
            None,
        );
        assert_eq!(art3, "Nujabes");
        assert_eq!(alb3, LOOSE_TRACKS_ALBUM_TITLE);

        // 4. Various Artists anchor automatically forms compilation group_key
        assert_eq!(
            compute_compilation_group_key("Drive OST", Some("Various Artists"), false, false)
                .as_deref(),
            Some("various artists::drive ost")
        );

        // 5. Release date tag normalization
        assert_eq!(
            parse_iso_release_date("2015-07-17T00:00:00Z").as_deref(),
            Some("2015-07-17")
        );
        assert_eq!(parse_iso_release_date("2015-99-99"), None);
    }

    #[tokio::test]
    async fn scan_library_groups_loose_tracks_and_anchors_compilations_without_duplicate_artists() {
        use super::scan_library;
        use crate::server::routes::library::{query_library_albums, query_library_artists};

        let root = std::env::temp_dir().join(format!("crate_loose_scan_{}", uuid::Uuid::new_v4()));
        let loose_artist_dir = root.join("Daft Punk");
        let dedicated_dir = root.join("Daft Punk").join("Alive Rehearsals");
        std::fs::create_dir_all(&dedicated_dir).unwrap();
        std::fs::write(loose_artist_dir.join("01 Loose One.flac"), b"dummy").unwrap();
        std::fs::write(loose_artist_dir.join("02 Loose Two.flac"), b"dummy").unwrap();
        std::fs::write(dedicated_dir.join("01 Rehearsal.flac"), b"dummy").unwrap();

        let db = Database::open_in_memory().unwrap();
        let mut cfg = AppConfig::default();
        cfg.library_path = root.to_string_lossy().to_string();
        let (tx, _) = broadcast::channel(16);

        let scanned = scan_library(db.clone(), cfg, tx).await.unwrap();
        assert_eq!(scanned, 3);

        db.with_conn(|conn| {
            let albums = query_library_albums(conn, "", "alpha", None)?;
            assert_eq!(albums.len(), 2);
            assert_eq!(albums[0].title, "Alive Rehearsals");
            assert_eq!(albums[0].owned_tracks, 1);
            assert_eq!(albums[1].title, "Loose Tracks");
            assert_eq!(albums[1].owned_tracks, 2);

            // Also verify query_library_artists hides guest-only compilation stubs
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at)
                 VALUES (10, 'JACKBOYS', 'JACKBOYS', 1), (11, 'Don Toliver', 'Don Toliver', 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, album_artist, group_key, updated_at)
                 VALUES (10, 10, 'C:/Music/JACKBOYS/JACKBOYS 2', 'JACKBOYS 2', 3, 'JACKBOYS', 'jackboys::jackboys 2', 10),
                        (11, 11, 'C:/Music/Don Toliver/JACKBOYS 2', 'JACKBOYS 2', 2, 'JACKBOYS', 'jackboys::jackboys 2', 20)",
                [],
            )?;
            let artists = query_library_artists(conn, "")?;
            let names: Vec<&str> = artists.iter().map(|a| a.display_name.as_str()).collect();
            assert!(names.contains(&"Daft Punk"));
            assert!(names.contains(&"JACKBOYS"));
            assert!(!names.contains(&"Don Toliver"));
            Ok(())
        })
        .unwrap();

        let _ = std::fs::remove_dir_all(&root);
    }
}
