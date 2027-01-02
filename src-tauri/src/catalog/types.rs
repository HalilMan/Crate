use crate::catalog::url_intent::UrlIntentResolution;
use anyhow::Result;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogArtistResult {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub image_url: Option<String>,
    pub local_artist_id: Option<i64>,
    pub in_library: bool,
    pub track_discography: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nb_fan: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogAlbumResult {
    pub provider: String,
    pub id: String,
    pub title: String,
    pub artist_id: String,
    pub artist_name: String,
    pub cover_url: Option<String>,
    pub release_type: String,
    pub release_date: Option<String>,
    pub track_count: Option<i64>,
    pub explicit: bool,
    pub local_album_id: Option<i64>,
    pub owned_tracks: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub itunes_collection_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apple_music_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deezer_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fans: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogTrackResult {
    pub provider: String,
    pub id: String,
    pub title: String,
    pub artist_name: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub artists: Vec<String>,
    pub album_id: String,
    pub album_title: String,
    pub cover_url: Option<String>,
    pub duration_ms: i64,
    pub track_number: i64,
    pub disc_number: i64,
    pub isrc: Option<String>,
    pub preview_url: Option<String>,
    pub explicit: bool,
    pub local_track_id: Option<i64>,
    pub local_quality_tier: Option<String>,
    pub local_codec: Option<String>,
    #[serde(default)]
    pub shared_from_album_id: Option<i64>,
    #[serde(default)]
    pub shared_from_album_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rank: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogSearchResponse {
    pub query: String,
    pub corrected_query: Option<String>,
    pub artists: Vec<CatalogArtistResult>,
    pub albums: Vec<CatalogAlbumResult>,
    pub tracks: Vec<CatalogTrackResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_intent: Option<UrlIntentResolution>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchStreamChunk {
    pub stage: String,
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub corrected_query: Option<String>,
    #[serde(default)]
    pub artists: Vec<CatalogArtistResult>,
    #[serde(default)]
    pub albums: Vec<CatalogAlbumResult>,
    #[serde(default)]
    pub tracks: Vec<CatalogTrackResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_intent: Option<UrlIntentResolution>,
    pub done: bool,
    pub elapsed_ms: u64,
}

pub fn encode_ndjson_line(chunk: &SearchStreamChunk) -> Result<String> {
    Ok(format!("{}\n", serde_json::to_string(chunk)?))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrewarmArtistCandidate {
    pub provider: String,
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArtistStreamChunk {
    pub stage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<CatalogArtistDetail>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub done: bool,
    pub elapsed_ms: u64,
}

pub fn encode_artist_ndjson_line(chunk: &ArtistStreamChunk) -> Result<String> {
    Ok(format!("{}\n", serde_json::to_string(chunk)?))
}

pub fn artist_detail_fingerprint(detail: &CatalogArtistDetail) -> String {
    let mut parts = Vec::new();
    parts.push(detail.artist.name.to_ascii_lowercase());
    parts.push(detail.artist.image_url.clone().unwrap_or_default());
    for (label, list) in [
        ("a", &detail.albums),
        ("e", &detail.eps),
        ("s", &detail.singles),
        ("x", &detail.extras),
    ] {
        parts.push(format!("{}:{}", label, list.len()));
        for r in list {
            parts.push(format!(
                "{}:{}:{}:{:?}:{:?}",
                r.provider,
                r.id,
                r.owned_tracks,
                r.track_count,
                r.local_album_id
            ));
        }
    }
    parts.push(format!("tt:{}", detail.top_tracks.len()));
    for t in &detail.top_tracks {
        parts.push(format!("{}:{}:{:?}", t.provider, t.id, t.local_track_id));
    }
    parts.push(format!("ra:{}", detail.related_artists.len()));
    for a in &detail.related_artists {
        parts.push(format!(
            "{}:{}:{:?}",
            a.provider,
            a.id,
            a.image_url.as_deref().unwrap_or("")
        ));
    }
    parts.join("|")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogArtistDetail {
    pub artist: CatalogArtistResult,
    pub albums: Vec<CatalogAlbumResult>,
    pub eps: Vec<CatalogAlbumResult>,
    pub singles: Vec<CatalogAlbumResult>,
    pub extras: Vec<CatalogAlbumResult>,
    #[serde(default)]
    pub top_tracks: Vec<CatalogTrackResult>,
    #[serde(default)]
    pub related_artists: Vec<CatalogArtistResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogAlbumDetail {
    pub album: CatalogAlbumResult,
    pub tracks: Vec<CatalogTrackResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HomeRecommendationItem {
    pub provider: String,
    pub id: String,
    pub title: String,
    pub artist_id: String,
    pub artist_name: String,
    pub cover_url: Option<String>,
    pub release_type: String,
    pub release_date: Option<String>,
    pub track_count: Option<i64>,
    pub explicit: bool,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HomeRecommendationsResponse {
    pub generated_at: i64,
    pub recommended: Vec<HomeRecommendationItem>,
    pub discography_gaps: Vec<HomeRecommendationItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExploreArtistItem {
    pub provider: String,
    pub id: String,
    pub name: String,
    pub image_url: Option<String>,
    pub reason: String,
    pub local_artist_id: Option<i64>,
    pub in_library: bool,
    pub track_discography: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExploreResponse {
    pub generated_at: i64,
    pub albums_for_you: Vec<HomeRecommendationItem>,
    pub artists_to_explore: Vec<ExploreArtistItem>,
    pub new_releases: Vec<HomeRecommendationItem>,
    pub heavy_rotation: Vec<HomeRecommendationItem>,
    pub discography_gaps: Vec<HomeRecommendationItem>,
    #[serde(default)]
    pub seed_artists: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ScoredRecommendation {
    pub item: HomeRecommendationItem,
    pub score: f64,
    #[allow(dead_code)]
    pub from_heavy_rotation: bool,
    pub seed_key: Option<String>,
}
