use super::listening::load_rising_obsessions;
use super::{load_local_artist_lookup, require_direct_local};
use crate::db::telemetry::normalize_affinity_key;
use crate::server::routes::settings::OptionalPeerAddr;
use crate::server::state::{ApiError, AppState};
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{Local, Timelike, Utc};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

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
    use crate::server::build_router;
    use crate::server::routes::stats::test_helpers::{make_req, read_text, test_stats_state};
    use axum::http::{Method, StatusCode};
    use chrono::Utc;
    use rusqlite::params;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};
    use tower::ServiceExt;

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
}
