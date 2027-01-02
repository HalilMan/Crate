use super::{
    format_utc_month, round1, round2, BpmHourStat, CollaboratorMvpStat, CollectorStats,
    CorruptedHealedStats, EraDecadeStat, FakesBlockedStats, GenreStat, LibraryGrowthStats,
    MonthlyCountPoint, MonthlyGrowthPoint, SonicAveragesStats, UpgradeLedgerEntry,
    UpgradesCompletedStats,
};
use crate::db::telemetry::normalize_affinity_key;
use regex::Regex;
use rusqlite::{params, Connection};
use std::collections::{BTreeMap, HashMap, HashSet};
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

pub(super) fn compute_collector_stats(
    conn: &mut Connection,
    include_external: bool,
    cutoff_val: i64,
    local_artists: &HashMap<String, (i64, String)>,
) -> anyhow::Result<CollectorStats> {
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

    Ok(CollectorStats {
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
    })
}

#[cfg(test)]
mod tests {
    use crate::db::Database;
    use crate::server::routes::stats::listening::compute_stats_overview_db;
    use crate::server::routes::stats::test_helpers::test_stats_state;
    use chrono::Utc;
    use rusqlite::params;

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
