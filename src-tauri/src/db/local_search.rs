use crate::catalog::{
    classify_release_type, is_valid_artist_portrait_url, CatalogAlbumResult, CatalogArtistResult,
    CatalogTrackResult,
};
use crate::missing::diff::transliterate_latin;
use anyhow::Result;
use rusqlite::{params, Connection};
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

const FTS_CANDIDATE_LIMIT: usize = 200;
const MIN_MATCH_SCORE: f64 = 0.62;

#[derive(Debug, Clone, Default)]
pub struct LocalSearchHits {
    pub artists: Vec<CatalogArtistResult>,
    pub albums: Vec<CatalogAlbumResult>,
    pub tracks: Vec<CatalogTrackResult>,
    pub best_artist_correction: Option<String>,
}

/// Normalize text for fast local substring + Levenshtein matching (preserves letters/digits).
pub fn fold_search_text(s: &str) -> String {
    let translit = transliterate_latin(s);
    let nfkd: String = translit
        .nfkd()
        .filter(|c| !unicode_normalization::char::is_combining_mark(*c))
        .collect();
    let mut out = String::with_capacity(nfkd.len());
    for ch in nfkd.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        } else if ch.is_whitespace() || matches!(ch, '-' | '_' | '&' | '/' | '.') {
            out.push(' ');
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Compute Unicode-safe Optimal String Alignment (Damerau-Levenshtein) edit distance
/// so single-key typos and adjacent character transpositions (e.g. "kanyw" -> "kanye",
/// "carty" -> "carti", "kaney" -> "kanye") score cleanly.
pub fn levenshtein_distance(a: &str, b: &str) -> usize {
    let av: Vec<char> = a.chars().collect();
    let bv: Vec<char> = b.chars().collect();
    let n = av.len();
    let m = bv.len();
    if n == 0 {
        return m;
    }
    if m == 0 {
        return n;
    }

    let mut prev2 = vec![0usize; m + 1];
    let mut prev1: Vec<usize> = (0..=m).collect();
    let mut curr = vec![0usize; m + 1];

    for i in 1..=n {
        curr[0] = i;
        for j in 1..=m {
            let cost = usize::from(av[i - 1] != bv[j - 1]);
            let mut best = (prev1[j] + 1)
                .min(curr[j - 1] + 1)
                .min(prev1[j - 1] + cost);
            if i > 1 && j > 1 && av[i - 1] == bv[j - 2] && av[i - 2] == bv[j - 1] {
                best = best.min(prev2[j - 2] + 1);
            }
            curr[j] = best;
        }
        std::mem::swap(&mut prev2, &mut prev1);
        std::mem::swap(&mut prev1, &mut curr);
    }

    prev1[m]
}

pub fn levenshtein_similarity(a: &str, b: &str) -> f64 {
    if a == b {
        return 1.0;
    }
    let a_len = a.chars().count();
    let b_len = b.chars().count();
    let max_len = a_len.max(b_len);
    if max_len == 0 {
        return 0.0;
    }
    let dist = levenshtein_distance(a, b);
    (1.0 - (dist as f64 / max_len as f64)).max(0.0)
}

fn score_word_against_field_word(qw: &str, fw: &str) -> f64 {
    if qw.is_empty() || fw.is_empty() {
        return 0.0;
    }
    if fw == qw {
        return 1.0;
    }
    if fw.starts_with(qw) {
        return 0.94;
    }
    if qw.len() >= 3 && fw.contains(qw) {
        return 0.88;
    }
    let full = levenshtein_similarity(qw, fw);
    let q_chars: Vec<char> = qw.chars().collect();
    let f_chars: Vec<char> = fw.chars().collect();
    // Prefix typo tolerance for queries like "rainbw" vs "rainbows"
    let prefix_sim = if q_chars.len() >= 4 && f_chars.len() > q_chars.len() {
        let prefix: String = f_chars[..q_chars.len()].iter().collect();
        levenshtein_similarity(qw, &prefix) * 0.94
    } else {
        0.0
    };
    full.max(prefix_sim)
}

fn score_field(q_norm: &str, q_words: &[&str], field_norm: &str) -> f64 {
    if q_norm.is_empty() || field_norm.is_empty() {
        return 0.0;
    }
    if field_norm == q_norm {
        return 1.0;
    }
    if field_norm.starts_with(q_norm) {
        return 0.96;
    }

    let field_words: Vec<&str> = field_norm.split_whitespace().collect();
    if field_words.iter().any(|&fw| fw == q_norm) {
        return 0.95;
    }
    if field_words.iter().any(|&fw| fw.starts_with(q_norm)) {
        return 0.92;
    }
    if q_norm.len() >= 3 && field_norm.contains(q_norm) {
        return 0.88;
    }

    let collapsed_q = q_norm.replace(' ', "");
    let collapsed_f = field_norm.replace(' ', "");
    if !collapsed_q.is_empty() && collapsed_q == collapsed_f {
        return 0.94;
    }

    let full_sim = levenshtein_similarity(q_norm, field_norm);
    let collapsed_sim = levenshtein_similarity(&collapsed_q, &collapsed_f);
    let mut best = full_sim.max(collapsed_sim) * 0.92;

    if !q_words.is_empty() && !field_words.is_empty() {
        let mut sum = 0.0;
        let mut min_word = 1.0f64;
        for &qw in q_words {
            let w_best = field_words
                .iter()
                .map(|&fw| score_word_against_field_word(qw, fw))
                .fold(0.0f64, f64::max);
            sum += w_best;
            if w_best < min_word {
                min_word = w_best;
            }
        }
        let avg = sum / (q_words.len() as f64);
        // Multi-word queries require every word to at least loosely match unless full-string sim is high.
        if q_words.len() == 1 || min_word >= 0.50 {
            best = best.max(avg * 0.90);
        }
    }

    best
}

pub fn score_local_match(raw_query: &str, primary: &str, secondary: &str) -> f64 {
    let q_norm = fold_search_text(raw_query);
    if q_norm.is_empty() {
        return 0.0;
    }
    let q_words: Vec<&str> = q_norm.split_whitespace().collect();
    let primary_norm = fold_search_text(primary);
    let secondary_norm = fold_search_text(secondary);

    let p_score = score_field(&q_norm, &q_words, &primary_norm);
    let s_score = score_field(&q_norm, &q_words, &secondary_norm) * 0.78;
    let combined_score = if q_words.len() >= 2 && !secondary_norm.is_empty() {
        let combined = format!("{} {}", primary_norm, secondary_norm);
        score_field(&q_norm, &q_words, &combined) * 0.86
    } else {
        0.0
    };

    p_score.max(s_score).max(combined_score)
}

/// Extract deduplicated 3-char trigrams from normalized query words for FTS5 trigram recall
/// (supports both mid-word substrings and 1-2 char typos like "kanyw" -> "kan" OR "any").
pub fn build_trigram_fts_query(raw_query: &str) -> Option<String> {
    let folded = fold_search_text(raw_query);
    if folded.is_empty() {
        return None;
    }

    let mut trigrams: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    for word in folded.split_whitespace() {
        let chars: Vec<char> = word.chars().collect();
        if chars.len() < 3 {
            continue;
        }
        for win in chars.windows(3) {
            let tri: String = win.iter().collect();
            if seen.insert(tri.clone()) {
                let escaped = tri.replace('"', "\"\"");
                trigrams.push(format!("\"{}\"", escaped));
                if trigrams.len() >= 18 {
                    break;
                }
            }
        }
        if trigrams.len() >= 18 {
            break;
        }
    }

    if trigrams.is_empty() {
        None
    } else {
        Some(trigrams.join(" OR "))
    }
}

/// Rebuild the entire `library_search_fts` trigram virtual table cleanly inside an existing
/// transaction/connection (called during full scans, watcher rescans, and migration backfill).
pub fn rebuild_library_search_fts(conn: &Connection) -> Result<()> {
    conn.execute("DELETE FROM library_search_fts", [])?;
    conn.execute(
        "INSERT INTO library_search_fts (entity_type, entity_id, name, secondary_text)
         SELECT 'artist', ar.id, ar.display_name, ar.folder_name
         FROM local_artists ar",
        [],
    )?;
    conn.execute(
        "INSERT INTO library_search_fts (entity_type, entity_id, name, secondary_text)
         SELECT 'album', al.id, al.title,
                TRIM(ar.display_name || ' ' || COALESCE(al.album_artist, ''))
         FROM local_albums al
         JOIN local_artists ar ON ar.id = al.artist_id",
        [],
    )?;
    conn.execute(
        "INSERT INTO library_search_fts (entity_type, entity_id, name, secondary_text)
         SELECT 'track', t.id, t.title, TRIM(ar.display_name || ' ' || al.title)
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id",
        [],
    )?;
    Ok(())
}

pub fn sync_local_artist_fts(conn: &Connection, artist_id: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM library_search_fts WHERE entity_type = 'artist' AND entity_id = ?1",
        params![artist_id],
    )?;
    conn.execute(
        "INSERT INTO library_search_fts (entity_type, entity_id, name, secondary_text)
         SELECT 'artist', ar.id, ar.display_name, ar.folder_name
         FROM local_artists ar
         WHERE ar.id = ?1",
        params![artist_id],
    )?;
    Ok(())
}

pub fn sync_local_album_fts(conn: &Connection, album_id: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM library_search_fts WHERE entity_type = 'album' AND entity_id = ?1",
        params![album_id],
    )?;
    conn.execute(
        "INSERT INTO library_search_fts (entity_type, entity_id, name, secondary_text)
         SELECT 'album', al.id, al.title,
                TRIM(ar.display_name || ' ' || COALESCE(al.album_artist, ''))
         FROM local_albums al
         JOIN local_artists ar ON ar.id = al.artist_id
         WHERE al.id = ?1",
        params![album_id],
    )?;
    Ok(())
}

pub fn sync_local_track_fts(conn: &Connection, track_id: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM library_search_fts WHERE entity_type = 'track' AND entity_id = ?1",
        params![track_id],
    )?;
    conn.execute(
        "INSERT INTO library_search_fts (entity_type, entity_id, name, secondary_text)
         SELECT 'track', t.id, t.title, TRIM(ar.display_name || ' ' || al.title)
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id
         WHERE t.id = ?1",
        params![track_id],
    )?;
    Ok(())
}

pub fn delete_local_entity_fts(conn: &Connection, entity_type: &str, entity_id: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM library_search_fts WHERE entity_type = ?1 AND entity_id = ?2",
        params![entity_type, entity_id],
    )?;
    Ok(())
}

fn ensure_fts_populated_if_needed(conn: &Connection) {
    // O(1) existence probe instead of full FTS5 table scan on every search.
    let has_fts: bool = conn
        .query_row("SELECT 1 FROM library_search_fts LIMIT 1", [], |r| {
            r.get::<_, i64>(0)
        })
        .is_ok();
    if has_fts {
        return;
    }
    let has_rows: bool = conn
        .query_row(
            "SELECT 1 FROM local_artists LIMIT 1",
            [],
            |r| r.get::<_, i64>(0),
        )
        .is_ok()
        || conn
            .query_row("SELECT 1 FROM local_albums LIMIT 1", [], |r| {
                r.get::<_, i64>(0)
            })
            .is_ok()
        || conn
            .query_row("SELECT 1 FROM local_tracks LIMIT 1", [], |r| {
                r.get::<_, i64>(0)
            })
            .is_ok();
    if has_rows {
        let _ = rebuild_library_search_fts(conn);
    }
}

/// Fast local library search (<5ms) pairing SQLite FTS5 trigram candidate retrieval
/// (top 200 matches in <2ms) with Rust Damerau-Levenshtein similarity re-ranking.
pub fn search_local_library(
    conn: &Connection,
    raw_query: &str,
    artist_limit: usize,
    album_limit: usize,
    track_limit: usize,
) -> Result<LocalSearchHits> {
    let q = raw_query.trim();
    if q.is_empty() {
        return Ok(LocalSearchHits::default());
    }

    ensure_fts_populated_if_needed(conn);

    let mut artist_ids: HashSet<i64> = HashSet::new();
    let mut album_ids: HashSet<i64> = HashSet::new();
    let mut track_ids: HashSet<i64> = HashSet::new();

    if let Some(fts_expr) = build_trigram_fts_query(q) {
        if let Ok(mut st) = conn.prepare(
            "SELECT entity_type, entity_id
             FROM library_search_fts
             WHERE library_search_fts MATCH ?1
             ORDER BY bm25(library_search_fts)
             LIMIT ?2",
        ) {
            if let Ok(rows) = st.query_map(params![fts_expr, FTS_CANDIDATE_LIMIT as i64], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            }) {
                for (etype, eid) in rows.flatten() {
                    match etype.as_str() {
                        "artist" => {
                            artist_ids.insert(eid);
                        }
                        "album" => {
                            album_ids.insert(eid);
                        }
                        "track" => {
                            track_ids.insert(eid);
                        }
                        _ => {}
                    }
                }
            }
        }
    } else {
        // Short 1-2 char queries (trigram tokenizer requires >= 3 chars)
        let like_pat = format!("%{}%", q.to_lowercase());
        if let Ok(mut st) = conn.prepare(
            "SELECT id FROM local_artists WHERE LOWER(display_name) LIKE ?1 OR LOWER(folder_name) LIKE ?1 LIMIT 50",
        ) {
            if let Ok(rows) = st.query_map(params![&like_pat], |r| r.get::<_, i64>(0)) {
                for id in rows.flatten() {
                    artist_ids.insert(id);
                }
            }
        }
        if let Ok(mut st) = conn.prepare(
            "SELECT id FROM local_albums WHERE LOWER(title) LIKE ?1 LIMIT 80",
        ) {
            if let Ok(rows) = st.query_map(params![&like_pat], |r| r.get::<_, i64>(0)) {
                for id in rows.flatten() {
                    album_ids.insert(id);
                }
            }
        }
        if let Ok(mut st) = conn.prepare(
            "SELECT id FROM local_tracks WHERE LOWER(title) LIKE ?1 LIMIT 80",
        ) {
            if let Ok(rows) = st.query_map(params![&like_pat], |r| r.get::<_, i64>(0)) {
                for id in rows.flatten() {
                    track_ids.insert(id);
                }
            }
        }
    }

    // For short/heavily-typoed artist names (e.g. "cge" -> "che"), scan local_artists cheaply
    // when FTS returned few artist candidates (libraries typically have < 2k artists).
    if artist_ids.len() < 15 {
        if let Ok(mut st) = conn.prepare("SELECT id FROM local_artists LIMIT 2000") {
            if let Ok(rows) = st.query_map([], |r| r.get::<_, i64>(0)) {
                for id in rows.flatten() {
                    artist_ids.insert(id);
                }
            }
        }
    }

    // 1. Hydrate & Levenshtein-rank candidate artists
    let mut scored_artists: Vec<(f64, CatalogArtistResult)> = Vec::new();
    if !artist_ids.is_empty() {
        let ids: Vec<i64> = artist_ids.into_iter().collect();
        for chunk in ids.chunks(500) {
            let ph = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!(
                "SELECT id, display_name, folder_name, deezer_id, itunes_id, image_url, banner_path, track_discography
                 FROM local_artists WHERE id IN ({})",
                ph
            );
            let mut st = conn.prepare(&sql)?;
            let params_vec: Vec<rusqlite::types::Value> =
                chunk.iter().map(|&id| rusqlite::types::Value::Integer(id)).collect();
            let rows = st.query_map(rusqlite::params_from_iter(params_vec), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, i64>(7)? != 0,
                ))
            })?;
            for (id, display_name, folder_name, deezer_id, itunes_id, image_url, banner_path, track_discography) in
                rows.flatten()
            {
                let score = score_local_match(q, &display_name, &folder_name);
                if score < MIN_MATCH_SCORE {
                    continue;
                }
                let (provider, cat_id) = if let Some(did) = deezer_id.filter(|s| !s.trim().is_empty()) {
                    ("deezer".to_string(), did)
                } else if let Some(iid) = itunes_id.filter(|s| !s.trim().is_empty()) {
                    ("itunes".to_string(), iid)
                } else {
                    ("local".to_string(), format!("local:{}", id))
                };
                // Never blindly display an album cover as an artist's profile photo in Search:
                // only use an explicit artist banner file or a verified remote artist portrait.
                let portrait = if banner_path
                    .as_deref()
                    .map(|p| !p.trim().is_empty())
                    .unwrap_or(false)
                {
                    Some(format!("/api/v1/artwork/artist/{}?size=320", id))
                } else {
                    image_url.filter(|u| is_valid_artist_portrait_url(u))
                };
                scored_artists.push((
                    score,
                    CatalogArtistResult {
                        provider,
                        id: cat_id,
                        name: display_name,
                        image_url: portrait,
                        local_artist_id: Some(id),
                        in_library: true,
                        track_discography,
                        nb_fan: None,
                    },
                ));
            }
        }
    }
    scored_artists.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.name.to_lowercase().cmp(&b.1.name.to_lowercase()))
    });

    // Determine optional typo correction suggestion from top local artist match
    let q_folded = fold_search_text(q);
    let best_artist_correction = scored_artists.first().and_then(|(score, art)| {
        let name_folded = fold_search_text(&art.name);
        if *score >= 0.70
            && !q_folded.is_empty()
            && !name_folded.contains(&q_folded)
            && !q_folded.contains(&name_folded)
        {
            Some(art.name.clone())
        } else {
            None
        }
    });

    // If top local artist matched strongly via typo (e.g. "kanyw" -> Kanye West), also include
    // their albums as candidates so local albums show up instantly in Chunk 1!
    if let Some((top_score, top_artist)) = scored_artists.first() {
        if *top_score >= 0.72 {
            if let Some(local_aid) = top_artist.local_artist_id {
                if let Ok(mut st) =
                    conn.prepare("SELECT id FROM local_albums WHERE artist_id = ?1 LIMIT 20")
                {
                    if let Ok(rows) = st.query_map(params![local_aid], |r| r.get::<_, i64>(0)) {
                        for id in rows.flatten() {
                            album_ids.insert(id);
                        }
                    }
                }
            }
        }
    }

    scored_artists.truncate(artist_limit);

    // 2. Hydrate & Levenshtein-rank candidate albums
    let mut scored_albums: Vec<(f64, CatalogAlbumResult)> = Vec::new();
    if !album_ids.is_empty() {
        let ids: Vec<i64> = album_ids.into_iter().collect();
        for chunk in ids.chunks(500) {
            let ph = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!(
                "SELECT al.id, al.artist_id, ar.display_name, ar.deezer_id, al.title,
                        al.catalog_provider, al.catalog_id, al.release_type, al.release_year,
                        al.expected_tracks, al.owned_tracks, al.album_artist
                 FROM local_albums al
                 JOIN local_artists ar ON ar.id = al.artist_id
                 WHERE al.id IN ({})",
                ph
            );
            let mut st = conn.prepare(&sql)?;
            let params_vec: Vec<rusqlite::types::Value> =
                chunk.iter().map(|&id| rusqlite::types::Value::Integer(id)).collect();
            let rows = st.query_map(rusqlite::params_from_iter(params_vec), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<String>>(5)?,
                    r.get::<_, Option<String>>(6)?,
                    r.get::<_, String>(7)?,
                    r.get::<_, Option<i64>>(8)?,
                    r.get::<_, Option<i64>>(9)?,
                    r.get::<_, i64>(10)?,
                    r.get::<_, Option<String>>(11)?,
                ))
            })?;
            for (
                id,
                artist_id,
                artist_name,
                artist_dz_id,
                title,
                cat_prov,
                cat_id,
                raw_rtype,
                release_year,
                expected_tracks,
                owned_tracks,
                album_artist,
            ) in rows.flatten()
            {
                let secondary = match album_artist.as_deref() {
                    Some(aa) if !aa.trim().is_empty() => format!("{} {}", artist_name, aa),
                    _ => artist_name.clone(),
                };
                let score = score_local_match(q, &title, &secondary);
                if score < MIN_MATCH_SCORE {
                    continue;
                }
                let (provider, result_id, itunes_collection_id, deezer_id) =
                    match (cat_prov.filter(|s| !s.is_empty()), cat_id.filter(|s| !s.is_empty())) {
                        (Some(p), Some(cid)) => {
                            let it_id = if p == "itunes" { Some(cid.clone()) } else { None };
                            let dz_id = if p == "deezer" { Some(cid.clone()) } else { None };
                            (p, cid, it_id, dz_id)
                        }
                        _ => ("local".to_string(), format!("local:{}", id), None, None),
                    };
                let track_count = expected_tracks.filter(|&n| n > 0).or_else(|| {
                    if owned_tracks > 0 {
                        Some(owned_tracks)
                    } else {
                        None
                    }
                });
                let release_type = classify_release_type(&title, Some(&raw_rtype), track_count);
                scored_albums.push((
                    score,
                    CatalogAlbumResult {
                        provider,
                        id: result_id,
                        title,
                        artist_id: artist_dz_id.unwrap_or_else(|| format!("local:{}", artist_id)),
                        artist_name,
                        cover_url: Some(format!("/api/v1/artwork/album/{}?size=320", id)),
                        release_type,
                        release_date: release_year.map(|y| format!("{:04}-01-01", y)),
                        track_count,
                        explicit: false,
                        local_album_id: Some(id),
                        owned_tracks,
                        itunes_collection_id,
                        apple_music_url: None,
                        deezer_id,
                        fans: None,
                    },
                ));
            }
        }
    }
    scored_albums.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.title.to_lowercase().cmp(&b.1.title.to_lowercase()))
    });
    scored_albums.truncate(album_limit);

    // 3. Hydrate & Levenshtein-rank candidate tracks
    let mut scored_tracks: Vec<(f64, CatalogTrackResult)> = Vec::new();
    if !track_ids.is_empty() {
        let ids: Vec<i64> = track_ids.into_iter().collect();
        for chunk in ids.chunks(500) {
            let ph = chunk.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let sql = format!(
                "SELECT t.id, t.album_id, ar.display_name, al.title, t.title,
                        t.duration_ms, t.track_number, t.disc_number, t.isrc,
                        t.quality_tier, t.codec, al.catalog_id
                 FROM local_tracks t
                 JOIN local_artists ar ON ar.id = t.artist_id
                 JOIN local_albums al ON al.id = t.album_id
                 WHERE t.id IN ({})",
                ph
            );
            let mut st = conn.prepare(&sql)?;
            let params_vec: Vec<rusqlite::types::Value> =
                chunk.iter().map(|&id| rusqlite::types::Value::Integer(id)).collect();
            let rows = st.query_map(rusqlite::params_from_iter(params_vec), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, Option<i64>>(5)?,
                    r.get::<_, Option<i64>>(6)?,
                    r.get::<_, Option<i64>>(7)?,
                    r.get::<_, Option<String>>(8)?,
                    r.get::<_, String>(9)?,
                    r.get::<_, String>(10)?,
                    r.get::<_, Option<String>>(11)?,
                ))
            })?;
            for (
                id,
                album_id,
                artist_name,
                album_title,
                title,
                duration_ms,
                track_number,
                disc_number,
                isrc,
                quality_tier,
                codec,
                alb_cat_id,
            ) in rows.flatten()
            {
                let secondary = format!("{} {}", artist_name, album_title);
                let score = score_local_match(q, &title, &secondary);
                if score < MIN_MATCH_SCORE {
                    continue;
                }
                scored_tracks.push((
                    score,
                    CatalogTrackResult {
                        provider: "local".to_string(),
                        id: format!("local:{}", id),
                        title,
                        artist_name,
                        artists: Vec::new(),
                        album_id: alb_cat_id.unwrap_or_else(|| format!("local:{}", album_id)),
                        album_title,
                        cover_url: Some(format!("/api/v1/artwork/album/{}?size=320", album_id)),
                        duration_ms: duration_ms.unwrap_or(0),
                        track_number: track_number.unwrap_or(1),
                        disc_number: disc_number.unwrap_or(1),
                        isrc,
                        preview_url: None,
                        explicit: false,
                        local_track_id: Some(id),
                        local_quality_tier: Some(quality_tier),
                        local_codec: Some(codec),
                        shared_from_album_id: None,
                        shared_from_album_title: None,
                        rank: None,
                    },
                ));
            }
        }
    }
    scored_tracks.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.1.title.to_lowercase().cmp(&b.1.title.to_lowercase()))
    });
    scored_tracks.truncate(track_limit);

    // Deduplicate album results by local_album_id just in case
    let mut seen_alb_ids: HashMap<i64, usize> = HashMap::new();
    let mut albums = Vec::with_capacity(scored_albums.len());
    for (_, alb) in scored_albums {
        if let Some(lid) = alb.local_album_id {
            if seen_alb_ids.contains_key(&lid) {
                continue;
            }
            seen_alb_ids.insert(lid, albums.len());
        }
        albums.push(alb);
    }

    Ok(LocalSearchHits {
        artists: scored_artists.into_iter().map(|(_, a)| a).collect(),
        albums,
        tracks: scored_tracks.into_iter().map(|(_, t)| t).collect(),
        best_artist_correction,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    #[test]
    fn fts5_trigram_and_levenshtein_match_substrings_and_typos() {
        let db = Database::open_in_memory().expect("in-memory db");
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, deezer_id, image_url, updated_at)
                 VALUES (1, 'Kanye West', 'Kanye West', '230', 'https://cdn-images.dzcdn.net/images/artist/abc123/1000x1000.jpg', 1),
                        (2, 'Playboi Carti', 'Playboi Carti', '75491', NULL, 1),
                        (3, 'Radiohead', 'Radiohead', '399', NULL, 1),
                        (4, 'che', 'che', NULL, NULL, 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, release_type, release_year, owned_tracks, updated_at)
                 VALUES (10, 1, 'C:/M/Kanye West/Graduation', 'Graduation', 'album', 2007, 13, 1),
                        (20, 2, 'C:/M/Playboi Carti/Whole Lotta Red', 'Whole Lotta Red', 'album', 2020, 24, 1),
                        (30, 3, 'C:/M/Radiohead/In Rainbows', 'In Rainbows', 'album', 2007, 10, 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, duration_ms, title, track_number, disc_number, quality_tier, updated_at)
                 VALUES (100, 10, 1, 'C:/M/KW/G/01.flac', '01.flac', 1, 100, 'flac', 200000, 'Flashing Lights', 9, 1, 'cd_verified', 1),
                        (200, 20, 2, 'C:/M/PC/WLR/01.flac', '01.flac', 1, 100, 'flac', 190000, 'Sky', 19, 1, 'cd_verified', 1),
                        (300, 30, 3, 'C:/M/RH/IR/01.flac', '01.flac', 1, 100, 'flac', 240000, 'Weird Fishes', 4, 1, 'cd_verified', 1)",
                [],
            )?;
            rebuild_library_search_fts(conn)?;

            // Typo: "kanyw" -> "Kanye West"
            let kw = search_local_library(conn, "kanyw", 8, 12, 15)?;
            assert!(
                kw.artists.iter().any(|a| a.name == "Kanye West"),
                "expected 'kanyw' to match Kanye West, got {:?}",
                kw.artists.iter().map(|a| &a.name).collect::<Vec<_>>()
            );
            assert_eq!(kw.best_artist_correction.as_deref(), Some("Kanye West"));

            // Substring: "carti" -> "Playboi Carti"
            let carti = search_local_library(conn, "carti", 8, 12, 15)?;
            assert_eq!(carti.artists.first().map(|a| a.name.as_str()), Some("Playboi Carti"));

            // Multi-word typo: "playboy carty" -> "Playboi Carti"
            let carty = search_local_library(conn, "playboy carty", 8, 12, 15)?;
            assert_eq!(carty.artists.first().map(|a| a.name.as_str()), Some("Playboi Carti"));

            // Mid-word substring: "rainb" -> "In Rainbows"
            let rainb = search_local_library(conn, "rainb", 8, 12, 15)?;
            assert!(
                rainb.albums.iter().any(|a| a.title == "In Rainbows"),
                "expected 'rainb' to match In Rainbows, got {:?}",
                rainb.albums.iter().map(|a| &a.title).collect::<Vec<_>>()
            );

            // Accurate portrait rule: local artist without banner_path or remote image_url
            // must NOT leak an album cover URL in search results
            let che = search_local_library(conn, "che", 8, 12, 15)?;
            let che_art = che.artists.iter().find(|a| a.name == "che").unwrap();
            assert_eq!(che_art.image_url, None);

            // Artist with valid remote portrait keeps it immediately in Chunk 1
            let kw_art = kw.artists.iter().find(|a| a.name == "Kanye West").unwrap();
            assert_eq!(
                kw_art.image_url.as_deref(),
                Some("https://cdn-images.dzcdn.net/images/artist/abc123/1000x1000.jpg")
            );
            Ok(())
        })
        .unwrap();
    }
}
