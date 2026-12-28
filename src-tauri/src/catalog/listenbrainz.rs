use crate::db::Database;
use anyhow::Result;
use chrono::Utc;
use governor::{Quota, RateLimiter};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::num::NonZeroU32;
use std::sync::Arc;
use std::time::Duration;

type SharedLimiter = Arc<
    RateLimiter<
        governor::state::NotKeyed,
        governor::state::InMemoryState,
        governor::clock::DefaultClock,
    >,
>;

const LB_SIMILAR_ARTISTS_ENDPOINT: &str = "https://labs.api.listenbrainz.org/similar-artists/json";
const LB_SIMILAR_ALGORITHM: &str =
    "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";
const LB_TIMEOUT: Duration = Duration::from_secs(3);
const LB_CACHE_TTL_SECS: i64 = 7 * 24 * 3600;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ListenBrainzSimilarArtist {
    pub mbid: String,
    pub name: String,
    pub score: f64,
}

#[derive(Debug, Deserialize)]
struct RawSimilarRow {
    #[serde(alias = "similar_artist_mbid", alias = "artist_mbid")]
    artist_mbid: Option<String>,
    #[serde(alias = "similar_artist_name", alias = "name")]
    name: Option<String>,
    #[serde(default)]
    score: Option<f64>,
}

/// Fault-tolerant, zero-auth, 1 req/sec rate-limited client for ListenBrainz Labs
/// Similar Artists (`labs.api.listenbrainz.org/similar-artists/json`), backed by SQLite cache.
#[derive(Clone)]
pub struct ListenBrainzClient {
    http: reqwest::Client,
    limiter: SharedLimiter,
}

impl ListenBrainzClient {
    pub fn new(http: reqwest::Client) -> Self {
        let quota = Quota::per_second(NonZeroU32::new(1).unwrap());
        Self {
            http,
            limiter: Arc::new(RateLimiter::direct(quota)),
        }
    }

    pub fn cache_key(mbid: &str) -> String {
        format!("listenbrainz_similar_v1:{}", mbid.trim().to_ascii_lowercase())
    }

    pub fn parse_similar_response(body: &str, seed_mbid: &str, limit: usize) -> Vec<ListenBrainzSimilarArtist> {
        let Ok(rows) = serde_json::from_str::<Vec<RawSimilarRow>>(body) else {
            return Vec::new();
        };
        let seed_lower = seed_mbid.trim().to_ascii_lowercase();
        let mut out = Vec::new();
        for row in rows {
            let Some(mbid) = row.artist_mbid.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
                continue;
            };
            if mbid.eq_ignore_ascii_case(&seed_lower) {
                continue;
            }
            let Some(name) = row.name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) else {
                continue;
            };
            out.push(ListenBrainzSimilarArtist {
                mbid,
                name,
                score: row.score.unwrap_or(0.0),
            });
            if out.len() >= limit {
                break;
            }
        }
        out
    }

    /// Fetch similar artists for a known MusicBrainz artist UUID (`mbid`), reading/writing
    /// SQLite `catalog_cache`. Silently returns `Vec::new()` on any timeout, network error,
    /// or unexpected payload so recommendations never degrade.
    pub async fn similar_artists_cached(
        &self,
        db: &Database,
        mbid: &str,
        limit: usize,
    ) -> Vec<ListenBrainzSimilarArtist> {
        let clean_mbid = mbid.trim().to_string();
        if clean_mbid.len() < 16 || limit == 0 {
            return Vec::new();
        }

        let key = Self::cache_key(&clean_mbid);
        let now = Utc::now().timestamp();

        // 1. Check SQLite cache
        let cached_opt: Option<String> = db
            .run({
                let key = key.clone();
                move |conn| {
                    let res = conn.query_row(
                        "SELECT payload_json FROM catalog_cache WHERE cache_key = ?1 AND expires_at > ?2",
                        params![key, now],
                        |r| r.get::<_, String>(0),
                    );
                    Ok(res.ok())
                }
            })
            .await
            .ok()
            .flatten();

        if let Some(raw) = cached_opt {
            if let Ok(mut parsed) = serde_json::from_str::<Vec<ListenBrainzSimilarArtist>>(&raw) {
                parsed.truncate(limit);
                return parsed;
            }
        }

        // 2. Rate-limited fault-tolerant remote fetch (1 req/sec, 0 API keys)
        let fetched = match self.fetch_similar_remote(&clean_mbid, limit.max(12)).await {
            Ok(list) => list,
            Err(e) => {
                tracing::debug!(mbid = %clean_mbid, error = %e, "listenbrainz similar artists unavailable");
                return Vec::new();
            }
        };

        // 3. Cache result (even empty list for short 12h TTL to avoid hammering)
        let ttl = if fetched.is_empty() { 12 * 3600 } else { LB_CACHE_TTL_SECS };
        if let Ok(json) = serde_json::to_string(&fetched) {
            let exp = now + ttl;
            let _ = db
                .run(move |conn| {
                    conn.execute(
                        "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at)
                         VALUES (?1, 'listenbrainz', ?2, ?3)
                         ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, expires_at = excluded.expires_at",
                        params![key, json, exp],
                    )?;
                    Ok(())
                })
                .await;
        }

        fetched.into_iter().take(limit).collect()
    }

    async fn fetch_similar_remote(
        &self,
        mbid: &str,
        limit: usize,
    ) -> Result<Vec<ListenBrainzSimilarArtist>> {
        self.limiter.until_ready().await;
        let url = format!(
            "{}?artist_mbids={}&algorithm={}",
            LB_SIMILAR_ARTISTS_ENDPOINT,
            urlencoding::encode(mbid),
            urlencoding::encode(LB_SIMILAR_ALGORITHM)
        );
        let resp = tokio::time::timeout(
            LB_TIMEOUT,
            self.http
                .get(&url)
                .header("User-Agent", "Crate/2.4 (local-music-manager)")
                .send(),
        )
        .await
        .map_err(|_| anyhow::anyhow!("ListenBrainz Labs request timed out"))??
        .error_for_status()?;
        let body = tokio::time::timeout(LB_TIMEOUT, resp.text())
            .await
            .map_err(|_| anyhow::anyhow!("ListenBrainz Labs body timed out"))??;
        Ok(Self::parse_similar_response(&body, mbid, limit))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_listenbrainz_similar_artists_and_excludes_seed() {
        let sample = r#"[
            {"artist_mbid": "11111111-1111-1111-1111-111111111111", "name": "Seed Artist", "score": 999},
            {"artist_mbid": "22222222-2222-2222-2222-222222222222", "name": "Ken Carson", "score": 412.5},
            {"similar_artist_mbid": "33333333-3333-3333-3333-333333333333", "similar_artist_name": "Destroy Lonely", "score": 388.0}
        ]"#;
        let parsed = ListenBrainzClient::parse_similar_response(
            sample,
            "11111111-1111-1111-1111-111111111111",
            8,
        );
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "Ken Carson");
        assert_eq!(parsed[1].name, "Destroy Lonely");
    }

    #[tokio::test]
    async fn similar_artists_reads_from_sqlite_cache_without_network() {
        let db = Database::open_in_memory().unwrap();
        let mbid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let key = ListenBrainzClient::cache_key(mbid);
        let cached = vec![ListenBrainzSimilarArtist {
            mbid: "ffffffff-1111-2222-3333-444444444444".to_string(),
            name: "OsamaSon".to_string(),
            score: 510.0,
        }];
        let json = serde_json::to_string(&cached).unwrap();
        let exp = Utc::now().timestamp() + 3600;
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at) VALUES (?1, 'listenbrainz', ?2, ?3)",
                params![key, json, exp],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let client = ListenBrainzClient::new(reqwest::Client::new());
        let got = client.similar_artists_cached(&db, mbid, 6).await;
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].name, "OsamaSon");
    }
}
