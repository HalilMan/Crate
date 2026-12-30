PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS local_artists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    folder_name TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    deezer_id TEXT,
    mbid TEXT,
    itunes_id TEXT,
    image_url TEXT,
    banner_path TEXT,
    track_discography INTEGER NOT NULL DEFAULT 0,
    is_local_only INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_albums (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    artist_id INTEGER NOT NULL REFERENCES local_artists(id) ON DELETE CASCADE,
    folder_path TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    catalog_provider TEXT,
    catalog_id TEXT,
    release_type TEXT NOT NULL DEFAULT 'unknown',
    release_year INTEGER,
    release_date TEXT,
    expected_tracks INTEGER,
    owned_tracks INTEGER NOT NULL DEFAULT 0,
    cover_path TEXT,
    cover_url TEXT,
    auto_fill INTEGER NOT NULL DEFAULT 0,
    album_artist TEXT,
    group_key TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS local_tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    album_id INTEGER NOT NULL REFERENCES local_albums(id) ON DELETE CASCADE,
    artist_id INTEGER NOT NULL REFERENCES local_artists(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL UNIQUE,
    filename TEXT NOT NULL,
    mtime INTEGER NOT NULL,
    file_size INTEGER NOT NULL,
    codec TEXT NOT NULL,
    bit_depth INTEGER,
    sample_rate INTEGER,
    bitrate_kbps INTEGER,
    duration_ms INTEGER,
    title TEXT NOT NULL,
    track_number INTEGER,
    disc_number INTEGER,
    isrc TEXT,
    quality_tier TEXT NOT NULL DEFAULT 'unverified',
    audit_json TEXT,
    first_64kb_hash TEXT,
    integrity_status TEXT,
    lufs REAL,
    true_peak_db REAL,
    dr_score REAL,
    fake_24bit INTEGER NOT NULL DEFAULT 0,
    upsampled INTEGER NOT NULL DEFAULT 0,
    soft_high_end INTEGER NOT NULL DEFAULT 0,
    audit_fingerprint_verified_at INTEGER,
    master_ceiling TEXT,
    master_ceiling_source TEXT,
    genre TEXT,
    external_play_count INTEGER NOT NULL DEFAULT 0,
    bpm REAL,
    musical_key TEXT,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS catalog_cache (
    cache_key TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS download_jobs (
    id TEXT PRIMARY KEY,
    target_artist TEXT NOT NULL,
    target_album TEXT NOT NULL,
    target_track TEXT NOT NULL,
    target_track_number INTEGER,
    target_disc_number INTEGER,
    target_duration_ms INTEGER,
    target_isrc TEXT,
    catalog_album_id TEXT,
    catalog_track_id TEXT,
    cover_url TEXT,
    replace_local_track_id INTEGER,
    quality_ceiling_json TEXT,
    status TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    speed_bps INTEGER NOT NULL DEFAULT 0,
    chosen_peer TEXT,
    chosen_remote_path TEXT,
    staging_path TEXT,
    forensics_json TEXT,
    candidates_json TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    error_msg TEXT,
    imported_path TEXT,
    explicit_pick INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_reputation (
    username TEXT PRIMARY KEY,
    avg_speed_bps INTEGER NOT NULL DEFAULT 0,
    completed_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    stall_count INTEGER NOT NULL DEFAULT 0,
    fake_count INTEGER NOT NULL DEFAULT 0,
    fake_strikes INTEGER NOT NULL DEFAULT 0,
    reject_count INTEGER NOT NULL DEFAULT 0,
    shadow_banned INTEGER NOT NULL DEFAULT 0,
    cooldown_until INTEGER NOT NULL DEFAULT 0,
    last_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rejected_file_hashes (
    file_hash TEXT PRIMARY KEY,
    username TEXT,
    remote_path TEXT,
    reason TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rejected_file_hashes_peer_path ON rejected_file_hashes(username, remote_path);

CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
    title,
    artist,
    album,
    track_id UNINDEXED
);

CREATE VIRTUAL TABLE IF NOT EXISTS library_search_fts USING fts5(
    entity_type UNINDEXED,
    entity_id UNINDEXED,
    name,
    secondary_text,
    tokenize='trigram'
);

CREATE INDEX IF NOT EXISTS idx_local_tracks_album ON local_tracks(album_id);
CREATE INDEX IF NOT EXISTS idx_local_tracks_artist ON local_tracks(artist_id);
CREATE INDEX IF NOT EXISTS idx_local_tracks_codec ON local_tracks(codec);
CREATE INDEX IF NOT EXISTS idx_local_tracks_mtime_id ON local_tracks(mtime, id);
CREATE INDEX IF NOT EXISTS idx_local_tracks_title_id ON local_tracks(LOWER(title), id);
CREATE INDEX IF NOT EXISTS idx_local_tracks_duration_id ON local_tracks(duration_ms, id);
CREATE INDEX IF NOT EXISTS idx_download_jobs_status ON download_jobs(status);

CREATE TABLE IF NOT EXISTS album_pairs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    album_a_id INTEGER NOT NULL REFERENCES local_albums(id) ON DELETE CASCADE,
    album_b_id INTEGER NOT NULL REFERENCES local_albums(id) ON DELETE CASCADE,
    is_auto INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(album_a_id, album_b_id)
);
CREATE INDEX IF NOT EXISTS idx_album_pairs_a ON album_pairs(album_a_id);
CREATE INDEX IF NOT EXISTS idx_album_pairs_b ON album_pairs(album_b_id);

CREATE TABLE IF NOT EXISTS import_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT,
    imported_path TEXT NOT NULL,
    source_peer TEXT,
    source_remote_path TEXT,
    target_artist TEXT NOT NULL,
    target_album TEXT NOT NULL DEFAULT '',
    target_track TEXT NOT NULL,
    imported_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_import_history_job ON import_history(job_id);

CREATE TABLE IF NOT EXISTS play_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_title TEXT NOT NULL,
    artist_name TEXT NOT NULL,
    artist_key TEXT NOT NULL,
    album_title TEXT NOT NULL DEFAULT '',
    album_key TEXT NOT NULL DEFAULT '',
    local_track_id INTEGER,
    local_album_id INTEGER,
    local_artist_id INTEGER,
    catalog_provider TEXT,
    catalog_album_id TEXT,
    catalog_artist_id TEXT,
    duration_listened_ms INTEGER NOT NULL DEFAULT 0,
    listen_duration_ms INTEGER NOT NULL DEFAULT 0,
    track_duration_ms INTEGER,
    skip_ratio REAL,
    source TEXT NOT NULL DEFAULT 'crate_desktop',
    discovery_origin TEXT NOT NULL DEFAULT 'library',
    session_id TEXT,
    is_passive_loop INTEGER NOT NULL DEFAULT 0,
    played_at INTEGER NOT NULL,
    played_at_iso TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_play_events_played_at ON play_events(played_at DESC);
CREATE INDEX IF NOT EXISTS idx_play_events_artist_key ON play_events(artist_key, played_at DESC);
CREATE INDEX IF NOT EXISTS idx_play_events_album_key ON play_events(album_key, played_at DESC);
-- Indexes on columns added via ALTER TABLE (session_id, played_at_iso) are created
-- in run_migrations() after column migrations complete so legacy DBs upgrade cleanly.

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

CREATE TABLE IF NOT EXISTS noctis_favorite_artists (
    artist_key TEXT PRIMARY KEY,
    artist_name TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS artist_affinity (
    artist_key TEXT PRIMARY KEY,
    artist_name TEXT NOT NULL,
    local_artist_id INTEGER,
    catalog_provider TEXT,
    catalog_artist_id TEXT,
    play_count INTEGER NOT NULL DEFAULT 0,
    total_ms INTEGER NOT NULL DEFAULT 0,
    last_played_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artist_affinity_score ON artist_affinity(play_count DESC, last_played_at DESC);

CREATE TABLE IF NOT EXISTS album_affinity (
    album_key TEXT PRIMARY KEY,
    album_title TEXT NOT NULL,
    artist_name TEXT NOT NULL,
    artist_key TEXT NOT NULL,
    local_album_id INTEGER,
    catalog_provider TEXT,
    catalog_album_id TEXT,
    play_count INTEGER NOT NULL DEFAULT 0,
    total_ms INTEGER NOT NULL DEFAULT 0,
    last_played_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_album_affinity_score ON album_affinity(play_count DESC, last_played_at DESC);

CREATE TABLE IF NOT EXISTS artist_provider_map (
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
