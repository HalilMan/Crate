pub mod local_search;
pub mod provider_map;
pub mod telemetry;

use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const SCHEMA_SQL: &str = include_str!("schema.sql");

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
    read_conn: Arc<Mutex<Connection>>,
    db_path: Option<PathBuf>,
}

fn run_migrations(conn: &Connection) -> Result<()> {
    let alters = [
        "ALTER TABLE peer_reputation ADD COLUMN reject_count INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE peer_reputation ADD COLUMN cooldown_until INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE peer_reputation ADD COLUMN failed_count INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE peer_reputation ADD COLUMN fake_strikes INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE peer_reputation ADD COLUMN shadow_banned INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE download_jobs ADD COLUMN imported_path TEXT",
        "ALTER TABLE download_jobs ADD COLUMN explicit_pick INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE local_albums ADD COLUMN album_artist TEXT",
        "ALTER TABLE local_albums ADD COLUMN group_key TEXT",
        "ALTER TABLE local_albums ADD COLUMN release_date TEXT",
        "ALTER TABLE local_tracks ADD COLUMN first_64kb_hash TEXT",
        "ALTER TABLE local_tracks ADD COLUMN integrity_status TEXT",
        "ALTER TABLE local_tracks ADD COLUMN lufs REAL",
        "ALTER TABLE local_tracks ADD COLUMN true_peak_db REAL",
        "ALTER TABLE local_tracks ADD COLUMN dr_score REAL",
        "ALTER TABLE local_tracks ADD COLUMN fake_24bit INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE local_tracks ADD COLUMN upsampled INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE local_tracks ADD COLUMN soft_high_end INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE local_tracks ADD COLUMN audit_fingerprint_verified_at INTEGER",
        "ALTER TABLE local_tracks ADD COLUMN master_ceiling TEXT",
        "ALTER TABLE local_tracks ADD COLUMN master_ceiling_source TEXT",
        "ALTER TABLE local_tracks ADD COLUMN genre TEXT",
        "ALTER TABLE local_tracks ADD COLUMN external_play_count INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE local_tracks ADD COLUMN bpm REAL",
        "ALTER TABLE local_tracks ADD COLUMN musical_key TEXT",
        "ALTER TABLE play_events ADD COLUMN listen_duration_ms INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE play_events ADD COLUMN skip_ratio REAL",
        "ALTER TABLE play_events ADD COLUMN discovery_origin TEXT NOT NULL DEFAULT 'library'",
        "ALTER TABLE play_events ADD COLUMN session_id TEXT",
        "ALTER TABLE play_events ADD COLUMN is_passive_loop INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE play_events ADD COLUMN played_at_iso TEXT NOT NULL DEFAULT ''",
    ];
    for sql in alters {
        if let Err(e) = conn.execute(sql, []) {
            let msg = e.to_string().to_ascii_lowercase();
            if !msg.contains("duplicate column") {
                return Err(e.into());
            }
        }
    }
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_local_albums_group_key ON local_albums(group_key)",
        [],
    )?;
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_local_tracks_mtime_id ON local_tracks(mtime, id)",
        [],
    )?;
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_local_tracks_title_id ON local_tracks(LOWER(title), id)",
        [],
    )?;
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_local_tracks_duration_id ON local_tracks(duration_ms, id)",
        [],
    )?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS artist_provider_map (
            artist_key TEXT PRIMARY KEY,
            itunes_artist_id TEXT,
            deezer_artist_id TEXT,
            apple_music_url TEXT,
            mbid TEXT,
            manual_override INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_artist_provider_map_deezer ON artist_provider_map(deezer_artist_id);
        CREATE INDEX IF NOT EXISTS idx_artist_provider_map_itunes ON artist_provider_map(itunes_artist_id);
        CREATE TABLE IF NOT EXISTS album_match_overrides (
            match_key TEXT PRIMARY KEY,
            apple_music_url TEXT,
            itunes_collection_id TEXT,
            deezer_album_id TEXT,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS noctis_bridge_state (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            noctis_version TEXT,
            last_sync_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS noctis_artwork_cache (
            cache_key TEXT PRIMARY KEY,
            artist TEXT NOT NULL DEFAULT '',
            album TEXT NOT NULL DEFAULT '',
            track_title TEXT NOT NULL DEFAULT '',
            track_path TEXT,
            artwork_path TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_noctis_artwork_track_path ON noctis_artwork_cache(track_path);
        CREATE TABLE IF NOT EXISTS noctis_playlists (
            playlist_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            track_paths_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS rejected_file_hashes (
            file_hash TEXT PRIMARY KEY,
            username TEXT,
            remote_path TEXT,
            reason TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rejected_file_hashes_peer_path ON rejected_file_hashes(username, remote_path);
        CREATE TABLE IF NOT EXISTS track_fingerprints (
            track_id INTEGER PRIMARY KEY REFERENCES local_tracks(id) ON DELETE CASCADE,
            file_size INTEGER NOT NULL,
            mtime INTEGER NOT NULL,
            duration_ms INTEGER,
            simhash INTEGER NOT NULL,
            fingerprint_blob BLOB NOT NULL,
            algorithm TEXT NOT NULL DEFAULT 'chromaprint_v2',
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS library_undo_log (
            id TEXT PRIMARY KEY,
            action_type TEXT NOT NULL,
            summary TEXT NOT NULL,
            entries_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            undone_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_library_undo_log_created ON library_undo_log(created_at DESC);
        CREATE VIRTUAL TABLE IF NOT EXISTS library_search_fts USING fts5(
            entity_type UNINDEXED,
            entity_id UNINDEXED,
            name,
            secondary_text,
            tokenize='trigram'
        );
        CREATE INDEX IF NOT EXISTS idx_play_events_session ON play_events(session_id, played_at);
        CREATE INDEX IF NOT EXISTS idx_play_events_hour ON play_events(strftime('%H', played_at_iso));
        CREATE INDEX IF NOT EXISTS idx_play_events_dow ON play_events(strftime('%w', played_at_iso));
        CREATE TABLE IF NOT EXISTS daily_artist_stats (
            date TEXT NOT NULL,
            artist_key TEXT NOT NULL,
            artist_name TEXT NOT NULL,
            play_count INTEGER NOT NULL DEFAULT 0,
            total_duration_ms INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (date, artist_key)
        );
        CREATE INDEX IF NOT EXISTS idx_daily_artist_stats_artist ON daily_artist_stats(artist_key, date DESC);
        CREATE TABLE IF NOT EXISTS daily_album_stats (
            date TEXT NOT NULL,
            album_key TEXT NOT NULL,
            artist_name TEXT NOT NULL,
            album_title TEXT NOT NULL,
            play_count INTEGER NOT NULL DEFAULT 0,
            total_duration_ms INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (date, album_key)
        );
        CREATE INDEX IF NOT EXISTS idx_daily_album_stats_album ON daily_album_stats(album_key, date DESC);
        CREATE TABLE IF NOT EXISTS genre_aliases (
            raw_genre TEXT PRIMARY KEY,
            canonical_genre TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS noctis_sync_state (
            track_key TEXT PRIMARY KEY,
            legacy_play_count INTEGER NOT NULL DEFAULT 0,
            last_sync_at INTEGER NOT NULL
        );
        DROP TRIGGER IF EXISTS trg_play_events_daily_artist_rollup;
        CREATE TRIGGER trg_play_events_daily_artist_rollup
        AFTER INSERT ON play_events
        WHEN NEW.is_passive_loop = 0
          AND TRIM(COALESCE(NEW.artist_key, '')) != ''
          AND (
              (NEW.source IN ('preview', 'crate_preview')
               AND MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0)) >= 10000)
              OR (NEW.source NOT IN ('preview', 'crate_preview')
                  AND (
                      (NEW.track_duration_ms IS NOT NULL
                       AND NEW.track_duration_ms > 30000
                       AND (MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0)) >= 240000
                            OR MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0)) * 2 >= NEW.track_duration_ms))
                      OR (NEW.track_duration_ms IS NULL
                          AND MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0)) >= 30000)
                  ))
          )
        BEGIN
            INSERT INTO daily_artist_stats (date, artist_key, artist_name, play_count, total_duration_ms)
            VALUES (
                CASE WHEN LENGTH(COALESCE(NEW.played_at_iso, '')) >= 10
                     THEN SUBSTR(NEW.played_at_iso, 1, 10)
                     ELSE DATE(NEW.played_at, 'unixepoch')
                END,
                NEW.artist_key,
                NEW.artist_name,
                1,
                MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0))
            )
            ON CONFLICT(date, artist_key) DO UPDATE SET
                artist_name = excluded.artist_name,
                play_count = daily_artist_stats.play_count + 1,
                total_duration_ms = daily_artist_stats.total_duration_ms + excluded.total_duration_ms;
        END;
        DROP TRIGGER IF EXISTS trg_play_events_daily_album_rollup;
        CREATE TRIGGER trg_play_events_daily_album_rollup
        AFTER INSERT ON play_events
        WHEN NEW.is_passive_loop = 0
          AND TRIM(COALESCE(NEW.album_key, '')) != ''
          AND (
              (NEW.source IN ('preview', 'crate_preview')
               AND MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0)) >= 10000)
              OR (NEW.source NOT IN ('preview', 'crate_preview')
                  AND (
                      (NEW.track_duration_ms IS NOT NULL
                       AND NEW.track_duration_ms > 30000
                       AND (MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0)) >= 240000
                            OR MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0)) * 2 >= NEW.track_duration_ms))
                      OR (NEW.track_duration_ms IS NULL
                          AND MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0)) >= 30000)
                  ))
          )
        BEGIN
            INSERT INTO daily_album_stats (date, album_key, artist_name, album_title, play_count, total_duration_ms)
            VALUES (
                CASE WHEN LENGTH(COALESCE(NEW.played_at_iso, '')) >= 10
                     THEN SUBSTR(NEW.played_at_iso, 1, 10)
                     ELSE DATE(NEW.played_at, 'unixepoch')
                END,
                NEW.album_key,
                NEW.artist_name,
                NEW.album_title,
                1,
                MAX(COALESCE(NEW.listen_duration_ms, 0), COALESCE(NEW.duration_listened_ms, 0))
            )
            ON CONFLICT(date, album_key) DO UPDATE SET
                artist_name = excluded.artist_name,
                album_title = excluded.album_title,
                play_count = daily_album_stats.play_count + 1,
                total_duration_ms = daily_album_stats.total_duration_ms + excluded.total_duration_ms;
        END;",
    )?;

    // Backfill played_at_iso & listen_duration_ms on legacy play_events rows
    conn.execute(
        "UPDATE play_events
         SET played_at_iso = strftime('%Y-%m-%dT%H:%M:%SZ', played_at, 'unixepoch')
         WHERE COALESCE(played_at_iso, '') = '' AND played_at > 0",
        [],
    )?;
    conn.execute(
        "UPDATE play_events
         SET listen_duration_ms = duration_listened_ms
         WHERE listen_duration_ms = 0 AND duration_listened_ms > 0",
        [],
    )?;

    // One-time backfill of daily_artist_stats & daily_album_stats from any existing valid play_events
    let daily_artist_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM daily_artist_stats", [], |r| r.get(0))
        .unwrap_or(0);
    if daily_artist_count == 0 {
        conn.execute(
            "INSERT INTO daily_artist_stats (date, artist_key, artist_name, play_count, total_duration_ms)
             SELECT
                 CASE WHEN LENGTH(COALESCE(played_at_iso, '')) >= 10
                      THEN SUBSTR(played_at_iso, 1, 10)
                      ELSE DATE(played_at, 'unixepoch')
                 END AS d,
                 artist_key,
                 MAX(artist_name),
                 COUNT(*),
                 SUM(MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)))
             FROM play_events
             WHERE is_passive_loop = 0
               AND TRIM(COALESCE(artist_key, '')) != ''
               AND (
                   (source IN ('preview', 'crate_preview')
                    AND MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)) >= 10000)
                   OR (source NOT IN ('preview', 'crate_preview')
                       AND (
                           (track_duration_ms IS NOT NULL
                            AND track_duration_ms > 30000
                            AND (MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)) >= 240000
                                 OR MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)) * 2 >= track_duration_ms))
                           OR (track_duration_ms IS NULL
                               AND MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)) >= 30000)
                       ))
               )
             GROUP BY d, artist_key",
            [],
        )?;
    }

    let daily_album_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM daily_album_stats", [], |r| r.get(0))
        .unwrap_or(0);
    if daily_album_count == 0 {
        conn.execute(
            "INSERT INTO daily_album_stats (date, album_key, artist_name, album_title, play_count, total_duration_ms)
             SELECT
                 CASE WHEN LENGTH(COALESCE(played_at_iso, '')) >= 10
                      THEN SUBSTR(played_at_iso, 1, 10)
                      ELSE DATE(played_at, 'unixepoch')
                 END AS d,
                 album_key,
                 MAX(artist_name),
                 MAX(album_title),
                 COUNT(*),
                 SUM(MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)))
             FROM play_events
             WHERE is_passive_loop = 0
               AND TRIM(COALESCE(album_key, '')) != ''
               AND (
                   (source IN ('preview', 'crate_preview')
                    AND MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)) >= 10000)
                   OR (source NOT IN ('preview', 'crate_preview')
                       AND (
                           (track_duration_ms IS NOT NULL
                            AND track_duration_ms > 30000
                            AND (MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)) >= 240000
                                 OR MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)) * 2 >= track_duration_ms))
                           OR (track_duration_ms IS NULL
                               AND MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)) >= 30000)
                       ))
               )
             GROUP BY d, album_key",
            [],
        )?;
    }

    // Seed sensible default canonical genre aliases (INSERT OR IGNORE so user edits are never overwritten)
    const DEFAULT_GENRE_ALIASES: &[(&str, &str)] = &[
        ("Hip Hop", "Hip-Hop"),
        ("Hip-Hop", "Hip-Hop"),
        ("Hip-Hop/Rap", "Hip-Hop"),
        ("Hip Hop/Rap", "Hip-Hop"),
        ("Rap", "Hip-Hop"),
        ("Trap", "Hip-Hop"),
        ("Boom Bap", "Hip-Hop"),
        ("Cloud Rap", "Hip-Hop"),
        ("Alternative Hip-Hop", "Hip-Hop"),
        ("Alternative Hip Hop", "Hip-Hop"),
        ("Southern Hip-Hop", "Hip-Hop"),
        ("R&B", "R&B"),
        ("RnB", "R&B"),
        ("R&B/Soul", "R&B"),
        ("Contemporary R&B", "R&B"),
        ("Rhythm & Blues", "R&B"),
        ("Electronic", "Electronic"),
        ("Electronica", "Electronic"),
        ("EDM", "Electronic"),
        ("Electro", "Electronic"),
        ("Alt Rock", "Alternative Rock"),
        ("Alt-Rock", "Alternative Rock"),
        ("Alternative Rock", "Alternative Rock"),
        ("Indie", "Indie Rock"),
        ("Indie Rock", "Indie Rock"),
        ("Post Punk", "Post-Punk"),
        ("Post-Punk", "Post-Punk"),
        ("Lo-Fi", "Lo-Fi"),
        ("Lo Fi", "Lo-Fi"),
        ("Lofi", "Lo-Fi"),
        ("Synth-Pop", "Synth-Pop"),
        ("Synthpop", "Synth-Pop"),
        ("Synth Pop", "Synth-Pop"),
        ("K-Pop", "K-Pop"),
        ("Kpop", "K-Pop"),
        ("K Pop", "K-Pop"),
        ("J-Pop", "J-Pop"),
        ("Jpop", "J-Pop"),
        ("J Pop", "J-Pop"),
        ("Drum & Bass", "Drum & Bass"),
        ("Drum and Bass", "Drum & Bass"),
        ("DnB", "Drum & Bass"),
        ("Singer/Songwriter", "Singer-Songwriter"),
        ("Singer-Songwriter", "Singer-Songwriter"),
    ];
    for (raw, canonical) in DEFAULT_GENRE_ALIASES {
        conn.execute(
            "INSERT OR IGNORE INTO genre_aliases (raw_genre, canonical_genre) VALUES (?1, ?2)",
            rusqlite::params![raw, canonical],
        )?;
    }
    let fts_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM library_search_fts", [], |r| r.get(0))
        .unwrap_or(0);
    if fts_count == 0 {
        let local_count: i64 = conn
            .query_row(
                "SELECT (SELECT COUNT(*) FROM local_artists) + (SELECT COUNT(*) FROM local_albums) + (SELECT COUNT(*) FROM local_tracks)",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if local_count > 0 {
            let _ = local_search::rebuild_library_search_fts(conn);
        }
    }
    Ok(())
}

impl Database {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path).context("open SQLite database")?;
        conn.execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA mmap_size = 268435456;
             PRAGMA cache_size = -64000;
             PRAGMA synchronous = NORMAL;",
        )
        .context("set SQLite performance pragmas")?;
        conn.execute_batch(SCHEMA_SQL)
            .context("initialize SQLite schema")?;
        run_migrations(&conn).context("apply SQLite migrations")?;
        let writer = Arc::new(Mutex::new(conn));
        // Open a dedicated read-only WAL connection so interactive search/cache reads
        // never block behind background scans or cache writes.
        let reader = match Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            Ok(rc) => {
                let _ = rc.execute_batch(
                    "PRAGMA busy_timeout = 5000;
                     PRAGMA mmap_size = 268435456;
                     PRAGMA cache_size = -64000;
                     PRAGMA query_only = ON;",
                );
                Arc::new(Mutex::new(rc))
            }
            Err(_) => Arc::clone(&writer),
        };
        Ok(Self {
            conn: writer,
            read_conn: reader,
            db_path: Some(path.to_path_buf()),
        })
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA mmap_size = 268435456;
             PRAGMA cache_size = -64000;
             PRAGMA synchronous = NORMAL;",
        )?;
        conn.execute_batch(SCHEMA_SQL)?;
        run_migrations(&conn)?;
        let shared = Arc::new(Mutex::new(conn));
        Ok(Self {
            conn: Arc::clone(&shared),
            read_conn: shared,
            db_path: None,
        })
    }

    pub fn path(&self) -> Option<&Path> {
        self.db_path.as_deref()
    }

    pub fn with_conn<F, T>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&mut Connection) -> Result<T>,
    {
        let mut guard = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("database mutex poisoned"))?;
        f(&mut guard)
    }

    pub fn with_read_conn<F, T>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&mut Connection) -> Result<T>,
    {
        let mut guard = self
            .read_conn
            .lock()
            .map_err(|_| anyhow::anyhow!("read database mutex poisoned"))?;
        f(&mut guard)
    }

    pub async fn run<F, T>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&mut Connection) -> Result<T> + Send + 'static,
        T: Send + 'static,
    {
        let db = self.clone();
        tokio::task::spawn_blocking(move || db.with_conn(f))
            .await
            .context("blocking DB task panicked")?
    }

    /// Runs a read-only SQLite closure on the dedicated WAL reader connection so
    /// interactive queries never stall behind background write transactions.
    pub async fn run_read<F, T>(&self, f: F) -> Result<T>
    where
        F: FnOnce(&mut Connection) -> Result<T> + Send + 'static,
        T: Send + 'static,
    {
        let db = self.clone();
        tokio::task::spawn_blocking(move || db.with_read_conn(f))
            .await
            .context("blocking read DB task panicked")?
    }

    /// Politely truncates the SQLite WAL file during idle maintenance windows so
    /// `.db-wal` never grows unbounded. Returns `(busy, log_frames, checkpointed_frames)`.
    pub async fn checkpoint_wal_truncate(&self) -> Result<(i64, i64, i64)> {
        self.run(|conn| {
            let res = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
            })?;
            Ok(res)
        })
        .await
    }

    /// Writes a consistent SQLite snapshot of the database to `dest` via the SQLite online backup API.
    pub async fn backup_to(&self, dest: PathBuf) -> Result<()> {
        self.run(move |conn| {
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let mut dst = Connection::open(&dest).context("open backup destination sqlite")?;
            let backup = rusqlite::backup::Backup::new(conn, &mut dst)
                .context("initialize sqlite backup")?;
            backup
                .run_to_completion(250, Duration::from_millis(5), None)
                .context("run sqlite backup to completion")?;
            Ok(())
        })
        .await
    }

    /// Restores the live database cleanly from a validated SQLite file at `src` via the SQLite online backup API.
    pub async fn restore_from(&self, src: PathBuf) -> Result<()> {
        self.run(move |dst| {
            let src_conn = Connection::open_with_flags(
                &src,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .context("open staged backup sqlite")?;
            let backup = rusqlite::backup::Backup::new(&src_conn, dst)
                .context("initialize sqlite restore")?;
            backup
                .run_to_completion(250, Duration::from_millis(5), None)
                .context("run sqlite restore to completion")?;
            Ok(())
        })
        .await
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LibraryStats {
    pub total_artists: i64,
    pub total_albums: i64,
    pub total_tracks: i64,
    pub flac_count: i64,
    pub mp3_count: i64,
    pub wav_count: i64,
    pub other_count: i64,
    pub hires_count: i64,
    pub lossy_upgradeable_count: i64,
    pub local_only_artists: i64,
    pub tracked_discography_artists: i64,
    pub library_path: String,
    pub total_size_bytes: i64,
    pub last_scan_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalArtist {
    pub id: i64,
    pub folder_name: String,
    pub display_name: String,
    pub deezer_id: Option<String>,
    pub mbid: Option<String>,
    pub itunes_id: Option<String>,
    pub image_url: Option<String>,
    pub banner_path: Option<String>,
    pub track_discography: bool,
    pub is_local_only: bool,
    pub album_count: i64,
    pub track_count: i64,
    pub mp3_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalAlbum {
    pub id: i64,
    pub artist_id: i64,
    pub artist_name: String,
    pub folder_path: String,
    pub title: String,
    pub catalog_provider: Option<String>,
    pub catalog_id: Option<String>,
    pub release_type: String,
    pub release_year: Option<i64>,
    #[serde(default)]
    pub release_date: Option<String>,
    pub expected_tracks: Option<i64>,
    pub owned_tracks: i64,
    pub cover_path: Option<String>,
    pub cover_url: Option<String>,
    pub auto_fill: bool,
    #[serde(default)]
    pub effective_owned_tracks: Option<i64>,
    #[serde(default)]
    pub paired_album_ids: Vec<i64>,
    #[serde(default)]
    pub album_artist: Option<String>,
    #[serde(default)]
    pub group_key: Option<String>,
    #[serde(default)]
    pub grouped_album_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalAlbumSummary {
    pub id: i64,
    pub artist_id: i64,
    pub artist_name: String,
    pub folder_path: String,
    pub title: String,
    pub catalog_provider: Option<String>,
    pub catalog_id: Option<String>,
    pub release_type: String,
    pub release_year: Option<i64>,
    #[serde(default)]
    pub release_date: Option<String>,
    pub expected_tracks: Option<i64>,
    pub owned_tracks: i64,
    pub effective_owned_tracks: i64,
    pub paired_album_ids: Vec<i64>,
    pub cover_path: Option<String>,
    pub cover_url: Option<String>,
    pub auto_fill: bool,
    pub artist_is_local_only: bool,
    pub artist_track_discography: bool,
    pub latest_mtime: i64,
    pub flac_count: i64,
    pub wav_count: i64,
    pub mp3_count: i64,
    pub hires_count: i64,
    pub max_bit_depth: Option<i64>,
    pub max_sample_rate: Option<i64>,
    pub primary_codec: String,
    pub quality_summary: String,
    #[serde(default)]
    pub album_artist: Option<String>,
    #[serde(default)]
    pub group_key: Option<String>,
    #[serde(default)]
    pub grouped_album_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairedAlbumInfo {
    pub album_id: i64,
    pub title: String,
    pub owned_tracks: i64,
    pub is_auto: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalTrack {
    pub id: i64,
    pub album_id: i64,
    pub artist_id: i64,
    pub artist_name: String,
    pub album_title: String,
    pub file_path: String,
    pub filename: String,
    pub file_size: i64,
    pub codec: String,
    pub bit_depth: Option<i64>,
    pub sample_rate: Option<i64>,
    pub bitrate_kbps: Option<i64>,
    pub duration_ms: Option<i64>,
    pub title: String,
    pub track_number: Option<i64>,
    pub disc_number: Option<i64>,
    pub isrc: Option<String>,
    pub quality_tier: String,
    pub audit_json: Option<String>,
    #[serde(default)]
    pub master_ceiling: Option<String>,
    #[serde(default)]
    pub master_ceiling_source: Option<String>,
    #[serde(default)]
    pub integrity_status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadJob {
    pub id: String,
    pub target_artist: String,
    pub target_album: String,
    pub target_track: String,
    pub target_track_number: Option<i64>,
    pub target_disc_number: Option<i64>,
    pub target_duration_ms: Option<i64>,
    pub target_isrc: Option<String>,
    pub catalog_album_id: Option<String>,
    pub catalog_track_id: Option<String>,
    pub cover_url: Option<String>,
    pub replace_local_track_id: Option<i64>,
    pub quality_ceiling_json: Option<String>,
    pub status: String,
    pub progress: f64,
    pub speed_bps: i64,
    pub chosen_peer: Option<String>,
    pub chosen_remote_path: Option<String>,
    pub staging_path: Option<String>,
    pub forensics_json: Option<String>,
    pub candidates_json: Option<String>,
    pub attempts: i64,
    pub error_msg: Option<String>,
    #[serde(default)]
    pub imported_path: Option<String>,
    #[serde(default)]
    pub explicit_pick: bool,
    pub created_at: i64,
    pub updated_at: i64,
}
