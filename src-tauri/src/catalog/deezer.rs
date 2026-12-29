use anyhow::{anyhow, Result};
use futures_util::future::join_all;
use governor::{Quota, RateLimiter};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use std::num::NonZeroU32;
use std::sync::Arc;

pub type SharedLimiter = Arc<
    RateLimiter<
        governor::state::NotKeyed,
        governor::state::InMemoryState,
        governor::clock::DefaultClock,
    >,
>;

pub(crate) fn parse_deezer_json_str<T: DeserializeOwned>(body: &str) -> Result<T> {
    let val: serde_json::Value = serde_json::from_str(body)?;
    if let Some(err) = val.get("error") {
        let code = err.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        let err_type = err
            .get("type")
            .and_then(|t| t.as_str())
            .unwrap_or("DeezerError");
        let msg = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("Unknown Deezer API error");
        return Err(anyhow!("Deezer API error ({}): {} - {}", code, err_type, msg));
    }
    Ok(serde_json::from_value(val)?)
}

async fn get_deezer_json<T: DeserializeOwned>(http: &reqwest::Client, url: &str) -> Result<T> {
    let resp = http.get(url).send().await?.error_for_status()?;
    let body = resp.text().await?;
    parse_deezer_json_str(&body)
}

#[derive(Clone)]
pub struct DeezerClient {
    http: reqwest::Client,
    limiter: SharedLimiter,
}

impl DeezerClient {
    pub fn new(http: reqwest::Client) -> Self {
        let quota = Quota::per_second(NonZeroU32::new(10).unwrap());
        Self {
            http,
            limiter: Arc::new(RateLimiter::direct(quota)),
        }
    }

    pub async fn search_artists(&self, q: &str) -> Result<Vec<DeezerArtist>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://api.deezer.com/search/artist?q={}&limit=8",
            urlencoding::encode(q)
        );
        let res: DeezerList<DeezerArtist> = get_deezer_json(&self.http, &url).await?;
        Ok(res.data)
    }

    pub async fn search_albums(&self, q: &str) -> Result<Vec<DeezerAlbum>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://api.deezer.com/search/album?q={}&limit=12",
            urlencoding::encode(q)
        );
        let res: DeezerList<DeezerAlbum> = get_deezer_json(&self.http, &url).await?;
        Ok(res.data)
    }

    pub async fn search_tracks(&self, q: &str) -> Result<Vec<DeezerTrack>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://api.deezer.com/search/track?q={}&limit=15",
            urlencoding::encode(q)
        );
        let res: DeezerList<DeezerTrack> = get_deezer_json(&self.http, &url).await?;
        Ok(res.data)
    }

    pub async fn track_detail(&self, id: &str) -> Result<DeezerTrack> {
        self.limiter.until_ready().await;
        let url = format!("https://api.deezer.com/track/{}", urlencoding::encode(id));
        get_deezer_json(&self.http, &url).await
    }

    pub async fn artist_info(&self, id: &str) -> Result<DeezerArtist> {
        self.limiter.until_ready().await;
        let url = format!("https://api.deezer.com/artist/{}", urlencoding::encode(id));
        get_deezer_json(&self.http, &url).await
    }

    pub async fn artist_albums_page(
        &self,
        id: &str,
        index: usize,
        limit: usize,
    ) -> Result<DeezerList<DeezerAlbum>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://api.deezer.com/artist/{}/albums?index={}&limit={}",
            urlencoding::encode(id),
            index,
            limit.clamp(1, 100)
        );
        get_deezer_json(&self.http, &url).await
    }

    pub async fn artist_albums(&self, id: &str) -> Result<Vec<DeezerAlbum>> {
        const PAGE_LIMIT: usize = 100;
        const MAX_PAGES: usize = 5;

        let first = self.artist_albums_page(id, 0, PAGE_LIMIT).await?;
        let expected_total = first.total.unwrap_or(0).max(0) as usize;
        let mut has_next = first.next.is_some();
        let mut albums = Vec::with_capacity(first.data.len().max(expected_total.min(PAGE_LIMIT * MAX_PAGES)));
        let mut seen_ids: std::collections::HashSet<u64> = std::collections::HashSet::new();
        let mut offset = first.data.len();

        for alb in first.data {
            if seen_ids.insert(alb.id) {
                albums.push(alb);
            }
        }

        if (expected_total > 0 && albums.len() < expected_total) || has_next {
            let page_step = offset.max(1);
            if expected_total > offset {
                let mut offsets = Vec::new();
                let mut next_off = offset;
                while next_off < expected_total && offsets.len() + 1 < MAX_PAGES {
                    offsets.push(next_off);
                    next_off += page_step;
                }
                let page_futs = offsets
                    .into_iter()
                    .map(|off| self.artist_albums_page(id, off, PAGE_LIMIT));
                for res in join_all(page_futs).await {
                    match res {
                        Ok(page) => {
                            for alb in page.data {
                                if seen_ids.insert(alb.id) {
                                    albums.push(alb);
                                }
                            }
                        }
                        Err(e) => {
                            tracing::warn!(artist_id = %id, error = %e, "deezer artist albums pagination failed");
                        }
                    }
                }
            } else {
                for _ in 1..MAX_PAGES {
                    if !has_next {
                        break;
                    }
                    let page = match self.artist_albums_page(id, offset, PAGE_LIMIT).await {
                        Ok(p) => p,
                        Err(e) => {
                            tracing::warn!(artist_id = %id, offset, error = %e, "deezer artist albums pagination failed");
                            break;
                        }
                    };
                    if page.data.is_empty() {
                        break;
                    }
                    let page_len = page.data.len();
                    let mut added = 0usize;
                    for alb in page.data {
                        if seen_ids.insert(alb.id) {
                            albums.push(alb);
                            added += 1;
                        }
                    }
                    offset += page_len;
                    has_next = page.next.is_some();
                    if added == 0 {
                        break;
                    }
                }
            }
        }

        Ok(albums)
    }

    pub async fn artist_top_tracks(&self, id: &str, limit: usize) -> Result<Vec<DeezerTrack>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://api.deezer.com/artist/{}/top?limit={}",
            urlencoding::encode(id),
            limit.clamp(1, 50)
        );
        let res: DeezerList<DeezerTrack> = get_deezer_json(&self.http, &url).await?;
        Ok(res.data)
    }

    pub async fn artist_related(&self, id: &str) -> Result<Vec<DeezerArtist>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://api.deezer.com/artist/{}/related?limit=12",
            urlencoding::encode(id)
        );
        let res: DeezerList<DeezerArtist> = get_deezer_json(&self.http, &url).await?;
        Ok(res.data)
    }

    pub async fn chart_albums(&self, limit: usize) -> Result<Vec<DeezerAlbum>> {
        self.limiter.until_ready().await;
        let url = format!("https://api.deezer.com/chart/0/albums?limit={}", limit.max(1));
        let res: DeezerList<DeezerAlbum> = get_deezer_json(&self.http, &url).await?;
        Ok(res.data)
    }

    pub async fn chart_artists(&self, limit: usize) -> Result<Vec<DeezerArtist>> {
        self.limiter.until_ready().await;
        let url = format!("https://api.deezer.com/chart/0/artists?limit={}", limit.max(1));
        let res: DeezerList<DeezerArtist> = get_deezer_json(&self.http, &url).await?;
        Ok(res.data)
    }

    pub async fn album_tracks_page(
        &self,
        id: &str,
        index: usize,
        limit: usize,
    ) -> Result<DeezerList<DeezerTrack>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://api.deezer.com/album/{}/tracks?index={}&limit={}",
            urlencoding::encode(id),
            index,
            limit
        );
        get_deezer_json(&self.http, &url).await
    }

    pub async fn album_detail(&self, id: &str) -> Result<DeezerAlbumFull> {
        self.limiter.until_ready().await;
        let url = format!("https://api.deezer.com/album/{}", urlencoding::encode(id));
        let mut full: DeezerAlbumFull = get_deezer_json(&self.http, &url).await?;
        let expected_total = full.nb_tracks.unwrap_or(0).max(0) as usize;
        let mut tracks = full
            .tracks
            .as_ref()
            .map(|l| l.data.clone())
            .unwrap_or_default();
        let mut has_next = full
            .tracks
            .as_ref()
            .and_then(|l| l.next.as_ref())
            .is_some();

        if (expected_total > 0 && tracks.len() < expected_total) || has_next {
            let mut seen_ids: std::collections::HashSet<u64> =
                tracks.iter().map(|t| t.id).collect();
            let mut offset = tracks.len();
            const PAGE_LIMIT: usize = 100;
            const MAX_PAGES: usize = 20;

            for _ in 0..MAX_PAGES {
                if !has_next && (expected_total == 0 || tracks.len() >= expected_total) {
                    break;
                }
                let page = match self.album_tracks_page(id, offset, PAGE_LIMIT).await {
                    Ok(p) => p,
                    Err(e) => {
                        tracing::warn!(album_id = %id, offset, error = %e, "deezer album tracks pagination failed");
                        break;
                    }
                };
                if page.data.is_empty() {
                    break;
                }
                let page_len = page.data.len();
                let mut added = 0usize;
                for tr in page.data {
                    if seen_ids.insert(tr.id) {
                        tracks.push(tr);
                        added += 1;
                    }
                }
                offset += page_len;
                has_next = page.next.is_some();
                if added == 0 {
                    break;
                }
                if !has_next && expected_total > 0 && tracks.len() >= expected_total {
                    break;
                }
            }

            full.tracks = Some(DeezerList {
                data: tracks,
                total: full.nb_tracks,
                next: None,
            });
        }

        Ok(full)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeezerList<T> {
    #[serde(default = "Vec::new")]
    pub data: Vec<T>,
    #[serde(default)]
    pub total: Option<i64>,
    #[serde(default)]
    pub next: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeezerArtist {
    pub id: u64,
    pub name: String,
    pub picture_xl: Option<String>,
    pub picture_big: Option<String>,
    pub picture_medium: Option<String>,
    #[serde(default)]
    pub nb_fan: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeezerAlbum {
    pub id: u64,
    pub title: String,
    pub cover_xl: Option<String>,
    pub cover_big: Option<String>,
    pub cover_medium: Option<String>,
    pub record_type: Option<String>,
    pub release_date: Option<String>,
    pub nb_tracks: Option<i64>,
    pub explicit_lyrics: Option<bool>,
    pub artist: Option<DeezerArtistRef>,
    #[serde(default)]
    pub fans: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeezerArtistRef {
    pub id: u64,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeezerAlbumRef {
    pub id: u64,
    pub title: String,
    pub cover_xl: Option<String>,
    pub cover_big: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeezerTrack {
    pub id: u64,
    pub title: String,
    pub duration: Option<i64>,
    pub track_position: Option<i64>,
    pub disk_number: Option<i64>,
    pub isrc: Option<String>,
    pub preview: Option<String>,
    pub explicit_lyrics: Option<bool>,
    #[serde(default)]
    pub rank: Option<i64>,
    pub artist: Option<DeezerArtistRef>,
    #[serde(default)]
    pub contributors: Vec<DeezerArtistRef>,
    pub album: Option<DeezerAlbumRef>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeezerAlbumFull {
    #[allow(dead_code)]
    pub id: u64,
    pub title: String,
    pub cover_xl: Option<String>,
    pub cover_big: Option<String>,
    pub record_type: Option<String>,
    pub release_date: Option<String>,
    pub nb_tracks: Option<i64>,
    pub explicit_lyrics: Option<bool>,
    pub artist: Option<DeezerArtistRef>,
    pub tracks: Option<DeezerList<DeezerTrack>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deezer_error_json_surfaces_error_instead_of_empty_list() {
        let err_json = r#"{"error":{"type":"QuotaException","message":"Quota limit exceeded","code":4}}"#;
        let res: Result<DeezerList<DeezerArtist>> = parse_deezer_json_str(err_json);
        let err = res.expect_err("error payload must not silently parse as empty list");
        assert!(err.to_string().contains("QuotaException"));
        assert!(err.to_string().contains("Quota limit exceeded"));
    }

    #[test]
    fn deezer_valid_list_parses_cleanly() {
        let ok_json = r#"{"data":[{"id":123,"name":"MF DOOM"}]}"#;
        let res: DeezerList<DeezerArtist> = parse_deezer_json_str(ok_json).unwrap();
        assert_eq!(res.data.len(), 1);
        assert_eq!(res.data[0].name, "MF DOOM");
    }
}
