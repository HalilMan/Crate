use super::browse::ArtistsQuery;
use crate::db::LocalTrack;
use crate::server::state::{ApiError, AppState};
use axum::extract::{Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub async fn search_local_tracks(
    State(st): State<AppState>,
    Query(query): Query<ArtistsQuery>,
) -> Result<Json<Vec<LocalTrack>>, ApiError> {
    let q = query.q.unwrap_or_default().trim().to_string();
    if q.is_empty() {
        return Ok(Json(vec![]));
    }
    let tracks = st
        .db
        .run_read(move |conn| search_local_tracks_db(conn, &q))
        .await?;
    Ok(Json(tracks))
}

pub(crate) fn search_local_tracks_db(
    conn: &rusqlite::Connection,
    q: &str,
) -> anyhow::Result<Vec<LocalTrack>> {
    let hits = crate::db::local_search::search_local_library(conn, q, 0, 0, 50)?;
    let ids: Vec<i64> = hits
        .tracks
        .into_iter()
        .filter_map(|t| t.local_track_id)
        .collect();
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let ph = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT t.id, t.album_id, t.artist_id, ar.display_name, al.title,
                t.file_path, t.filename, t.file_size, t.codec, t.bit_depth,
                t.sample_rate, t.bitrate_kbps, t.duration_ms, t.title,
                t.track_number, t.disc_number, t.isrc, t.quality_tier, t.audit_json,
                t.master_ceiling, t.master_ceiling_source, t.integrity_status
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id
         WHERE t.id IN ({})",
        ph
    );
    let mut stmt = conn.prepare(&sql)?;
    let param_vals: Vec<rusqlite::types::Value> = ids
        .iter()
        .map(|&id| rusqlite::types::Value::Integer(id))
        .collect();
    let rows = stmt.query_map(rusqlite::params_from_iter(param_vals), |r| {
        Ok(LocalTrack {
            id: r.get(0)?,
            album_id: r.get(1)?,
            artist_id: r.get(2)?,
            artist_name: r.get(3)?,
            album_title: r.get(4)?,
            file_path: r.get(5)?,
            filename: r.get(6)?,
            file_size: r.get(7)?,
            codec: r.get(8)?,
            bit_depth: r.get(9)?,
            sample_rate: r.get(10)?,
            bitrate_kbps: r.get(11)?,
            duration_ms: r.get(12)?,
            title: r.get(13)?,
            track_number: r.get(14)?,
            disc_number: r.get(15)?,
            isrc: r.get(16)?,
            quality_tier: r.get(17)?,
            audit_json: r.get(18)?,
            master_ceiling: r.get(19)?,
            master_ceiling_source: r.get(20)?,
            integrity_status: r.get(21)?,
        })
    })?;
    let by_id: HashMap<i64, LocalTrack> = rows.flatten().map(|t| (t.id, t)).collect();
    let mut tracks = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(t) = by_id.get(&id) {
            tracks.push(t.clone());
        }
    }
    Ok(tracks)
}

// ---------------------------------------------------------------------------
// Keyset (Cursor) Pagination for Local Tracks: GET /api/v1/library/tracks/page
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
pub struct TracksPageQuery {
    pub sort: Option<String>,
    pub dir: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
    pub q: Option<String>,
    pub missing_cover: Option<bool>,
    pub year_min: Option<i64>,
    pub year_max: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackPageResponse {
    pub items: Vec<LocalTrack>,
    pub next_cursor: Option<String>,
    pub total_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct TrackKeysetCursor {
    sort: String,
    dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    s: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    n: Option<i64>,
    id: i64,
}

fn hex_encode_bytes(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{:02x}", b);
    }
    out
}

fn hex_decode_bytes(hex: &str) -> Option<Vec<u8>> {
    let trimmed = hex.trim();
    if trimmed.is_empty() || trimmed.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(trimmed.len() / 2);
    for i in (0..trimmed.len()).step_by(2) {
        let byte = u8::from_str_radix(&trimmed[i..i + 2], 16).ok()?;
        out.push(byte);
    }
    Some(out)
}

fn encode_track_cursor(cursor: &TrackKeysetCursor) -> Option<String> {
    let bytes = serde_json::to_vec(cursor).ok()?;
    Some(hex_encode_bytes(&bytes))
}

fn decode_track_cursor(raw: &str) -> Option<TrackKeysetCursor> {
    let bytes = hex_decode_bytes(raw)?;
    serde_json::from_slice(&bytes).ok()
}

fn escape_like_pattern(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('%');
    for ch in raw.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out.push('%');
    out
}

pub fn query_tracks_page(
    conn: &rusqlite::Connection,
    query: &TracksPageQuery,
) -> anyhow::Result<TrackPageResponse> {
    let sort_key = match query
        .sort
        .as_deref()
        .map(str::trim)
        .unwrap_or("recent")
        .to_ascii_lowercase()
        .as_str()
    {
        "title" => "title",
        "artist" => "artist",
        "album" => "album",
        "duration" => "duration",
        _ => "recent",
    };

    let dir_key = match query
        .dir
        .as_deref()
        .map(str::trim)
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("asc") => "asc",
        Some("desc") => "desc",
        _ => {
            if sort_key == "recent" {
                "desc"
            } else {
                "asc"
            }
        }
    };

    let limit = query.limit.unwrap_or(100).clamp(1, 250);
    let is_numeric_sort = matches!(sort_key, "recent" | "duration");
    let sort_expr = match sort_key {
        "title" => "LOWER(t.title)",
        "artist" => "LOWER(ar.display_name)",
        "album" => "LOWER(al.title)",
        "duration" => "COALESCE(t.duration_ms, 0)",
        _ => "t.mtime",
    };

    let mut base_clauses: Vec<String> = Vec::new();
    let mut base_params: Vec<rusqlite::types::Value> = Vec::new();

    if let Some(q_raw) = query.q.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let pat = escape_like_pattern(&q_raw.to_ascii_lowercase());
        base_clauses.push(
            "(LOWER(t.title) LIKE ? ESCAPE '\\' OR LOWER(ar.display_name) LIKE ? ESCAPE '\\' OR LOWER(al.title) LIKE ? ESCAPE '\\')".to_string(),
        );
        base_params.push(rusqlite::types::Value::Text(pat.clone()));
        base_params.push(rusqlite::types::Value::Text(pat.clone()));
        base_params.push(rusqlite::types::Value::Text(pat));
    }

    if query.missing_cover == Some(true) {
        base_clauses.push("COALESCE(TRIM(al.cover_path), '') = ''".to_string());
    }
    if let Some(ymin) = query.year_min {
        base_clauses.push("al.release_year >= ?".to_string());
        base_params.push(rusqlite::types::Value::Integer(ymin));
    }
    if let Some(ymax) = query.year_max {
        base_clauses.push("al.release_year <= ?".to_string());
        base_params.push(rusqlite::types::Value::Integer(ymax));
    }

    let base_where = if base_clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", base_clauses.join(" AND "))
    };

    let count_sql = format!(
        "SELECT COUNT(*)
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id{}",
        base_where
    );
    let total_count: i64 = conn.query_row(
        &count_sql,
        rusqlite::params_from_iter(base_params.iter().cloned()),
        |r| r.get(0),
    )?;

    let mut page_clauses = base_clauses;
    let mut page_params = base_params;

    if let Some(raw_cursor) = query.cursor.as_deref().filter(|s| !s.trim().is_empty()) {
        if let Some(cur) = decode_track_cursor(raw_cursor) {
            if cur.sort == sort_key && cur.dir == dir_key {
                let cmp = if dir_key == "asc" { ">" } else { "<" };
                if is_numeric_sort {
                    if let Some(nv) = cur.n {
                        page_clauses.push(format!(
                            "(({expr} {cmp} ?) OR ({expr} = ? AND t.id {cmp} ?))",
                            expr = sort_expr,
                            cmp = cmp
                        ));
                        page_params.push(rusqlite::types::Value::Integer(nv));
                        page_params.push(rusqlite::types::Value::Integer(nv));
                        page_params.push(rusqlite::types::Value::Integer(cur.id));
                    }
                } else if let Some(sv) = cur.s {
                    page_clauses.push(format!(
                        "(({expr} {cmp} ?) OR ({expr} = ? AND t.id {cmp} ?))",
                        expr = sort_expr,
                        cmp = cmp
                    ));
                    page_params.push(rusqlite::types::Value::Text(sv.clone()));
                    page_params.push(rusqlite::types::Value::Text(sv));
                    page_params.push(rusqlite::types::Value::Integer(cur.id));
                }
            }
        }
    }

    let page_where = if page_clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", page_clauses.join(" AND "))
    };
    let dir_sql = if dir_key == "asc" { "ASC" } else { "DESC" };
    let select_sql = format!(
        "SELECT t.id, t.album_id, t.artist_id, ar.display_name, al.title,
                t.file_path, t.filename, t.file_size, t.codec, t.bit_depth,
                t.sample_rate, t.bitrate_kbps, t.duration_ms, t.title,
                t.track_number, t.disc_number, t.isrc, t.quality_tier, t.audit_json,
                t.master_ceiling, t.master_ceiling_source, t.integrity_status, t.mtime
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id
         {where_clause}
         ORDER BY {sort_expr} {dir_sql}, t.id {dir_sql}
         LIMIT ?",
        where_clause = page_where,
        sort_expr = sort_expr,
        dir_sql = dir_sql
    );
    page_params.push(rusqlite::types::Value::Integer((limit + 1) as i64));

    let mut stmt = conn.prepare(&select_sql)?;
    let rows = stmt.query_map(rusqlite::params_from_iter(page_params), |r| {
        let track = LocalTrack {
            id: r.get(0)?,
            album_id: r.get(1)?,
            artist_id: r.get(2)?,
            artist_name: r.get(3)?,
            album_title: r.get(4)?,
            file_path: r.get(5)?,
            filename: r.get(6)?,
            file_size: r.get(7)?,
            codec: r.get(8)?,
            bit_depth: r.get(9)?,
            sample_rate: r.get(10)?,
            bitrate_kbps: r.get(11)?,
            duration_ms: r.get(12)?,
            title: r.get(13)?,
            track_number: r.get(14)?,
            disc_number: r.get(15)?,
            isrc: r.get(16)?,
            quality_tier: r.get(17)?,
            audit_json: r.get(18)?,
            master_ceiling: r.get(19)?,
            master_ceiling_source: r.get(20)?,
            integrity_status: r.get(21)?,
        };
        let mtime: i64 = r.get(22)?;
        Ok((track, mtime))
    })?;

    let mut collected: Vec<(LocalTrack, i64)> = rows.flatten().collect();
    let has_more = collected.len() > limit;
    if has_more {
        collected.truncate(limit);
    }

    let next_cursor = if has_more {
        collected.last().and_then(|(last_track, last_mtime)| {
            let cur = match sort_key {
                "title" => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: Some(last_track.title.to_ascii_lowercase()),
                    n: None,
                    id: last_track.id,
                },
                "artist" => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: Some(last_track.artist_name.to_ascii_lowercase()),
                    n: None,
                    id: last_track.id,
                },
                "album" => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: Some(last_track.album_title.to_ascii_lowercase()),
                    n: None,
                    id: last_track.id,
                },
                "duration" => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: None,
                    n: Some(last_track.duration_ms.unwrap_or(0)),
                    id: last_track.id,
                },
                _ => TrackKeysetCursor {
                    sort: sort_key.to_string(),
                    dir: dir_key.to_string(),
                    s: None,
                    n: Some(*last_mtime),
                    id: last_track.id,
                },
            };
            encode_track_cursor(&cur)
        })
    } else {
        None
    };

    let items = collected.into_iter().map(|(t, _)| t).collect();
    Ok(TrackPageResponse {
        items,
        next_cursor,
        total_count,
    })
}

pub async fn list_tracks_page(
    State(st): State<AppState>,
    Query(query): Query<TracksPageQuery>,
) -> Result<Json<TrackPageResponse>, ApiError> {
    let page = st
        .db
        .run_read(move |conn| query_tracks_page(conn, &query))
        .await?;
    Ok(Json(page))
}

#[cfg(test)]
mod tests {
    use crate::db::Database;

    #[test]
    fn tracks_page_keyset_pagination_has_no_duplicates_or_skips_across_sorts_and_filters() {
        use super::{query_tracks_page, TracksPageQuery};
        use std::collections::HashSet;

        let db = Database::open_in_memory().unwrap();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at)
                 VALUES (1, 'Daft Punk', 'Daft Punk', 1), (2, 'Tame Impala', 'Tame Impala', 1)",
                [],
            )?;
            // Album 1 has local cover; Album 2 lacks local cover
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, release_year, owned_tracks, cover_path, updated_at)
                 VALUES (1, 1, 'C:/M/DP/Discovery', 'Discovery', 2001, 4, 'C:/M/DP/Discovery/cover.jpg', 100),
                        (2, 2, 'C:/M/TI/Currents', 'Currents', 2015, 3, NULL, 200)",
                [],
            )?;
            // Intentionally include ties on title, artist, and mtime to test (sort_col, id) stability
            let seed = [
                (1, 1, 1, "Alpha", 1000, 180_000),
                (2, 1, 1, "Alpha", 1000, 240_000),
                (3, 1, 1, "Bravo", 2000, 210_000),
                (4, 1, 1, "Delta", 3000, 300_000),
                (5, 2, 2, "Charlie", 2000, 210_000),
                (6, 2, 2, "Echo", 4000, 150_000),
                (7, 2, 2, "Foxtrot", 5000, 420_000),
            ];
            for (id, alb_id, art_id, title, mtime, dur) in seed {
                conn.execute(
                    "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, duration_ms, title, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1000, 'flac', ?7, ?8, 100)",
                    rusqlite::params![
                        id,
                        alb_id,
                        art_id,
                        format!("C:/M/{}.flac", id),
                        format!("{}.flac", id),
                        mtime,
                        dur,
                        title
                    ],
                )?;
            }

            // Verify exhaustive paging with limit=2 across title, artist, and recent sorts
            for (sort, dir, expected_ids) in [
                ("title", "asc", vec![1, 2, 3, 5, 4, 6, 7]),
                ("artist", "asc", vec![1, 2, 3, 4, 5, 6, 7]),
                ("recent", "desc", vec![7, 6, 4, 5, 3, 2, 1]),
                ("duration", "asc", vec![6, 1, 3, 5, 2, 4, 7]),
            ] {
                let mut collected_ids = Vec::new();
                let mut cursor: Option<String> = None;
                let mut guard = 0;
                loop {
                    guard += 1;
                    assert!(guard <= 10, "pagination loop should terminate");
                    let page = query_tracks_page(
                        conn,
                        &TracksPageQuery {
                            sort: Some(sort.to_string()),
                            dir: Some(dir.to_string()),
                            cursor: cursor.clone(),
                            limit: Some(2),
                            ..Default::default()
                        },
                    )?;
                    assert_eq!(page.total_count, 7);
                    for item in page.items {
                        collected_ids.push(item.id);
                    }
                    cursor = page.next_cursor;
                    if cursor.is_none() {
                        break;
                    }
                }
                let unique: HashSet<i64> = collected_ids.iter().copied().collect();
                assert_eq!(unique.len(), 7, "no duplicates for sort={sort}");
                assert_eq!(collected_ids, expected_ids, "exact order for sort={sort}");
            }

            // Verify missing_cover + year_min + q filters
            let missing_cov = query_tracks_page(
                conn,
                &TracksPageQuery {
                    missing_cover: Some(true),
                    year_min: Some(2010),
                    limit: Some(10),
                    ..Default::default()
                },
            )?;
            assert_eq!(missing_cov.total_count, 3);
            assert_eq!(missing_cov.items.len(), 3);
            assert!(missing_cov.items.iter().all(|t| t.album_id == 2));

            let searched = query_tracks_page(
                conn,
                &TracksPageQuery {
                    q: Some("alpha".to_string()),
                    sort: Some("title".to_string()),
                    limit: Some(1),
                    ..Default::default()
                },
            )?;
            assert_eq!(searched.total_count, 2);
            assert_eq!(searched.items.len(), 1);
            assert!(searched.next_cursor.is_some());
            let searched_p2 = query_tracks_page(
                conn,
                &TracksPageQuery {
                    q: Some("alpha".to_string()),
                    sort: Some("title".to_string()),
                    cursor: searched.next_cursor,
                    limit: Some(1),
                    ..Default::default()
                },
            )?;
            assert_eq!(searched_p2.items.len(), 1);
            assert_ne!(searched.items[0].id, searched_p2.items[0].id);
            assert!(searched_p2.next_cursor.is_none());
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn search_local_tracks_handles_punctuation_and_fts5_operators_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let db = Database::open(&tmp.path().join("search_punct.db")).unwrap();
        db.run(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at)
                 VALUES (1, 'AC-DC', 'AC/DC', 100),
                        (2, 'Jay-Z', 'Jay-Z', 100),
                        (3, 'Frank Ocean', 'Frank Ocean', 100)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at)
                 VALUES (10, 1, '/tmp/acdc/bib', 'Back in Black', 1, 100),
                        (20, 2, '/tmp/jayz/bp', 'The Blueprint', 1, 100),
                        (30, 3, '/tmp/fo/co', 'Channel Orange (R&B)', 1, 100)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (id, album_id, artist_id, title, file_path, filename, file_size, codec, mtime, updated_at)
                 VALUES (100, 10, 1, 'Back in Black (Remix)', '/tmp/acdc/bib/01.flac', '01.flac', 1000, 'flac', 100, 100),
                        (200, 20, 2, 'Don''t You Know', '/tmp/jayz/bp/01.flac', '01.flac', 1000, 'flac', 100, 100),
                        (300, 30, 3, 'Not Just Money OR Nothing', '/tmp/fo/co/01.flac', '01.flac', 1000, 'flac', 100, 100)",
                [],
            )?;
            crate::db::local_search::rebuild_library_search_fts(conn)?;
            Ok(())
        })
        .await
        .unwrap();

        for q in ["AC/DC", "Jay-Z", "R&B", "Don't", "(Remix)", "OR", "AND", "NOT"] {
            let q_owned = q.to_string();
            let res = db
                .run_read(move |conn| super::search_local_tracks_db(conn, &q_owned))
                .await
                .unwrap_or_else(|e| panic!("query {:?} must not error: {}", q, e));
            if matches!(q, "AC/DC" | "Jay-Z" | "R&B" | "Don't" | "(Remix)") {
                assert!(
                    !res.is_empty(),
                    "expected at least one track hit for punctuation query {:?}",
                    q
                );
            }
        }
    }
}
