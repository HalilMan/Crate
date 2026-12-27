use anyhow::Result;
use governor::{Quota, RateLimiter};
use serde::Deserialize;
use std::num::NonZeroU32;
use std::sync::Arc;

type SharedLimiter = Arc<
    RateLimiter<
        governor::state::NotKeyed,
        governor::state::InMemoryState,
        governor::clock::DefaultClock,
    >,
>;

#[derive(Clone)]
pub struct ItunesClient {
    http: reqwest::Client,
    limiter: SharedLimiter,
}

impl ItunesClient {
    pub fn new(http: reqwest::Client) -> Self {
        let quota = Quota::per_minute(NonZeroU32::new(18).unwrap());
        Self {
            http,
            limiter: Arc::new(RateLimiter::direct(quota)),
        }
    }

    pub async fn search_albums(&self, q: &str) -> Result<Vec<ItunesItem>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://itunes.apple.com/search?term={}&media=music&entity=album&limit=10",
            urlencoding::encode(q)
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }

    pub async fn search_songs(&self, q: &str, limit: usize) -> Result<Vec<ItunesItem>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://itunes.apple.com/search?term={}&media=music&entity=song&limit={}&country=us",
            urlencoding::encode(q),
            limit.clamp(1, 25)
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }

    pub async fn search_artists(&self, q: &str, limit: usize) -> Result<Vec<ItunesItem>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://itunes.apple.com/search?term={}&media=music&entity=musicArtist&limit={}&country=us",
            urlencoding::encode(q),
            limit.clamp(1, 25)
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }

    pub async fn lookup_artist_albums(&self, artist_id: &str) -> Result<Vec<ItunesItem>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://itunes.apple.com/lookup?id={}&entity=album&limit=200&country=us",
            urlencoding::encode(artist_id.trim())
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }

    pub async fn lookup_album(&self, id: &str) -> Result<Vec<ItunesItem>> {
        self.limiter.until_ready().await;
        let url = format!(
            "https://itunes.apple.com/lookup?id={}&entity=song",
            urlencoding::encode(id)
        );
        let res: ItunesResponse = self
            .http
            .get(&url)
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        Ok(res.results)
    }
}

#[derive(Debug, Deserialize)]
struct ItunesResponse {
    #[serde(default)]
    results: Vec<ItunesItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItunesItem {
    pub wrapper_type: Option<String>,
    pub artist_id: Option<u64>,
    pub collection_id: Option<u64>,
    pub track_id: Option<u64>,
    pub artist_name: Option<String>,
    pub artist_link_url: Option<String>,
    pub collection_name: Option<String>,
    pub collection_type: Option<String>,
    pub collection_view_url: Option<String>,
    pub primary_genre_name: Option<String>,
    pub track_name: Option<String>,
    pub artwork_url100: Option<String>,
    pub release_date: Option<String>,
    pub track_count: Option<i64>,
    pub track_number: Option<i64>,
    pub disc_number: Option<i64>,
    pub track_time_millis: Option<i64>,
    pub preview_url: Option<String>,
    pub collection_explicitness: Option<String>,
    pub track_explicitness: Option<String>,
}

pub fn upscale_itunes_artwork(url: Option<&str>) -> Option<String> {
    url.map(|u| u.replace("100x100bb", "1000x1000bb"))
}

pub fn upscale_itunes_artwork_600(url: Option<&str>) -> Option<String> {
    url.map(|u| u.replace("100x100bb", "600x600bb"))
}

pub fn parse_itunes_artist_lookup(json_body: &str) -> Result<(Option<ItunesItem>, Vec<ItunesItem>)> {
    let parsed: ItunesResponse = serde_json::from_str(json_body)?;
    let mut artist: Option<ItunesItem> = None;
    let mut collections = Vec::new();
    for item in parsed.results {
        match item.wrapper_type.as_deref() {
            Some("artist") => {
                if artist.is_none() {
                    artist = Some(item);
                }
            }
            Some("collection") => {
                if item.collection_id.is_some() && item.collection_name.is_some() {
                    collections.push(item);
                }
            }
            _ => {}
        }
    }
    Ok((artist, collections))
}
