use crate::catalog::explore::canonical_album_key;
use crate::catalog::types::CatalogAlbumResult;
use crate::catalog::CatalogService;
use crate::db::Database;
use crate::missing::diff::normalize_title;
use anyhow::Result;
use chrono::{NaiveDate, Utc};
use futures_util::stream::{self, StreamExt};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const RADAR_CACHE_KEY: &str = "radar:new_drops_v2";
const RADAR_DISMISSED_KEY: &str = "radar:dismissed_ids";
const RADAR_TTL_SECS: i64 = 6 * 3600;
const RADAR_WINDOW_DAYS: i64 = 90;
const RADAR_CONCURRENCY: usize = 4;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RadarRelease {
    pub provider: String,
    pub id: String,
    pub title: String,
    pub artist_id: String,
    pub artist_name: String,
    pub local_artist_id: i64,
    pub cover_url: Option<String>,
    pub release_type: String,
    pub release_date: String,
    pub days_ago: i64,
    pub track_count: Option<i64>,
    pub explicit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RadarResponse {
    pub generated_at: i64,
    pub followed_artists: usize,
    pub releases: Vec<RadarRelease>,
}

pub fn filter_recent_missing_drops(
    followed_artist_id: i64,
    followed_artist_name: &str,
    candidates: &[CatalogAlbumResult],
    dismissed: &HashSet<String>,
    today: NaiveDate,
    window_days: i64,
) -> Vec<RadarRelease> {
    let mut out = Vec::new();
    for alb in candidates {
        if dismissed.contains(&alb.id) {
            continue;
        }
        if alb.local_album_id.is_some() || alb.owned_tracks > 0 {
            continue;
        }
        let Some(ref raw_date) = alb.release_date else {
            continue;
        };
        let prefix = raw_date.trim().get(0..10).unwrap_or(raw_date.trim());
        let Ok(parsed) = NaiveDate::parse_from_str(prefix, "%Y-%m-%d") else {
            continue;
        };
        let raw_days_ago = (today - parsed).num_days();
        // Allow up to 2 days of timezone skew (e.g. Thursday-evening Friday drops in UTC+12/+14)
        if raw_days_ago < -2 || raw_days_ago > window_days {
            continue;
        }
        let days_ago = raw_days_ago.max(0);
        out.push(RadarRelease {
            provider: alb.provider.clone(),
            id: alb.id.clone(),
            title: alb.title.clone(),
            artist_id: alb.artist_id.clone(),
            artist_name: if alb.artist_name.is_empty() {
                followed_artist_name.to_string()
            } else {
                alb.artist_name.clone()
            },
            local_artist_id: followed_artist_id,
            cover_url: alb.cover_url.clone(),
            release_type: alb.release_type.clone(),
            release_date: parsed.format("%Y-%m-%d").to_string(),
            days_ago,
            track_count: alb.track_count,
            explicit: alb.explicit,
        });
    }
    out
}

async fn load_dismissed_ids(db: &Database) -> HashSet<String> {
    db.run_read(|conn| {
        let raw: Option<String> = conn
            .query_row(
                "SELECT payload_json FROM catalog_cache WHERE cache_key = ?1",
                params![RADAR_DISMISSED_KEY],
                |r| r.get(0),
            )
            .ok();
        let list: Vec<String> = raw
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        Ok(list.into_iter().collect())
    })
    .await
    .unwrap_or_default()
}

pub async fn dismiss_radar_drop(db: &Database, release_id: &str) -> Result<()> {
    let rid = release_id.trim().to_string();
    if rid.is_empty() {
        return Ok(());
    }
    let now = Utc::now().timestamp();
    db.run(move |conn| {
        let raw: Option<String> = conn
            .query_row(
                "SELECT payload_json FROM catalog_cache WHERE cache_key = ?1",
                params![RADAR_DISMISSED_KEY],
                |r| r.get(0),
            )
            .ok();
        let mut list: Vec<String> = raw
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        if !list.iter().any(|x| x == &rid) {
            list.push(rid.clone());
        }
        let payload = serde_json::to_string(&list)?;
        conn.execute(
            "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at)
             VALUES (?1, 'local', ?2, ?3)
             ON CONFLICT(cache_key) DO UPDATE SET provider = excluded.provider, payload_json = excluded.payload_json, expires_at = excluded.expires_at",
            params![RADAR_DISMISSED_KEY, payload, now + 365 * 86400],
        )?;

        if let Ok(cached_raw) = conn.query_row(
            "SELECT payload_json FROM catalog_cache WHERE cache_key = ?1",
            params![RADAR_CACHE_KEY],
            |r| r.get::<_, String>(0),
        ) {
            if let Ok(mut cached) = serde_json::from_str::<RadarResponse>(&cached_raw) {
                cached.releases.retain(|r| r.id != rid);
                if let Ok(updated_json) = serde_json::to_string(&cached) {
                    let _ = conn.execute(
                        "UPDATE catalog_cache SET payload_json = ?2 WHERE cache_key = ?1",
                        params![RADAR_CACHE_KEY, updated_json],
                    );
                }
            }
        }
        Ok(())
    })
    .await
}

pub async fn compute_new_drops(catalog: &CatalogService, force_refresh: bool) -> Result<RadarResponse> {
    let now = Utc::now().timestamp();
    let today = Utc::now().date_naive();

    let followed: Vec<(i64, String, Option<String>)> = catalog
        .db
        .run_read(|conn| {
            let mut st = conn.prepare(
                "SELECT id, display_name, deezer_id
                 FROM local_artists
                 WHERE track_discography = 1 AND is_local_only = 0
                 ORDER BY display_name COLLATE NOCASE ASC",
            )?;
            let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
            Ok(rows.flatten().collect::<Vec<_>>())
        })
        .await?;

    let followed_count = followed.len();
    // If the user has not explicitly followed artists yet, fall back to top library artists
    // so enabling "New Drops" on Home still surfaces relevant fresh releases immediately.
    let targets: Vec<(i64, String, Option<String>)> = if !followed.is_empty() {
        followed
    } else {
        catalog
            .db
            .run(|conn| {
                let mut st = conn.prepare(
                    "SELECT ar.id, ar.display_name, ar.deezer_id
                     FROM local_artists ar
                     LEFT JOIN local_tracks t ON t.artist_id = ar.id
                     WHERE ar.is_local_only = 0
                     GROUP BY ar.id
                     ORDER BY COUNT(t.id) DESC, ar.updated_at DESC
                     LIMIT 10",
                )?;
                let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
                Ok(rows.flatten().collect::<Vec<_>>())
            })
            .await
            .unwrap_or_default()
    };

    let followed_ids: HashSet<i64> = targets.iter().map(|(id, _, _)| *id).collect();
    let followed_norm_names: HashSet<String> = targets
        .iter()
        .map(|(_, name, _)| normalize_title(name))
        .collect();
    let (dismissed, bundle) = tokio::join!(
        load_dismissed_ids(&catalog.db),
        catalog.load_local_lookup()
    );
    let bundle = bundle?;

    if !force_refresh {
        if let Ok(Some(mut cached)) = catalog
            .db
            .run(move |conn| {
                let row: Option<(String, i64)> = conn
                    .query_row(
                        "SELECT payload_json, expires_at FROM catalog_cache WHERE cache_key = ?1",
                        params![RADAR_CACHE_KEY],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .ok();
                if let Some((json, exp)) = row {
                    if exp > now {
                        if let Ok(parsed) = serde_json::from_str::<RadarResponse>(&json) {
                            return Ok(Some(parsed));
                        }
                    }
                }
                Ok(None)
            })
            .await
        {
            if cached.followed_artists == followed_count
                && (!cached.releases.is_empty() || targets.is_empty())
            {
                let mut seen_ids: HashSet<String> = HashSet::new();
                let mut seen_keys: HashSet<String> = HashSet::new();
                cached.releases.retain_mut(|rel| {
                    if dismissed.contains(&rel.id) {
                        return false;
                    }
                    if !followed_ids.contains(&rel.local_artist_id)
                        && !followed_norm_names.contains(&normalize_title(&rel.artist_name))
                    {
                        return false;
                    }
                    if bundle.album_by_catalog_id.contains_key(&rel.id) {
                        return false;
                    }
                    let base_key = canonical_album_key(&rel.artist_name, &rel.title);
                    if bundle.owned_base_keys.contains(&base_key) {
                        return false;
                    }
                    if let Ok(parsed) = NaiveDate::parse_from_str(
                        rel.release_date.trim().get(0..10).unwrap_or(rel.release_date.trim()),
                        "%Y-%m-%d",
                    ) {
                        let raw_days_ago = (today - parsed).num_days();
                        if raw_days_ago < -2 || raw_days_ago > RADAR_WINDOW_DAYS {
                            return false;
                        }
                        rel.days_ago = raw_days_ago.max(0);
                    }
                    seen_ids.insert(rel.id.clone()) && seen_keys.insert(base_key)
                });
                cached.followed_artists = followed_count;
                return Ok(cached);
            }
        }
    }

    let mut all_releases: Vec<RadarRelease> = Vec::new();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut had_upstream_error = false;

    let per_artist_drops: Vec<(Vec<RadarRelease>, bool)> = stream::iter(targets)
        .map(|(local_id, name, mut deezer_id)| {
            let catalog = catalog.clone();
            let dismissed = dismissed.clone();
            async move {
                catalog.yield_if_interactive().await;
                let mut errored = false;
                if deezer_id.is_none() {
                    match catalog.deezer.search_artists(&name).await {
                        Ok(hits) => {
                            let norm_target = normalize_title(&name);
                            let best = hits
                                .iter()
                                .find(|h| normalize_title(&h.name) == norm_target)
                                .or_else(|| hits.first());
                            if let Some(best) = best {
                                let did = best.id.to_string();
                                deezer_id = Some(did.clone());
                                let _ = catalog
                                    .db
                                    .run(move |conn| {
                                        conn.execute(
                                            "UPDATE local_artists SET deezer_id = ?1 WHERE id = ?2",
                                            params![did, local_id],
                                        )?;
                                        Ok(())
                                    })
                                    .await;
                            }
                        }
                        Err(_) => {
                            errored = true;
                        }
                    }
                }
                let Some(did) = deezer_id else {
                    return (Vec::new(), errored);
                };

                // Fast path: fetch Deezer albums directly (no MusicBrainz waterfall or 20-album hydration)
                let combined: Vec<CatalogAlbumResult> = match tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    catalog.deezer.artist_albums(&did),
                )
                .await
                {
                    Ok(Ok(raw)) => raw
                        .into_iter()
                        .filter(|a| !crate::catalog::normalize::is_extra_release_title(&a.title))
                        .map(|alb| {
                            let rt = match alb.record_type.as_deref().map(|s| s.to_ascii_lowercase()).as_deref() {
                                Some("ep") => "ep",
                                Some("single") => "single",
                                Some("compile") | Some("compilation") => "compilation",
                                _ => match alb.nb_tracks {
                                    Some(n) if n <= 2 => "single",
                                    Some(n) if n <= 6 => "ep",
                                    _ => "album",
                                },
                            };
                            CatalogAlbumResult {
                                provider: "deezer".to_string(),
                                id: alb.id.to_string(),
                                title: alb.title,
                                artist_id: did.clone(),
                                artist_name: alb
                                    .artist
                                    .map(|ar| ar.name)
                                    .unwrap_or_else(|| name.clone()),
                                cover_url: alb.cover_xl.or(alb.cover_big).or(alb.cover_medium),
                                release_type: rt.to_string(),
                                release_date: alb.release_date,
                                track_count: alb.nb_tracks.filter(|&n| n > 0),
                                explicit: alb.explicit_lyrics.unwrap_or(false),
                                local_album_id: None,
                                owned_tracks: 0,
                                itunes_collection_id: None,
                                apple_music_url: None,
                                deezer_id: Some(alb.id.to_string()),
                                fans: None,
                            }
                        })
                        .collect(),
                    _ => {
                        errored = true;
                        Vec::new()
                    }
                };

                (
                    filter_recent_missing_drops(
                        local_id,
                        &name,
                        &combined,
                        &dismissed,
                        today,
                        RADAR_WINDOW_DAYS,
                    ),
                    errored,
                )
            }
        })
        .buffer_unordered(RADAR_CONCURRENCY)
        .collect()
        .await;

    for (drops, errored) in per_artist_drops {
        if errored {
            had_upstream_error = true;
        }
        for d in drops {
            if bundle.album_by_catalog_id.contains_key(&d.id) {
                continue;
            }
            let base_key = canonical_album_key(&d.artist_name, &d.title);
            if bundle.owned_base_keys.contains(&base_key) {
                continue;
            }
            if seen_ids.insert(d.id.clone()) && seen_keys.insert(base_key) {
                all_releases.push(d);
            }
        }
    }

    all_releases.sort_by(|a, b| {
        a.days_ago
            .cmp(&b.days_ago)
            .then_with(|| b.release_date.cmp(&a.release_date))
            .then_with(|| a.title.cmp(&b.title))
    });

    let res = RadarResponse {
        generated_at: now,
        followed_artists: followed_count,
        releases: all_releases,
    };

    // Never poison the 6h cache with an empty list if upstream fetches timed out / failed
    if !res.releases.is_empty() || !had_upstream_error {
        if let Ok(json) = serde_json::to_string(&res) {
            let exp = now + RADAR_TTL_SECS;
            let _ = catalog
                .db
                .run(move |conn| {
                    conn.execute(
                        "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at)
                         VALUES (?1, 'local', ?2, ?3)
                         ON CONFLICT(cache_key) DO UPDATE SET provider = excluded.provider, payload_json = excluded.payload_json, expires_at = excluded.expires_at",
                        params![RADAR_CACHE_KEY, json, exp],
                    )?;
                    Ok(())
                })
                .await;
        }
    }

    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_alb(id: &str, title: &str, date: &str, local_album_id: Option<i64>, owned: i64) -> CatalogAlbumResult {
        CatalogAlbumResult {
            provider: "deezer".to_string(),
            id: id.to_string(),
            title: title.to_string(),
            artist_id: "99".to_string(),
            artist_name: "Artist X".to_string(),
            cover_url: Some("https://img.test/cover.jpg".to_string()),
            release_type: "album".to_string(),
            release_date: Some(date.to_string()),
            track_count: Some(10),
            explicit: false,
            local_album_id,
            owned_tracks: owned,
            itunes_collection_id: None,
            apple_music_url: None,
            deezer_id: Some(id.to_string()),
            fans: None,
        }
    }

    #[test]
    fn filters_recent_missing_releases_within_60_days_and_excludes_owned_and_dismissed() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 13).unwrap();
        let candidates = vec![
            mk_alb("r_old", "Too Old", "2026-09-01", None, 0),
            mk_alb("r_owned", "Already Owned", "2026-12-01", Some(4), 10),
            mk_alb("r_dismissed", "Dismissed Single", "2026-12-10", None, 0),
            mk_alb("r_recent_1", "Brand New EP", "2026-12-05", None, 0),
            mk_alb("r_recent_2", "Fresh Single", "2026-12-12", None, 0),
        ];
        let mut dismissed = HashSet::new();
        dismissed.insert("r_dismissed".to_string());

        let mut drops = filter_recent_missing_drops(7, "Artist X", &candidates, &dismissed, today, 60);
        drops.sort_by_key(|d| d.days_ago);

        assert_eq!(drops.len(), 2);
        assert_eq!(drops[0].id, "r_recent_2");
        assert_eq!(drops[0].days_ago, 1);
        assert_eq!(drops[1].id, "r_recent_1");
        assert_eq!(drops[1].days_ago, 8);
    }

    #[test]
    fn allows_timezone_skewed_release_dates_up_to_two_days_ahead() {
        let today = NaiveDate::from_ymd_opt(2026, 12, 13).unwrap();
        let candidates = vec![
            mk_alb("r_tz_tomorrow", "Friday Midnight Drop", "2026-12-14", None, 0),
            mk_alb("r_far_future", "Next Month Preorder", "2027-01-10", None, 0),
        ];
        let drops = filter_recent_missing_drops(7, "Artist X", &candidates, &HashSet::new(), today, 60);
        assert_eq!(drops.len(), 1);
        assert_eq!(drops[0].id, "r_tz_tomorrow");
        assert_eq!(drops[0].days_ago, 0);
    }
}
