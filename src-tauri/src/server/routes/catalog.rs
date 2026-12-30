use crate::catalog::playlist::{import_playlist_from_url, PlaylistImportResponse};
use crate::catalog::preview::{
    resolve_track_preview, ResolvePreviewRequest, ResolvePreviewResponse,
};
use crate::catalog::{
    encode_artist_ndjson_line, encode_ndjson_line, CatalogAlbumDetail, CatalogArtistDetail,
    CatalogSearchResponse, ExploreResponse, HomeRecommendationsResponse,
};
use crate::config::media_cache_dir;
use crate::db::affinity::SearchAffinityResponse;
use crate::db::provider_map::{
    delete_album_match_override, delete_artist_provider_override,
    upsert_album_match_override, upsert_artist_provider_mapping,
    validate_and_parse_apple_music_url, AppleMusicEntityKind, ArtistProviderMapping,
};
use crate::media_cache::invalidate_entity_media_cache;
use crate::server::state::{ApiError, AppState};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use futures_util::stream;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct ImportPlaylistBody {
    pub url: String,
}

pub async fn import_playlist(
    State(st): State<AppState>,
    Json(body): Json<ImportPlaylistBody>,
) -> Result<Json<PlaylistImportResponse>, ApiError> {
    let res = import_playlist_from_url(&st.catalog, &body.url).await?;
    Ok(Json(res))
}

#[derive(Deserialize)]
pub struct SearchQuery {
    pub q: String,
    pub refresh: Option<bool>,
    pub local_only: Option<bool>,
}

pub async fn search_catalog(
    State(st): State<AppState>,
    Query(query): Query<SearchQuery>,
) -> Result<Json<CatalogSearchResponse>, ApiError> {
    let res = st
        .catalog
        .search_with_refresh(&query.q, query.refresh.unwrap_or(false))
        .await?;
    Ok(Json(res))
}

pub async fn get_search_affinity(
    State(st): State<AppState>,
) -> Json<SearchAffinityResponse> {
    Json(st.catalog.get_search_affinity().await)
}

pub async fn search_catalog_stream(
    State(st): State<AppState>,
    Query(query): Query<SearchQuery>,
) -> Response {
    let rx = st.catalog.stream_search_with_options(
        query.q,
        query.refresh.unwrap_or(false),
        query.local_only.unwrap_or(false),
    );
    let body_stream = stream::unfold(rx, |mut rx| async move {
        let chunk = rx.recv().await?;
        let line = encode_ndjson_line(&chunk).unwrap_or_else(|_| "{\"done\":true}\n".to_string());
        Some((Ok::<String, std::convert::Infallible>(line), rx))
    });
    Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
        )
        .header(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache, no-transform"),
        )
        .header("x-accel-buffering", HeaderValue::from_static("no"))
        .body(Body::from_stream(body_stream))
        .unwrap()
}

#[derive(Deserialize)]
pub struct ResolveArtistQuery {
    pub name: String,
    pub refresh: Option<bool>,
}

pub async fn resolve_catalog_artist(
    State(st): State<AppState>,
    Query(query): Query<ResolveArtistQuery>,
) -> Result<Json<Vec<crate::catalog::CatalogArtistResult>>, ApiError> {
    let res = st
        .catalog
        .resolve_artists_by_name(&query.name, query.refresh.unwrap_or(false))
        .await?;
    Ok(Json(res))
}

#[derive(Deserialize)]
pub struct RefreshQuery {
    pub refresh: Option<bool>,
}

pub async fn get_catalog_artist(
    State(st): State<AppState>,
    Path((provider, id)): Path<(String, String)>,
    Query(q): Query<RefreshQuery>,
) -> Result<Json<CatalogArtistDetail>, ApiError> {
    let res = st
        .catalog
        .artist_detail_with_refresh(&provider, &id, q.refresh.unwrap_or(false))
        .await?;
    Ok(Json(res))
}

pub async fn get_catalog_artist_stream(
    State(st): State<AppState>,
    Path((provider, id)): Path<(String, String)>,
    Query(q): Query<RefreshQuery>,
) -> Response {
    let rx = st
        .catalog
        .stream_artist_detail(provider, id, q.refresh.unwrap_or(false));
    let body_stream = stream::unfold(rx, |mut rx| async move {
        let chunk = rx.recv().await?;
        let line =
            encode_artist_ndjson_line(&chunk).unwrap_or_else(|_| "{\"done\":true}\n".to_string());
        Some((Ok::<String, std::convert::Infallible>(line), rx))
    });
    Response::builder()
        .status(StatusCode::OK)
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
        )
        .header(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache, no-transform"),
        )
        .header("x-accel-buffering", HeaderValue::from_static("no"))
        .body(Body::from_stream(body_stream))
        .unwrap()
}

#[derive(Deserialize)]
pub struct CatalogAlbumQuery {
    pub local_album_id: Option<i64>,
    pub refresh: Option<bool>,
}

pub async fn get_catalog_album(
    State(st): State<AppState>,
    Path((provider, id)): Path<(String, String)>,
    Query(q): Query<CatalogAlbumQuery>,
) -> Result<Json<CatalogAlbumDetail>, ApiError> {
    let res = st
        .catalog
        .album_detail_with_options(&provider, &id, q.local_album_id, q.refresh.unwrap_or(false))
        .await?;
    Ok(Json(res))
}

#[derive(Deserialize)]
pub struct RecommendationsQuery {
    pub refresh: Option<bool>,
}

pub async fn get_home_recommendations(
    State(st): State<AppState>,
    Query(q): Query<RecommendationsQuery>,
) -> Result<Json<HomeRecommendationsResponse>, ApiError> {
    let res = st
        .catalog
        .home_recommendations(q.refresh.unwrap_or(false))
        .await?;
    Ok(Json(res))
}

pub async fn get_catalog_explore(
    State(st): State<AppState>,
    Query(q): Query<RecommendationsQuery>,
) -> Result<Json<ExploreResponse>, ApiError> {
    let res = st
        .catalog
        .catalog_explore(q.refresh.unwrap_or(false))
        .await?;
    Ok(Json(res))
}

pub async fn resolve_catalog_preview(
    State(st): State<AppState>,
    Query(q): Query<ResolvePreviewRequest>,
) -> Json<ResolvePreviewResponse> {
    let res = resolve_track_preview(&st.catalog, q).await;
    Json(res)
}

#[derive(Debug, Deserialize)]
pub struct CatalogOverrideRequest {
    /// "artist" | "album"
    pub kind: String,
    pub artist: String,
    pub album: Option<String>,
    pub apple_music_url: Option<String>,
    pub itunes_id: Option<String>,
    pub deezer_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CatalogOverrideResponse {
    pub ok: bool,
    pub kind: String,
    pub artist: String,
    pub album: Option<String>,
    pub apple_music_url: Option<String>,
    pub itunes_id: Option<String>,
    pub deezer_id: Option<String>,
    pub invalidated_media_entries: usize,
}

fn bad_request(msg: impl Into<String>) -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(serde_json::json!({ "error": msg.into() })),
    )
        .into_response()
}

pub async fn save_catalog_override(
    State(st): State<AppState>,
    Json(body): Json<CatalogOverrideRequest>,
) -> Response {
    let kind = body.kind.trim().to_ascii_lowercase();
    if kind != "artist" && kind != "album" {
        return bad_request("kind must be 'artist' or 'album'");
    }
    let artist = body.artist.trim().to_string();
    if artist.is_empty() {
        return bad_request("artist is required");
    }
    let album = body
        .album
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if kind == "album" && album.is_none() {
        return bad_request("album is required when kind is 'album'");
    }

    let mut apple_music_url: Option<String> = None;
    let mut itunes_id = body
        .itunes_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let deezer_id = body
        .deezer_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if let Some(raw_url) = body
        .apple_music_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let Some(parsed) = validate_and_parse_apple_music_url(raw_url) else {
            return bad_request(
                "apple_music_url must be a valid HTTPS https://music.apple.com/.../artist/.../{id} or .../album/.../{id} URL",
            );
        };
        if kind == "artist" && parsed.kind != AppleMusicEntityKind::Artist {
            return bad_request("expected an Apple Music artist URL for kind='artist'");
        }
        if kind == "album" && parsed.kind != AppleMusicEntityKind::Album {
            return bad_request("expected an Apple Music album URL for kind='album'");
        }
        apple_music_url = Some(parsed.url);
        if itunes_id.is_none() {
            itunes_id = Some(parsed.id);
        }
    }

    if apple_music_url.is_none() && itunes_id.is_none() && deezer_id.is_none() {
        return bad_request("provide apple_music_url, itunes_id, or deezer_id");
    }

    let cache_root = media_cache_dir();
    let invalidated_media_entries = if kind == "artist" {
        let mapping = ArtistProviderMapping {
            artist_key: artist.clone(),
            itunes_artist_id: itunes_id.clone(),
            deezer_artist_id: deezer_id.clone(),
            apple_music_url: apple_music_url.clone(),
            mbid: None,
            manual_override: true,
            updated_at: 0,
        };
        if let Err(e) = st
            .db
            .run(move |conn| upsert_artist_provider_mapping(conn, &mapping))
            .await
        {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
        st.catalog
            .invalidate_artist_cache(&artist, itunes_id.as_deref(), deezer_id.as_deref())
            .await;
        let art_bg = artist.clone();
        tokio::task::spawn_blocking(move || {
            invalidate_entity_media_cache(&cache_root, "artist", &art_bg, "")
        })
        .await
        .unwrap_or(0)
    } else {
        let alb = album.clone().unwrap_or_default();
        let art_db = artist.clone();
        let alb_db = alb.clone();
        let a_url = apple_music_url.clone();
        let it_db = itunes_id.clone();
        let dz_db = deezer_id.clone();
        if let Err(e) = st
            .db
            .run(move |conn| {
                upsert_album_match_override(conn, &art_db, &alb_db, a_url, it_db, dz_db)?;
                Ok(())
            })
            .await
        {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response();
        }
        st.catalog
            .invalidate_album_cache(itunes_id.as_deref(), deezer_id.as_deref())
            .await;
        let art_bg = artist.clone();
        tokio::task::spawn_blocking(move || {
            invalidate_entity_media_cache(&cache_root, "album", &art_bg, &alb)
        })
        .await
        .unwrap_or(0)
    };

    Json(CatalogOverrideResponse {
        ok: true,
        kind,
        artist,
        album,
        apple_music_url,
        itunes_id,
        deezer_id,
        invalidated_media_entries,
    })
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct DeleteOverrideQuery {
    pub kind: String,
    pub artist: String,
    pub album: Option<String>,
}

pub async fn delete_catalog_override(
    State(st): State<AppState>,
    Query(q): Query<DeleteOverrideQuery>,
) -> Response {
    let kind = q.kind.trim().to_ascii_lowercase();
    if kind != "artist" && kind != "album" {
        return bad_request("kind must be 'artist' or 'album'");
    }
    let artist = q.artist.trim().to_string();
    if artist.is_empty() {
        return bad_request("artist is required");
    }
    let album = q
        .album
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if kind == "album" && album.is_none() {
        return bad_request("album is required when kind is 'album'");
    }

    let cache_root = media_cache_dir();
    let (removed, invalidated_media_entries) = if kind == "artist" {
        let art_db = artist.clone();
        let removed = st
            .db
            .run(move |conn| delete_artist_provider_override(conn, &art_db))
            .await
            .unwrap_or(false);
        st.catalog.invalidate_artist_cache(&artist, None, None).await;
        let art_bg = artist.clone();
        let inv = tokio::task::spawn_blocking(move || {
            invalidate_entity_media_cache(&cache_root, "artist", &art_bg, "")
        })
        .await
        .unwrap_or(0);
        (removed, inv)
    } else {
        let alb = album.clone().unwrap_or_default();
        let art_db = artist.clone();
        let alb_db = alb.clone();
        let removed = st
            .db
            .run(move |conn| delete_album_match_override(conn, &art_db, &alb_db))
            .await
            .unwrap_or(false);
        let art_bg = artist.clone();
        let inv = tokio::task::spawn_blocking(move || {
            invalidate_entity_media_cache(&cache_root, "album", &art_bg, &alb)
        })
        .await
        .unwrap_or(0);
        (removed, inv)
    };

    Json(serde_json::json!({
        "ok": true,
        "removed": removed,
        "invalidated_media_entries": invalidated_media_entries,
    }))
    .into_response()
}
