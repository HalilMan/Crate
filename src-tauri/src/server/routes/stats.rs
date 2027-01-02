use crate::db::telemetry::normalize_affinity_key;
use crate::server::is_direct_local_request;
use crate::server::routes::audit::OptionalPeerAddr;
use crate::server::state::{ApiError, AppState};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Local, Timelike, Utc};
use regex::Regex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::OnceLock;

const PROTECTED_ARTIST_NAMES: &[&str] = &[
    "tyler, the creator",
    "earth, wind & fire",
    "crosby, stills & nash",
    "crosby, stills, nash & young",
    "peter, paul and mary",
    "emerson, lake & palmer",
    "blood, sweat & tears",
    "black country, new road",
    "simon & garfunkel",
    "hall & oates",
    "daryl hall & john oates",
    "mumford & sons",
    "of monsters and men",
    "above & beyond",
    "coheed and cambria",
    "tears for fears",
    "belle and sebastian",
    "run the jewels",
    "florence + the machine",
    "nick cave & the bad seeds",
    "tom petty & the heartbreakers",
    "echo & the bunnymen",
    "kool & the gang",
    "hootie & the blowfish",
    "brooks & dunn",
    "angus & julia stone",
    "chase & status",
    "sly & the family stone",
    "bob marley & the wailers",
    "tegan and sara",
];

fn require_direct_local(
    peer: Option<SocketAddr>,
    headers: &HeaderMap,
    server_port: u16,
) -> Result<(), Response> {
    if is_direct_local_request(peer, headers, server_port) {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "local_only",
                "message": "Genre alias mutations are restricted to direct local loopback requests"
            })),
        )
            .into_response())
    }
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn format_utc_date(ts: i64) -> String {
    DateTime::from_timestamp(ts, 0)
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

fn format_utc_month(ts: i64) -> String {
    DateTime::from_timestamp(ts, 0)
        .map(|dt| dt.format("%Y-%m").to_string())
        .unwrap_or_else(|| "1970-01".to_string())
}

fn parse_range_cutoff(raw: Option<&str>, now_ts: i64) -> (&'static str, Option<i64>) {
    match raw.unwrap_or("all").trim().to_ascii_lowercase().as_str() {
        "7d" | "7" | "week" => ("7d", Some(now_ts - 7 * 86_400)),
        "30d" | "30" | "month" => ("30d", Some(now_ts - 30 * 86_400)),
        "year" | "365d" | "1y" => ("year", Some(now_ts - 365 * 86_400)),
        _ => ("all", None),
    }
}

fn title_feat_paren_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^\)\]]+)[\)\]]").unwrap()
    })
}

fn title_feat_inline_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\s+(?:feat\.?|ft\.?|featuring)\s+([^\(\[\)\]]+)").unwrap())
}

fn artist_feat_split_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\s+(?:feat\.?|ft\.?|featuring|with)\s+").unwrap())
}

fn credit_delim_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\s*(?:,|;|/|\s+&\s+|\s+x\s+|\s+×\s+|\s+and\s+)\s*").unwrap())
}

fn primary_delim_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\s*(?:;|\s+&\s+|\s+x\s+|\s+×\s+)\s*").unwrap())
}

fn clean_credit_name(raw: &str) -> String {
    let trimmed = raw
        .trim_matches(|c: char| {
            c.is_whitespace() || matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | '&' | '+' | '-' | '–' | '—')
        })
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    trimmed
}

fn is_protected_artist(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    PROTECTED_ARTIST_NAMES.iter().any(|p| *p == lower)
}

fn split_credit_chunk(raw: &str, aggressive: bool) -> Vec<String> {
    let cleaned = clean_credit_name(raw);
    if cleaned.is_empty() {
        return Vec::new();
    }
    if is_protected_artist(&cleaned) {
        return vec![cleaned];
    }
    let mut out = Vec::new();
    for (idx, part) in artist_feat_split_regex().split(&cleaned).enumerate() {
        let p = clean_credit_name(part);
        if p.is_empty() {
            continue;
        }
        if is_protected_artist(&p) {
            out.push(p);
            continue;
        }
        let pieces: Vec<&str> = if idx > 0 || aggressive {
            credit_delim_regex().split(&p).collect()
        } else {
            primary_delim_regex().split(&p).collect()
        };
        for piece in pieces {
            let c = clean_credit_name(piece);
            if !c.is_empty() {
                out.push(c);
            }
        }
    }
    out
}

/// Extracts `(primary_artist, collaborators)` from an artist string and track title.
pub fn extract_collaborators(artist_raw: &str, title_raw: &str) -> (String, Vec<String>) {
    let mut seen: HashSet<String> = HashSet::new();
    let mut all: Vec<String> = Vec::new();

    let mut push_unique = |name: String| {
        let cleaned = clean_credit_name(&name);
        if cleaned.is_empty() {
            return;
        }
        let key = normalize_affinity_key(&cleaned);
        if key.is_empty() || !seen.insert(key) {
            return;
        }
        all.push(cleaned);
    };

    for piece in split_credit_chunk(artist_raw, false) {
        push_unique(piece);
    }

    let mut found_paren = false;
    for cap in title_feat_paren_regex().captures_iter(title_raw) {
        if let Some(m) = cap.get(1) {
            found_paren = true;
            for piece in split_credit_chunk(m.as_str(), true) {
                push_unique(piece);
            }
        }
    }
    if !found_paren {
        for cap in title_feat_inline_regex().captures_iter(title_raw) {
            if let Some(m) = cap.get(1) {
                for piece in split_credit_chunk(m.as_str(), true) {
                    push_unique(piece);
                }
            }
        }
    }

    let primary = all
        .first()
        .cloned()
        .unwrap_or_else(|| clean_credit_name(artist_raw));
    let collaborators = if all.len() > 1 {
        all.into_iter().skip(1).collect()
    } else {
        Vec::new()
    };
    (primary, collaborators)
}

#[derive(Debug, Deserialize)]
pub struct StatsOverviewQuery {
    #[serde(default)]
    pub range: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopArtistStat {
    pub artist_key: String,
    pub artist_name: String,
    pub artist: String,
    pub local_artist_id: Option<i64>,
    pub play_count: i64,
    pub recorded_plays: i64,
    pub external_plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopAlbumStat {
    pub album_key: String,
    pub album_title: String,
    pub artist_name: String,
    pub artist: String,
    pub album_id: Option<i64>,
    pub cover_url: Option<String>,
    pub play_count: i64,
    pub recorded_plays: i64,
    pub external_plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopTrackStat {
    pub track_title: String,
    pub artist_name: String,
    pub artist: String,
    pub album_title: String,
    pub track_id: Option<i64>,
    pub album_id: Option<i64>,
    pub cover_url: Option<String>,
    pub play_count: i64,
    pub recorded_plays: i64,
    pub external_plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ListeningHourBucket {
    pub hour: u32,
    pub plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ListeningDowBucket {
    pub dow: u32,
    pub label: String,
    pub plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RisingObsessionStat {
    pub artist_key: String,
    pub artist_name: String,
    pub artist: String,
    pub local_artist_id: Option<i64>,
    pub plays_14d: i64,
    pub plays_90d: i64,
    pub baseline_14d_avg: f64,
    pub velocity_pct: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecentlyForgottenStat {
    pub artist_key: String,
    pub artist_name: String,
    pub artist: String,
    pub local_artist_id: Option<i64>,
    pub total_plays: i64,
    pub last_played_at: i64,
    pub days_since_last_play: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AlbumVsTrackRatio {
    pub full_album_sessions: i64,
    pub track_jumper_sessions: i64,
    pub total_sessions: i64,
    pub full_album_ratio_pct: f64,
    pub track_jumper_ratio_pct: f64,
    pub classification: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MonthlyTopArtistStat {
    pub month: String,
    pub artist_key: String,
    pub artist_name: String,
    pub artist: String,
    pub local_artist_id: Option<i64>,
    pub play_count: i64,
    pub total_duration_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ListeningStats {
    pub total_plays: i64,
    pub recorded_plays: i64,
    pub external_plays: i64,
    pub all_time_external_plays: i64,
    pub total_duration_ms: i64,
    pub total_listening_minutes: f64,
    pub unique_artists: i64,
    pub unique_albums: i64,
    pub unique_tracks: i64,
    pub top_artists: Vec<TopArtistStat>,
    pub top_albums: Vec<TopAlbumStat>,
    pub top_tracks: Vec<TopTrackStat>,
    pub hours: Vec<ListeningHourBucket>,
    pub dow: Vec<ListeningDowBucket>,
    pub rising_obsessions: Vec<RisingObsessionStat>,
    pub recently_forgotten: Vec<RecentlyForgottenStat>,
    pub album_vs_track_ratio: AlbumVsTrackRatio,
    pub monthly_top_artists: Vec<MonthlyTopArtistStat>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MonthlyGrowthPoint {
    pub month: String,
    pub tracks_added: i64,
    pub cumulative_tracks: i64,
    pub bytes_added: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LibraryGrowthStats {
    pub total_artists: i64,
    pub total_albums: i64,
    pub total_tracks: i64,
    pub total_size_bytes: i64,
    pub monthly_additions: Vec<MonthlyGrowthPoint>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MonthlyCountPoint {
    pub month: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpgradeLedgerEntry {
    pub job_id: String,
    pub artist: String,
    pub album: String,
    pub title: String,
    pub imported_path: Option<String>,
    pub imported_at: i64,
    pub codec: Option<String>,
    pub quality_tier: Option<String>,
    pub bit_depth: Option<i64>,
    pub sample_rate: Option<i64>,
    pub album_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpgradesCompletedStats {
    pub total_upgrades: i64,
    pub timeline: Vec<MonthlyCountPoint>,
    pub recent_ledger: Vec<UpgradeLedgerEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FakesBlockedStats {
    pub total_fakes_blocked: i64,
    pub rejected_hashes_count: i64,
    pub peer_fake_strikes_total: i64,
    pub peer_fake_count_total: i64,
    pub shadow_banned_peers: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CorruptedHealedStats {
    pub healed_count: i64,
    pub currently_corrupted_count: i64,
    pub verified_ok_count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SonicAveragesStats {
    pub avg_dr14: Option<f64>,
    pub avg_lufs: Option<f64>,
    pub avg_true_peak_db: Option<f64>,
    pub hires_pct: f64,
    pub lossless_pct: f64,
    pub hires_tracks: i64,
    pub lossless_tracks: i64,
    pub measured_dr_tracks: i64,
    pub measured_lufs_tracks: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct EraDecadeStat {
    pub decade: i64,
    pub label: String,
    pub album_count: i64,
    pub track_count: i64,
    pub play_count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct GenreStat {
    pub genre: String,
    pub track_count: i64,
    pub album_count: i64,
    pub play_count: i64,
    pub raw_variants: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CollaboratorMvpStat {
    pub artist: String,
    pub artist_key: String,
    pub local_artist_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    pub collaboration_tracks: i64,
    pub total_plays: i64,
    pub co_credited_with: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BpmHourStat {
    pub hour: u32,
    pub avg_bpm: Option<f64>,
    pub min_bpm: Option<f64>,
    pub max_bpm: Option<f64>,
    pub sample_count: i64,
    pub dominant_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CollectorStats {
    pub library_growth: LibraryGrowthStats,
    pub upgrades_completed: UpgradesCompletedStats,
    pub fakes_blocked: FakesBlockedStats,
    pub corrupted_files_healed: CorruptedHealedStats,
    pub sonic_averages: SonicAveragesStats,
    pub era_curve: Vec<EraDecadeStat>,
    pub top_genres: Vec<GenreStat>,
    pub collaborator_mvp: Vec<CollaboratorMvpStat>,
    pub bpm_energy_by_hour: Vec<BpmHourStat>,
    pub has_bpm_data: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatsOverviewResponse {
    pub range: String,
    pub generated_at: i64,
    pub listening: ListeningStats,
    pub collector: CollectorStats,
}

fn load_local_artist_lookup(conn: &Connection) -> anyhow::Result<HashMap<String, (i64, String)>> {
    let mut map = HashMap::new();
    let mut stmt = conn.prepare("SELECT id, display_name FROM local_artists")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
    for (id, name) in rows.flatten() {
        let key = normalize_affinity_key(&name);
        if !key.is_empty() {
            map.entry(key).or_insert((id, name));
        }
    }
    Ok(map)
}

fn load_rising_obsessions(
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

fn compute_stats_overview_db(
    conn: &mut Connection,
    range_raw: Option<&str>,
    now_ts: i64,
) -> anyhow::Result<StatsOverviewResponse> {
    let (range_label, cutoff_ts) = parse_range_cutoff(range_raw, now_ts);
    let include_external = cutoff_ts.is_none();
    let cutoff_val = cutoff_ts.unwrap_or(0);
    let cutoff_date = cutoff_ts.map(format_utc_date);

    let local_artists = load_local_artist_lookup(conn)?;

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

    // --- COLLECTOR & MASTERING STATS ---

    // 11. Library Growth
    let (total_artists, total_albums, total_tracks, total_size_bytes): (i64, i64, i64, i64) =
        conn.query_row(
            "SELECT
                (SELECT COUNT(*) FROM local_artists),
                (SELECT COUNT(*) FROM local_albums),
                (SELECT COUNT(*) FROM local_tracks),
                (SELECT COALESCE(SUM(file_size), 0) FROM local_tracks)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )?;

    let mut growth_by_month: BTreeMap<String, (i64, i64)> = BTreeMap::new();
    {
        let mut stmt = conn.prepare("SELECT mtime, file_size FROM local_tracks WHERE mtime > 0")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?;
        for (mtime, sz) in rows.flatten() {
            let ym = format_utc_month(mtime);
            let entry = growth_by_month.entry(ym).or_insert((0, 0));
            entry.0 += 1;
            entry.1 += sz;
        }
    }
    let mut cumulative_tracks: i64 = 0;
    let monthly_additions: Vec<MonthlyGrowthPoint> = growth_by_month
        .into_iter()
        .map(|(month, (tracks_added, bytes_added))| {
            cumulative_tracks += tracks_added;
            MonthlyGrowthPoint {
                month,
                tracks_added,
                cumulative_tracks,
                bytes_added,
            }
        })
        .collect();

    let library_growth = LibraryGrowthStats {
        total_artists,
        total_albums,
        total_tracks,
        total_size_bytes,
        monthly_additions,
    };

    // 12. Upgrades Completed (MP3 -> Verified FLAC timeline + recent upgrade ledger)
    let upgrades_completed = {
        let mut timeline_map: BTreeMap<String, i64> = BTreeMap::new();
        let mut recent_ledger: Vec<UpgradeLedgerEntry> = Vec::new();
        let mut total_upgrades: i64 = 0;

        let mut stmt = conn.prepare(
            "SELECT dj.id, dj.target_artist, dj.target_album, dj.target_track,
                    COALESCE(ih.imported_path, dj.imported_path) AS imp_path,
                    COALESCE(ih.imported_at, dj.updated_at) AS imp_at,
                    lt.codec, lt.quality_tier, lt.bit_depth, lt.sample_rate, lt.album_id
             FROM download_jobs dj
             LEFT JOIN import_history ih ON ih.job_id = dj.id
             LEFT JOIN local_tracks lt ON lt.file_path = COALESCE(ih.imported_path, dj.imported_path)
             WHERE dj.replace_local_track_id IS NOT NULL
               AND dj.status = 'completed'
             ORDER BY imp_at DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(UpgradeLedgerEntry {
                job_id: r.get(0)?,
                artist: r.get(1)?,
                album: r.get(2)?,
                title: r.get(3)?,
                imported_path: r.get(4)?,
                imported_at: r.get(5)?,
                codec: r.get(6)?,
                quality_tier: r.get(7)?,
                bit_depth: r.get(8)?,
                sample_rate: r.get(9)?,
                album_id: r.get(10)?,
            })
        })?;
        for entry in rows.flatten() {
            total_upgrades += 1;
            let ym = format_utc_month(entry.imported_at);
            *timeline_map.entry(ym).or_insert(0) += 1;
            if recent_ledger.len() < 25 {
                recent_ledger.push(entry);
            }
        }
        let timeline: Vec<MonthlyCountPoint> = timeline_map
            .into_iter()
            .map(|(month, count)| MonthlyCountPoint { month, count })
            .collect();
        UpgradesCompletedStats {
            total_upgrades,
            timeline,
            recent_ledger,
        }
    };

    // 13. Fakes Blocked
    let fakes_blocked = {
        let rejected_hashes_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM rejected_file_hashes", [], |r| r.get(0))
            .unwrap_or(0);
        let (peer_fake_strikes_total, peer_fake_count_total, shadow_banned_peers): (i64, i64, i64) =
            conn.query_row(
                "SELECT COALESCE(SUM(fake_strikes), 0),
                        COALESCE(SUM(fake_count), 0),
                        COALESCE(SUM(CASE WHEN shadow_banned != 0 THEN 1 ELSE 0 END), 0)
                 FROM peer_reputation",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap_or((0, 0, 0));
        // Count only actual verified fake blocks (rejected file hashes & peer fake strikes),
        // excluding legacy pre-v2.5.0 `peer_reputation.fake_count` noise.
        let total_fakes_blocked = rejected_hashes_count.max(peer_fake_strikes_total);
        FakesBlockedStats {
            total_fakes_blocked,
            rejected_hashes_count,
            peer_fake_strikes_total,
            peer_fake_count_total,
            shadow_banned_peers,
        }
    };

    // 14. Corrupted Files Healed
    let corrupted_files_healed = {
        let currently_corrupted_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM local_tracks
                 WHERE COALESCE(integrity_status, '') IN ('corrupt', 'md5_mismatch', 'truncated')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let verified_ok_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM local_tracks WHERE integrity_status = 'ok'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let healed_via_jobs: i64 = conn
            .query_row(
                "SELECT COUNT(*)
                 FROM download_jobs dj
                 LEFT JOIN local_tracks lt ON lt.file_path = dj.imported_path
                 WHERE dj.replace_local_track_id IS NOT NULL
                   AND dj.replace_reason = 'corrupt_heal'
                   AND dj.status = 'completed'
                   AND (lt.integrity_status = 'ok'
                        OR COALESCE(dj.forensics_json, '') LIKE '%\"integrity_status\":\"ok\"%')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let healed_via_undo: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM library_undo_log
                 WHERE LOWER(action_type) LIKE '%corrupt%' OR LOWER(action_type) LIKE '%heal%'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        CorruptedHealedStats {
            healed_count: healed_via_jobs + healed_via_undo,
            currently_corrupted_count,
            verified_ok_count,
        }
    };

    // 15. Sonic Averages
    let sonic_averages = {
        let (avg_dr14, avg_lufs, avg_true_peak_db, measured_dr_tracks, measured_lufs_tracks): (
            Option<f64>,
            Option<f64>,
            Option<f64>,
            i64,
            i64,
        ) = conn.query_row(
            "SELECT
                AVG(CASE
                    WHEN dr_score IS NOT NULL
                     AND dr_score >= 0.5
                     AND dr_score <= 40.0
                     AND COALESCE(integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')
                    THEN dr_score
                END),
                AVG(CASE
                    WHEN lufs IS NOT NULL
                     AND lufs > -70.0
                     AND lufs < 0.0
                     AND COALESCE(integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')
                    THEN lufs
                END),
                AVG(CASE
                    WHEN true_peak_db IS NOT NULL
                     AND true_peak_db > -70.0
                     AND true_peak_db < 24.0
                     AND COALESCE(integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')
                    THEN true_peak_db
                END),
                SUM(CASE
                    WHEN dr_score IS NOT NULL
                     AND dr_score >= 0.5
                     AND dr_score <= 40.0
                     AND COALESCE(integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')
                    THEN 1 ELSE 0
                END),
                SUM(CASE
                    WHEN lufs IS NOT NULL
                     AND lufs > -70.0
                     AND lufs < 0.0
                     AND COALESCE(integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')
                    THEN 1 ELSE 0
                END)
             FROM local_tracks",
            [],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                    r.get::<_, Option<i64>>(4)?.unwrap_or(0),
                ))
            },
        )?;
        let (hires_tracks, lossless_tracks): (i64, i64) = conn.query_row(
            "SELECT
                COALESCE(SUM(CASE
                    WHEN quality_tier = 'hires_verified'
                         OR (COALESCE(bit_depth, 0) >= 24 AND COALESCE(sample_rate, 0) > 48000)
                    THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE
                    WHEN LOWER(codec) IN ('flac', 'wav', 'alac', 'aiff')
                         OR (LOWER(codec) = 'm4a' AND bit_depth IS NOT NULL)
                    THEN 1 ELSE 0 END), 0)
             FROM local_tracks",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let hires_pct = if total_tracks > 0 {
            round1(hires_tracks as f64 * 100.0 / total_tracks as f64)
        } else {
            0.0
        };
        let lossless_pct = if total_tracks > 0 {
            round1(lossless_tracks as f64 * 100.0 / total_tracks as f64)
        } else {
            0.0
        };
        SonicAveragesStats {
            avg_dr14: avg_dr14.map(round2),
            avg_lufs: avg_lufs.map(round2),
            avg_true_peak_db: avg_true_peak_db.map(round2),
            hires_pct,
            lossless_pct,
            hires_tracks,
            lossless_tracks,
            measured_dr_tracks,
            measured_lufs_tracks,
        }
    };

    // 16. Era / Decade Curve (grouped by (year / 10) * 10)
    let era_curve = {
        let mut decade_map: BTreeMap<i64, (i64, i64, i64)> = BTreeMap::new();
        let mut stmt = conn.prepare(
            "SELECT (al.release_year / 10) * 10 AS decade,
                    COUNT(DISTINCT al.id) AS alb_cnt,
                    COUNT(t.id) AS trk_cnt,
                    COALESCE(SUM(t.external_play_count), 0) AS ext_plays
             FROM local_albums al
             LEFT JOIN local_tracks t ON t.album_id = al.id
             WHERE al.release_year IS NOT NULL AND al.release_year BETWEEN 1900 AND 2099
             GROUP BY decade
             ORDER BY decade ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for (decade, alb_cnt, trk_cnt, ext_plays) in rows.flatten() {
            decade_map.insert(decade, (alb_cnt, trk_cnt, ext_plays));
        }

        // Add valid play_events plays linked to albums with release_year
        let mut pe_stmt = conn.prepare(
            "SELECT (al.release_year / 10) * 10 AS decade, COUNT(*)
             FROM play_events pe
             LEFT JOIN local_tracks lt ON lt.id = pe.local_track_id
             JOIN local_albums al ON al.id = COALESCE(pe.local_album_id, lt.album_id)
             WHERE pe.is_passive_loop = 0
               AND pe.played_at >= ?1
               AND al.release_year IS NOT NULL
               AND al.release_year BETWEEN 1900 AND 2099
             GROUP BY decade",
        )?;
        let pe_rows = pe_stmt.query_map(params![cutoff_val], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })?;
        for (decade, plays) in pe_rows.flatten() {
            let entry = decade_map.entry(decade).or_insert((0, 0, 0));
            entry.2 += plays;
        }

        decade_map
            .into_iter()
            .map(|(decade, (album_count, track_count, play_count))| EraDecadeStat {
                decade,
                label: format!("{}s", decade),
                album_count,
                track_count,
                play_count,
            })
            .collect::<Vec<_>>()
    };

    // 17. Canonical Top Genres (joined via genre_aliases)
    let top_genres = {
        let mut genre_plays_by_track: HashMap<i64, i64> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT local_track_id, COUNT(*)
                 FROM play_events
                 WHERE is_passive_loop = 0 AND played_at >= ?1 AND local_track_id IS NOT NULL
                 GROUP BY local_track_id",
            )?;
            let rows = stmt.query_map(params![cutoff_val], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?;
            for (tid, cnt) in rows.flatten() {
                genre_plays_by_track.insert(tid, cnt);
            }
        }

        struct GenreAcc {
            canonical: String,
            track_count: i64,
            album_ids: HashSet<i64>,
            play_count: i64,
            raw_variants: HashSet<String>,
        }
        let mut alias_map: HashMap<String, String> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT TRIM(raw_genre), TRIM(canonical_genre) FROM genre_aliases",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for (raw, canon) in rows.flatten() {
                if !raw.is_empty() && !canon.is_empty() {
                    alias_map.insert(raw.to_ascii_lowercase(), canon);
                }
            }
        }

        let mut gmap: HashMap<String, GenreAcc> = HashMap::new();
        let mut stmt = conn.prepare(
            "SELECT t.id, t.album_id, t.genre, t.external_play_count
             FROM local_tracks t
             WHERE t.genre IS NOT NULL AND TRIM(t.genre) != ''",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for (tid, alb_id, raw_genre_str, ext_plays) in rows.flatten() {
            let pe_plays = genre_plays_by_track.get(&tid).copied().unwrap_or(0);
            let total_p = pe_plays + if include_external { ext_plays } else { 0 };
            let mut seen_for_track: HashSet<String> = HashSet::new();
            for part in raw_genre_str.split(';') {
                let trimmed = part.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let lookup_key = trimmed.to_ascii_lowercase();
                let canon_g = alias_map
                    .get(&lookup_key)
                    .cloned()
                    .unwrap_or_else(|| trimmed.to_string());
                let key = canon_g.to_ascii_lowercase();
                let acc = gmap.entry(key.clone()).or_insert_with(|| GenreAcc {
                    canonical: canon_g,
                    track_count: 0,
                    album_ids: HashSet::new(),
                    play_count: 0,
                    raw_variants: HashSet::new(),
                });
                acc.raw_variants.insert(trimmed.to_string());
                if seen_for_track.insert(key) {
                    acc.track_count += 1;
                    acc.album_ids.insert(alb_id);
                    acc.play_count += total_p;
                }
            }
        }

        let mut list: Vec<GenreStat> = gmap
            .into_values()
            .map(|acc| {
                let mut variants: Vec<String> = acc.raw_variants.into_iter().collect();
                variants.sort();
                GenreStat {
                    genre: acc.canonical,
                    track_count: acc.track_count,
                    album_count: acc.album_ids.len() as i64,
                    play_count: acc.play_count,
                    raw_variants: variants,
                }
            })
            .collect();
        // Sort strictly by track_count descending so bar lengths always match row order
        list.sort_by(|a, b| {
            b.track_count
                .cmp(&a.track_count)
                .then_with(|| b.play_count.cmp(&a.play_count))
                .then_with(|| a.genre.cmp(&b.genre))
        });
        list.truncate(20);
        list
    };

    // 18. Collaborator MVP Graph (parsed from local_tracks credits & titles)
    let collaborator_mvp = {
        let mut pe_by_track: HashMap<i64, i64> = HashMap::new();
        {
            let mut stmt = conn.prepare(
                "SELECT local_track_id, COUNT(*)
                 FROM play_events
                 WHERE is_passive_loop = 0 AND played_at >= ?1 AND local_track_id IS NOT NULL
                 GROUP BY local_track_id",
            )?;
            let rows = stmt.query_map(params![cutoff_val], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })?;
            for (tid, cnt) in rows.flatten() {
                pe_by_track.insert(tid, cnt);
            }
        }

        struct CollabAcc {
            display: String,
            tracks: i64,
            plays: i64,
            co_artists: HashMap<String, i64>,
        }
        let mut cmap: HashMap<String, CollabAcc> = HashMap::new();

        let mut stmt = conn.prepare(
            "SELECT t.id, ar.display_name, t.title, t.external_play_count
             FROM local_tracks t
             JOIN local_artists ar ON ar.id = t.artist_id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for (tid, primary_raw, title, ext_plays) in rows.flatten() {
            let (primary, collabs) = extract_collaborators(&primary_raw, &title);
            if collabs.is_empty() {
                continue;
            }
            let track_plays =
                pe_by_track.get(&tid).copied().unwrap_or(0) + if include_external { ext_plays } else { 0 };
            for collab in collabs {
                let ckey = normalize_affinity_key(&collab);
                if ckey.is_empty() || ckey == normalize_affinity_key(&primary) {
                    continue;
                }
                let entry = cmap.entry(ckey).or_insert_with(|| CollabAcc {
                    display: collab,
                    tracks: 0,
                    plays: 0,
                    co_artists: HashMap::new(),
                });
                entry.tracks += 1;
                entry.plays += track_plays;
                if !primary.is_empty() {
                    *entry.co_artists.entry(primary.clone()).or_insert(0) += 1;
                }
            }
        }

        let mut list: Vec<CollaboratorMvpStat> = cmap
            .into_iter()
            .map(|(ckey, acc)| {
                let mut partners: Vec<(String, i64)> = acc.co_artists.into_iter().collect();
                partners.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
                let co_credited_with: Vec<String> =
                    partners.into_iter().take(5).map(|(name, _)| name).collect();
                let local_artist_id = local_artists.get(&ckey).map(|(id, _)| *id);
                CollaboratorMvpStat {
                    artist: acc.display,
                    artist_key: ckey,
                    local_artist_id,
                    image_url: None,
                    collaboration_tracks: acc.tracks,
                    total_plays: acc.plays,
                    co_credited_with,
                }
            })
            .collect();
        list.sort_by(|a, b| {
            b.collaboration_tracks
                .cmp(&a.collaboration_tracks)
                .then_with(|| b.total_plays.cmp(&a.total_plays))
                .then_with(|| a.artist.cmp(&b.artist))
        });
        list.truncate(15);
        list
    };

    // 19. BPM / Energy Arc by Hour (when Noctis BPM data is present)
    let (bpm_energy_by_hour, has_bpm_data) = {
        let mut buckets: Vec<(Vec<f64>, HashMap<String, i64>)> =
            (0..24).map(|_| (Vec::new(), HashMap::new())).collect();
        let mut stmt = conn.prepare(
            "SELECT CAST(strftime('%H', pe.played_at_iso) AS INTEGER) AS hr,
                    lt.bpm,
                    lt.musical_key
             FROM play_events pe
             JOIN local_tracks lt ON lt.id = pe.local_track_id
             WHERE pe.is_passive_loop = 0
               AND pe.played_at >= ?1
               AND LENGTH(pe.played_at_iso) >= 13
               AND lt.bpm IS NOT NULL
               AND lt.bpm > 0",
        )?;
        let rows = stmt.query_map(params![cutoff_val], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, f64>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?;
        let mut any_bpm = false;
        for (hr, bpm, mkey) in rows.flatten() {
            if (0..24).contains(&hr) && bpm.is_finite() && bpm > 0.0 {
                any_bpm = true;
                let slot = &mut buckets[hr as usize];
                slot.0.push(bpm);
                if let Some(k) = mkey.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    *slot.1.entry(k.to_string()).or_insert(0) += 1;
                }
            }
        }

        // Also check if any local_tracks carry Noctis BPM even if not yet played with local_track_id
        if !any_bpm {
            let bpm_tracks: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM local_tracks WHERE bpm IS NOT NULL AND bpm > 0",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            any_bpm = bpm_tracks > 0;
        }

        let arc: Vec<BpmHourStat> = buckets
            .into_iter()
            .enumerate()
            .map(|(h, (vals, key_counts))| {
                if vals.is_empty() {
                    BpmHourStat {
                        hour: h as u32,
                        avg_bpm: None,
                        min_bpm: None,
                        max_bpm: None,
                        sample_count: 0,
                        dominant_key: None,
                    }
                } else {
                    let sum: f64 = vals.iter().sum();
                    let min = vals.iter().copied().fold(f64::INFINITY, f64::min);
                    let max = vals.iter().copied().fold(f64::NEG_INFINITY, f64::max);
                    let dominant_key = key_counts
                        .into_iter()
                        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)))
                        .map(|(k, _)| k);
                    BpmHourStat {
                        hour: h as u32,
                        avg_bpm: Some(round1(sum / vals.len() as f64)),
                        min_bpm: Some(round1(min)),
                        max_bpm: Some(round1(max)),
                        sample_count: vals.len() as i64,
                        dominant_key,
                    }
                }
            })
            .collect();
        (arc, any_bpm)
    };

    Ok(StatsOverviewResponse {
        range: range_label.to_string(),
        generated_at: now_ts,
        listening: ListeningStats {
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
        },
        collector: CollectorStats {
            library_growth,
            upgrades_completed,
            fakes_blocked,
            corrupted_files_healed,
            sonic_averages,
            era_curve,
            top_genres,
            collaborator_mvp,
            bpm_energy_by_hour,
            has_bpm_data,
        },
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
#[derive(Debug, Deserialize)]
pub struct QuickDigQuery {
    #[serde(default)]
    pub hour: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuickDigSuggestion {
    pub title: String,
    pub subtitle: String,
    pub kind: String,
    pub vibe_label: String,
    pub query: String,
    pub artist: Option<String>,
    pub artist_id: Option<i64>,
    pub album_id: Option<i64>,
    pub genre: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct QuickDigResponse {
    pub hour: u32,
    pub vibe_label: String,
    pub suggestions: Vec<QuickDigSuggestion>,
}

fn time_of_day_window(hour: u32) -> (&'static str, &'static [u32]) {
    match hour % 24 {
        23 | 0..=4 => ("Late Night Rotation", &[22, 23, 0, 1, 2, 3, 4]),
        5..=11 => ("Morning Energy", &[5, 6, 7, 8, 9, 10, 11]),
        12..=16 => ("Afternoon Focus", &[12, 13, 14, 15, 16]),
        _ => ("Evening Wind-Down", &[17, 18, 19, 20, 21, 22]),
    }
}

fn compute_quick_dig_db(
    conn: &mut Connection,
    hour: u32,
    now_ts: i64,
) -> anyhow::Result<QuickDigResponse> {
    let clamped_hour = hour % 24;
    let (vibe_label, window_hours) = time_of_day_window(clamped_hour);
    let local_artists = load_local_artist_lookup(conn)?;

    let mut suggestions: Vec<QuickDigSuggestion> = Vec::new();
    let mut seen_artists: HashSet<String> = HashSet::new();

    // A. Time-of-day affinity from play_events using strftime('%H', played_at_iso)
    let hour_list: String = window_hours
        .iter()
        .map(|h| format!("'{:02}'", h))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT artist_key, MAX(artist_name), MAX(local_artist_id), MAX(local_album_id), COUNT(*) AS cnt
         FROM play_events
         WHERE is_passive_loop = 0
           AND TRIM(artist_key) != ''
           AND strftime('%H', played_at_iso) IN ({})
         GROUP BY artist_key
         ORDER BY cnt DESC, MAX(played_at) DESC
         LIMIT 5",
        hour_list
    );
    {
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, Option<i64>>(3)?,
                r.get::<_, i64>(4)?,
            ))
        })?;
        for (akey, aname, lid, alb_id, cnt) in rows.flatten() {
            if suggestions.len() >= 3 {
                break;
            }
            if !seen_artists.insert(akey.clone()) {
                continue;
            }
            let artist_id = lid.or_else(|| local_artists.get(&akey).map(|(id, _)| *id));
            suggestions.push(QuickDigSuggestion {
                title: aname.clone(),
                subtitle: format!("{} · {} plays", vibe_label, cnt),
                kind: "time_of_day".to_string(),
                vibe_label: vibe_label.to_string(),
                query: aname.clone(),
                artist: Some(aname),
                artist_id,
                album_id: alb_id,
                genre: None,
            });
        }
    }

    // B. Mix in Rising Obsessions (14d velocity > 200%)
    if suggestions.len() < 5 {
        let obsessions = load_rising_obsessions(conn, now_ts, &local_artists)?;
        for obs in obsessions {
            if suggestions.len() >= 5 {
                break;
            }
            if !seen_artists.insert(obs.artist_key.clone()) {
                continue;
            }
            suggestions.push(QuickDigSuggestion {
                title: obs.artist_name.clone(),
                subtitle: format!("Rising obsession · {}% velocity", obs.velocity_pct.round() as i64),
                kind: "rising_obsession".to_string(),
                vibe_label: vibe_label.to_string(),
                query: obs.artist_name.clone(),
                artist: Some(obs.artist_name),
                artist_id: obs.local_artist_id,
                album_id: None,
                genre: None,
            });
        }
    }

    // C. Fallback to overall top artists (play_events + external_play_count) if sparse
    if suggestions.len() < 5 {
        let mut stmt = conn.prepare(
            "SELECT artist_key, MAX(artist_name), MAX(local_artist_id), COUNT(*) AS cnt
             FROM play_events
             WHERE is_passive_loop = 0 AND TRIM(artist_key) != ''
             GROUP BY artist_key
             ORDER BY cnt DESC, MAX(played_at) DESC
             LIMIT 10",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for (akey, aname, lid, cnt) in rows.flatten() {
            if suggestions.len() >= 5 {
                break;
            }
            if !seen_artists.insert(akey.clone()) {
                continue;
            }
            let artist_id = lid.or_else(|| local_artists.get(&akey).map(|(id, _)| *id));
            suggestions.push(QuickDigSuggestion {
                title: aname.clone(),
                subtitle: format!("Top rotation · {} plays", cnt),
                kind: "top_artist".to_string(),
                vibe_label: vibe_label.to_string(),
                query: aname.clone(),
                artist: Some(aname),
                artist_id,
                album_id: None,
                genre: None,
            });
        }
    }

    // D. Final fallback to largest library artists (or highest external_play_count)
    if suggestions.len() < 5 {
        let mut stmt = conn.prepare(
            "SELECT ar.id, ar.display_name,
                    COALESCE(SUM(t.external_play_count), 0) AS ext_plays,
                    COUNT(t.id) AS track_cnt
             FROM local_artists ar
             JOIN local_tracks t ON t.artist_id = ar.id
             WHERE ar.is_local_only = 0
             GROUP BY ar.id
             ORDER BY ext_plays DESC, track_cnt DESC, ar.display_name COLLATE NOCASE ASC
             LIMIT 10",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        })?;
        for (ar_id, aname, ext_plays, track_cnt) in rows.flatten() {
            if suggestions.len() >= 5 {
                break;
            }
            let akey = normalize_affinity_key(&aname);
            if akey.is_empty() || !seen_artists.insert(akey) {
                continue;
            }
            let subtitle = if ext_plays > 0 {
                format!("{} · {} Noctis plays", vibe_label, ext_plays)
            } else {
                format!("Library staple · {} tracks", track_cnt)
            };
            suggestions.push(QuickDigSuggestion {
                title: aname.clone(),
                subtitle,
                kind: "library_vault".to_string(),
                vibe_label: vibe_label.to_string(),
                query: aname.clone(),
                artist: Some(aname),
                artist_id: Some(ar_id),
                album_id: None,
                genre: None,
            });
        }
    }

    Ok(QuickDigResponse {
        hour: clamped_hour,
        vibe_label: vibe_label.to_string(),
        suggestions,
    })
}

pub async fn get_quick_dig(
    State(st): State<AppState>,
    Query(q): Query<QuickDigQuery>,
) -> Result<Json<QuickDigResponse>, ApiError> {
    let hour = q.hour.unwrap_or_else(|| Local::now().hour()) % 24;
    let now = Utc::now().timestamp();
    let res = st
        .db
        .run_read(move |conn| compute_quick_dig_db(conn, hour, now))
        .await?;
    Ok(Json(res))
}

// 3. Genre Aliases CRUD
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenreAliasEntry {
    pub raw_genre: String,
    pub canonical_genre: String,
}

pub async fn list_genre_aliases(
    State(st): State<AppState>,
) -> Result<Json<Vec<GenreAliasEntry>>, ApiError> {
    let list = st
        .db
        .run_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT raw_genre, canonical_genre
                 FROM genre_aliases
                 ORDER BY canonical_genre COLLATE NOCASE ASC, raw_genre COLLATE NOCASE ASC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok(GenreAliasEntry {
                    raw_genre: r.get(0)?,
                    canonical_genre: r.get(1)?,
                })
            })?;
            Ok(rows.flatten().collect::<Vec<_>>())
        })
        .await?;
    Ok(Json(list))
}

pub async fn upsert_genre_alias(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<GenreAliasEntry>,
) -> Result<Response, ApiError> {
    let server_port = st.cfg.read().server_port;
    if let Err(resp) = require_direct_local(peer, &headers, server_port) {
        return Ok(resp);
    }

    let raw_genre = body.raw_genre.trim().to_string();
    let canonical_genre = body.canonical_genre.trim().to_string();
    if raw_genre.is_empty() || canonical_genre.is_empty() {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "raw_genre and canonical_genre are required" })),
        )
            .into_response());
    }

    let raw_db = raw_genre.clone();
    let canon_db = canonical_genre.clone();
    st.db
        .run(move |conn| {
            conn.execute(
                "INSERT INTO genre_aliases (raw_genre, canonical_genre)
                 VALUES (?1, ?2)
                 ON CONFLICT(raw_genre) DO UPDATE SET
                    canonical_genre = excluded.canonical_genre",
                params![raw_db, canon_db],
            )?;
            Ok(())
        })
        .await?;

    Ok(Json(serde_json::json!({
        "ok": true,
        "raw_genre": raw_genre,
        "canonical_genre": canonical_genre,
    }))
    .into_response())
}

pub async fn delete_genre_alias(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Path(raw): Path<String>,
) -> Result<Response, ApiError> {
    let server_port = st.cfg.read().server_port;
    if let Err(resp) = require_direct_local(peer, &headers, server_port) {
        return Ok(resp);
    }

    let decoded = urlencoding::decode(&raw)
        .map(|s| s.into_owned())
        .unwrap_or(raw);
    let cleaned = decoded.trim().to_string();
    if cleaned.is_empty() {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "raw_genre is required" })),
        )
            .into_response());
    }

    let target = cleaned.clone();
    let deleted = st
        .db
        .run(move |conn| {
            let mut n = conn.execute(
                "DELETE FROM genre_aliases WHERE raw_genre = ?1",
                params![&target],
            )?;
            if n == 0 {
                n = conn.execute(
                    "DELETE FROM genre_aliases WHERE LOWER(TRIM(raw_genre)) = LOWER(?1)",
                    params![&target],
                )?;
            }
            Ok(n > 0)
        })
        .await?;

    Ok(Json(serde_json::json!({
        "ok": true,
        "deleted": deleted,
        "raw_genre": cleaned,
    }))
    .into_response())
}

// 4. GET /api/v1/stats/export?format=listenbrainz_json|csv
#[derive(Debug, Deserialize)]
pub struct ExportQuery {
    #[serde(default)]
    pub format: Option<String>,
}

struct ExportPlayRow {
    played_at: i64,
    played_at_iso: String,
    artist_name: String,
    album_title: String,
    track_title: String,
    listen_duration_ms: i64,
    track_duration_ms: Option<i64>,
    skip_ratio: Option<f64>,
    source: String,
    discovery_origin: String,
    session_id: Option<String>,
}

fn csv_escape(field: &str) -> String {
    if field.contains(',') || field.contains('"') || field.contains('\n') || field.contains('\r') {
        format!("\"{}\"", field.replace('"', "\"\""))
    } else {
        field.to_string()
    }
}

pub async fn export_stats(
    State(st): State<AppState>,
    Query(q): Query<ExportQuery>,
) -> Result<Response, ApiError> {
    let fmt = q
        .format
        .as_deref()
        .unwrap_or("listenbrainz_json")
        .trim()
        .to_ascii_lowercase();
    if !matches!(fmt.as_str(), "listenbrainz_json" | "json" | "csv") {
        return Ok((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "format must be 'listenbrainz_json' or 'csv'" })),
        )
            .into_response());
    }

    let rows = st
        .db
        .run_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT played_at,
                        played_at_iso,
                        artist_name,
                        album_title,
                        track_title,
                        MAX(COALESCE(listen_duration_ms, 0), COALESCE(duration_listened_ms, 0)),
                        track_duration_ms,
                        skip_ratio,
                        source,
                        discovery_origin,
                        session_id
                 FROM play_events
                 WHERE is_passive_loop = 0
                 ORDER BY played_at DESC, id DESC",
            )?;
            let mapped = stmt.query_map([], |r| {
                Ok(ExportPlayRow {
                    played_at: r.get(0)?,
                    played_at_iso: r.get(1)?,
                    artist_name: r.get(2)?,
                    album_title: r.get(3)?,
                    track_title: r.get(4)?,
                    listen_duration_ms: r.get(5)?,
                    track_duration_ms: r.get(6)?,
                    skip_ratio: r.get(7)?,
                    source: r.get(8)?,
                    discovery_origin: r.get(9)?,
                    session_id: r.get(10)?,
                })
            })?;
            Ok(mapped.flatten().collect::<Vec<_>>())
        })
        .await?;

    if fmt == "csv" {
        let mut out = String::from(
            "played_at,played_at_iso,artist_name,album_title,track_title,listen_duration_ms,track_duration_ms,skip_ratio,source,discovery_origin,session_id\n",
        );
        for row in rows {
            let line = format!(
                "{},{},{},{},{},{},{},{},{},{},{}\n",
                row.played_at,
                csv_escape(&row.played_at_iso),
                csv_escape(&row.artist_name),
                csv_escape(&row.album_title),
                csv_escape(&row.track_title),
                row.listen_duration_ms,
                row.track_duration_ms.map(|v| v.to_string()).unwrap_or_default(),
                row.skip_ratio.map(|v| format!("{:.4}", v)).unwrap_or_default(),
                csv_escape(&row.source),
                csv_escape(&row.discovery_origin),
                csv_escape(row.session_id.as_deref().unwrap_or("")),
            );
            out.push_str(&line);
        }
        return Ok((
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
                (
                    header::CONTENT_DISPOSITION,
                    "attachment; filename=\"crate-listens.csv\"",
                ),
            ],
            out,
        )
            .into_response());
    }

    // ListenBrainz JSON export format
    let listens: Vec<serde_json::Value> = rows
        .into_iter()
        .map(|row| {
            let mut add_info = serde_json::Map::new();
            add_info.insert(
                "media_player".to_string(),
                serde_json::Value::String("Crate".to_string()),
            );
            add_info.insert(
                "submission_client".to_string(),
                serde_json::Value::String("Crate".to_string()),
            );
            add_info.insert(
                "listen_duration_ms".to_string(),
                serde_json::json!(row.listen_duration_ms),
            );
            if let Some(td) = row.track_duration_ms {
                add_info.insert("duration_ms".to_string(), serde_json::json!(td));
            }
            add_info.insert("source".to_string(), serde_json::json!(row.source));
            add_info.insert(
                "discovery_origin".to_string(),
                serde_json::json!(row.discovery_origin),
            );

            let mut track_meta = serde_json::Map::new();
            track_meta.insert(
                "artist_name".to_string(),
                serde_json::Value::String(row.artist_name),
            );
            track_meta.insert(
                "track_name".to_string(),
                serde_json::Value::String(row.track_title),
            );
            if !row.album_title.trim().is_empty() {
                track_meta.insert(
                    "release_name".to_string(),
                    serde_json::Value::String(row.album_title),
                );
            }
            track_meta.insert(
                "additional_info".to_string(),
                serde_json::Value::Object(add_info),
            );

            serde_json::json!({
                "listened_at": row.played_at,
                "track_metadata": serde_json::Value::Object(track_meta),
            })
        })
        .collect();

    let payload = serde_json::to_string_pretty(&listens)
        .map_err(|e| ApiError(anyhow::anyhow!("serialize export json: {}", e)))?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"crate-listens-listenbrainz.json\"",
            ),
        ],
        payload,
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::CatalogService;
    use crate::config::AppConfig;
    use crate::db::telemetry::{record_play_event_detailed, PlayEventInput};
    use crate::db::Database;
    use crate::server::build_router;
    use crate::soulseek::client::new_search_limiter;
    use crate::soulseek::daemon::SlskdManager;
    use axum::body::{to_bytes, Body};
    use axum::extract::ConnectInfo;
    use axum::http::{Method, Request};
    use parking_lot::RwLock;
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::Arc;
    use tokio::sync::broadcast;
    use tower::ServiceExt;

    fn test_stats_state() -> AppState {
        let tmp = std::env::temp_dir().join(format!(
            "crate_stats_test_{}.db",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open(&tmp).expect("open test db");
        let mut cfg = AppConfig::default();
        cfg.remote_api_token = "0123456789abcdef0123456789abcdef".to_string();
        cfg.remote_access_enabled = true;
        let catalog = CatalogService::new(db.clone());
        let (events, _) = broadcast::channel(16);
        let (library_watcher_tx, _) =
            tokio::sync::watch::channel(std::path::PathBuf::from(&cfg.library_path));
        AppState {
            db,
            cfg: Arc::new(RwLock::new(cfg)),
            catalog,
            slskd: SlskdManager::new(),
            slskd_limiter: new_search_limiter(4500),
            events,
            app_handle: Arc::new(RwLock::new(None)),
            remote_player: Arc::new(RwLock::new(
                crate::server::routes::player::RemotePlayerState::default(),
            )),
            mobile_ws_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            library_watcher_tx,
            integrity_sweep: Arc::new(crate::server::state::IntegritySweepState::default()),
            duplicate_scan: Arc::new(crate::server::state::DuplicateScanState::default()),
            auth_throttle: Arc::new(crate::server::state::AuthThrottle::new()),
            media_tickets: Arc::new(crate::server::state::MediaTicketStore::new()),
        }
    }

    fn make_req(
        method: Method,
        uri: &str,
        peer: SocketAddr,
        headers: Vec<(&str, &str)>,
        json_body: Option<serde_json::Value>,
    ) -> Request<Body> {
        let mut builder = Request::builder().method(method).uri(uri);
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
            builder = builder.header("host", "127.0.0.1:48120");
        }
        for (k, v) in headers {
            builder = builder.header(k, v);
        }
        let body = if let Some(val) = json_body {
            builder = builder.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&val).unwrap())
        } else {
            Body::empty()
        };
        let mut req = builder.body(body).unwrap();
        req.extensions_mut().insert(ConnectInfo(peer));
        req
    }

    async fn read_text(resp: axum::response::Response) -> String {
        let bytes = to_bytes(resp.into_body(), 4 * 1024 * 1024).await.unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[tokio::test]
    async fn genre_aliases_merge_hip_hop_variants_and_crud_is_loopback_guarded() {
        let state = test_stats_state();
        let now = Utc::now().timestamp();
        state
            .db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Kendrick Lamar', 'Kendrick Lamar', ?1)",
                    params![now],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, release_year, owned_tracks, updated_at)
                     VALUES (1, 1, '/lib/k/gkmc', 'good kid, m.A.A.d city', 2012, 3, ?1)",
                    params![now],
                )?;
                for (idx, (title, raw_genre)) in [
                    ("Sherane", "Hip Hop"),
                    ("Bitch, Don't Kill My Vibe", "Hip-Hop"),
                    ("Money Trees (feat. Jay Rock)", "Rap"),
                ]
                .into_iter()
                .enumerate()
                {
                    conn.execute(
                        "INSERT INTO local_tracks (
                            album_id, artist_id, file_path, filename, mtime, file_size,
                            codec, bit_depth, sample_rate, duration_ms, title, track_number,
                            genre, quality_tier, dr_score, lufs, external_play_count, updated_at
                         ) VALUES (1, 1, ?1, ?2, ?3, 50000000, 'flac', 24, 96000, 240000, ?4, ?5, ?6, 'hires_verified', 10.5, -11.2, 2, ?3)",
                        params![
                            format!("/lib/k/gkmc/{idx}.flac"),
                            format!("{idx}.flac"),
                            now,
                            title,
                            (idx + 1) as i64,
                            raw_genre,
                        ],
                    )?;
                }
                Ok(())
            })
            .await
            .unwrap();

        let app = build_router(state.clone());
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 53001);

        let res = app
            .clone()
            .oneshot(make_req(Method::GET, "/api/v1/stats/overview?range=all", lo, vec![], None))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body: serde_json::Value = serde_json::from_str(&read_text(res).await).unwrap();

        let genres = body["collector"]["top_genres"].as_array().unwrap();
        assert_eq!(genres.len(), 1);
        assert_eq!(genres[0]["genre"], "Hip-Hop");
        assert_eq!(genres[0]["track_count"], 3);
        assert_eq!(genres[0]["play_count"], 6);
        let variants = genres[0]["raw_variants"].as_array().unwrap();
        assert_eq!(variants.len(), 3);

        // Custom alias CRUD on loopback
        let add_res = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/stats/genre-aliases",
                lo,
                vec![],
                Some(serde_json::json!({
                    "raw_genre": "Abstract Beats",
                    "canonical_genre": "Electronic"
                })),
            ))
            .await
            .unwrap();
        assert_eq!(add_res.status(), StatusCode::OK);

        let list_res = app
            .clone()
            .oneshot(make_req(Method::GET, "/api/v1/stats/genre-aliases", lo, vec![], None))
            .await
            .unwrap();
        assert_eq!(list_res.status(), StatusCode::OK);
        let aliases: serde_json::Value = serde_json::from_str(&read_text(list_res).await).unwrap();
        assert!(aliases
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["raw_genre"] == "Abstract Beats" && a["canonical_genre"] == "Electronic"));

        // Proxied POST/DELETE must be rejected with 403 even with valid remote bearer token
        let remote_post = app
            .clone()
            .oneshot(make_req(
                Method::POST,
                "/api/v1/stats/genre-aliases",
                lo,
                vec![
                    ("x-forwarded-for", "203.0.113.9"),
                    ("authorization", "Bearer 0123456789abcdef0123456789abcdef"),
                ],
                Some(serde_json::json!({
                    "raw_genre": "Forbidden",
                    "canonical_genre": "Nope"
                })),
            ))
            .await
            .unwrap();
        assert_eq!(remote_post.status(), StatusCode::FORBIDDEN);

        let del_res = app
            .oneshot(make_req(
                Method::DELETE,
                "/api/v1/stats/genre-aliases/Abstract%20Beats",
                lo,
                vec![("x-crate-client", "1")],
                None,
            ))
            .await
            .unwrap();
        assert_eq!(del_res.status(), StatusCode::OK);
        let del_json: serde_json::Value = serde_json::from_str(&read_text(del_res).await).unwrap();
        assert_eq!(del_json["deleted"], true);
    }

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

    #[tokio::test]
    async fn avg_dr14_excludes_null_zero_and_corrupt_tracks_without_scaling() {
        let state = test_stats_state();
        let now = Utc::now().timestamp();
        state
            .db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'A', 'A', ?1)",
                    params![now],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at) VALUES (1, 1, '/a', 'Alb', 5, ?1)",
                    params![now],
                )?;
                // Two valid tracks: DR 10.0 and DR 12.0 -> avg must be 11.0
                conn.execute(
                    "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, title, dr_score, lufs, integrity_status, updated_at)
                     VALUES (1, 1, 1, '/a/1.flac', '1.flac', ?1, 1000, 'flac', 'T1', 10.0, -10.0, 'ok', ?1),
                            (2, 1, 1, '/a/2.flac', '2.flac', ?1, 1000, 'flac', 'T2', 12.0, -12.0, 'ok', ?1),
                            (3, 1, 1, '/a/3.flac', '3.flac', ?1, 1000, 'flac', 'T3', 0.0, -6.0, 'ok', ?1),
                            (4, 1, 1, '/a/4.flac', '4.flac', ?1, 1000, 'flac', 'T4', NULL, NULL, 'ok', ?1),
                            (5, 1, 1, '/a/5.flac', '5.flac', ?1, 1000, 'flac', 'T5', 1.4, -5.0, 'corrupt', ?1)",
                    params![now],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let ov = state
            .db
            .run_read(move |conn| compute_stats_overview_db(conn, Some("all"), now))
            .await
            .unwrap();

        assert_eq!(ov.collector.sonic_averages.avg_dr14, Some(11.0));
        assert_eq!(ov.collector.sonic_averages.measured_dr_tracks, 2);
    }

    #[tokio::test]
    async fn canonical_genres_splits_semicolon_tags_before_aliasing_and_sorts_by_track_count_desc() {
        let state = test_stats_state();
        let now = Utc::now().timestamp();
        state
            .db
            .run(move |conn| {
                conn.execute(
                    "INSERT OR REPLACE INTO genre_aliases (raw_genre, canonical_genre)
                     VALUES ('Electronica', 'Electronic'), ('Hip Hop', 'Hip-Hop')",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'A', 'A', ?1)",
                    params![now],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at) VALUES (1, 1, '/a', 'Alb', 6, ?1)",
                    params![now],
                )?;
                // 3 tracks with multi-tag Electronic (low plays), 2 with Rock, 1 with Hip-Hop (huge plays = 99)
                conn.execute(
                    "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, title, genre, external_play_count, updated_at)
                     VALUES (1, 1, 1, '/a/1.flac', '1.flac', ?1, 1000, 'flac', 'T1', 'Electronica; Rock; Ambient', 1, ?1),
                            (2, 1, 1, '/a/2.flac', '2.flac', ?1, 1000, 'flac', 'T2', 'Electronic; Rock', 1, ?1),
                            (3, 1, 1, '/a/3.flac', '3.flac', ?1, 1000, 'flac', 'T3', 'Electronic; Electronica', 0, ?1),
                            (4, 1, 1, '/a/4.flac', '4.flac', ?1, 1000, 'flac', 'T4', 'Hip Hop', 99, ?1)",
                    params![now],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let ov = state
            .db
            .run_read(move |conn| compute_stats_overview_db(conn, Some("all"), now))
            .await
            .unwrap();

        let genres = &ov.collector.top_genres;
        // Must NEVER contain the unsplit combined string
        assert!(
            !genres.iter().any(|g| g.genre.contains(';')),
            "semicolon-delimited genres must be split before aggregation: {:?}",
            genres
        );
        // Must be sorted strictly by track_count DESC: Electronic (3) > Rock (2) > Hip-Hop (1) / Ambient (1)
        assert_eq!(genres[0].genre, "Electronic");
        assert_eq!(genres[0].track_count, 3);
        assert_eq!(genres[1].genre, "Rock");
        assert_eq!(genres[1].track_count, 2);
        // Track 4 had 99 plays but only 1 track, so Hip-Hop must sort BELOW Electronic (3) and Rock (2)
        assert_eq!(genres[2].genre, "Hip-Hop");
        assert_eq!(genres[2].track_count, 1);
    }

    #[tokio::test]
    async fn corrupted_files_healed_counts_corrupt_heal_and_ignores_lossy_upgrade() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("stats_healed.db")).unwrap();
        let now = Utc::now().timestamp();

        db.run(move |conn| {
            // 1. Clean MP3 -> FLAC lossy upgrade: must count toward upgrades_completed, NOT corrupted_files_healed
            conn.execute(
                "INSERT INTO download_jobs (
                    id, target_artist, target_album, target_track, replace_local_track_id,
                    replace_reason, status, imported_path, forensics_json, created_at, updated_at
                 ) VALUES ('job-lossy', 'Radiohead', 'Kid A', 'Idioteque', 10, 'lossy_upgrade',
                    'completed', '/lib/rh/kida/08.flac', '{\"integrity_status\":\"ok\"}', ?1, ?1)",
                params![now],
            )?;
            // 2. Corrupt file heal: must count toward corrupted_files_healed
            conn.execute(
                "INSERT INTO download_jobs (
                    id, target_artist, target_album, target_track, replace_local_track_id,
                    replace_reason, status, imported_path, forensics_json, created_at, updated_at
                 ) VALUES ('job-corrupt', 'Burial', 'Untrue', 'Archangel', 11, 'corrupt_heal',
                    'completed', '/lib/burial/untrue/02.flac', '{\"integrity_status\":\"ok\"}', ?1, ?1)",
                params![now],
            )?;
            // 3. Legacy NULL replace_reason row: must NOT falsely inflate corrupted_files_healed
            conn.execute(
                "INSERT INTO download_jobs (
                    id, target_artist, target_album, target_track, replace_local_track_id,
                    replace_reason, status, imported_path, forensics_json, created_at, updated_at
                 ) VALUES ('job-legacy', 'Portishead', 'Dummy', 'Roads', 12, NULL,
                    'completed', '/lib/ph/dummy/08.flac', '{\"integrity_status\":\"ok\"}', ?1, ?1)",
                params![now],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let ov = db
            .run_read(move |conn| compute_stats_overview_db(conn, Some("all"), now))
            .await
            .unwrap();

        assert_eq!(ov.collector.upgrades_completed.total_upgrades, 3);
        assert_eq!(
            ov.collector.corrupted_files_healed.healed_count, 1,
            "only replace_reason = 'corrupt_heal' jobs should count as healed corrupted files"
        );
    }
}
