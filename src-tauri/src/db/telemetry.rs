use crate::missing::diff::normalize_title;
use anyhow::Result;
use chrono::DateTime;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const MIN_SCROBBLE_TRACK_DURATION_MS: i64 = 30_000;
pub const SCROBBLE_CAP_LISTEN_MS: i64 = 240_000;
pub const PASSIVE_LOOP_CONSECUTIVE_LIMIT: usize = 10;

#[derive(Debug, Clone, Default, Deserialize)]
pub struct PlayEventInput {
    pub track_title: String,
    pub artist_name: String,
    #[serde(default)]
    pub album_title: Option<String>,
    #[serde(default)]
    pub local_track_id: Option<i64>,
    #[serde(default)]
    pub local_album_id: Option<i64>,
    #[serde(default)]
    pub local_artist_id: Option<i64>,
    #[serde(default)]
    pub catalog_provider: Option<String>,
    #[serde(default)]
    pub catalog_album_id: Option<String>,
    #[serde(default)]
    pub catalog_artist_id: Option<String>,
    #[serde(default)]
    pub duration_listened_ms: i64,
    #[serde(default)]
    pub listen_duration_ms: Option<i64>,
    #[serde(default)]
    pub track_duration_ms: Option<i64>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub discovery_origin: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub incognito: Option<bool>,
    #[serde(default)]
    pub played_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlayEventAck {
    pub ok: bool,
    pub id: Option<i64>,
    #[serde(default)]
    pub recorded: bool,
    #[serde(default)]
    pub is_passive_loop: bool,
}

#[derive(Debug, Clone)]
pub struct PlayEventRecordOutcome {
    pub id: Option<i64>,
    pub is_new_play: bool,
    pub is_passive_loop: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtistAffinityScore {
    pub artist_key: String,
    pub artist_name: String,
    pub local_artist_id: Option<i64>,
    pub deezer_id: Option<String>,
    pub recent_plays: i64,
    pub all_time_plays: i64,
    pub total_ms: i64,
    pub last_played_at: i64,
    pub owned_tracks: i64,
    pub owned_albums: i64,
    pub is_followed: bool,
    pub recent_score: f64,
    pub heavy_rotation_score: f64,
    pub collection_score: f64,
    pub total_score: f64,
}

pub fn normalize_affinity_key(raw: &str) -> String {
    normalize_title(raw)
}

pub fn normalize_play_source(raw: Option<&str>) -> &'static str {
    match raw.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "crate_mobile" | "mobile" => "crate_mobile",
        "crate_preview" | "preview" => "crate_preview",
        "noctis" => "noctis",
        _ => "crate_desktop",
    }
}

pub fn normalize_discovery_origin(raw: Option<&str>) -> &'static str {
    match raw.unwrap_or("").trim().to_ascii_lowercase().as_str() {
        "search" => "search",
        "recommended" => "recommended",
        "new_drops" | "radar" => "new_drops",
        "fans_also_like" => "fans_also_like",
        "noctis_import" | "noctis" => "noctis_import",
        _ => "library",
    }
}

pub fn is_preview_source(source: &str) -> bool {
    matches!(
        source.trim().to_ascii_lowercase().as_str(),
        "preview" | "crate_preview"
    )
}

pub fn format_played_at_iso(played_at: i64) -> String {
    DateTime::from_timestamp(played_at, 0)
        .map(|dt| dt.format("%Y-%m-%dT%H:%M:%SZ").to_string())
        .unwrap_or_default()
}

pub fn compute_skip_ratio(duration_ms: i64, track_duration_ms: Option<i64>) -> Option<f64> {
    match track_duration_ms {
        Some(total) if total > 0 => {
            let played = (duration_ms.max(0) as f64 / total as f64).clamp(0.0, 1.0);
            Some((1.0 - played).clamp(0.0, 1.0))
        }
        _ => None,
    }
}

/// Returns true when a playback session fails standard anti-gaming scrobble rules:
/// - Previews (`preview` / `crate_preview`): `< 10s`
/// - Full tracks:
///   - Track length must be `> 30s` (`> 30_000 ms`) when `track_duration_ms` is known
///   - Playback must reach `>= 50%` of duration OR `>= 240s` (4 min), whichever comes first
///   - When `track_duration_ms` is unknown, fallback requires `>= 30s` listened
pub fn is_early_skip(duration_ms: i64, track_duration_ms: Option<i64>, source: &str) -> bool {
    let dur = duration_ms.max(0);
    if is_preview_source(source) {
        return dur < 10_000;
    }
    match track_duration_ms {
        Some(total) => {
            if total <= MIN_SCROBBLE_TRACK_DURATION_MS {
                return true;
            }
            !(dur >= SCROBBLE_CAP_LISTEN_MS || dur.saturating_mul(2) >= total)
        }
        None => dur < MIN_SCROBBLE_TRACK_DURATION_MS,
    }
}

/// Compute the effective affinity weight for a play event:
/// - Early skips => `0.0`
/// - Previews weighted at `0.35x`, full tracks at `1.0x`
/// - Scaled by completion ratio clamped to `[0.25, 1.0]`
pub fn play_event_weight(duration_ms: i64, track_duration_ms: Option<i64>, source: &str) -> f64 {
    if is_early_skip(duration_ms, track_duration_ms, source) {
        return 0.0;
    }
    let source_weight = if is_preview_source(source) { 0.35 } else { 1.0 };
    let dur = duration_ms.max(0) as f64;
    let completion = match track_duration_ms {
        Some(total) if total > 0 => (dur / (total as f64)).clamp(0.25, 1.0),
        _ => (dur / 180_000.0).clamp(0.25, 1.0),
    };
    source_weight * completion
}

fn is_consecutive_passive_loop(
    conn: &Connection,
    artist_key: &str,
    track_title: &str,
) -> Result<bool> {
    let target_title = track_title.trim().to_ascii_lowercase();
    let mut stmt = conn.prepare(
        "SELECT artist_key, LOWER(TRIM(track_title))
         FROM play_events
         ORDER BY played_at DESC, id DESC
         LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![PASSIVE_LOOP_CONSECUTIVE_LIMIT as i64], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
    })?;
    let mut consecutive = 0usize;
    for row in rows.flatten() {
        if row.0 == artist_key && row.1 == target_title {
            consecutive += 1;
        } else {
            break;
        }
    }
    Ok(consecutive >= PASSIVE_LOOP_CONSECUTIVE_LIMIT)
}

#[cfg(test)]
pub fn record_play_event(
    conn: &Connection,
    input: &PlayEventInput,
    now_ts: i64,
) -> Result<Option<i64>> {
    let (id, _) = record_play_event_with_status(conn, input, now_ts)?;
    Ok(id)
}

/// Records a play event and returns `(event_id, is_new_play)`.
/// Early skips and incognito plays return `(None, false)` without mutating tables.
pub fn record_play_event_with_status(
    conn: &Connection,
    input: &PlayEventInput,
    now_ts: i64,
) -> Result<(Option<i64>, bool)> {
    let outcome = record_play_event_detailed(conn, input, now_ts)?;
    Ok((outcome.id, outcome.is_new_play))
}

struct SavepointGuard<'a> {
    conn: &'a Connection,
    committed: bool,
}

impl<'a> SavepointGuard<'a> {
    fn begin(conn: &'a Connection) -> Result<Self> {
        conn.execute_batch("SAVEPOINT crate_record_play_event")?;
        Ok(Self {
            conn,
            committed: false,
        })
    }

    fn commit(mut self) -> Result<()> {
        self.conn
            .execute_batch("RELEASE SAVEPOINT crate_record_play_event")?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for SavepointGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            let _ = self.conn.execute_batch(
                "ROLLBACK TO SAVEPOINT crate_record_play_event; RELEASE SAVEPOINT crate_record_play_event;",
            );
        }
    }
}

/// Records a play event with full anti-gaming scrobble validation, passive-loop detection,
/// incognito suppression, and contextual metadata inside a single SQLite transaction.
pub fn record_play_event_detailed(
    conn: &Connection,
    input: &PlayEventInput,
    now_ts: i64,
) -> Result<PlayEventRecordOutcome> {
    if input.incognito.unwrap_or(false) {
        return Ok(PlayEventRecordOutcome {
            id: None,
            is_new_play: false,
            is_passive_loop: false,
        });
    }

    let track_title = input.track_title.trim();
    let artist_name = input.artist_name.trim();
    if track_title.is_empty() || artist_name.is_empty() {
        return Ok(PlayEventRecordOutcome {
            id: None,
            is_new_play: false,
            is_passive_loop: false,
        });
    }

    let artist_key = normalize_affinity_key(artist_name);
    if artist_key.is_empty() {
        return Ok(PlayEventRecordOutcome {
            id: None,
            is_new_play: false,
            is_passive_loop: false,
        });
    }

    let album_title = input.album_title.as_deref().unwrap_or("").trim();
    let album_key = if album_title.is_empty() {
        String::new()
    } else {
        format!("{}::{}", artist_key, normalize_affinity_key(album_title))
    };

    let duration_ms = input
        .listen_duration_ms
        .unwrap_or(input.duration_listened_ms)
        .max(input.duration_listened_ms)
        .max(0);
    let source = normalize_play_source(input.source.as_deref());
    let discovery_origin = normalize_discovery_origin(input.discovery_origin.as_deref());
    let session_id = input
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if is_early_skip(duration_ms, input.track_duration_ms, source) {
        return Ok(PlayEventRecordOutcome {
            id: None,
            is_new_play: false,
            is_passive_loop: false,
        });
    }

    let played_at = input.played_at.unwrap_or(now_ts);
    let played_at_iso = format_played_at_iso(played_at);
    let skip_ratio = compute_skip_ratio(duration_ms, input.track_duration_ms);

    let sp = SavepointGuard::begin(conn)?;

    // Dedupe rapid duplicate reports and milestone->final duration updates for the same track
    let dedupe_window_sec: i64 = if is_preview_source(source) { 25 } else { 60 };
    let existing_dup: Option<(i64, i64, i64, String)> = conn
        .query_row(
            "SELECT id, MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)),
                    is_passive_loop,
                    CASE WHEN LENGTH(COALESCE(played_at_iso, '')) >= 10
                         THEN SUBSTR(played_at_iso, 1, 10)
                         ELSE DATE(played_at, 'unixepoch')
                    END
             FROM play_events
             WHERE artist_key = ?1
               AND LOWER(TRIM(track_title)) = LOWER(?2)
               AND ABS(played_at - ?3) <= ?4
             ORDER BY played_at DESC, id DESC
             LIMIT 1",
            params![artist_key, track_title, played_at, dedupe_window_sec],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .ok();
    if let Some((existing_id, prev_dur, existing_loop, existing_date)) = existing_dup {
        if duration_ms > prev_dur {
            let delta = duration_ms - prev_dur;
            conn.execute(
                "UPDATE play_events
                 SET duration_listened_ms = ?1,
                     listen_duration_ms = ?1,
                     track_duration_ms = COALESCE(track_duration_ms, ?2),
                     skip_ratio = COALESCE(?3, skip_ratio)
                 WHERE id = ?4",
                params![duration_ms, input.track_duration_ms, skip_ratio, existing_id],
            )?;
            if existing_loop == 0 {
                conn.execute(
                    "UPDATE artist_affinity SET total_ms = total_ms + ?1, updated_at = ?2 WHERE artist_key = ?3",
                    params![delta, now_ts, artist_key],
                )?;
                conn.execute(
                    "UPDATE daily_artist_stats SET total_duration_ms = total_duration_ms + ?1
                     WHERE date = ?2 AND artist_key = ?3",
                    params![delta, existing_date, artist_key],
                )?;
                if !album_key.is_empty() {
                    conn.execute(
                        "UPDATE album_affinity SET total_ms = total_ms + ?1, updated_at = ?2 WHERE album_key = ?3",
                        params![delta, now_ts, album_key],
                    )?;
                    conn.execute(
                        "UPDATE daily_album_stats SET total_duration_ms = total_duration_ms + ?1
                         WHERE date = ?2 AND album_key = ?3",
                        params![delta, existing_date, album_key],
                    )?;
                }
            }
        }
        sp.commit()?;
        return Ok(PlayEventRecordOutcome {
            id: Some(existing_id),
            is_new_play: false,
            is_passive_loop: existing_loop != 0,
        });
    }

    let is_passive_loop = is_consecutive_passive_loop(conn, &artist_key, track_title)?;
    let passive_loop_flag: i64 = if is_passive_loop { 1 } else { 0 };

    conn.execute(
        "INSERT INTO play_events (
            track_title, artist_name, artist_key, album_title, album_key,
            local_track_id, local_album_id, local_artist_id,
            catalog_provider, catalog_album_id, catalog_artist_id,
            duration_listened_ms, listen_duration_ms, track_duration_ms, skip_ratio,
            source, discovery_origin, session_id, is_passive_loop,
            played_at, played_at_iso
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
        params![
            track_title,
            artist_name,
            artist_key,
            album_title,
            album_key,
            input.local_track_id,
            input.local_album_id,
            input.local_artist_id,
            input.catalog_provider,
            input.catalog_album_id,
            input.catalog_artist_id,
            duration_ms,
            input.track_duration_ms,
            skip_ratio,
            source,
            discovery_origin,
            session_id,
            passive_loop_flag,
            played_at,
            played_at_iso,
        ],
    )?;
    let event_id = conn.last_insert_rowid();

    if !is_passive_loop {
        conn.execute(
            "INSERT INTO artist_affinity (
                artist_key, artist_name, local_artist_id, catalog_provider, catalog_artist_id,
                play_count, total_ms, last_played_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?8)
             ON CONFLICT(artist_key) DO UPDATE SET
                artist_name = excluded.artist_name,
                local_artist_id = COALESCE(artist_affinity.local_artist_id, excluded.local_artist_id),
                catalog_provider = COALESCE(artist_affinity.catalog_provider, excluded.catalog_provider),
                catalog_artist_id = COALESCE(artist_affinity.catalog_artist_id, excluded.catalog_artist_id),
                play_count = artist_affinity.play_count + 1,
                total_ms = artist_affinity.total_ms + excluded.total_ms,
                last_played_at = MAX(artist_affinity.last_played_at, excluded.last_played_at),
                updated_at = excluded.updated_at",
            params![
                artist_key,
                artist_name,
                input.local_artist_id,
                input.catalog_provider,
                input.catalog_artist_id,
                duration_ms,
                played_at,
                now_ts,
            ],
        )?;

        if !album_key.is_empty() {
            conn.execute(
                "INSERT INTO album_affinity (
                    album_key, album_title, artist_name, artist_key,
                    local_album_id, catalog_provider, catalog_album_id,
                    play_count, total_ms, last_played_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9, ?10)
                 ON CONFLICT(album_key) DO UPDATE SET
                    album_title = excluded.album_title,
                    artist_name = excluded.artist_name,
                    local_album_id = COALESCE(album_affinity.local_album_id, excluded.local_album_id),
                    catalog_provider = COALESCE(album_affinity.catalog_provider, excluded.catalog_provider),
                    catalog_album_id = COALESCE(album_affinity.catalog_album_id, excluded.catalog_album_id),
                    play_count = album_affinity.play_count + 1,
                    total_ms = album_affinity.total_ms + excluded.total_ms,
                    last_played_at = MAX(album_affinity.last_played_at, excluded.last_played_at),
                    updated_at = excluded.updated_at",
                params![
                    album_key,
                    album_title,
                    artist_name,
                    artist_key,
                    input.local_album_id,
                    input.catalog_provider,
                    input.catalog_album_id,
                    duration_ms,
                    played_at,
                    now_ts,
                ],
            )?;
        }
    }

    sp.commit()?;
    Ok(PlayEventRecordOutcome {
        id: Some(event_id),
        is_new_play: !is_passive_loop,
        is_passive_loop,
    })
}

/// Dynamically score artists by combining:
/// 1. Recent listening (smooth exponential decay `exp(-age_days / 21.0)` with skip filtering,
///    completion-ratio scaling, and `0.35x` preview weighting)
/// 2. All-time heavy rotation (total plays & listening duration)
/// 3. Collection depth (owned tracks, owned albums, followed artist status)
/// Excludes `is_local_only` artists across all sources.
pub fn compute_artist_affinity_scores(
    conn: &Connection,
    now_ts: i64,
    limit: usize,
) -> Result<Vec<ArtistAffinityScore>> {
    let mut map: HashMap<String, ArtistAffinityScore> = HashMap::new();

    // 0. Collect local-only artist IDs & normalized keys so they never leak into seeds
    let mut local_only_ids: HashSet<i64> = HashSet::new();
    let mut local_only_keys: HashSet<String> = HashSet::new();
    {
        let mut st = conn.prepare(
            "SELECT id, display_name, folder_name FROM local_artists WHERE is_local_only = 1",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for (id, disp, fold) in rows.flatten() {
            local_only_ids.insert(id);
            let k1 = normalize_affinity_key(&disp);
            if !k1.is_empty() {
                local_only_keys.insert(k1);
            }
            let k2 = normalize_affinity_key(&fold);
            if !k2.is_empty() {
                local_only_keys.insert(k2);
            }
        }
    }

    // 1. Seed from local_artists (collection depth)
    {
        let mut st = conn.prepare(
            "SELECT ar.id, ar.display_name, ar.deezer_id, ar.track_discography,
                    COALESCE(tc.track_cnt, 0) AS track_cnt,
                    COALESCE(ac.album_cnt, 0) AS album_cnt
             FROM local_artists ar
             LEFT JOIN (
                 SELECT artist_id, COUNT(*) AS track_cnt FROM local_tracks GROUP BY artist_id
             ) tc ON tc.artist_id = ar.id
             LEFT JOIN (
                 SELECT artist_id, COUNT(*) AS album_cnt FROM local_albums GROUP BY artist_id
             ) ac ON ac.artist_id = ar.id
             WHERE ar.is_local_only = 0",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, i64>(3)? != 0,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })?;
        for row in rows.flatten() {
            let (id, name, deezer_id, is_followed, owned_tracks, owned_albums) = row;
            let key = normalize_affinity_key(&name);
            if key.is_empty() {
                continue;
            }
            let entry = map.entry(key.clone()).or_insert_with(|| ArtistAffinityScore {
                artist_key: key,
                artist_name: name,
                local_artist_id: Some(id),
                deezer_id: deezer_id.clone(),
                recent_plays: 0,
                all_time_plays: 0,
                total_ms: 0,
                last_played_at: 0,
                owned_tracks: 0,
                owned_albums: 0,
                is_followed: false,
                recent_score: 0.0,
                heavy_rotation_score: 0.0,
                collection_score: 0.0,
                total_score: 0.0,
            });
            entry.owned_tracks += owned_tracks;
            entry.owned_albums += owned_albums;
            entry.is_followed = entry.is_followed || is_followed;
            if entry.deezer_id.is_none() {
                entry.deezer_id = deezer_id;
            }
        }
    }

    // 2. Merge all-time artist_affinity
    {
        let mut st = conn.prepare(
            "SELECT artist_key, artist_name, local_artist_id, catalog_provider, catalog_artist_id,
                    play_count, total_ms, last_played_at
             FROM artist_affinity",
        )?;
        let rows = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
            ))
        })?;
        for row in rows.flatten() {
            let (
                raw_key,
                name,
                local_artist_id,
                catalog_provider,
                catalog_artist_id,
                play_count,
                total_ms,
                last_played_at,
            ) = row;
            let key = {
                let k = normalize_affinity_key(&name);
                if k.is_empty() {
                    normalize_affinity_key(&raw_key)
                } else {
                    k
                }
            };
            if key.is_empty() || local_only_keys.contains(&key) {
                continue;
            }
            if let Some(lid) = local_artist_id {
                if local_only_ids.contains(&lid) {
                    continue;
                }
            }
            let deezer_from_aff = if catalog_provider.as_deref() == Some("deezer") {
                catalog_artist_id.filter(|s| !s.is_empty())
            } else {
                None
            };
            let entry = map.entry(key.clone()).or_insert_with(|| ArtistAffinityScore {
                artist_key: key,
                artist_name: name,
                local_artist_id,
                deezer_id: deezer_from_aff.clone(),
                recent_plays: 0,
                all_time_plays: 0,
                total_ms: 0,
                last_played_at: 0,
                owned_tracks: 0,
                owned_albums: 0,
                is_followed: false,
                recent_score: 0.0,
                heavy_rotation_score: 0.0,
                collection_score: 0.0,
                total_score: 0.0,
            });
            entry.all_time_plays += play_count;
            entry.total_ms += total_ms;
            entry.last_played_at = entry.last_played_at.max(last_played_at);
            if entry.local_artist_id.is_none() {
                entry.local_artist_id = local_artist_id;
            }
            if entry.deezer_id.is_none() {
                entry.deezer_id = deezer_from_aff;
            }
        }
    }

    // 3. Aggregate play_events with skip filtering, completion-ratio scaling,
    //    0.35x preview weighting, and smooth exponential decay exp(-age_days / 21.0)
    let cutoff_180d = now_ts - 180 * 86_400;
    let cutoff_14d = now_ts - 14 * 86_400;
    {
        let mut st = conn.prepare(
            "SELECT artist_key, artist_name, local_artist_id,
                    MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)),
                    track_duration_ms, source, played_at
             FROM play_events
             WHERE played_at >= ?1 AND is_passive_loop = 0",
        )?;
        let rows = st.query_map(params![cutoff_180d], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, Option<i64>>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, i64>(6)?,
            ))
        })?;

        let mut agg: HashMap<String, (i64, f64, f64)> = HashMap::new();
        for row in rows.flatten() {
            let (raw_key, artist_name, local_artist_id, dur_ms, track_dur_ms, source, played_at) =
                row;
            let key = {
                let k = normalize_affinity_key(&artist_name);
                if k.is_empty() {
                    normalize_affinity_key(&raw_key)
                } else {
                    k
                }
            };
            if key.is_empty() || local_only_keys.contains(&key) {
                continue;
            }
            if let Some(lid) = local_artist_id {
                if local_only_ids.contains(&lid) {
                    continue;
                }
            }
            let w = play_event_weight(dur_ms, track_dur_ms, &source);
            if w <= 0.0 {
                continue;
            }
            let age_days = ((now_ts - played_at).max(0) as f64) / 86_400.0;
            let decay = (-age_days / 21.0).exp();
            let entry = agg.entry(key).or_insert((0, 0.0, 0.0));
            if played_at >= cutoff_14d {
                entry.0 += 1;
            }
            entry.1 += w * decay;
            entry.2 += (dur_ms.max(0) as f64) * w * decay;
        }

        for (key, (recent_plays, weighted_plays, weighted_ms)) in agg {
            if let Some(entry) = map.get_mut(&key) {
                entry.recent_plays = recent_plays;
                let dur_bonus = (weighted_ms / 180_000.0).min(15.0);
                entry.recent_score = (1.0 + weighted_plays).ln() * 24.0 + dur_bonus;
            }
        }
    }

    // 4. Compute composite scores
    let mut list: Vec<ArtistAffinityScore> = map
        .into_values()
        .map(|mut item| {
            let heavy_plays = (1.0 + item.all_time_plays.max(0) as f64).log2() * 18.0;
            let heavy_dur = (item.total_ms.max(0) as f64 / 600_000.0).min(20.0);
            item.heavy_rotation_score = heavy_plays + heavy_dur;

            let track_depth = (1.0 + item.owned_tracks.max(0) as f64).log2() * 10.0;
            let album_depth = (item.owned_albums.max(0) as f64 * 3.5).min(28.0);
            let follow_bonus = if item.is_followed { 18.0 } else { 0.0 };
            item.collection_score = track_depth + album_depth + follow_bonus;

            item.total_score = item.recent_score * 1.35
                + item.heavy_rotation_score * 1.15
                + item.collection_score * 0.85;
            item
        })
        .collect();

    list.sort_by(|a, b| {
        b.total_score
            .partial_cmp(&a.total_score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.last_played_at.cmp(&a.last_played_at))
            .then_with(|| a.artist_name.to_lowercase().cmp(&b.artist_name.to_lowercase()))
    });

    if limit > 0 && list.len() > limit {
        list.truncate(limit);
    }
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    #[test]
    fn play_events_and_affinity_scoring_combine_recency_heavy_rotation_and_collection() {
        let db = Database::open_in_memory().expect("open in-memory db");
        let now = 1_750_000_000i64;

        db.with_conn(|conn| {
            // Artist A: huge collection depth (followed + 40 tracks), zero plays
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, deezer_id, track_discography, is_local_only, updated_at)
                 VALUES (1, 'Artist A', 'Artist A', '101', 1, 0, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, updated_at)
                 VALUES (1, 1, '/lib/a/1', 'Vault Classic', ?1)",
                params![now],
            )?;
            for i in 0..20 {
                conn.execute(
                    "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, updated_at)
                     VALUES (1, 1, ?1, ?2, ?3, 1000, 'flac', ?4, ?3)",
                    params![format!("/lib/a/{i}.flac"), format!("{i}.flac"), now, format!("Track {i}")],
                )?;
            }

            // Artist B: small collection (2 tracks), but heavy recent listening (6 plays in last 24h)
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, deezer_id, track_discography, is_local_only, updated_at)
                 VALUES (2, 'Artist B', 'Artist B', '202', 0, 0, ?1)",
                params![now],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, updated_at)
                 VALUES (2, 2, '/lib/b/1', 'Obsession EP', ?1)",
                params![now],
            )?;

            for i in 0..6 {
                let id = record_play_event(
                    conn,
                    &PlayEventInput {
                        track_title: format!("Repeat {i}"),
                        artist_name: "Artist B".to_string(),
                        album_title: Some("Obsession EP".to_string()),
                        local_track_id: None,
                        local_album_id: Some(2),
                        local_artist_id: Some(2),
                        catalog_provider: Some("deezer".to_string()),
                        catalog_album_id: None,
                        catalog_artist_id: Some("202".to_string()),
                        duration_listened_ms: 180_000,
                        track_duration_ms: Some(190_000),
                        source: Some("local".to_string()),
                        played_at: Some(now - i * 3600),
                        ..Default::default()
                    },
                    now,
                )?;
                assert!(id.is_some());
            }

            // Artist C: catalog-only previewed artist (not in local_artists at all)
            record_play_event(
                conn,
                &PlayEventInput {
                    track_title: "Discovery Single".to_string(),
                    artist_name: "Artist C".to_string(),
                    album_title: Some("New Wave".to_string()),
                    local_track_id: None,
                    local_album_id: None,
                    local_artist_id: None,
                    catalog_provider: Some("deezer".to_string()),
                    catalog_album_id: Some("999".to_string()),
                    catalog_artist_id: Some("303".to_string()),
                    duration_listened_ms: 28_000,
                    track_duration_ms: Some(30_000),
                    source: Some("preview".to_string()),
                    played_at: Some(now - 600),
                    ..Default::default()
                },
                now,
            )?;

            let scores = compute_artist_affinity_scores(conn, now, 10)?;
            assert_eq!(scores.len(), 3);
            // Artist B (heavy recent rotation) should outrank Artist A (unplayed vault)
            assert_eq!(scores[0].artist_name, "Artist B");
            assert_eq!(scores[0].recent_plays, 6);
            assert_eq!(scores[0].all_time_plays, 6);
            assert!(scores[0].recent_score > 0.0);
            assert!(scores[0].heavy_rotation_score > 0.0);

            // Artist A should retain strong collection depth score
            let a = scores.iter().find(|s| s.artist_name == "Artist A").unwrap();
            assert!(a.collection_score > 40.0);
            assert_eq!(a.all_time_plays, 0);

            // Artist C should appear with its Deezer ID even without local files
            let c = scores.iter().find(|s| s.artist_name == "Artist C").unwrap();
            assert_eq!(c.deezer_id.as_deref(), Some("303"));
            assert_eq!(c.recent_plays, 1);

            // Verify album_affinity aggregation
            let album_plays: i64 = conn.query_row(
                "SELECT play_count FROM album_affinity WHERE album_key = 'artist b::obsession ep'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(album_plays, 6);

            Ok(())
        })
        .expect("affinity scoring test");
    }

    #[test]
    fn play_events_dedupe_rapid_handoff_duplicates() {
        let db = Database::open_in_memory().expect("open in-memory db");
        let now = 1_750_000_000i64;

        db.with_conn(|conn| {
            let first = record_play_event(
                conn,
                &PlayEventInput {
                    track_title: "Midnight City".to_string(),
                    artist_name: "M83".to_string(),
                    album_title: Some("Hurry Up, We're Dreaming".to_string()),
                    local_track_id: Some(42),
                    local_album_id: Some(7),
                    local_artist_id: Some(3),
                    catalog_provider: None,
                    catalog_album_id: None,
                    catalog_artist_id: None,
                    duration_listened_ms: 130_000,
                    track_duration_ms: Some(243_000),
                    source: Some("local".to_string()),
                    played_at: Some(now),
                    ..Default::default()
                },
                now,
            )?;
            let second = record_play_event(
                conn,
                &PlayEventInput {
                    track_title: "Midnight City".to_string(),
                    artist_name: "M83".to_string(),
                    album_title: Some("Hurry Up, We're Dreaming".to_string()),
                    local_track_id: Some(42),
                    local_album_id: Some(7),
                    local_artist_id: Some(3),
                    catalog_provider: None,
                    catalog_album_id: None,
                    catalog_artist_id: None,
                    duration_listened_ms: 180_000,
                    track_duration_ms: Some(243_000),
                    source: Some("local".to_string()),
                    played_at: Some(now + 25),
                    ..Default::default()
                },
                now + 25,
            )?;

            assert_eq!(first, second);

            let (cnt, dur): (i64, i64) = conn.query_row(
                "SELECT COUNT(*), MAX(duration_listened_ms) FROM play_events WHERE artist_key = 'm83'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(cnt, 1);
            assert_eq!(dur, 180_000);

            let (aff_plays, aff_ms): (i64, i64) = conn.query_row(
                "SELECT play_count, total_ms FROM artist_affinity WHERE artist_key = 'm83'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(aff_plays, 1);
            assert_eq!(aff_ms, 180_000);
            Ok(())
        })
        .expect("dedupe test");
    }

    #[test]
    fn early_skips_are_ignored_and_completion_preview_decay_local_only_work() {
        // Early skip / standard scrobble checks
        assert!(is_early_skip(2_500, Some(200_000), "local"));
        assert!(is_early_skip(29_000, Some(200_000), "local"));
        assert!(is_early_skip(29_000, Some(30_000), "local")); // <=30s track ignored
        assert!(!is_early_skip(30_000, Some(60_000), "local")); // 50% of 60s track
        assert!(!is_early_skip(240_000, Some(600_000), "local")); // 4 min cap on 10 min track
        assert!(is_early_skip(9_000, Some(30_000), "preview"));
        assert!(!is_early_skip(10_000, Some(30_000), "preview"));

        // Preview weight is 0.35x of full local play
        let full_local = play_event_weight(200_000, Some(200_000), "local");
        let half_local = play_event_weight(100_000, Some(200_000), "local");
        let full_preview = play_event_weight(30_000, Some(30_000), "preview");
        assert!((full_local - 1.0).abs() < 1e-6);
        assert!((half_local - 0.5).abs() < 1e-6);
        assert!((full_preview - 0.35).abs() < 1e-6);
        assert_eq!(play_event_weight(2_500, Some(200_000), "local"), 0.0);

        let db = Database::open_in_memory().expect("open in-memory db");
        let now = 1_750_000_000i64;
        db.with_conn(|conn| {
            // Early skip at 2.5s should NOT record or boost affinity
            let skipped = record_play_event(
                conn,
                &PlayEventInput {
                    track_title: "Skipped Track".to_string(),
                    artist_name: "Skip Artist".to_string(),
                    album_title: None,
                    local_track_id: None,
                    local_album_id: None,
                    local_artist_id: None,
                    catalog_provider: None,
                    catalog_album_id: None,
                    catalog_artist_id: None,
                    duration_listened_ms: 2_500,
                    track_duration_ms: Some(180_000),
                    source: Some("local".to_string()),
                    played_at: Some(now),
                    ..Default::default()
                },
                now,
            )?;
            assert!(skipped.is_none());

            // Local-only artist should be filtered out even if present in artist_affinity
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, track_discography, is_local_only, updated_at)
                 VALUES (99, 'Local Demos', 'Local Demos', 0, 1, ?1)",
                params![now],
            )?;
            record_play_event(
                conn,
                &PlayEventInput {
                    track_title: "Voice Memo".to_string(),
                    artist_name: "Local Demos".to_string(),
                    album_title: None,
                    local_track_id: None,
                    local_album_id: None,
                    local_artist_id: Some(99),
                    catalog_provider: None,
                    catalog_album_id: None,
                    catalog_artist_id: None,
                    duration_listened_ms: 120_000,
                    track_duration_ms: Some(120_000),
                    source: Some("local".to_string()),
                    played_at: Some(now),
                    ..Default::default()
                },
                now,
            )?;

            // Diacritics normalization: "Björk" and "Bjork" collapse into one affinity key
            record_play_event(
                conn,
                &PlayEventInput {
                    track_title: "Hyperballad".to_string(),
                    artist_name: "Björk".to_string(),
                    album_title: Some("Post".to_string()),
                    local_track_id: None,
                    local_album_id: None,
                    local_artist_id: None,
                    catalog_provider: None,
                    catalog_album_id: None,
                    catalog_artist_id: None,
                    duration_listened_ms: 300_000,
                    track_duration_ms: Some(320_000),
                    source: Some("local".to_string()),
                    played_at: Some(now - 3600),
                    ..Default::default()
                },
                now,
            )?;

            // Older play (30 days ago) should decay smoothly below recent play
            record_play_event(
                conn,
                &PlayEventInput {
                    track_title: "Old Track".to_string(),
                    artist_name: "Older Artist".to_string(),
                    album_title: None,
                    local_track_id: None,
                    local_album_id: None,
                    local_artist_id: None,
                    catalog_provider: None,
                    catalog_album_id: None,
                    catalog_artist_id: None,
                    duration_listened_ms: 300_000,
                    track_duration_ms: Some(320_000),
                    source: Some("local".to_string()),
                    played_at: Some(now - 30 * 86_400),
                    ..Default::default()
                },
                now,
            )?;

            let scores = compute_artist_affinity_scores(conn, now, 10)?;
            assert!(scores.iter().all(|s| s.artist_name != "Skip Artist"));
            assert!(scores.iter().all(|s| s.artist_name != "Local Demos"));
            let bjork = scores.iter().find(|s| s.artist_key == "bjork").expect("bjork normalized");
            let older = scores.iter().find(|s| s.artist_key == "older artist").expect("older");
            assert!(bjork.recent_score > older.recent_score);
            Ok(())
        })
        .expect("skip/weighting/decay/local-only test");
    }

    #[test]
    fn anti_gaming_scrobble_rules_incognito_and_passive_loop_exclusion() {
        let db = Database::open_in_memory().expect("open in-memory db");
        let now = 1_750_000_000i64;

        db.with_conn(|conn| {
            // 1. Track <= 30s is ignored even if 100% listened (non-preview)
            let short_track = record_play_event_detailed(
                conn,
                &PlayEventInput {
                    track_title: "Interlude".to_string(),
                    artist_name: "Short Artist".to_string(),
                    listen_duration_ms: Some(28_000),
                    track_duration_ms: Some(28_000),
                    source: Some("crate_desktop".to_string()),
                    played_at: Some(now),
                    ..Default::default()
                },
                now,
            )?;
            assert!(short_track.id.is_none());

            // 2. Track > 30s listened < 50% and < 240s is ignored
            let under_half = record_play_event_detailed(
                conn,
                &PlayEventInput {
                    track_title: "Skipped Halfway".to_string(),
                    artist_name: "Rule Artist".to_string(),
                    listen_duration_ms: Some(80_000),
                    track_duration_ms: Some(200_000),
                    source: Some("crate_desktop".to_string()),
                    played_at: Some(now),
                    ..Default::default()
                },
                now,
            )?;
            assert!(under_half.id.is_none());

            // 3. Track > 30s listened >= 50% is counted
            let at_half = record_play_event_detailed(
                conn,
                &PlayEventInput {
                    track_title: "Halfway Good".to_string(),
                    artist_name: "Rule Artist".to_string(),
                    album_title: Some("Rule Album".to_string()),
                    listen_duration_ms: Some(100_000),
                    track_duration_ms: Some(200_000),
                    source: Some("crate_desktop".to_string()),
                    played_at: Some(now),
                    ..Default::default()
                },
                now,
            )?;
            assert!(at_half.id.is_some());
            assert!(at_half.is_new_play);
            assert!(!at_half.is_passive_loop);

            // 4. Long track (10 min = 600s) listened >= 240s (4 min, < 50%) is counted
            let four_min_cap = record_play_event_detailed(
                conn,
                &PlayEventInput {
                    track_title: "Epic Suite".to_string(),
                    artist_name: "Prog Artist".to_string(),
                    album_title: Some("Long Album".to_string()),
                    listen_duration_ms: Some(240_000),
                    track_duration_ms: Some(600_000),
                    source: Some("crate_mobile".to_string()),
                    played_at: Some(now + 300),
                    ..Default::default()
                },
                now + 300,
            )?;
            assert!(four_min_cap.id.is_some());
            assert!(four_min_cap.is_new_play);

            // 5. Incognito flag suppresses persistence completely
            let incog = record_play_event_detailed(
                conn,
                &PlayEventInput {
                    track_title: "Guilty Pleasure".to_string(),
                    artist_name: "Secret Artist".to_string(),
                    listen_duration_ms: Some(180_000),
                    track_duration_ms: Some(200_000),
                    source: Some("crate_desktop".to_string()),
                    incognito: Some(true),
                    played_at: Some(now + 600),
                    ..Default::default()
                },
                now + 600,
            )?;
            assert!(incog.id.is_none());
            let secret_cnt: i64 = conn.query_row(
                "SELECT COUNT(*) FROM play_events WHERE artist_key = 'secret artist'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(secret_cnt, 0);

            // 6. >10 consecutive loops of the exact same track mark 11th+ as is_passive_loop = 1
            //    and exclude them from daily_artist_stats & daily_album_stats rollups
            let base_ts = now + 10_000;
            for i in 0..12 {
                let ts = base_ts + i * 240;
                let res = record_play_event_detailed(
                    conn,
                    &PlayEventInput {
                        track_title: "Sleep Rain".to_string(),
                        artist_name: "Looper".to_string(),
                        album_title: Some("Loop EP".to_string()),
                        listen_duration_ms: Some(150_000),
                        track_duration_ms: Some(180_000),
                        source: Some("crate_desktop".to_string()),
                        played_at: Some(ts),
                        ..Default::default()
                    },
                    ts,
                )?;
                assert!(res.id.is_some());
                if i < 10 {
                    assert!(!res.is_passive_loop, "play #{} should not be passive loop", i + 1);
                    assert!(res.is_new_play);
                } else {
                    assert!(res.is_passive_loop, "play #{} must be marked passive loop", i + 1);
                    assert!(!res.is_new_play);
                }
            }

            let (total_rows, loop_rows): (i64, i64) = conn.query_row(
                "SELECT COUNT(*), SUM(CASE WHEN is_passive_loop = 1 THEN 1 ELSE 0 END)
                 FROM play_events WHERE artist_key = 'looper'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(total_rows, 12);
            assert_eq!(loop_rows, 2);

            let (daily_art_plays, daily_art_ms): (i64, i64) = conn.query_row(
                "SELECT SUM(play_count), SUM(total_duration_ms)
                 FROM daily_artist_stats WHERE artist_key = 'looper'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(daily_art_plays, 10);
            assert_eq!(daily_art_ms, 1_500_000);

            let (daily_alb_plays, daily_alb_ms): (i64, i64) = conn.query_row(
                "SELECT SUM(play_count), SUM(total_duration_ms)
                 FROM daily_album_stats WHERE album_key = 'looper::loop ep'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(daily_alb_plays, 10);
            assert_eq!(daily_alb_ms, 1_500_000);

            Ok(())
        })
        .expect("anti-gaming scrobble & trigger test");
    }

    #[test]
    fn after_insert_trigger_populates_and_increments_daily_rollups_cleanly() {
        let db = Database::open_in_memory().expect("open in-memory db");
        // Fixed UTC date: 2026-06-15T14:00:00Z = 1781532000
        let ts1 = 1_781_532_000i64;
        let ts2 = ts1 + 600;

        db.with_conn(|conn| {
            record_play_event(
                conn,
                &PlayEventInput {
                    track_title: "Track One".to_string(),
                    artist_name: "Radiohead".to_string(),
                    album_title: Some("In Rainbows".to_string()),
                    listen_duration_ms: Some(180_000),
                    track_duration_ms: Some(210_000),
                    source: Some("crate_desktop".to_string()),
                    played_at: Some(ts1),
                    ..Default::default()
                },
                ts1,
            )?;
            record_play_event(
                conn,
                &PlayEventInput {
                    track_title: "Track Two".to_string(),
                    artist_name: "Radiohead".to_string(),
                    album_title: Some("In Rainbows".to_string()),
                    listen_duration_ms: Some(200_000),
                    track_duration_ms: Some(240_000),
                    source: Some("crate_desktop".to_string()),
                    played_at: Some(ts2),
                    ..Default::default()
                },
                ts2,
            )?;

            let (date_str, art_plays, art_ms): (String, i64, i64) = conn.query_row(
                "SELECT date, play_count, total_duration_ms
                 FROM daily_artist_stats WHERE artist_key = 'radiohead'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert_eq!(date_str, "2026-06-15");
            assert_eq!(art_plays, 2);
            assert_eq!(art_ms, 380_000);

            let (alb_date, alb_plays, alb_ms): (String, i64, i64) = conn.query_row(
                "SELECT date, play_count, total_duration_ms
                 FROM daily_album_stats WHERE album_key = 'radiohead::in rainbows'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            assert_eq!(alb_date, "2026-06-15");
            assert_eq!(alb_plays, 2);
            assert_eq!(alb_ms, 380_000);
            Ok(())
        })
        .expect("daily rollup trigger test");
    }
}
