use super::collector::compute_collector_stats;
use super::{
    format_utc_date, load_local_artist_lookup, parse_range_cutoff, round1, round2,
    AlbumVsTrackRatio, ListeningDowBucket, ListeningHourBucket, ListeningStats,
    MonthlyTopArtistStat, RecentlyForgottenStat, RisingObsessionStat, StatsOverviewQuery,
    StatsOverviewResponse, TopAlbumStat, TopArtistStat, TopTrackStat,
};
use crate::db::telemetry::normalize_affinity_key;
use crate::server::state::{ApiError, AppState};
use axum::extract::{Query, State};
use axum::Json;
use chrono::Utc;
use rusqlite::{params, Connection};
use std::collections::{HashMap, HashSet};

pub(super) fn load_rising_obsessions(
    conn: &Connection,
    now_ts: i64,
    local_artists: &HashMap<String, (i64, String)>,
) -> anyhow::Result<Vec<RisingObsessionStat>> {
    let cutoff_14d_date = format_utc_date(now_ts - 14 * 86_400);
    let cutoff_90d_date = format_utc_date(now_ts - 90 * 86_400);

    let mut stmt = conn.prepare(
        "SELECT artist_key,
                MAX(artist_name) AS artist_name,
                SUM(CASE WHEN date >= ?1 THEN play_count ELSE 0 END) AS plays_14d,
                SUM(play_count) AS plays_90d
         FROM daily_artist_stats
         WHERE date >= ?2
         GROUP BY artist_key
         HAVING plays_14d >= 3",
    )?;
    let rows = stmt.query_map(params![cutoff_14d_date, cutoff_90d_date], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, i64>(3)?,
        ))
    })?;

    let mut out = Vec::new();
    for (artist_key, artist_name, plays_14d, plays_90d) in rows.flatten() {
        // Strictly separate the prior 76-day baseline window from the current 14-day window
        // so artists with 0 prior plays never collapse to the synthetic (90/14)*100 = 642.9% flat rate.
        let prior_76d_plays = (plays_90d - plays_14d).max(0);
        let prior_14d_avg = (prior_76d_plays as f64 / 76.0) * 14.0;
        // Laplace-smoothed denominator (+1.0 play per 14d) keeps growth percentages honest,
        // finite when prior_76d_plays == 0, and strictly differentiated by real play volume.
        let velocity_pct = ((plays_14d as f64 - prior_14d_avg) / (prior_14d_avg + 1.0)) * 100.0;
        if velocity_pct > 200.0 {
            let local_artist_id = local_artists.get(&artist_key).map(|(id, _)| *id);
            out.push(RisingObsessionStat {
                artist_key,
                artist: artist_name.clone(),
                artist_name,
                local_artist_id,
                plays_14d,
                plays_90d,
                baseline_14d_avg: round2(prior_14d_avg),
                velocity_pct: round1(velocity_pct),
            });
        }
    }
    out.sort_by(|a, b| {
        b.velocity_pct
            .partial_cmp(&a.velocity_pct)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.plays_14d.cmp(&a.plays_14d))
    });
    out.truncate(10);
    Ok(out)
}

pub(super) fn compute_listening_stats(
    conn: &mut Connection,
    include_external: bool,
    cutoff_val: i64,
    cutoff_date: Option<&str>,
    now_ts: i64,
    local_artists: &HashMap<String, (i64, String)>,
) -> anyhow::Result<ListeningStats> {
    // Build album lookup by normalized key for linking album_id
    let mut local_album_lookup: HashMap<String, (i64, String, String)> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT al.id, al.title, ar.display_name
             FROM local_albums al
             JOIN local_artists ar ON ar.id = al.artist_id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
            ))
        })?;
        for (alb_id, title, art_name) in rows.flatten() {
            let akey = normalize_affinity_key(&art_name);
            let tkey = normalize_affinity_key(&title);
            if !akey.is_empty() && !tkey.is_empty() {
                local_album_lookup
                    .entry(format!("{}::{}", akey, tkey))
                    .or_insert((alb_id, title, art_name));
            }
        }
    }

    // 1. Totals from valid non-loop play_events
    let (recorded_plays, total_duration_ms): (i64, i64) = conn.query_row(
        "SELECT COUNT(*),
                COALESCE(SUM(MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0))), 0)
         FROM play_events
         WHERE is_passive_loop = 0 AND played_at >= ?1",
        params![cutoff_val],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;

    let all_time_external_plays: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(external_play_count), 0) FROM local_tracks WHERE external_play_count > 0",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let external_plays = if include_external {
        all_time_external_plays
    } else {
        0
    };
    let total_plays = recorded_plays + external_plays;

    // 2. Top Artists (reconciled play_events + external_play_count on 'all')
    let mut artist_map: HashMap<String, TopArtistStat> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT artist_key,
                    MAX(artist_name),
                    MAX(local_artist_id),
                    COUNT(*),
                    COALESCE(SUM(MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0))), 0)
             FROM play_events
             WHERE is_passive_loop = 0 AND played_at >= ?1 AND TRIM(artist_key) != ''
             GROUP BY artist_key",
        )?;
        let rows = stmt.query_map(params![cutoff_val], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })?;
        for (artist_key, artist_name, lid, plays, dur_ms) in rows.flatten() {
            let local_artist_id = lid.or_else(|| local_artists.get(&artist_key).map(|(id, _)| *id));
            artist_map.insert(
                artist_key.clone(),
                TopArtistStat {
                    artist_key,
                    artist: artist_name.clone(),
                    artist_name,
                    local_artist_id,
                    play_count: plays,
                    recorded_plays: plays,
                    external_plays: 0,
                    total_duration_ms: dur_ms,
                    total_minutes: round1(dur_ms as f64 / 60_000.0),
                },
            );
        }
    }
    if include_external {
        let mut stmt = conn.prepare(
            "SELECT ar.id, ar.display_name,
                    SUM(t.external_play_count) AS ext_plays,
                    COALESCE(SUM(t.external_play_count * COALESCE(t.duration_ms, 0)), 0) AS ext_ms
             FROM local_tracks t
             JOIN local_artists ar ON ar.id = t.artist_id
             WHERE t.external_play_count > 0
             GROUP BY ar.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for (ar_id, ar_name, ext_plays, ext_ms) in rows.flatten() {
            let key = normalize_affinity_key(&ar_name);
            if key.is_empty() {
                continue;
            }
            let entry = artist_map.entry(key.clone()).or_insert_with(|| TopArtistStat {
                artist_key: key,
                artist: ar_name.clone(),
                artist_name: ar_name,
                local_artist_id: Some(ar_id),
                play_count: 0,
                recorded_plays: 0,
                external_plays: 0,
                total_duration_ms: 0,
                total_minutes: 0.0,
            });
            if entry.local_artist_id.is_none() {
                entry.local_artist_id = Some(ar_id);
            }
            entry.external_plays += ext_plays;
            entry.play_count += ext_plays;
            entry.total_duration_ms += ext_ms;
            entry.total_minutes = round1(entry.total_duration_ms as f64 / 60_000.0);
        }
    }
    let unique_artists = artist_map.len() as i64;
    let mut top_artists: Vec<TopArtistStat> = artist_map.into_values().collect();
    top_artists.sort_by(|a, b| {
        b.play_count
            .cmp(&a.play_count)
            .then_with(|| b.total_duration_ms.cmp(&a.total_duration_ms))
            .then_with(|| a.artist_name.cmp(&b.artist_name))
    });
    top_artists.truncate(20);

    // 3. Top Albums (reconciled)
    let mut album_map: HashMap<String, TopAlbumStat> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT album_key,
                    MAX(album_title),
                    MAX(artist_name),
                    MAX(local_album_id),
                    COUNT(*),
                    COALESCE(SUM(MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0))), 0)
             FROM play_events
             WHERE is_passive_loop = 0 AND played_at >= ?1 AND TRIM(COALESCE(album_key, '')) != ''
             GROUP BY album_key",
        )?;
        let rows = stmt.query_map(params![cutoff_val], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<i64>>(3)?,
                r.get::<_, i64>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })?;
        for (album_key, album_title, artist_name, lid, plays, dur_ms) in rows.flatten() {
            let album_id = lid.or_else(|| local_album_lookup.get(&album_key).map(|(id, _, _)| *id));
            let cover_url = album_id.map(|id| format!("/api/v1/artwork/album/{}?size=320", id));
            album_map.insert(
                album_key.clone(),
                TopAlbumStat {
                    album_key,
                    album_title,
                    artist: artist_name.clone(),
                    artist_name,
                    album_id,
                    cover_url,
                    play_count: plays,
                    recorded_plays: plays,
                    external_plays: 0,
                    total_duration_ms: dur_ms,
                    total_minutes: round1(dur_ms as f64 / 60_000.0),
                },
            );
        }
    }
    if include_external {
        let mut stmt = conn.prepare(
            "SELECT al.id, al.title, ar.display_name,
                    SUM(t.external_play_count) AS ext_plays,
                    COALESCE(SUM(t.external_play_count * COALESCE(t.duration_ms, 0)), 0) AS ext_ms
             FROM local_tracks t
             JOIN local_albums al ON al.id = t.album_id
             JOIN local_artists ar ON ar.id = t.artist_id
             WHERE t.external_play_count > 0
             GROUP BY al.id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })?;
        for (alb_id, alb_title, ar_name, ext_plays, ext_ms) in rows.flatten() {
            let akey = normalize_affinity_key(&ar_name);
            let tkey = normalize_affinity_key(&alb_title);
            if akey.is_empty() || tkey.is_empty() {
                continue;
            }
            let key = format!("{}::{}", akey, tkey);
            let entry = album_map.entry(key.clone()).or_insert_with(|| TopAlbumStat {
                album_key: key,
                album_title: alb_title,
                artist: ar_name.clone(),
                artist_name: ar_name,
                album_id: Some(alb_id),
                cover_url: Some(format!("/api/v1/artwork/album/{}?size=320", alb_id)),
                play_count: 0,
                recorded_plays: 0,
                external_plays: 0,
                total_duration_ms: 0,
                total_minutes: 0.0,
            });
            if entry.album_id.is_none() {
                entry.album_id = Some(alb_id);
            }
            if entry.cover_url.is_none() {
                entry.cover_url = Some(format!("/api/v1/artwork/album/{}?size=320", alb_id));
            }
            entry.external_plays += ext_plays;
            entry.play_count += ext_plays;
            entry.total_duration_ms += ext_ms;
            entry.total_minutes = round1(entry.total_duration_ms as f64 / 60_000.0);
        }
    }
    let unique_albums = album_map.len() as i64;
    let mut top_albums: Vec<TopAlbumStat> = album_map.into_values().collect();
    top_albums.sort_by(|a, b| {
        b.play_count
            .cmp(&a.play_count)
            .then_with(|| b.total_duration_ms.cmp(&a.total_duration_ms))
            .then_with(|| a.album_title.cmp(&b.album_title))
    });
    top_albums.truncate(20);

    // 4. Top Tracks (reconciled)
    let mut track_map: HashMap<String, TopTrackStat> = HashMap::new();
    {
        let mut stmt = conn.prepare(
            "SELECT artist_key,
                    LOWER(TRIM(track_title)) AS tnorm,
                    MAX(track_title),
                    MAX(artist_name),
                    MAX(album_title),
                    MAX(local_track_id),
                    MAX(local_album_id),
                    COUNT(*),
                    COALESCE(SUM(MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0))), 0)
             FROM play_events
             WHERE is_passive_loop = 0 AND played_at >= ?1
             GROUP BY artist_key, tnorm",
        )?;
        let rows = stmt.query_map(params![cutoff_val], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<i64>>(5)?,
                r.get::<_, Option<i64>>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, i64>(8)?,
            ))
        })?;
        for (akey, tnorm, title, artist_name, album_title, tid, aid, plays, dur_ms) in rows.flatten()
        {
            let resolved_aid = aid.or_else(|| {
                let alb_key = format!("{}::{}", akey, normalize_affinity_key(&album_title));
                local_album_lookup.get(&alb_key).map(|(id, _, _)| *id)
            });
            let cover_url = resolved_aid.map(|id| format!("/api/v1/artwork/album/{}?size=320", id));
            let key = format!("{}::{}", akey, tnorm);
            track_map.insert(
                key,
                TopTrackStat {
                    track_title: title,
                    artist: artist_name.clone(),
                    artist_name,
                    album_title,
                    track_id: tid,
                    album_id: resolved_aid,
                    cover_url,
                    play_count: plays,
                    recorded_plays: plays,
                    external_plays: 0,
                    total_duration_ms: dur_ms,
                    total_minutes: round1(dur_ms as f64 / 60_000.0),
                },
            );
        }
    }
    if include_external {
        let mut stmt = conn.prepare(
            "SELECT t.id, t.album_id, t.title, ar.display_name, al.title,
                    t.external_play_count, COALESCE(t.duration_ms, 0)
             FROM local_tracks t
             JOIN local_artists ar ON ar.id = t.artist_id
             JOIN local_albums al ON al.id = t.album_id
             WHERE t.external_play_count > 0",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, i64>(6)?,
            ))
        })?;
        for (tid, aid, title, ar_name, alb_title, ext_plays, dur_ms) in rows.flatten() {
            let akey = normalize_affinity_key(&ar_name);
            let tnorm = title.trim().to_ascii_lowercase();
            let key = format!("{}::{}", akey, tnorm);
            let ext_ms = ext_plays.saturating_mul(dur_ms);
            let entry = track_map.entry(key).or_insert_with(|| TopTrackStat {
                track_title: title,
                artist: ar_name.clone(),
                artist_name: ar_name,
                album_title: alb_title,
                track_id: Some(tid),
                album_id: Some(aid),
                cover_url: Some(format!("/api/v1/artwork/album/{}?size=320", aid)),
                play_count: 0,
                recorded_plays: 0,
                external_plays: 0,
                total_duration_ms: 0,
                total_minutes: 0.0,
            });
            if entry.track_id.is_none() {
                entry.track_id = Some(tid);
            }
            if entry.album_id.is_none() {
                entry.album_id = Some(aid);
            }
            if entry.cover_url.is_none() {
                entry.cover_url = Some(format!("/api/v1/artwork/album/{}?size=320", aid));
            }
            entry.external_plays += ext_plays;
            entry.play_count += ext_plays;
            entry.total_duration_ms += ext_ms;
            entry.total_minutes = round1(entry.total_duration_ms as f64 / 60_000.0);
        }
    }
    let unique_tracks = track_map.len() as i64;
    let mut top_tracks: Vec<TopTrackStat> = track_map.into_values().collect();
    top_tracks.sort_by(|a, b| {
        b.play_count
            .cmp(&a.play_count)
            .then_with(|| b.total_duration_ms.cmp(&a.total_duration_ms))
            .then_with(|| a.track_title.cmp(&b.track_title))
    });
    top_tracks.truncate(20);

    // 5. 24-Hour Listening Clock (uses idx_play_events_hour functional index on strftime('%H', played_at_iso))
    let mut hours: Vec<ListeningHourBucket> = (0u32..24)
        .map(|h| ListeningHourBucket {
            hour: h,
            plays: 0,
            total_duration_ms: 0,
            total_minutes: 0.0,
        })
        .collect();
    {
        let mut stmt = conn.prepare(
            "SELECT strftime('%H', played_at_iso) AS hr,
                    COUNT(*),
                    COALESCE(SUM(MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0))), 0)
             FROM play_events
             WHERE is_passive_loop = 0 AND played_at >= ?1 AND LENGTH(played_at_iso) >= 13
             GROUP BY strftime('%H', played_at_iso)",
        )?;
        let rows = stmt.query_map(params![cutoff_val], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        })?;
        for (hr_str, plays, dur_ms) in rows.flatten() {
            if let Some(hr) = hr_str.as_deref().and_then(|s| s.parse::<usize>().ok()) {
                if hr < 24 {
                    let slot = &mut hours[hr];
                    slot.plays = plays;
                    slot.total_duration_ms = dur_ms;
                    slot.total_minutes = round1(dur_ms as f64 / 60_000.0);
                }
            }
        }
    }

    // 6. Day-of-Week Distribution (uses idx_play_events_dow functional index on strftime('%w', played_at_iso))
    const DOW_LABELS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    let mut dow: Vec<ListeningDowBucket> = (0u32..7)
        .map(|d| ListeningDowBucket {
            dow: d,
            label: DOW_LABELS[d as usize].to_string(),
            plays: 0,
            total_duration_ms: 0,
            total_minutes: 0.0,
        })
        .collect();
    {
        let mut stmt = conn.prepare(
            "SELECT strftime('%w', played_at_iso) AS dw,
                    COUNT(*),
                    COALESCE(SUM(MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0))), 0)
             FROM play_events
             WHERE is_passive_loop = 0 AND played_at >= ?1 AND LENGTH(played_at_iso) >= 10
             GROUP BY strftime('%w', played_at_iso)",
        )?;
        let rows = stmt.query_map(params![cutoff_val], |r| {
            Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))
        })?;
        for (dw_str, plays, dur_ms) in rows.flatten() {
            if let Some(dw) = dw_str.as_deref().and_then(|s| s.parse::<usize>().ok()) {
                if dw < 7 {
                    let slot = &mut dow[dw];
                    slot.plays = plays;
                    slot.total_duration_ms = dur_ms;
                    slot.total_minutes = round1(dur_ms as f64 / 60_000.0);
                }
            }
        }
    }

    // 7. Rising Obsessions (14d velocity > 200% vs 90d baseline)
    let rising_obsessions = load_rising_obsessions(conn, now_ts, &local_artists)?;

    // 8. Recently Forgotten (high historical plays, 0 plays in last 180d)
    let cutoff_180d = now_ts - 180 * 86_400;
    let recently_forgotten: Vec<RecentlyForgottenStat> = {
        let mut stmt = conn.prepare(
            "SELECT artist_key,
                    MAX(artist_name),
                    MAX(local_artist_id),
                    COUNT(*) AS total_plays,
                    MAX(played_at) AS last_played_at
             FROM play_events
             WHERE is_passive_loop = 0 AND TRIM(artist_key) != ''
             GROUP BY artist_key
             HAVING last_played_at > 0 AND last_played_at < ?1 AND total_plays >= 3
             ORDER BY total_plays DESC, last_played_at ASC
             LIMIT 25",
        )?;
        let rows = stmt.query_map(params![cutoff_180d], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })?;
        let mut candidates: Vec<RecentlyForgottenStat> = Vec::new();
        for (akey, aname, lid, plays, last_ts) in rows.flatten() {
            let local_artist_id = lid.or_else(|| local_artists.get(&akey).map(|(id, _)| *id));
            let days_since = ((now_ts - last_ts).max(0)) / 86_400;
            candidates.push(RecentlyForgottenStat {
                artist_key: akey,
                artist: aname.clone(),
                artist_name: aname,
                local_artist_id,
                total_plays: plays,
                last_played_at: last_ts,
                days_since_last_play: days_since,
            });
        }
        // Prefer high-play artists (>= 5 plays), falling back to >= 3 if sparse
        let high_play: Vec<RecentlyForgottenStat> = candidates
            .iter()
            .filter(|c| c.total_plays >= 5)
            .cloned()
            .collect();
        let mut chosen = if !high_play.is_empty() {
            high_play
        } else {
            candidates
        };
        chosen.truncate(10);
        chosen
    };

    // 9. Full-Album vs Track-Jumper Ratio (from session_id where >= 80% of album played sequentially)
    let album_vs_track_ratio = {
        struct SessionPlayRow {
            album_id: Option<i64>,
            album_key: String,
            track_title_norm: String,
            disc_number: i64,
            track_number: Option<i64>,
            album_track_count: Option<i64>,
        }
        let mut sessions: HashMap<String, Vec<SessionPlayRow>> = HashMap::new();
        let mut stmt = conn.prepare(
            "SELECT pe.session_id,
                    pe.local_album_id,
                    COALESCE(pe.album_key, ''),
                    LOWER(TRIM(pe.track_title)),
                    COALESCE(lt.disc_number, 1),
                    lt.track_number,
                    COALESCE(NULLIF(al.expected_tracks, 0), NULLIF(al.owned_tracks, 0))
             FROM play_events pe
             LEFT JOIN local_tracks lt ON lt.id = pe.local_track_id
             LEFT JOIN local_albums al ON al.id = COALESCE(pe.local_album_id, lt.album_id)
             WHERE pe.is_passive_loop = 0
               AND pe.played_at >= ?1
               AND pe.session_id IS NOT NULL
               AND TRIM(pe.session_id) != ''
             ORDER BY pe.session_id, pe.played_at ASC, pe.id ASC",
        )?;
        let rows = stmt.query_map(params![cutoff_val], |r| {
            Ok((
                r.get::<_, String>(0)?,
                SessionPlayRow {
                    album_id: r.get(1)?,
                    album_key: r.get(2)?,
                    track_title_norm: r.get(3)?,
                    disc_number: r.get(4)?,
                    track_number: r.get(5)?,
                    album_track_count: r.get(6)?,
                },
            ))
        })?;
        for (sid, row) in rows.flatten() {
            sessions.entry(sid).or_default().push(row);
        }

        let mut full_album_sessions: i64 = 0;
        let mut track_jumper_sessions: i64 = 0;

        for plays in sessions.values() {
            if plays.is_empty() {
                continue;
            }
            // Group plays in this session by album identity while preserving order
            let mut per_album: HashMap<String, (Option<i64>, Vec<&SessionPlayRow>)> = HashMap::new();
            for p in plays {
                let alb_ident = if let Some(aid) = p.album_id {
                    format!("id::{}", aid)
                } else if !p.album_key.is_empty() {
                    format!("key::{}", p.album_key)
                } else {
                    continue;
                };
                let entry = per_album
                    .entry(alb_ident)
                    .or_insert_with(|| (p.album_track_count, Vec::new()));
                if entry.0.is_none() && p.album_track_count.is_some() {
                    entry.0 = p.album_track_count;
                }
                entry.1.push(p);
            }

            let mut is_full_album = false;
            for (expected_opt, alb_plays) in per_album.values() {
                // Compute longest non-decreasing sequential distinct track run
                let has_track_nums = alb_plays.iter().any(|p| p.track_number.is_some());
                let sequential_distinct: usize = if has_track_nums {
                    let mut best_run = 0usize;
                    let mut current_seen: HashSet<String> = HashSet::new();
                    let mut last_pos: Option<(i64, i64)> = None;
                    for p in alb_plays {
                        if let Some(tn) = p.track_number {
                            let pos = (p.disc_number, tn);
                            if let Some(prev) = last_pos {
                                if pos < prev {
                                    current_seen.clear();
                                }
                            }
                            last_pos = Some(pos);
                        }
                        current_seen.insert(p.track_title_norm.clone());
                        best_run = best_run.max(current_seen.len());
                    }
                    best_run
                } else {
                    let distinct: HashSet<&str> = alb_plays
                        .iter()
                        .map(|p| p.track_title_norm.as_str())
                        .collect();
                    distinct.len()
                };

                if let Some(expected) = *expected_opt {
                    if expected >= 3 && (sequential_distinct as f64 / expected as f64) >= 0.80 {
                        is_full_album = true;
                        break;
                    }
                } else if sequential_distinct >= 4 && alb_plays.len() * 10 >= plays.len() * 8 {
                    is_full_album = true;
                    break;
                }
            }

            if is_full_album {
                full_album_sessions += 1;
            } else {
                track_jumper_sessions += 1;
            }
        }

        let total_sessions = full_album_sessions + track_jumper_sessions;
        let full_album_ratio_pct = if total_sessions > 0 {
            round1(full_album_sessions as f64 * 100.0 / total_sessions as f64)
        } else {
            0.0
        };
        let track_jumper_ratio_pct = if total_sessions > 0 {
            round1(track_jumper_sessions as f64 * 100.0 / total_sessions as f64)
        } else {
            0.0
        };
        let classification = if total_sessions == 0 {
            "insufficient_data".to_string()
        } else if full_album_ratio_pct >= 60.0 {
            "full_album".to_string()
        } else if full_album_ratio_pct <= 40.0 {
            "track_jumper".to_string()
        } else {
            "balanced".to_string()
        };

        AlbumVsTrackRatio {
            full_album_sessions,
            track_jumper_sessions,
            total_sessions,
            full_album_ratio_pct,
            track_jumper_ratio_pct,
            classification,
        }
    };

    // 10. Monthly #1 Artist Timeline (from daily_artist_stats rollup)
    let mut monthly_top_artists: Vec<MonthlyTopArtistStat> = Vec::new();
    {
        let min_date = cutoff_date.as_deref().unwrap_or("0000-00-00");
        let mut stmt = conn.prepare(
            "SELECT SUBSTR(date, 1, 7) AS ym,
                    artist_key,
                    MAX(artist_name),
                    SUM(play_count) AS plays,
                    SUM(total_duration_ms) AS dur_ms
             FROM daily_artist_stats
             WHERE date >= ?1
             GROUP BY ym, artist_key
             ORDER BY ym ASC, plays DESC, dur_ms DESC",
        )?;
        let rows = stmt.query_map(params![min_date], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })?;
        let mut seen_months: HashSet<String> = HashSet::new();
        for (ym, akey, aname, plays, dur_ms) in rows.flatten() {
            if seen_months.insert(ym.clone()) {
                let local_artist_id = local_artists.get(&akey).map(|(id, _)| *id);
                monthly_top_artists.push(MonthlyTopArtistStat {
                    month: ym,
                    artist_key: akey,
                    artist: aname.clone(),
                    artist_name: aname,
                    local_artist_id,
                    play_count: plays,
                    total_duration_ms: dur_ms,
                });
            }
        }
    }

    Ok(ListeningStats {
            total_plays,
            recorded_plays,
            external_plays,
            all_time_external_plays,
            total_duration_ms,
            total_listening_minutes: round1(total_duration_ms as f64 / 60_000.0),
            unique_artists,
            unique_albums,
            unique_tracks,
            top_artists,
            top_albums,
            top_tracks,
            hours,
            dow,
            rising_obsessions,
            recently_forgotten,
            album_vs_track_ratio,
            monthly_top_artists,
    })
}

pub(super) fn compute_stats_overview_db(
    conn: &mut Connection,
    range_raw: Option<&str>,
    now_ts: i64,
) -> anyhow::Result<StatsOverviewResponse> {
    let (range_label, cutoff_ts) = parse_range_cutoff(range_raw, now_ts);
    let include_external = cutoff_ts.is_none();
    let cutoff_val = cutoff_ts.unwrap_or(0);
    let cutoff_date = cutoff_ts.map(format_utc_date);

    let local_artists = load_local_artist_lookup(conn)?;
    let listening = compute_listening_stats(
        conn,
        include_external,
        cutoff_val,
        cutoff_date.as_deref(),
        now_ts,
        &local_artists,
    )?;
    let collector = compute_collector_stats(conn, include_external, cutoff_val, &local_artists)?;

    Ok(StatsOverviewResponse {
        range: range_label.to_string(),
        generated_at: now_ts,
        listening,
        collector,
    })
}

/// 1. GET /api/v1/stats/overview?range=7d|30d|year|all
pub async fn get_stats_overview(
    State(st): State<AppState>,
    Query(q): Query<StatsOverviewQuery>,
) -> Result<Json<StatsOverviewResponse>, ApiError> {
    let now = Utc::now().timestamp();
    let range = q.range;
    let mut res = st
        .db
        .run_read(move |conn| compute_stats_overview_db(conn, range.as_deref(), now))
        .await?;

    // Resolve and SQLite-cache Deezer portraits for top Collaborator MVPs that lack a local artist entry
    // (or have no local banner). Bounded to top 6 with a tight timeout so Stats stays snappy.
    let missing_indices: Vec<(usize, String)> = res
        .collector
        .collaborator_mvp
        .iter()
        .enumerate()
        .take(6)
        .filter(|(_, c)| c.local_artist_id.is_none() && c.image_url.is_none())
        .map(|(i, c)| (i, c.artist.clone()))
        .collect();

    if !missing_indices.is_empty() {
        let catalog = st.catalog.clone();
        let futs = missing_indices.into_iter().map(|(idx, name)| {
            let cat = catalog.clone();
            async move {
                let url = tokio::time::timeout(
                    std::time::Duration::from_millis(1800),
                    cat.resolve_artist_portrait_cached(&name),
                )
                .await
                .ok()
                .flatten();
                (idx, url)
            }
        });
        let resolved = futures_util::future::join_all(futs).await;
        for (idx, url) in resolved {
            if let Some(u) = url {
                if let Some(slot) = res.collector.collaborator_mvp.get_mut(idx) {
                    slot.image_url = Some(u);
                }
            }
        }
    }

    Ok(Json(res))
}

// 2. GET /api/v1/stats/quick-dig?hour=0..23

#[cfg(test)]
mod tests {
    use super::compute_stats_overview_db;
    use crate::db::telemetry::{record_play_event_detailed, PlayEventInput};
    use crate::server::build_router;
    use crate::server::routes::stats::test_helpers::{make_req, read_text, test_stats_state};
    use axum::http::{Method, StatusCode};
    use chrono::Utc;
    use rusqlite::params;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use tower::ServiceExt;

    #[tokio::test]
    async fn stats_overview_quick_dig_and_listenbrainz_csv_exports() {
        let state = test_stats_state();
        let now = Utc::now().timestamp();
        // Align a recent timestamp to 23:15 UTC within the last 2 days so quick-dig at hour=23 hits it
        let recent_day_midnight = (now / 86_400) * 86_400 - 86_400;
        let late_night_ts = recent_day_midnight + 23 * 3600 + 900;
        // Anchor Portishead's historical plays around midday (12:00-16:00 UTC) so they never
        // collide with the 23:00 UTC Late Night Rotation window regardless of wall-clock UTC hour.
        let old_forgotten_ts = recent_day_midnight - 220 * 86_400 + 12 * 3600;

        state
            .db
            .run(move |conn| {
                // Artist 1: Burial (1990s/2000s, rising obsession + late night + full album session + BPM + collaborator)
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Burial', 'Burial', ?1)",
                    params![now],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, release_year, expected_tracks, owned_tracks, updated_at)
                     VALUES (1, 1, '/lib/burial/untrue', 'Untrue', 2007, 4, 4, ?1)",
                    params![now],
                )?;
                for i in 1..=4 {
                    let title = if i == 2 {
                        "Archangel (feat. Four Tet)"
                    } else {
                        "Untrue Track"
                    };
                    let t_name = format!("{} {}", title, i);
                    conn.execute(
                        "INSERT INTO local_tracks (
                            id, album_id, artist_id, file_path, filename, mtime, file_size,
                            codec, bit_depth, sample_rate, duration_ms, title, track_number, disc_number,
                            genre, quality_tier, integrity_status, dr_score, lufs, bpm, musical_key, external_play_count, updated_at
                         ) VALUES (?1, 1, 1, ?2, ?3, ?4, 40000000, 'flac', 24, 96000, 240000, ?5, ?6, 1,
                            'Electronica', 'hires_verified', 'ok', 11.4, -10.8, 134.0, 'Cm', 3, ?4)",
                        params![
                            i as i64,
                            format!("/lib/burial/untrue/{i}.flac"),
                            format!("{i}.flac"),
                            now,
                            t_name,
                            i as i64,
                        ],
                    )?;
                    // Play all 4 tracks sequentially in one session at 23:xx UTC -> full album session + rising obsession!
                    let ts = late_night_ts + (i as i64) * 260;
                    record_play_event_detailed(
                        conn,
                        &PlayEventInput {
                            track_title: t_name,
                            artist_name: "Burial".to_string(),
                            album_title: Some("Untrue".to_string()),
                            local_track_id: Some(i as i64),
                            local_album_id: Some(1),
                            local_artist_id: Some(1),
                            listen_duration_ms: Some(220_000),
                            track_duration_ms: Some(240_000),
                            source: Some("crate_desktop".to_string()),
                            discovery_origin: Some("library".to_string()),
                            session_id: Some("sess-full-album".to_string()),
                            played_at: Some(ts),
                            ..Default::default()
                        },
                        ts,
                    )?;
                }

                // Artist 2: Recently forgotten artist (5 plays 220 days ago, 0 since)
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (2, 'Portishead', 'Portishead', ?1)",
                    params![now],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, release_year, owned_tracks, updated_at)
                     VALUES (2, 2, '/lib/portishead/dummy', 'Dummy', 1994, 1, ?1)",
                    params![now],
                )?;
                conn.execute(
                    "INSERT INTO local_tracks (
                        id, album_id, artist_id, file_path, filename, mtime, file_size,
                        codec, duration_ms, title, genre, quality_tier, dr_score, lufs, updated_at
                     ) VALUES (10, 2, 2, '/lib/portishead/dummy/01.mp3', '01.mp3', ?1, 8000000, 'mp3', 240000, 'Sour Times', 'Trip-Hop', 'lossy_upgradeable', 9.0, -12.0, ?1)",
                    params![now],
                )?;
                for i in 0..5 {
                    let ts = old_forgotten_ts + i * 3600;
                    record_play_event_detailed(
                        conn,
                        &PlayEventInput {
                            track_title: format!("Sour Times {}", i),
                            artist_name: "Portishead".to_string(),
                            album_title: Some("Dummy".to_string()),
                            local_track_id: Some(10),
                            local_album_id: Some(2),
                            local_artist_id: Some(2),
                            listen_duration_ms: Some(200_000),
                            track_duration_ms: Some(240_000),
                            source: Some("noctis".to_string()),
                            played_at: Some(ts),
                            ..Default::default()
                        },
                        ts,
                    )?;
                }

                // Collector telemetry: 1 completed corrupt heal, 2 rejected hashes, 3 fake strikes
                conn.execute(
                    "INSERT INTO download_jobs (
                        id, target_artist, target_album, target_track, replace_local_track_id,
                        replace_reason, status, imported_path, forensics_json, created_at, updated_at
                     ) VALUES ('upg-1', 'Burial', 'Untrue', 'Archangel', 99, 'corrupt_heal', 'completed',
                        '/lib/burial/untrue/2.flac', '{\"integrity_status\":\"ok\"}', ?1, ?1)",
                    params![now],
                )?;
                conn.execute(
                    "INSERT INTO rejected_file_hashes (file_hash, username, remote_path, reason, created_at)
                     VALUES ('hash1', 'badpeer', '/fake1.flac', 'transcode', ?1),
                            ('hash2', 'badpeer', '/fake2.flac', 'fake_24bit', ?1)",
                    params![now],
                )?;
                conn.execute(
                    "INSERT INTO peer_reputation (username, fake_count, fake_strikes, shadow_banned, last_seen)
                     VALUES ('badpeer', 3, 3, 1, ?1)",
                    params![now],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let app = build_router(state.clone());
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 53002);

        // 1. Overview endpoint
        let ov_res = app
            .clone()
            .oneshot(make_req(Method::GET, "/api/v1/stats/overview?range=all", lo, vec![], None))
            .await
            .unwrap();
        assert_eq!(ov_res.status(), StatusCode::OK);
        let ov: serde_json::Value = serde_json::from_str(&read_text(ov_res).await).unwrap();

        // Listening assertions: 9 recorded + 12 external = 21 total plays
        assert_eq!(ov["listening"]["recorded_plays"], 9);
        assert_eq!(ov["listening"]["external_plays"], 12);
        assert_eq!(ov["listening"]["total_plays"], 21);
        assert_eq!(ov["listening"]["hours"].as_array().unwrap().len(), 24);
        assert_eq!(ov["listening"]["dow"].as_array().unwrap().len(), 7);
        assert!(ov["listening"]["hours"][23]["plays"].as_i64().unwrap() >= 4);

        // Rising obsessions must include Burial (>200% velocity)
        let obs = ov["listening"]["rising_obsessions"].as_array().unwrap();
        assert!(obs.iter().any(|o| o["artist"] == "Burial" && o["velocity_pct"].as_f64().unwrap() > 200.0));

        // Recently forgotten must include Portishead
        let forgotten = ov["listening"]["recently_forgotten"].as_array().unwrap();
        assert!(forgotten.iter().any(|f| f["artist"] == "Portishead"));

        // Full-album vs track-jumper session detection
        assert_eq!(ov["listening"]["album_vs_track_ratio"]["full_album_sessions"], 1);
        assert_eq!(ov["listening"]["album_vs_track_ratio"]["classification"], "full_album");

        // Collector metrics assertions
        assert_eq!(ov["collector"]["upgrades_completed"]["total_upgrades"], 1);
        assert_eq!(ov["collector"]["fakes_blocked"]["rejected_hashes_count"], 2);
        assert_eq!(ov["collector"]["fakes_blocked"]["peer_fake_strikes_total"], 3);
        assert_eq!(ov["collector"]["corrupted_files_healed"]["healed_count"], 1);
        assert_eq!(ov["collector"]["sonic_averages"]["hires_pct"], 80.0);
        assert_eq!(ov["collector"]["sonic_averages"]["lossless_pct"], 80.0);
        assert!(ov["collector"]["sonic_averages"]["avg_dr14"].as_f64().unwrap() > 10.0);

        // Decade curve must contain 1990 and 2000
        let eras = ov["collector"]["era_curve"].as_array().unwrap();
        assert!(eras.iter().any(|e| e["decade"] == 1990 && e["label"] == "1990s"));
        assert!(eras.iter().any(|e| e["decade"] == 2000 && e["label"] == "2000s"));

        // Collaborator MVP must detect Four Tet from "(feat. Four Tet)"
        let collabs = ov["collector"]["collaborator_mvp"].as_array().unwrap();
        assert!(collabs.iter().any(|c| c["artist"] == "Four Tet"));

        // BPM arc by hour must have hour 23 avg_bpm = 134.0
        assert_eq!(ov["collector"]["has_bpm_data"], true);
        assert_eq!(ov["collector"]["bpm_energy_by_hour"][23]["avg_bpm"], 134.0);

        // 2. Quick-dig at hour 23 returns Late Night Rotation with Burial
        let qd_res = app
            .clone()
            .oneshot(make_req(Method::GET, "/api/v1/stats/quick-dig?hour=23", lo, vec![], None))
            .await
            .unwrap();
        assert_eq!(qd_res.status(), StatusCode::OK);
        let qd: serde_json::Value = serde_json::from_str(&read_text(qd_res).await).unwrap();
        assert_eq!(qd["vibe_label"], "Late Night Rotation");
        let suggs = qd["suggestions"].as_array().unwrap();
        assert!(!suggs.is_empty());
        assert_eq!(suggs[0]["artist"], "Burial");

        // 3. ListenBrainz JSON export
        let lb_res = app
            .clone()
            .oneshot(make_req(
                Method::GET,
                "/api/v1/stats/export?format=listenbrainz_json",
                lo,
                vec![],
                None,
            ))
            .await
            .unwrap();
        assert_eq!(lb_res.status(), StatusCode::OK);
        let lb_json: serde_json::Value = serde_json::from_str(&read_text(lb_res).await).unwrap();
        let lb_arr = lb_json.as_array().unwrap();
        assert_eq!(lb_arr.len(), 9);
        assert!(lb_arr[0]["listened_at"].is_i64());
        assert!(lb_arr[0]["track_metadata"]["artist_name"].is_string());
        assert!(lb_arr[0]["track_metadata"]["track_name"].is_string());
        assert_eq!(
            lb_arr[0]["track_metadata"]["additional_info"]["media_player"],
            "Crate"
        );

        // 4. CSV export
        let csv_res = app
            .oneshot(make_req(
                Method::GET,
                "/api/v1/stats/export?format=csv",
                lo,
                vec![],
                None,
            ))
            .await
            .unwrap();
        assert_eq!(csv_res.status(), StatusCode::OK);
        let csv_text = read_text(csv_res).await;
        let lines: Vec<&str> = csv_text.lines().collect();
        assert_eq!(lines.len(), 10); // 1 header + 9 valid non-loop plays
        assert!(lines[0].starts_with("played_at,played_at_iso,artist_name,"));
        assert!(csv_text.contains("Burial"));
        assert!(csv_text.contains("Portishead"));
    }

    #[tokio::test]
    async fn rising_obsessions_differentiates_play_volumes_without_flat_643_bug() {
        let state = test_stats_state();
        let now = Utc::now().timestamp();
        let recent_ts = now - 2 * 86_400;

        state
            .db
            .run(move |conn| {
                // Two brand-new artists with 0 prior plays but DIFFERENT recent play volumes (4 vs 12)
                for i in 0..4 {
                    record_play_event_detailed(
                        conn,
                        &PlayEventInput {
                            track_title: format!("Track A {}", i),
                            artist_name: "Artist Four".to_string(),
                            listen_duration_ms: Some(180_000),
                            track_duration_ms: Some(200_000),
                            played_at: Some(recent_ts + i * 300),
                            ..Default::default()
                        },
                        recent_ts + i * 300,
                    )?;
                }
                for i in 0..12 {
                    record_play_event_detailed(
                        conn,
                        &PlayEventInput {
                            track_title: format!("Track B {}", i),
                            artist_name: "Artist Twelve".to_string(),
                            listen_duration_ms: Some(180_000),
                            track_duration_ms: Some(200_000),
                            played_at: Some(recent_ts + 5000 + i * 300),
                            ..Default::default()
                        },
                        recent_ts + 5000 + i * 300,
                    )?;
                }
                Ok(())
            })
            .await
            .unwrap();

        let ov = state
            .db
            .run_read(move |conn| compute_stats_overview_db(conn, Some("all"), now))
            .await
            .unwrap();

        let obs = &ov.listening.rising_obsessions;
        let a4 = obs.iter().find(|o| o.artist == "Artist Four").expect("Artist Four");
        let a12 = obs.iter().find(|o| o.artist == "Artist Twelve").expect("Artist Twelve");
        assert!(
            a12.velocity_pct > a4.velocity_pct,
            "12-play obsession ({}) must strictly outrank 4-play obsession ({})",
            a12.velocity_pct,
            a4.velocity_pct
        );
        assert!(
            (a4.velocity_pct - 642.9).abs() > 1.0 && (a12.velocity_pct - 642.9).abs() > 1.0,
            "must never stamp flat synthetic 642.9% velocity"
        );
        assert_eq!(a4.baseline_14d_avg, 0.0);
    }
}
