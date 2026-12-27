use crate::catalog::itunes::ItunesItem;
use crate::catalog::{fetch_with_timeout, CatalogService, CATALOG_REQ_TIMEOUT};
use crate::missing::diff::{fuzzy_similarity, normalize_title, strip_album_scoped_variants};
use chrono::Utc;
use serde::{Deserialize, Serialize};

const PREVIEW_EXPIRY_MARGIN_SECS: i64 = 60;
const DEEZER_PREVIEW_DEFAULT_TTL_SECS: i64 = 25 * 60;
const ITUNES_PREVIEW_CACHE_TTL_SECS: i64 = 7 * 24 * 3600;
const PREVIEW_MISS_TTL_SECS: i64 = 6 * 3600;

#[derive(Debug, Clone, Deserialize)]
pub struct ResolvePreviewRequest {
    pub provider: Option<String>,
    pub track_id: Option<String>,
    #[serde(default)]
    pub artist: String,
    #[serde(default)]
    pub title: String,
    pub album: Option<String>,
    pub cached_url: Option<String>,
    #[serde(default)]
    pub force_refresh: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ResolvePreviewResponse {
    pub available: bool,
    pub preview_url: Option<String>,
    pub source: Option<String>,
    pub expires_at: Option<i64>,
    pub status: String,
}

impl ResolvePreviewResponse {
    pub fn unavailable() -> Self {
        Self {
            available: false,
            preview_url: None,
            source: None,
            expires_at: None,
            status: "unavailable".to_string(),
        }
    }
}

/// Extract a Unix timestamp from signed URL query parameters like Deezer's
/// `hdnea=exp=1735290000~acl=...` or `&exp=1735290000`.
pub fn extract_preview_expiry_unix(url: &str) -> Option<i64> {
    let lower = url.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut idx = 0usize;
    while let Some(rel) = lower[idx..].find("exp=") {
        let pos = idx + rel;
        let boundary_ok = pos == 0
            || matches!(
                bytes[pos - 1],
                b'?' | b'&' | b'=' | b'~' | b';' | b',' | b'/'
            );
        let digits_start = pos + 4;
        if boundary_ok && digits_start < bytes.len() {
            let digits: String = lower[digits_start..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if digits.len() >= 9 {
                if let Ok(ts) = digits.parse::<i64>() {
                    return Some(ts);
                }
            }
        }
        idx = digits_start;
    }
    None
}

/// Returns `true` when `url` is a usable HTTP(S) preview URL and not expired (with a 60s margin).
pub fn is_preview_url_valid(url: &str, now_unix_secs: i64) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
        return false;
    }
    if let Some(exp) = extract_preview_expiry_unix(trimmed) {
        return exp > now_unix_secs + PREVIEW_EXPIRY_MARGIN_SECS;
    }
    true
}

pub fn preview_cache_key(req: &ResolvePreviewRequest) -> String {
    let prov = req
        .provider
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let tid = req.track_id.as_deref().unwrap_or("").trim();
    if !prov.is_empty() && !tid.is_empty() {
        format!("preview_v1:{}:{}", prov, tid)
    } else {
        format!(
            "preview_v1:meta:{}::{}",
            normalize_title(&req.artist),
            normalize_title(&req.title)
        )
    }
}

fn contains_unwanted_variant_marker(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    [
        "karaoke",
        "tribute",
        "instrumental",
        "8-bit",
        "lullaby",
        "ringtone",
        "sped up",
        "slowed",
        "remix",
        "live at",
        "live from",
        "cover version",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

fn word_overlap_ratio(a: &str, b: &str) -> f64 {
    let wa: std::collections::HashSet<&str> = a.split_whitespace().collect();
    let wb: std::collections::HashSet<&str> = b.split_whitespace().collect();
    if wa.is_empty() || wb.is_empty() {
        return 0.0;
    }
    let inter = wa.intersection(&wb).count() as f64;
    inter / (wa.len().max(wb.len()) as f64)
}

/// Choose the highest-confidence iTunes `.m4a` `previewUrl` matching `(artist, title, album)`.
pub fn pick_best_itunes_preview(
    items: &[ItunesItem],
    artist: &str,
    title: &str,
    album: Option<&str>,
) -> Option<String> {
    let target_artist = normalize_title(artist);
    let target_title = normalize_title(title);
    let target_base_title = strip_album_scoped_variants(title);
    let target_album = album.map(normalize_title).unwrap_or_default();
    let target_wants_variant = contains_unwanted_variant_marker(title);

    if target_title.is_empty() && target_base_title.is_empty() {
        return None;
    }

    let mut best: Option<(i32, String)> = None;

    for item in items {
        let Some(preview) = item
            .preview_url
            .as_deref()
            .map(str::trim)
            .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
        else {
            continue;
        };

        let cand_artist_raw = item.artist_name.as_deref().unwrap_or("");
        let cand_title_raw = item.track_name.as_deref().unwrap_or("");
        let cand_album_raw = item.collection_name.as_deref().unwrap_or("");

        let cand_artist = normalize_title(cand_artist_raw);
        let cand_title = normalize_title(cand_title_raw);
        let cand_base_title = strip_album_scoped_variants(cand_title_raw);
        let cand_album = normalize_title(cand_album_raw);

        // Artist match score
        let artist_score: i32 = if target_artist.is_empty() {
            30
        } else if cand_artist == target_artist {
            100
        } else {
            let ca = cand_artist.replace(' ', "");
            let ta = target_artist.replace(' ', "");
            if !ca.is_empty() && (ca == ta || cand_artist.contains(&target_artist) || target_artist.contains(&cand_artist)) {
                75
            } else if fuzzy_similarity(&cand_artist, &target_artist) >= 0.78 {
                55
            } else {
                continue;
            }
        };

        // Title match score
        let title_score: i32 = if !target_title.is_empty() && cand_title == target_title {
            120
        } else if !target_base_title.is_empty() && cand_base_title == target_base_title {
            95
        } else if !target_title.is_empty()
            && (fuzzy_similarity(&cand_title, &target_title) >= 0.84
                || (!target_base_title.is_empty()
                    && fuzzy_similarity(&cand_base_title, &target_base_title) >= 0.84))
        {
            75
        } else if !target_base_title.is_empty()
            && word_overlap_ratio(&cand_base_title, &target_base_title) >= 0.65
        {
            50
        } else {
            continue;
        };

        let mut score = artist_score + title_score;

        if !target_wants_variant
            && (contains_unwanted_variant_marker(cand_title_raw)
                || contains_unwanted_variant_marker(cand_album_raw))
        {
            score -= 110;
        }

        if !target_album.is_empty() && !cand_album.is_empty() {
            if cand_album == target_album
                || cand_album.contains(&target_album)
                || target_album.contains(&cand_album)
            {
                score += 25;
            }
        }

        if score < 120 {
            continue;
        }

        if best.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
            best = Some((score, preview.to_string()));
        }
    }

    best.map(|(_, url)| url)
}

pub async fn resolve_track_preview(
    catalog: &CatalogService,
    req: ResolvePreviewRequest,
) -> ResolvePreviewResponse {
    let now = Utc::now().timestamp();

    // 1. Honor valid, non-expired client-supplied cached URL immediately unless force_refresh
    if !req.force_refresh {
        if let Some(ref cached) = req.cached_url {
            let trimmed = cached.trim();
            if is_preview_url_valid(trimmed, now) {
                return ResolvePreviewResponse {
                    available: true,
                    preview_url: Some(trimmed.to_string()),
                    source: Some("cached".to_string()),
                    expires_at: extract_preview_expiry_unix(trimmed),
                    status: "ok".to_string(),
                };
            }
        }
    }

    let cache_key = preview_cache_key(&req);

    // 2. Check SQLite preview cache (strictly verifying URL expiry on cached entries)
    if !req.force_refresh {
        if let Some(raw) = catalog.get_cached(&cache_key).await {
            if let Ok(parsed) = serde_json::from_str::<ResolvePreviewResponse>(&raw) {
                if !parsed.available {
                    return parsed;
                }
                if let Some(ref u) = parsed.preview_url {
                    if is_preview_url_valid(u, now) {
                        return ResolvePreviewResponse {
                            available: true,
                            preview_url: Some(u.clone()),
                            source: Some("cached".to_string()),
                            expires_at: extract_preview_expiry_unix(u).or(parsed.expires_at),
                            status: "ok".to_string(),
                        };
                    }
                }
            }
        }
    }

    let mut had_upstream_error = false;

    // 3. Refresh directly from Deezer track endpoint when a numeric Deezer track ID is known
    let provider_lower = req
        .provider
        .as_deref()
        .unwrap_or("deezer")
        .trim()
        .to_ascii_lowercase();
    if (provider_lower.is_empty() || provider_lower == "deezer")
        && req
            .track_id
            .as_deref()
            .map(|s| !s.trim().is_empty() && s.trim().chars().all(|c| c.is_ascii_digit()))
            .unwrap_or(false)
    {
        let tid = req.track_id.as_deref().unwrap().trim();
        match tokio::time::timeout(CATALOG_REQ_TIMEOUT, catalog.deezer.track_detail(tid)).await {
            Ok(Ok(track)) => {
                if let Some(url) = track
                    .preview
                    .as_deref()
                    .map(str::trim)
                    .filter(|u| is_preview_url_valid(u, now))
                {
                    let exp = extract_preview_expiry_unix(url);
                    let ttl = exp
                        .map(|e| (e - now - PREVIEW_EXPIRY_MARGIN_SECS).clamp(120, 12 * 3600))
                        .unwrap_or(DEEZER_PREVIEW_DEFAULT_TTL_SECS);
                    let resp = ResolvePreviewResponse {
                        available: true,
                        preview_url: Some(url.to_string()),
                        source: Some("deezer".to_string()),
                        expires_at: exp,
                        status: "ok".to_string(),
                    };
                    if let Ok(json) = serde_json::to_string(&resp) {
                        catalog.set_cached(&cache_key, "deezer", &json, ttl).await;
                    }
                    return resp;
                }
            }
            _ => {
                had_upstream_error = true;
            }
        }
    }

    // 4. Fallback to public iTunes Search API (stable non-expiring .m4a previewUrl)
    let artist_trim = req.artist.trim();
    let title_trim = req.title.trim();
    if !title_trim.is_empty() {
        let primary_q = format!("{} {}", artist_trim, title_trim).trim().to_string();
        let mut candidates_queries = vec![primary_q.clone()];
        let stripped_title = strip_album_scoped_variants(title_trim);
        if !stripped_title.is_empty()
            && normalize_title(&stripped_title) != normalize_title(title_trim)
        {
            let clean_q = format!("{} {}", artist_trim, stripped_title)
                .trim()
                .to_string();
            if !candidates_queries.contains(&clean_q) {
                candidates_queries.push(clean_q);
            }
        }

        for q in candidates_queries {
            match fetch_with_timeout(CATALOG_REQ_TIMEOUT, catalog.itunes.search_songs(&q, 10)).await
            {
                Some(items) => {
                    if let Some(url) = pick_best_itunes_preview(
                        &items,
                        artist_trim,
                        title_trim,
                        req.album.as_deref(),
                    ) {
                        let resp = ResolvePreviewResponse {
                            available: true,
                            preview_url: Some(url),
                            source: Some("itunes".to_string()),
                            expires_at: None,
                            status: "ok".to_string(),
                        };
                        if let Ok(json) = serde_json::to_string(&resp) {
                            catalog
                                .set_cached(
                                    &cache_key,
                                    "itunes",
                                    &json,
                                    ITUNES_PREVIEW_CACHE_TTL_SECS,
                                )
                                .await;
                        }
                        return resp;
                    }
                }
                None => {
                    had_upstream_error = true;
                }
            }
        }
    }

    let miss = ResolvePreviewResponse::unavailable();
    if !had_upstream_error {
        if let Ok(json) = serde_json::to_string(&miss) {
            catalog
                .set_cached(&cache_key, "local", &json, PREVIEW_MISS_TTL_SECS)
                .await;
        }
    }
    miss
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    fn mk_itunes_song(artist: &str, title: &str, album: &str, preview: Option<&str>) -> ItunesItem {
        ItunesItem {
            wrapper_type: Some("track".to_string()),
            artist_id: Some(1),
            collection_id: Some(2),
            track_id: Some(3),
            artist_name: Some(artist.to_string()),
            artist_link_url: None,
            collection_name: Some(album.to_string()),
            collection_type: None,
            collection_view_url: None,
            primary_genre_name: None,
            track_name: Some(title.to_string()),
            artwork_url100: None,
            release_date: None,
            track_count: None,
            track_number: Some(1),
            disc_number: Some(1),
            track_time_millis: Some(180_000),
            preview_url: preview.map(str::to_string),
            collection_explicitness: None,
            track_explicitness: None,
        }
    }

    #[test]
    fn detects_deezer_hdnea_expiry_and_allows_stable_itunes_urls() {
        let now = 1_750_000_000i64;
        let expired = "https://cdnt-preview.dzcdn.net/api/1/1/a/b.mp3?hdnea=exp=1749999000~acl=/api/1/1/*~hmac=abc";
        let almost_expired = "https://cdnt-preview.dzcdn.net/api/1/1/a/b.mp3?hdnea=exp=1750000030~acl=/api/1/1/*~hmac=abc";
        let valid_deezer = "https://cdnt-preview.dzcdn.net/api/1/1/a/b.mp3?hdnea=exp=1750003600~acl=/api/1/1/*~hmac=abc";
        let stable_itunes = "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview115/v4/aa/bb/mzaf_12345.plus.aac.p.m4a";

        assert_eq!(extract_preview_expiry_unix(expired), Some(1_749_999_000));
        assert!(!is_preview_url_valid(expired, now));
        assert!(!is_preview_url_valid(almost_expired, now));
        assert!(is_preview_url_valid(valid_deezer, now));
        assert_eq!(extract_preview_expiry_unix(stable_itunes), None);
        assert!(is_preview_url_valid(stable_itunes, now));
        assert!(!is_preview_url_valid("", now));
        assert!(!is_preview_url_valid("preview://deezer/123", now));
    }

    #[test]
    fn picks_matching_itunes_preview_and_rejects_karaoke_or_wrong_artist() {
        let items = vec![
            mk_itunes_song(
                "Karaoke Legends",
                "Blinding Lights (Karaoke Version)",
                "Top Karaoke Hits",
                Some("https://audio-ssl.itunes.apple.com/karaoke.m4a"),
            ),
            mk_itunes_song(
                "The Weeknd",
                "Blinding Lights (Instrumental)",
                "After Hours",
                Some("https://audio-ssl.itunes.apple.com/inst.m4a"),
            ),
            mk_itunes_song(
                "The Weeknd",
                "Blinding Lights",
                "Greatest Hits",
                Some("https://audio-ssl.itunes.apple.com/hits.m4a"),
            ),
            mk_itunes_song(
                "The Weeknd",
                "Blinding Lights",
                "After Hours",
                Some("https://audio-ssl.itunes.apple.com/after_hours.m4a"),
            ),
        ];

        let picked =
            pick_best_itunes_preview(&items, "The Weeknd", "Blinding Lights", Some("After Hours"));
        assert_eq!(
            picked.as_deref(),
            Some("https://audio-ssl.itunes.apple.com/after_hours.m4a")
        );

        // Wrong artist only -> returns None
        let bad = vec![items[0].clone()];
        assert_eq!(
            pick_best_itunes_preview(&bad, "The Weeknd", "Blinding Lights", Some("After Hours")),
            None
        );
    }

    #[tokio::test]
    async fn resolver_honors_valid_cached_url_and_serves_cached_itunes_preview() {
        let db = Database::open_in_memory().expect("in-memory db");
        let svc = CatalogService::new(db);

        let stable = "https://audio-ssl.itunes.apple.com/itunes-assets/test_preview.m4a";
        let direct = resolve_track_preview(
            &svc,
            ResolvePreviewRequest {
                provider: Some("deezer".to_string()),
                track_id: Some("999999999".to_string()),
                artist: "Frank Ocean".to_string(),
                title: "Nikes".to_string(),
                album: Some("Blonde".to_string()),
                cached_url: Some(stable.to_string()),
                force_refresh: false,
            },
        )
        .await;
        assert!(direct.available);
        assert_eq!(direct.preview_url.as_deref(), Some(stable));
        assert_eq!(direct.source.as_deref(), Some("cached"));

        // Pre-populate SQLite cache with a valid iTunes preview and verify expired client URL falls back to SQLite hit
        let req = ResolvePreviewRequest {
            provider: Some("deezer".to_string()),
            track_id: Some("123456".to_string()),
            artist: "Frank Ocean".to_string(),
            title: "Ivy".to_string(),
            album: Some("Blonde".to_string()),
            cached_url: Some(
                "https://cdnt-preview.dzcdn.net/api/1/1/x.mp3?hdnea=exp=1000000000~hmac=dead"
                    .to_string(),
            ),
            force_refresh: false,
        };
        let key = preview_cache_key(&req);
        let cached_payload = serde_json::to_string(&ResolvePreviewResponse {
            available: true,
            preview_url: Some(stable.to_string()),
            source: Some("itunes".to_string()),
            expires_at: None,
            status: "ok".to_string(),
        })
        .unwrap();
        svc.set_cached(&key, "itunes", &cached_payload, 3600).await;

        let from_sqlite = resolve_track_preview(&svc, req).await;
        assert!(from_sqlite.available);
        assert_eq!(from_sqlite.preview_url.as_deref(), Some(stable));
        assert_eq!(from_sqlite.source.as_deref(), Some("cached"));
    }
}
