pub mod routes;
pub mod state;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use chrono::Utc;
use rust_embed::RustEmbed;
use state::AppState;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use tower_http::cors::{AllowHeaders, AllowMethods, AllowOrigin, CorsLayer, ExposeHeaders};

#[derive(RustEmbed)]
#[folder = "../dist"]
struct FrontendAssets;

async fn ws_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
    State(st): State<AppState>,
) -> impl IntoResponse {
    let is_mobile = params
        .get("device")
        .map(|d| d.eq_ignore_ascii_case("mobile"))
        .unwrap_or(false);
    let ws = if has_ws_crate_auth_protocol(&headers) {
        ws.protocols(["crate-auth"])
    } else {
        ws
    };
    ws.on_upgrade(move |socket| handle_ws(socket, st, is_mobile))
}

async fn mint_media_ticket(State(st): State<AppState>) -> impl IntoResponse {
    let ticket = st.media_tickets.mint(std::time::Instant::now());
    let mut res = Json(serde_json::json!({
        "ticket": ticket,
        "expires_in_secs": state::MEDIA_TICKET_TTL.as_secs(),
    }))
    .into_response();
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    res
}

async fn handle_ws(mut socket: WebSocket, st: AppState, is_mobile: bool) {
    if is_mobile {
        let prev = st.mobile_ws_count.fetch_add(1, Ordering::SeqCst);
        if prev == 0 {
            let snapshot = {
                let mut guard = st
                    .remote_player
                    .write()
                    .unwrap_or_else(|e| e.into_inner());
                guard.mobile_connected = true;
                guard.server_now_ms = Utc::now().timestamp_millis();
                guard.clone()
            };
            let _ = st.events.send(serde_json::json!({
                "type": "remote_player_state",
                "data": snapshot,
            }));
        }
    }

    let mut rx = st.events.subscribe();
    loop {
        tokio::select! {
            recv = rx.recv() => {
                match recv {
                    Ok(val) => {
                        if let Ok(txt) = serde_json::to_string(&val) {
                            if socket.send(Message::Text(txt.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    Some(Ok(Message::Ping(payload))) => {
                        if socket.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Some(Ok(_)) => {}
                }
            }
        }
    }

    if is_mobile {
        let prev = st.mobile_ws_count.fetch_sub(1, Ordering::SeqCst);
        if prev <= 1 {
            let snapshot = {
                let mut guard = st
                    .remote_player
                    .write()
                    .unwrap_or_else(|e| e.into_inner());
                guard.mobile_connected = false;
                guard.server_now_ms = Utc::now().timestamp_millis();
                guard.clone()
            };
            let _ = st.events.send(serde_json::json!({
                "type": "remote_player_state",
                "data": snapshot,
            }));
        }
    }
}

async fn static_handler(uri: Uri) -> impl IntoResponse {
    let path = uri.path().trim_start_matches('/');
    let target = if path.is_empty() { "index.html" } else { path };

    if let Some(content) = FrontendAssets::get(target) {
        let mime = mime_guess::from_path(target).first_or_octet_stream();
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, mime.as_ref().to_string())],
            content.data.into_owned(),
        )
            .into_response();
    }

    if let Some(index) = FrontendAssets::get("index.html") {
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8".to_string())],
            index.data.into_owned(),
        )
            .into_response();
    }

    StatusCode::NOT_FOUND.into_response()
}

const PROXY_HEADERS: [&str; 7] = [
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "forwarded",
    "x-real-ip",
    "cf-connecting-ip",
    "via",
];

fn has_proxy_headers(headers: &HeaderMap) -> bool {
    PROXY_HEADERS.iter().any(|name| headers.contains_key(*name))
}

fn parse_valid_host_header(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(header::HOST)?.to_str().ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 255 {
        return None;
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '@' | '?' | '#'))
    {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix('[') {
        let (addr, after) = rest.split_once(']')?;
        if addr.parse::<std::net::Ipv6Addr>().is_err() {
            return None;
        }
        if !after.is_empty() {
            let port_str = after.strip_prefix(':')?;
            if port_str.is_empty() || port_str.parse::<u16>().is_err() {
                return None;
            }
        }
        return Some(lower);
    }
    let (host_part, port_opt) = match lower.rsplit_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (lower.as_str(), None),
    };
    if host_part.is_empty()
        || host_part.starts_with('.')
        || host_part.ends_with('.')
        || host_part.contains("..")
        || !host_part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return None;
    }
    if let Some(p) = port_opt {
        if p.is_empty() || p.parse::<u16>().is_err() {
            return None;
        }
    }
    Some(lower)
}

fn is_exact_loopback_host(host_lower: &str, server_port: u16) -> bool {
    let expected_v4 = format!("127.0.0.1:{}", server_port);
    let expected_lh = format!("localhost:{}", server_port);
    let expected_v6 = format!("[::1]:{}", server_port);
    host_lower == expected_v4 || host_lower == expected_lh || host_lower == expected_v6
}

pub fn is_direct_local_request(
    peer: Option<SocketAddr>,
    headers: &HeaderMap,
    server_port: u16,
) -> bool {
    if has_proxy_headers(headers) {
        return false;
    }
    if !matches!(peer, Some(addr) if addr.ip().is_loopback()) {
        return false;
    }
    let Some(host) = parse_valid_host_header(headers) else {
        return false;
    };
    is_exact_loopback_host(&host, server_port)
}

fn has_csrf_defense_header(headers: &HeaderMap) -> bool {
    let has_crate_client = headers
        .get("x-crate-client")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim() == "1")
        .unwrap_or(false);
    if has_crate_client {
        return true;
    }
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(|mt| mt.trim().eq_ignore_ascii_case("application/json"))
        .unwrap_or(false)
}

fn extract_remote_client_ip(peer: Option<SocketAddr>, headers: &HeaderMap) -> String {
    let peer_is_loopback = matches!(peer, Some(addr) if addr.ip().is_loopback());
    if peer_is_loopback && has_proxy_headers(headers) {
        if let Some(cf) = headers
            .get("cf-connecting-ip")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return cf.to_string();
        }
        if let Some(real) = headers
            .get("x-real-ip")
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return real.to_string();
        }
        if let Some(xff) = headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(',').next())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return xff.to_string();
        }
        if let Some(fwd) = headers.get("forwarded").and_then(|v| v.to_str().ok()) {
            for part in fwd.split([',', ';']) {
                let p = part.trim();
                if let Some(rest) = p
                    .strip_prefix("for=")
                    .or_else(|| p.strip_prefix("FOR="))
                    .or_else(|| p.strip_prefix("For="))
                {
                    let cleaned = rest.trim().trim_matches('"');
                    if !cleaned.is_empty() {
                        return cleaned.to_string();
                    }
                }
            }
        }
        return "proxied-unknown".to_string();
    }
    peer.map(|a| a.ip().to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

fn ws_protocol_tokens(headers: &HeaderMap) -> Vec<String> {
    let mut tokens = Vec::new();
    for val in headers.get_all(header::SEC_WEBSOCKET_PROTOCOL) {
        if let Ok(s) = val.to_str() {
            for item in s.split(',') {
                let trimmed = item.trim();
                if !trimmed.is_empty() {
                    tokens.push(trimmed.to_string());
                }
            }
        }
    }
    tokens
}

fn has_ws_crate_auth_protocol(headers: &HeaderMap) -> bool {
    ws_protocol_tokens(headers)
        .iter()
        .any(|t| t.eq_ignore_ascii_case("crate-auth"))
}

fn extract_ws_subprotocol_token(headers: &HeaderMap) -> Option<String> {
    let tokens = ws_protocol_tokens(headers);
    let idx = tokens
        .iter()
        .position(|t| t.eq_ignore_ascii_case("crate-auth"))?;
    tokens
        .get(idx + 1)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn extract_query_param(uri: &Uri, key: &str) -> Option<String> {
    let q = uri.query()?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key && !v.is_empty() {
                if let Ok(decoded) = urlencoding::decode(v) {
                    return Some(decoded.into_owned());
                }
                return Some(v.to_string());
            }
        }
    }
    None
}

fn is_media_ticket_allowed_route(method: &Method, path: &str) -> bool {
    if *method != Method::GET {
        return false;
    }
    if path.starts_with("/api/v1/stream/")
        || (path.starts_with("/api/v1/library/tracks/") && path.ends_with("/stream"))
        || path.starts_with("/api/v1/artwork/")
        || path.starts_with("/api/v1/media/local-album/")
        || path.starts_with("/api/v1/media/local-artist/")
    {
        return true;
    }
    if let Some(rest) = path.strip_prefix("/api/v1/media/cache/") {
        if rest == "stats" || rest == "clear" {
            return false;
        }
        return crate::media_cache::is_valid_cache_filename(rest) && rest.contains('.');
    }
    false
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let val = headers.get(header::AUTHORIZATION)?.to_str().ok()?.trim();
    let rest = val
        .strip_prefix("Bearer ")
        .or_else(|| val.strip_prefix("bearer "))?;
    let trimmed = rest.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

async fn auth_middleware(State(st): State<AppState>, req: Request, next: Next) -> Response {
    let (cfg_snapshot, server_port, enabled, expected) = {
        let cfg = st.cfg.read().unwrap();
        (
            cfg.clone(),
            cfg.server_port,
            cfg.remote_access_enabled,
            cfg.remote_api_token.clone(),
        )
    };

    let peer = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0);

    // DNS Rebinding Host enforcement across all requests:
    // reject missing/malformed Host headers, and require direct loopback peers
    // to present exact 127.0.0.1:<port>, localhost:<port>, or [::1]:<port>.
    let Some(valid_host) = parse_valid_host_header(req.headers()) else {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "invalid_host" })),
        )
            .into_response();
    };
    let is_direct_loopback_peer =
        matches!(peer, Some(addr) if addr.ip().is_loopback()) && !has_proxy_headers(req.headers());
    if is_direct_loopback_peer && !is_exact_loopback_host(&valid_host, server_port) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "invalid_host" })),
        )
            .into_response();
    }

    if req.method() == Method::OPTIONS {
        return next.run(req).await;
    }

    let path = req.uri().path().to_string();
    if path == "/api/v1/health" {
        return next.run(req).await;
    }

    let needs_protection = path.starts_with("/api/") || path == "/ws" || path.starts_with("/ws/");
    if !needs_protection {
        return next.run(req).await;
    }

    // Enforce Origin validation on WebSocket upgrades and all state-changing HTTP methods
    // to prevent local-browser CSRF and Cross-Site WebSocket Hijacking (CSWSH).
    let is_ws = path == "/ws" || path.starts_with("/ws/");
    let is_state_changing = matches!(
        *req.method(),
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    );
    if is_ws || is_state_changing {
        if let Some(origin) = req.headers().get(header::ORIGIN) {
            if !is_allowed_origin(origin, &cfg_snapshot) {
                return (
                    StatusCode::FORBIDDEN,
                    Json(serde_json::json!({ "error": "forbidden_origin" })),
                )
                    .into_response();
            }
        }
    }

    // Simple-request CSRF defense: require either Content-Type: application/json
    // or custom header X-Crate-Client: 1 on all mutating HTTP methods.
    if is_state_changing && !has_csrf_defense_header(req.headers()) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "csrf_header_required" })),
        )
            .into_response();
    }

    if is_direct_local_request(peer, req.headers(), server_port) {
        return next.run(req).await;
    }

    if path == "/api/v1/bridge" || path.starts_with("/api/v1/bridge/") {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "bridge_local_only" })),
        )
            .into_response();
    }

    if path == "/api/v1/integrations/byok"
        || path.starts_with("/api/v1/integrations/byok/")
        || path == "/api/v1/system/backup"
        || path.starts_with("/api/v1/system/backup/")
        || path == "/api/v1/system/onboarding-detect"
        || path == "/api/v1/system/empty-trash"
    {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "local_only" })),
        )
            .into_response();
    }

    if !enabled {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "remote_access_disabled" })),
        )
            .into_response();
    }

    let now = std::time::Instant::now();
    let client_ip = extract_remote_client_ip(peer, req.headers());
    if let Some(retry_after) = st.auth_throttle.check_limited(&client_ip, now) {
        let mut res = (
            StatusCode::TOO_MANY_REQUESTS,
            Json(serde_json::json!({
                "error": "too_many_requests",
                "retry_after": retry_after,
            })),
        )
            .into_response();
        if let Ok(val) = HeaderValue::from_str(&retry_after.to_string()) {
            res.headers_mut().insert(header::RETRY_AFTER, val);
        }
        return res;
    }

    let mut used_media_ticket = false;
    let authorized = if is_ws {
        // Master ?token= query param is strictly rejected on /ws;
        // authenticate via Sec-WebSocket-Protocol: crate-auth, <token> (or Authorization Bearer).
        if extract_query_param(req.uri(), "token").is_some() {
            false
        } else {
            let supplied = extract_bearer_token(req.headers())
                .or_else(|| extract_ws_subprotocol_token(req.headers()));
            supplied
                .as_deref()
                .map(|tok| !expected.is_empty() && constant_time_eq(tok, &expected))
                .unwrap_or(false)
        }
    } else if let Some(bearer) = extract_bearer_token(req.headers()) {
        !expected.is_empty() && constant_time_eq(&bearer, &expected)
    } else if is_media_ticket_allowed_route(req.method(), &path) {
        if let Some(ticket) = extract_query_param(req.uri(), "ticket") {
            let ok = st.media_tickets.validate_and_slide(&ticket, now);
            if ok {
                used_media_ticket = true;
            }
            ok
        } else {
            false
        }
    } else {
        false
    };

    if authorized {
        st.auth_throttle.record_success(&client_ip);
        let mut res = next.run(req).await;
        if used_media_ticket {
            res.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("private"),
            );
            res.headers_mut().insert(
                header::REFERRER_POLICY,
                HeaderValue::from_static("no-referrer"),
            );
        }
        res
    } else {
        st.auth_throttle.record_failure(&client_ip, now);
        (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "unauthorized" })),
        )
            .into_response()
    }
}

fn extract_origin_root(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    let scheme = parsed.scheme();
    let host = parsed.host_str()?;
    match parsed.port() {
        Some(p) => Some(format!("{}://{}:{}", scheme, host, p).to_ascii_lowercase()),
        None => Some(format!("{}://{}", scheme, host).to_ascii_lowercase()),
    }
}

fn is_allowed_origin(origin: &HeaderValue, cfg: &crate::config::AppConfig) -> bool {
    let Ok(s) = origin.to_str() else {
        return false;
    };
    let lower = s.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "https://localhost"
            | "http://localhost"
            | "capacitor://localhost"
            | "tauri://localhost"
            | "http://tauri.localhost"
            | "https://tauri.localhost"
    ) {
        return true;
    }
    if let Ok(parsed) = reqwest::Url::parse(&lower) {
        if matches!(parsed.scheme(), "http" | "https")
            && matches!(parsed.host_str(), Some("localhost" | "127.0.0.1"))
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.path() == "/"
            && parsed.query().is_none()
            && parsed.fragment().is_none()
        {
            let allowed_port = parsed.port() == Some(cfg.server_port) || {
                #[cfg(debug_assertions)]
                {
                    parsed.port() == Some(5173)
                }
                #[cfg(not(debug_assertions))]
                {
                    false
                }
            };
            if allowed_port {
                return true;
            }
        }
    }
    if let Some(configured) = extract_origin_root(&cfg.remote_public_url) {
        if lower == configured {
            return true;
        }
    }
    false
}

pub fn build_router(state: AppState) -> Router {
    let cfg_for_cors = state.cfg.clone();
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(move |origin, _parts| {
            let cfg = cfg_for_cors.read().unwrap();
            is_allowed_origin(origin, &cfg)
        }))
        .allow_methods(AllowMethods::list([
            Method::GET,
            Method::POST,
            Method::PATCH,
            Method::PUT,
            Method::DELETE,
            Method::OPTIONS,
        ]))
        .allow_headers(AllowHeaders::list([
            header::AUTHORIZATION,
            header::CONTENT_TYPE,
            header::ACCEPT,
            header::RANGE,
            header::HeaderName::from_static("x-crate-client"),
        ]))
        .expose_headers(ExposeHeaders::list([
            header::CONTENT_TYPE,
            header::CONTENT_LENGTH,
            header::ACCEPT_RANGES,
            header::CONTENT_RANGE,
        ]));

    Router::new()
        .route("/ws", get(ws_handler))
        // Health, Auth Tickets & Remote Pairing
        .route("/api/v1/health", get(routes::audit::get_health))
        .route("/api/v1/auth/media-ticket", post(mint_media_ticket))
        .route("/api/v1/remote/pairing", get(routes::audit::get_remote_pairing))
        .route(
            "/api/v1/remote/regenerate-token",
            post(routes::audit::regenerate_remote_token),
        )
        // Library
        .route("/api/v1/library/stats", get(routes::library::get_stats))
        .route("/api/v1/library/scan", post(routes::library::trigger_scan))
        .route("/api/v1/library/artists", get(routes::library::list_artists))
        .route("/api/v1/library/artists/follow", post(routes::library::follow_catalog_artist))
        .route("/api/v1/library/artists/{id}", get(routes::library::get_artist_detail))
        .route("/api/v1/library/artists/{id}", patch(routes::library::patch_artist))
        .route("/api/v1/library/albums", get(routes::library::list_albums))
        .route("/api/v1/library/albums/{id}", get(routes::library::get_album_detail))
        .route("/api/v1/library/albums/{id}", patch(routes::library::patch_album))
        .route("/api/v1/library/albums/{id}/pairs", get(routes::library::get_album_pairs))
        .route("/api/v1/library/albums/{id}/pairs", post(routes::library::add_album_pair))
        .route(
            "/api/v1/library/albums/{id}/pairs/{other_id}",
            delete(routes::library::remove_album_pair),
        )
        .route("/api/v1/library/tracks", get(routes::library::search_local_tracks))
        .route("/api/v1/library/tracks/page", get(routes::library::list_tracks_page))
        .route("/api/v1/library/shelves", get(routes::library::get_library_shelves))
        .route(
            "/api/v1/library/duplicates/scan",
            post(routes::library::start_duplicates_scan),
        )
        .route(
            "/api/v1/library/duplicates",
            get(routes::library::get_duplicates),
        )
        .route(
            "/api/v1/library/duplicates/resolve",
            post(routes::library::resolve_library_duplicates),
        )
        .route("/api/v1/library/undo", post(routes::library::undo_library_action))
        .route(
            "/api/v1/library/batch/trash",
            post(routes::library::batch_trash_library),
        )
        .route(
            "/api/v1/library/batch/tags",
            post(routes::library::batch_edit_tags),
        )
        .route("/api/v1/artwork/artist/{id}", get(routes::library::artwork_artist))
        .route("/api/v1/artwork/album/{id}", get(routes::library::artwork_album))
        .route("/api/v1/library/reveal", post(routes::library::reveal_in_explorer))
        .route(
            "/api/v1/library/albums/{id}/fix-cover",
            post(routes::library::fix_album_cover),
        )
        .route("/api/v1/stream/local/{id}", get(routes::library::stream_local_track))
        // Live Artwork, Artist Video Banners & Persistent Media Cache
        .route("/api/v1/media/resolve", get(routes::media::resolve_live_media))
        .route(
            "/api/v1/media/local-album/{id}",
            get(routes::media::stream_local_album_media),
        )
        .route(
            "/api/v1/media/local-artist/{id}",
            get(routes::media::stream_local_artist_media),
        )
        .route(
            "/api/v1/media/cache/{filename}",
            get(routes::media::stream_cached_media),
        )
        .route(
            "/api/v1/media/cache/stats",
            get(routes::media::get_media_cache_stats),
        )
        .route(
            "/api/v1/media/cache/clear",
            post(routes::media::clear_media_cache_handler),
        )
        // Catalog
        .route("/api/v1/catalog/search", get(routes::catalog::search_catalog))
        .route(
            "/api/v1/catalog/search-affinity",
            get(routes::catalog::get_search_affinity),
        )
        .route(
            "/api/v1/catalog/search/stream",
            get(routes::catalog::search_catalog_stream),
        )
        .route(
            "/api/v1/catalog/artist/resolve",
            get(routes::catalog::resolve_catalog_artist),
        )
        .route(
            "/api/v1/catalog/artist/{provider}/{id}",
            get(routes::catalog::get_catalog_artist),
        )
        .route(
            "/api/v1/catalog/artist/{provider}/{id}/stream",
            get(routes::catalog::get_catalog_artist_stream),
        )
        .route(
            "/api/v1/catalog/album/{provider}/{id}",
            get(routes::catalog::get_catalog_album),
        )
        .route(
            "/api/v1/catalog/import-playlist",
            post(routes::catalog::import_playlist),
        )
        .route(
            "/api/v1/catalog/recommendations",
            get(routes::catalog::get_home_recommendations),
        )
        .route(
            "/api/v1/catalog/explore",
            get(routes::catalog::get_catalog_explore),
        )
        .route(
            "/api/v1/catalog/preview",
            get(routes::catalog::resolve_catalog_preview),
        )
        .route(
            "/api/v1/catalog/override",
            post(routes::catalog::save_catalog_override)
                .delete(routes::catalog::delete_catalog_override),
        )
        // Telemetry & Collector Stats
        .route(
            "/api/v1/telemetry/play",
            post(routes::telemetry::record_play_event),
        )
        .route("/api/v1/stats/overview", get(routes::stats::get_stats_overview))
        .route("/api/v1/stats/quick-dig", get(routes::stats::get_quick_dig))
        .route(
            "/api/v1/stats/genre-aliases",
            get(routes::stats::list_genre_aliases).post(routes::stats::upsert_genre_alias),
        )
        .route(
            "/api/v1/stats/genre-aliases/{raw}",
            delete(routes::stats::delete_genre_alias),
        )
        .route("/api/v1/stats/export", get(routes::stats::export_stats))
        // Local Noctis Bridge API (strictly direct loopback only)
        .route("/api/v1/bridge/ping", get(routes::bridge::ping))
        .route("/api/v1/bridge/scrobble", post(routes::bridge::scrobble))
        .route(
            "/api/v1/bridge/noctis-sync",
            post(routes::bridge::noctis_sync),
        )
        .route(
            "/api/v1/bridge/track-status",
            get(routes::bridge::track_status),
        )
        .route(
            "/api/v1/bridge/upgrade-track",
            post(routes::bridge::upgrade_track),
        )
        // Remote Player Connect
        .route(
            "/api/v1/player/remote",
            get(routes::player::get_remote_player),
        )
        .route(
            "/api/v1/player/remote/report",
            post(routes::player::report_remote_player),
        )
        .route(
            "/api/v1/player/remote/command",
            post(routes::player::send_remote_command),
        )
        // Missing & New Releases Radar
        .route("/api/v1/missing/scan", post(routes::missing::scan_missing))
        .route("/api/v1/missing/summary", get(routes::missing::get_missing_summary))
        .route("/api/v1/missing/diagnostics", get(routes::missing::get_missing_diagnostics))
        .route("/api/v1/radar/new-drops", get(routes::missing::get_radar_new_drops))
        .route("/api/v1/radar/refresh", post(routes::missing::refresh_radar_new_drops))
        .route("/api/v1/radar/dismiss", post(routes::missing::dismiss_radar_release))
        // Downloads & slskd
        .route("/api/v1/downloads", get(routes::downloads::list_jobs))
        .route("/api/v1/downloads/enqueue", post(routes::downloads::enqueue_downloads))
        .route("/api/v1/downloads/{id}", delete(routes::downloads::delete_job))
        .route("/api/v1/downloads/{id}/retry", post(routes::downloads::retry_job))
        .route("/api/v1/downloads/{id}/approve", post(routes::downloads::approve_suspect_job))
        .route(
            "/api/v1/downloads/approve-all-suspect",
            post(routes::downloads::approve_all_suspect_jobs),
        )
        .route(
            "/api/v1/downloads/{id}/trash-and-repick",
            post(routes::downloads::trash_and_repick_job),
        )
        .route(
            "/api/v1/downloads/{id}/candidates",
            get(routes::downloads::get_job_candidates),
        )
        .route(
            "/api/v1/downloads/{id}/select-candidate",
            post(routes::downloads::select_job_candidate),
        )
        .route(
            "/api/v1/downloads/retry-failed",
            post(routes::downloads::retry_failed_jobs),
        )
        .route(
            "/api/v1/downloads/clear-completed",
            post(routes::downloads::clear_completed_jobs),
        )
        .route(
            "/api/v1/downloads/clear-failed",
            post(routes::downloads::clear_failed_jobs),
        )
        .route(
            "/api/v1/downloads/peers",
            get(routes::downloads::list_peer_reputations)
                .delete(routes::downloads::reset_all_peer_reputations),
        )
        .route(
            "/api/v1/downloads/peers/{username}",
            delete(routes::downloads::reset_peer_reputation),
        )
        .route("/api/v1/soulseek/search", post(routes::downloads::direct_soulseek_search))
        .route("/api/v1/soulseek/health", get(routes::downloads::get_soulseek_health))
        .route("/api/v1/slskd/status", get(routes::downloads::get_slskd_status))
        .route("/api/v1/slskd/pause", post(routes::downloads::pause_slskd))
        .route("/api/v1/slskd/resume", post(routes::downloads::resume_slskd))
        // Audit, Settings & System
        .route("/api/v1/audit/summary", get(routes::audit::get_audit_summary))
        .route("/api/v1/audit/track/{id}", post(routes::audit::audit_single_track))
        .route(
            "/api/v1/audit/track/{id}/best-available",
            post(routes::audit::set_track_best_available)
                .delete(routes::audit::clear_track_best_available),
        )
        .route("/api/v1/audit/batch", post(routes::audit::audit_batch_flacs))
        .route(
            "/api/v1/audit/integrity-sweep",
            get(routes::audit::get_integrity_sweep_status)
                .post(routes::audit::start_integrity_sweep),
        )
        .route(
            "/api/v1/audit/integrity-sweep/cancel",
            post(routes::audit::cancel_integrity_sweep),
        )
        .route("/api/v1/settings", get(routes::audit::get_settings))
        .route("/api/v1/settings", patch(routes::audit::update_settings))
        .route("/api/v1/system/pick-folder", post(routes::audit::pick_library_folder))
        .route("/api/v1/system/open-url", post(routes::system::open_external_url))
        .route("/api/v1/system/cleanup-staging", post(routes::audit::cleanup_staging))
        .route(
            "/api/v1/system/trash-stats",
            get(routes::system::get_trash_stats),
        )
        .route(
            "/api/v1/system/empty-trash",
            post(routes::system::empty_trash),
        )
        .route(
            "/api/v1/system/diagnostics",
            get(routes::system::get_system_diagnostics),
        )
        .route(
            "/api/v1/system/backup/export",
            post(routes::system::export_system_backup),
        )
        .route(
            "/api/v1/system/backup/restore",
            post(routes::system::restore_system_backup)
                .layer(DefaultBodyLimit::max(routes::system::MAX_BACKUP_ARCHIVE_BYTES)),
        )
        .route(
            "/api/v1/system/onboarding-detect",
            get(routes::system::get_onboarding_detect),
        )
        .route(
            "/api/v1/integrations/byok",
            get(routes::system::list_byok_providers),
        )
        .route(
            "/api/v1/integrations/byok/{provider}",
            post(routes::system::update_byok_provider)
                .delete(routes::system::delete_byok_provider),
        )
        .route(
            "/api/v1/integrations/byok/{provider}/test",
            post(routes::system::test_byok_provider),
        )
        .route("/api/v1/ui/zoom", post(routes::audit::set_ui_zoom))
        .route("/api/v1/ui/window/state", get(routes::audit::get_window_state))
        .route("/api/v1/ui/window/action", post(routes::audit::window_action))
        .route("/api/v1/updater/check", get(routes::audit::check_desktop_update))
        .route("/api/v1/updater/install", post(routes::audit::install_desktop_update))
        .fallback(static_handler)
        .layer(middleware::from_fn_with_state(state.clone(), auth_middleware))
        .layer(cors)
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::CatalogService;
    use crate::config::AppConfig;
    use crate::db::Database;
    use crate::soulseek::client::new_search_limiter;
    use crate::soulseek::daemon::SlskdManager;
    use axum::body::Body;
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::{Arc, RwLock};
    use tokio::sync::broadcast;
    use tower::ServiceExt;

    fn test_state(remote_enabled: bool) -> AppState {
        let tmp = std::env::temp_dir().join(format!("crate_auth_test_{}.db", uuid::Uuid::new_v4()));
        let db = Database::open(&tmp).expect("open test db");
        let mut cfg = AppConfig::default();
        cfg.remote_api_token = "0123456789abcdef0123456789abcdef".to_string();
        cfg.remote_public_url = "https://crate.example.com".to_string();
        cfg.remote_access_enabled = remote_enabled;
        let catalog = CatalogService::new(db.clone());
        let (events, _) = broadcast::channel(16);
        let (library_watcher_tx, _) = tokio::sync::watch::channel(std::path::PathBuf::from(&cfg.library_path));
        AppState {
            db,
            cfg: Arc::new(RwLock::new(cfg)),
            catalog,
            slskd: SlskdManager::new(),
            slskd_limiter: new_search_limiter(4500),
            events,
            app_handle: Arc::new(RwLock::new(None)),
            remote_player: Arc::new(RwLock::new(
                routes::player::RemotePlayerState::default(),
            )),
            mobile_ws_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            library_watcher_tx,
            integrity_sweep: Arc::new(state::IntegritySweepState::default()),
            duplicate_scan: Arc::new(state::DuplicateScanState::default()),
            auth_throttle: Arc::new(state::AuthThrottle::new()),
            media_tickets: Arc::new(state::MediaTicketStore::new()),
        }
    }

    fn req_with_peer(
        method: Method,
        uri: &str,
        peer: SocketAddr,
        headers: Vec<(&str, &str)>,
    ) -> Request<Body> {
        let mut builder = Request::builder().method(method).uri(uri);
        let has_host = headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host"));
        if !has_host {
            builder = builder.header("host", "127.0.0.1:48120");
        }
        for (k, v) in headers {
            builder = builder.header(k, v);
        }
        let mut req = builder.body(Body::empty()).unwrap();
        req.extensions_mut().insert(ConnectInfo(peer));
        req
    }

    #[tokio::test]
    async fn loopback_bypasses_auth_and_exposes_pairing() {
        let app = build_router(test_state(true));
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51000);

        let res_settings = app
            .clone()
            .oneshot(req_with_peer(Method::GET, "/api/v1/settings", lo, vec![]))
            .await
            .unwrap();
        assert_eq!(res_settings.status(), StatusCode::OK);

        let res_pairing = app
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/remote/pairing",
                lo,
                vec![],
            ))
            .await
            .unwrap();
        assert_eq!(res_pairing.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn proxied_requests_require_token_and_block_pairing() {
        let app = build_router(test_state(true));
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51001);

        // /api/v1/health is public
        let res_health = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/health",
                lo,
                vec![("x-forwarded-for", "203.0.113.5")],
            ))
            .await
            .unwrap();
        assert_eq!(res_health.status(), StatusCode::OK);

        // Missing token behind Caddy returns 401
        let res_unauth = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/settings",
                lo,
                vec![("x-forwarded-for", "203.0.113.5")],
            ))
            .await
            .unwrap();
        assert_eq!(res_unauth.status(), StatusCode::UNAUTHORIZED);

        // Valid Bearer token succeeds on API
        let res_bearer = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/settings",
                lo,
                vec![
                    ("x-forwarded-for", "203.0.113.5"),
                    ("authorization", "Bearer 0123456789abcdef0123456789abcdef"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(res_bearer.status(), StatusCode::OK);

        // Query token is rejected on standard API routes
        let res_query_api = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/settings?token=0123456789abcdef0123456789abcdef",
                lo,
                vec![("forwarded", "for=203.0.113.5;proto=https")],
            ))
            .await
            .unwrap();
        assert_eq!(res_query_api.status(), StatusCode::UNAUTHORIZED);

        // Master query ?token= is now strictly rejected on GET artwork routes too
        let res_query_media = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/artwork/album/999999?token=0123456789abcdef0123456789abcdef",
                lo,
                vec![("forwarded", "for=203.0.113.5;proto=https")],
            ))
            .await
            .unwrap();
        assert_eq!(res_query_media.status(), StatusCode::UNAUTHORIZED);

        // Query token is rejected on media cache stats & clear routes
        let res_cache_stats = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/media/cache/stats?token=0123456789abcdef0123456789abcdef",
                lo,
                vec![("x-forwarded-for", "203.0.113.5")],
            ))
            .await
            .unwrap();
        assert_eq!(res_cache_stats.status(), StatusCode::UNAUTHORIZED);

        let res_cache_clear = app
            .clone()
            .oneshot(req_with_peer(
                Method::POST,
                "/api/v1/media/cache/clear?token=0123456789abcdef0123456789abcdef",
                lo,
                vec![
                    ("x-forwarded-for", "203.0.113.5"),
                    ("x-crate-client", "1"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(res_cache_clear.status(), StatusCode::UNAUTHORIZED);

        // Pairing endpoint must still forbid proxied access even with valid token
        let res_pair_remote = app
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/remote/pairing",
                lo,
                vec![
                    ("x-forwarded-for", "203.0.113.5"),
                    ("authorization", "Bearer 0123456789abcdef0123456789abcdef"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(res_pair_remote.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn disabled_remote_access_blocks_proxied_even_with_valid_token() {
        let app = build_router(test_state(false));
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51002);

        let res = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/settings",
                lo,
                vec![
                    ("x-forwarded-for", "203.0.113.5"),
                    ("authorization", "Bearer 0123456789abcdef0123456789abcdef"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);

        // Origin CORS check accepts configured remote_public_url and Capacitor origins
        let cors_res = app
            .oneshot(req_with_peer(
                Method::OPTIONS,
                "/api/v1/settings",
                lo,
                vec![
                    ("origin", "https://crate.example.com"),
                    ("access-control-request-method", "GET"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(
            cors_res
                .headers()
                .get("access-control-allow-origin")
                .and_then(|v| v.to_str().ok()),
            Some("https://crate.example.com")
        );
    }

    #[test]
    fn is_allowed_origin_validates_loopback_ports() {
        let cfg = AppConfig::default();
        assert!(is_allowed_origin(
            &HeaderValue::from_static("http://localhost:5173"),
            &cfg
        ));
        assert!(is_allowed_origin(
            &HeaderValue::from_static("http://127.0.0.1:48120"),
            &cfg
        ));
        assert!(is_allowed_origin(
            &HeaderValue::from_static("http://localhost:48120"),
            &cfg
        ));
        // Arbitrary loopback ports must be rejected
        assert!(!is_allowed_origin(
            &HeaderValue::from_static("http://127.0.0.1:8080"),
            &cfg
        ));
        assert!(!is_allowed_origin(
            &HeaderValue::from_static("http://localhost:evil"),
            &cfg
        ));
        assert!(!is_allowed_origin(
            &HeaderValue::from_static("http://127.0.0.1:evil"),
            &cfg
        ));
        assert!(!is_allowed_origin(
            &HeaderValue::from_static("https://evil.example.com"),
            &cfg
        ));
    }

    #[test]
    fn is_direct_local_request_enforces_host_and_rejects_proxy_headers() {
        let lo = Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51200));
        let remote = Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)), 51200));

        // Valid loopback + matching Host
        for host in ["127.0.0.1:48120", "localhost:48120", "[::1]:48120"] {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, HeaderValue::from_str(host).unwrap());
            assert!(is_direct_local_request(lo, &h, 48120), "host {} should pass", host);
        }

        // Missing Host or mismatched Host/port must fail
        let empty = HeaderMap::new();
        assert!(!is_direct_local_request(lo, &empty, 48120));
        for bad_host in ["127.0.0.1:9999", "localhost:5173", "crate.example.com"] {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, HeaderValue::from_str(bad_host).unwrap());
            assert!(!is_direct_local_request(lo, &h, 48120), "host {} should fail", bad_host);
        }

        // Non-loopback peer must fail even with matching Host
        let mut h_ok = HeaderMap::new();
        h_ok.insert(header::HOST, HeaderValue::from_static("127.0.0.1:48120"));
        assert!(!is_direct_local_request(remote, &h_ok, 48120));

        // Any proxy header must fail even with loopback peer + matching Host
        for proxy_hdr in [
            "x-forwarded-for",
            "x-forwarded-host",
            "x-forwarded-proto",
            "forwarded",
            "x-real-ip",
            "cf-connecting-ip",
            "via",
        ] {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, HeaderValue::from_static("127.0.0.1:48120"));
            h.insert(
                axum::http::HeaderName::from_bytes(proxy_hdr.as_bytes()).unwrap(),
                HeaderValue::from_static("1.1 proxy"),
            );
            assert!(
                !is_direct_local_request(lo, &h, 48120),
                "proxy header {} must fail",
                proxy_hdr
            );
        }
    }

    #[tokio::test]
    async fn blocks_cross_origin_csrf_cswsh_and_remote_host_settings() {
        let app = build_router(test_state(true));
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51020);

        // Local-browser CSRF attempt with foreign Origin on state-changing endpoint -> 403
        let mut csrf_req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/player/remote/command")
            .header("host", "127.0.0.1:48120")
            .header("origin", "https://evil.example.com")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"command":"play"}"#))
            .unwrap();
        csrf_req.extensions_mut().insert(ConnectInfo(lo));
        let csrf_res = app.clone().oneshot(csrf_req).await.unwrap();
        assert_eq!(csrf_res.status(), StatusCode::FORBIDDEN);

        // CSWSH attempt on /ws with foreign Origin -> 403
        let ws_res = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/ws",
                lo,
                vec![("origin", "https://evil.example.com")],
            ))
            .await
            .unwrap();
        assert_eq!(ws_res.status(), StatusCode::FORBIDDEN);

        // Remote authenticated client attempting to modify host-sensitive settings -> 403
        for payload in [
            r#"{"library_path":"C:\\Evil"}"#,
            r#"{"soulseek_password":"pwned"}"#,
            r#"{"remote_access_enabled":false}"#,
            r#"{"live_media_ytdlp_enabled":true}"#,
            r#"{"listen_port":12345}"#,
        ] {
            let mut req = Request::builder()
                .method(Method::PATCH)
                .uri("/api/v1/settings")
                .header("host", "crate.example.com")
                .header("x-forwarded-for", "203.0.113.5")
                .header("authorization", "Bearer 0123456789abcdef0123456789abcdef")
                .header("content-type", "application/json")
                .body(Body::from(payload))
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(lo));
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(
                res.status(),
                StatusCode::FORBIDDEN,
                "remote host-sensitive settings payload must be forbidden: {}",
                payload
            );
        }
    }

    #[tokio::test]
    async fn remote_player_report_and_get_roundtrip() {
        let st = test_state(true);
        let mut rx = st.events.subscribe();
        let app = build_router(st);
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51010);

        let report_body = serde_json::json!({
            "device": "desktop",
            "track": {
                "title": "Accordion",
                "artist": "Madvillain",
                "album": "Madvillainy",
                "srcUrl": "/api/v1/stream/local/42"
            },
            "queue": [
                {
                    "title": "Accordion",
                    "artist": "Madvillain",
                    "album": "Madvillainy",
                    "srcUrl": "/api/v1/stream/local/42"
                },
                {
                    "title": "Meat Grinder",
                    "artist": "Madvillain",
                    "album": "Madvillainy",
                    "srcUrl": "/api/v1/stream/local/43"
                }
            ],
            "queue_index": 0,
            "position_ms": 12500,
            "duration_ms": 118000,
            "playing": true
        });

        let mut req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/player/remote/report")
            .header("host", "127.0.0.1:48120")
            .header("content-type", "application/json")
            .body(Body::from(report_body.to_string()))
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(lo));

        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let ev = rx.try_recv().expect("expected remote_player_state broadcast");
        assert_eq!(ev["type"], "remote_player_state");
        assert_eq!(ev["data"]["active_device"], "desktop");
        assert_eq!(ev["data"]["track"]["title"], "Accordion");
        assert_eq!(ev["data"]["position_ms"], 12500);

        let get_res = app
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/player/remote",
                lo,
                vec![],
            ))
            .await
            .unwrap();
        assert_eq!(get_res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(get_res.into_body(), 1024 * 64)
            .await
            .unwrap();
        let state: routes::player::RemotePlayerState = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(state.active_device.as_deref(), Some("desktop"));
        assert_eq!(state.queue.len(), 2);
        assert_eq!(state.position_ms, 12500);
        assert!(state.playing);
    }

    #[tokio::test]
    async fn remote_player_command_handoff_and_validation() {
        let st = test_state(true);
        let mut rx = st.events.subscribe();
        let app = build_router(st);
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51011);

        let handoff_body = serde_json::json!({
            "command": "handoff_to_desktop",
            "source_device": "mobile",
            "position_ms": 34000,
            "duration_ms": 180000,
            "playing": true,
            "track": {
                "title": "All Caps",
                "artist": "Madvillain",
                "album": "Madvillainy",
                "srcUrl": "/api/v1/stream/local/99"
            }
        });
        let mut req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/player/remote/command")
            .header("host", "127.0.0.1:48120")
            .header("content-type", "application/json")
            .body(Body::from(handoff_body.to_string()))
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(lo));

        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        let ev_cmd = rx.try_recv().expect("expected remote_player_command broadcast");
        assert_eq!(ev_cmd["type"], "remote_player_command");
        assert_eq!(ev_cmd["data"]["command"], "handoff_to_desktop");
        assert_eq!(ev_cmd["data"]["target_device"], "desktop");

        let ev_state = rx.try_recv().expect("expected remote_player_state broadcast");
        assert_eq!(ev_state["type"], "remote_player_state");
        assert_eq!(ev_state["data"]["active_device"], "desktop");
        assert_eq!(ev_state["data"]["position_ms"], 34000);

        // Seek command updates position_ms
        let seek_body = serde_json::json!({
            "command": "seek",
            "source_device": "mobile",
            "position_ms": 61000
        });
        let mut seek_req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/player/remote/command")
            .header("host", "127.0.0.1:48120")
            .header("content-type", "application/json")
            .body(Body::from(seek_body.to_string()))
            .unwrap();
        seek_req.extensions_mut().insert(ConnectInfo(lo));
        let seek_res = app.clone().oneshot(seek_req).await.unwrap();
        assert_eq!(seek_res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(seek_res.into_body(), 1024 * 64)
            .await
            .unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed["state"]["position_ms"], 61000);

        // Invalid command returns 400
        let bad_body = serde_json::json!({ "command": "self_destruct" });
        let mut bad_req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/player/remote/command")
            .header("host", "127.0.0.1:48120")
            .header("content-type", "application/json")
            .body(Body::from(bad_body.to_string()))
            .unwrap();
        bad_req.extensions_mut().insert(ConnectInfo(lo));
        let bad_res = app.oneshot(bad_req).await.unwrap();
        assert_eq!(bad_res.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn remote_player_prev_with_out_of_range_queue_index_never_panics_or_poisons_lock() {
        let st = test_state(true);
        let app = build_router(st.clone());
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51019);

        // 1. Report state with wildly out-of-range queue_index (999 for a 2-track queue) -> must clamp to 1
        let report_body = serde_json::json!({
            "device": "desktop",
            "playing": true,
            "position_ms": 500,
            "duration_ms": 180000,
            "queue_index": 999,
            "track": {
                "title": "Track B",
                "artist": "Artist",
                "srcUrl": "/api/v1/stream/local/2"
            },
            "queue": [
                { "title": "Track A", "artist": "Artist", "srcUrl": "/api/v1/stream/local/1" },
                { "title": "Track B", "artist": "Artist", "srcUrl": "/api/v1/stream/local/2" }
            ]
        });
        let mut req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/player/remote/report")
            .header("host", "127.0.0.1:48120")
            .header("content-type", "application/json")
            .body(Body::from(report_body.to_string()))
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(lo));
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(res.into_body(), 1024 * 64).await.unwrap();
        let reported: routes::player::RemotePlayerState = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(reported.queue_index, 1, "report_remote_player must clamp out-of-range queue_index");

        // 2. Even if state somehow holds an out-of-range queue_index directly, "prev" must NOT panic or poison lock
        {
            let mut guard = st.remote_player.write().unwrap();
            guard.queue_index = 42;
            guard.position_ms = 500;
        }
        let prev_body = serde_json::json!({ "command": "prev", "source_device": "mobile" });
        let mut prev_req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/player/remote/command")
            .header("host", "127.0.0.1:48120")
            .header("content-type", "application/json")
            .body(Body::from(prev_body.to_string()))
            .unwrap();
        prev_req.extensions_mut().insert(ConnectInfo(lo));
        let prev_res = app.clone().oneshot(prev_req).await.unwrap();
        assert_eq!(prev_res.status(), StatusCode::OK);
        assert!(!st.remote_player.is_poisoned(), "remote_player RwLock must remain unpoisoned");
        let after = st.remote_player.read().unwrap().clone();
        assert!(after.queue_index >= 0 && (after.queue_index as usize) < after.queue.len());
    }

    #[tokio::test]
    async fn catalog_search_stream_emits_ndjson_local_chunk_immediately() {
        let state = test_state(false);
        state
            .db
            .run(|conn| {
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, deezer_id, updated_at)
                     VALUES (1, 'Kanye West', 'Kanye West', '230', 1)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, release_type, release_year, owned_tracks, updated_at)
                     VALUES (10, 1, 'C:/M/Kanye West/Graduation', 'Graduation', 'album', 2007, 13, 1)",
                    [],
                )?;
                conn.execute(
                    "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, title, quality_tier, updated_at)
                     VALUES (100, 10, 1, 'C:/M/KW/G/01.flac', '01.flac', 1, 100, 'flac', 'Flashing Lights', 'cd_verified', 1)",
                    [],
                )?;
                crate::db::local_search::rebuild_library_search_fts(conn)?;
                let cached = crate::catalog::CatalogSearchResponse {
                    query: "kanyw".to_string(),
                    corrected_query: Some("Kanye West".to_string()),
                    artists: Vec::new(),
                    albums: Vec::new(),
                    tracks: Vec::new(),
                    url_intent: None,
                };
                let key = crate::catalog::search_cache_key("kanyw");
                let json = serde_json::to_string(&cached)?;
                conn.execute(
                    "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at)
                     VALUES (?1, 'deezer', ?2, ?3)",
                    rusqlite::params![key, json, chrono::Utc::now().timestamp() + 3600],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let app = build_router(state);
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51099);
        let res = app
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/catalog/search/stream?q=kanyw",
                lo,
                vec![],
            ))
            .await
            .unwrap();

        assert_eq!(res.status(), StatusCode::OK);
        let ct = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(ct.contains("application/x-ndjson"), "unexpected content-type: {ct}");
        assert_eq!(
            res.headers()
                .get("x-accel-buffering")
                .and_then(|v| v.to_str().ok()),
            Some("no")
        );

        let bytes = axum::body::to_bytes(res.into_body(), 1024 * 128)
            .await
            .unwrap();
        let body = String::from_utf8(bytes.to_vec()).unwrap();
        let lines: Vec<&str> = body.lines().filter(|l| !l.trim().is_empty()).collect();
        assert!(!lines.is_empty(), "expected at least one NDJSON line");
        let first: crate::catalog::SearchStreamChunk = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(first.stage, "local");
        assert!(first.done);
        assert!(
            first.artists.iter().any(|a| a.name == "Kanye West"),
            "expected FTS5+Levenshtein local typo match for 'kanyw'"
        );
    }

    #[tokio::test]
    async fn csrf_simple_request_rejected_and_json_bridge_allowed() {
        let app = build_router(test_state(true));
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51100);

        // 1. Plain form POST without application/json or X-Crate-Client: 1 -> 403
        let mut form_req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/player/remote/command")
            .header("host", "127.0.0.1:48120")
            .header("content-type", "application/x-www-form-urlencoded")
            .body(Body::from("command=play"))
            .unwrap();
        form_req.extensions_mut().insert(ConnectInfo(lo));
        let form_res = app.clone().oneshot(form_req).await.unwrap();
        assert_eq!(form_res.status(), StatusCode::FORBIDDEN);

        // 2. Plain POST with no content-type and no X-Crate-Client -> 403
        let bare_res = app
            .clone()
            .oneshot(req_with_peer(
                Method::POST,
                "/api/v1/downloads/clear-completed",
                lo,
                vec![],
            ))
            .await
            .unwrap();
        assert_eq!(bare_res.status(), StatusCode::FORBIDDEN);

        // 3. application/octet-stream without X-Crate-Client: 1 -> 403
        let mut oct_req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/system/backup/restore")
            .header("host", "127.0.0.1:48120")
            .header("content-type", "application/octet-stream")
            .body(Body::from(vec![1u8, 2, 3]))
            .unwrap();
        oct_req.extensions_mut().insert(ConnectInfo(lo));
        let oct_res = app.clone().oneshot(oct_req).await.unwrap();
        assert_eq!(oct_res.status(), StatusCode::FORBIDDEN);

        // 4. Noctis.Plugins.Crate JSON POST on /api/v1/bridge/* without X-Crate-Client -> allowed
        let mut bridge_req = Request::builder()
            .method(Method::POST)
            .uri("/api/v1/bridge/scrobble")
            .header("host", "127.0.0.1:48120")
            .header("content-type", "application/json; charset=utf-8")
            .body(Body::from(
                r#"{"artist":"Daft Punk","title":"One More Time","played_ms":120000,"duration_ms":320000}"#,
            ))
            .unwrap();
        bridge_req.extensions_mut().insert(ConnectInfo(lo));
        let bridge_res = app.clone().oneshot(bridge_req).await.unwrap();
        assert_eq!(bridge_res.status(), StatusCode::OK);

        // 5. Custom X-Crate-Client: 1 header allows mutating request without JSON content-type
        let client_hdr_res = app
            .oneshot(req_with_peer(
                Method::POST,
                "/api/v1/downloads/clear-completed",
                lo,
                vec![("x-crate-client", "1")],
            ))
            .await
            .unwrap();
        assert_ne!(client_hdr_res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn dns_rebinding_bad_or_missing_host_header_returns_403() {
        let app = build_router(test_state(true));
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51101);

        // Direct loopback peer with attacker Host (DNS rebinding) -> 403 on API and health
        for uri in ["/api/v1/settings", "/api/v1/health"] {
            let rebind_res = app
                .clone()
                .oneshot(req_with_peer(
                    Method::GET,
                    uri,
                    lo,
                    vec![("host", "rebind.attacker.example:48120")],
                ))
                .await
                .unwrap();
            assert_eq!(
                rebind_res.status(),
                StatusCode::FORBIDDEN,
                "DNS rebinding Host must be rejected on {}",
                uri
            );
        }

        // Missing Host header -> 403
        let mut missing_host = Request::builder()
            .method(Method::GET)
            .uri("/api/v1/settings")
            .body(Body::empty())
            .unwrap();
        missing_host.extensions_mut().insert(ConnectInfo(lo));
        let missing_res = app.clone().oneshot(missing_host).await.unwrap();
        assert_eq!(missing_res.status(), StatusCode::FORBIDDEN);

        // Malformed Host header -> 403
        let bad_res = app
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/settings",
                lo,
                vec![("host", "127.0.0.1:notaport")],
            ))
            .await
            .unwrap();
        assert_eq!(bad_res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn auth_throttle_returns_429_after_bad_remote_tokens_while_loopback_unaffected() {
        let app = build_router(test_state(true));
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51102);

        for attempt in 0..state::AUTH_THROTTLE_MAX_FAILURES {
            let res = app
                .clone()
                .oneshot(req_with_peer(
                    Method::GET,
                    "/api/v1/settings",
                    lo,
                    vec![
                        ("host", "crate.example.com"),
                        ("x-forwarded-for", "198.51.100.77"),
                        ("authorization", "Bearer wrong-token"),
                    ],
                ))
                .await
                .unwrap();
            assert_eq!(
                res.status(),
                StatusCode::UNAUTHORIZED,
                "attempt {} should return 401",
                attempt + 1
            );
        }

        // Next request from same IP must return 429 Too Many Requests with Retry-After
        let throttled = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/settings",
                lo,
                vec![
                    ("host", "crate.example.com"),
                    ("x-forwarded-for", "198.51.100.77"),
                    ("authorization", "Bearer 0123456789abcdef0123456789abcdef"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(throttled.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(throttled.headers().contains_key(header::RETRY_AFTER));

        // Direct loopback remains completely unaffected
        let local_res = app
            .clone()
            .oneshot(req_with_peer(Method::GET, "/api/v1/settings", lo, vec![]))
            .await
            .unwrap();
        assert_eq!(local_res.status(), StatusCode::OK);

        // A different remote IP with valid token is unaffected
        let other_ip = app
            .oneshot(req_with_peer(
                Method::GET,
                "/api/v1/settings",
                lo,
                vec![
                    ("host", "crate.example.com"),
                    ("x-forwarded-for", "198.51.100.88"),
                    ("authorization", "Bearer 0123456789abcdef0123456789abcdef"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(other_ip.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn ws_subprotocol_auth_accepts_and_echoes_crate_auth_and_rejects_query_token() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let st = test_state(true);
        let app = build_router(st);
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51103);

        // 1. Master ?token= query param is rejected on /ws for remote clients
        let query_ws_res = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                "/ws?device=mobile&token=0123456789abcdef0123456789abcdef",
                lo,
                vec![
                    ("host", "crate.example.com"),
                    ("x-forwarded-for", "203.0.113.44"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(query_ws_res.status(), StatusCode::UNAUTHORIZED);

        // 2. Real TCP handshake verifying Sec-WebSocket-Protocol: crate-auth, <token>
        //    is accepted (101 Switching Protocols) AND echoes Sec-WebSocket-Protocol: crate-auth
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_handle = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req_raw = concat!(
            "GET /ws?device=mobile HTTP/1.1\r\n",
            "Host: crate.example.com\r\n",
            "X-Forwarded-For: 203.0.113.45\r\n",
            "Upgrade: websocket\r\n",
            "Connection: Upgrade\r\n",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n",
            "Sec-WebSocket-Version: 13\r\n",
            "Sec-WebSocket-Protocol: crate-auth, 0123456789abcdef0123456789abcdef\r\n",
            "\r\n"
        );
        stream.write_all(req_raw.as_bytes()).await.unwrap();

        let mut buf = [0u8; 1024];
        let n = tokio::time::timeout(std::time::Duration::from_secs(3), stream.read(&mut buf))
            .await
            .expect("ws handshake timeout")
            .unwrap();
        let resp_text = String::from_utf8_lossy(&buf[..n]);
        assert!(
            resp_text.starts_with("HTTP/1.1 101"),
            "expected 101 Switching Protocols, got:\n{}",
            resp_text
        );
        let lower_resp = resp_text.to_ascii_lowercase();
        assert!(
            lower_resp.contains("sec-websocket-protocol: crate-auth"),
            "expected echoed Sec-WebSocket-Protocol: crate-auth header, got:\n{}",
            resp_text
        );

        server_handle.abort();
    }

    #[tokio::test]
    async fn ephemeral_media_ticket_scoped_to_get_media_routes_and_expires() {
        let st = test_state(true);
        let app = build_router(st.clone());
        let lo = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 51104);

        // 1. Mint ticket via POST /api/v1/auth/media-ticket with remote Bearer
        let mint_res = app
            .clone()
            .oneshot(req_with_peer(
                Method::POST,
                "/api/v1/auth/media-ticket",
                lo,
                vec![
                    ("host", "crate.example.com"),
                    ("x-forwarded-for", "203.0.113.55"),
                    ("authorization", "Bearer 0123456789abcdef0123456789abcdef"),
                    ("x-crate-client", "1"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(mint_res.status(), StatusCode::OK);
        assert_eq!(
            mint_res
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store")
        );
        let mint_bytes = axum::body::to_bytes(mint_res.into_body(), 1024 * 16)
            .await
            .unwrap();
        let mint_json: serde_json::Value = serde_json::from_slice(&mint_bytes).unwrap();
        let ticket = mint_json["ticket"].as_str().expect("ticket string");
        assert_eq!(ticket.len(), 43, "32 random bytes base64url no-pad should be 43 chars");

        // 2. Ticket is accepted on GET artwork & stream routes with private/no-referrer headers
        let art_res = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                &format!("/api/v1/artwork/album/999999?ticket={}", ticket),
                lo,
                vec![
                    ("host", "crate.example.com"),
                    ("x-forwarded-for", "203.0.113.55"),
                ],
            ))
            .await
            .unwrap();
        assert_ne!(art_res.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            art_res
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("private")
        );
        assert_eq!(
            art_res
                .headers()
                .get(header::REFERRER_POLICY)
                .and_then(|v| v.to_str().ok()),
            Some("no-referrer")
        );

        let stream_res = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                &format!("/api/v1/stream/local/999999?ticket={}", ticket),
                lo,
                vec![
                    ("host", "crate.example.com"),
                    ("x-forwarded-for", "203.0.113.55"),
                ],
            ))
            .await
            .unwrap();
        assert_ne!(stream_res.status(), StatusCode::UNAUTHORIZED);

        // 3. Ticket is strictly rejected on JSON API routes (/api/v1/settings, /api/v1/media/cache/stats)
        let settings_res = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                &format!("/api/v1/settings?ticket={}", ticket),
                lo,
                vec![
                    ("host", "crate.example.com"),
                    ("x-forwarded-for", "203.0.113.55"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(settings_res.status(), StatusCode::UNAUTHORIZED);

        let stats_res = app
            .clone()
            .oneshot(req_with_peer(
                Method::GET,
                &format!("/api/v1/media/cache/stats?ticket={}", ticket),
                lo,
                vec![
                    ("host", "crate.example.com"),
                    ("x-forwarded-for", "203.0.113.55"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(stats_res.status(), StatusCode::UNAUTHORIZED);

        // 4. Expired ticket is rejected on media routes
        let expired_ticket = st
            .media_tickets
            .mint_with_ttl(std::time::Instant::now(), std::time::Duration::from_millis(1));
        tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        let expired_res = app
            .oneshot(req_with_peer(
                Method::GET,
                &format!("/api/v1/artwork/album/999999?ticket={}", expired_ticket),
                lo,
                vec![
                    ("host", "crate.example.com"),
                    ("x-forwarded-for", "203.0.113.56"),
                ],
            ))
            .await
            .unwrap();
        assert_eq!(expired_res.status(), StatusCode::UNAUTHORIZED);
    }
}
