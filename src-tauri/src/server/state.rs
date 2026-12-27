use crate::catalog::CatalogService;
use crate::config::AppConfig;
use crate::db::Database;
use crate::server::routes::player::RemotePlayerState;
use crate::soulseek::client::SharedSearchLimiter;
use crate::soulseek::daemon::SlskdManager;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, RwLock};
use tokio::sync::{broadcast, watch};

#[derive(Clone)]
pub struct AppState {
    pub db: Database,
    pub cfg: Arc<RwLock<AppConfig>>,
    pub catalog: CatalogService,
    pub slskd: Arc<SlskdManager>,
    pub slskd_limiter: SharedSearchLimiter,
    pub events: broadcast::Sender<serde_json::Value>,
    pub app_handle: Arc<RwLock<Option<tauri::AppHandle>>>,
    pub remote_player: Arc<RwLock<RemotePlayerState>>,
    pub mobile_ws_count: Arc<AtomicUsize>,
    pub library_watcher_tx: watch::Sender<PathBuf>,
}

pub struct ApiError(pub anyhow::Error);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (StatusCode::INTERNAL_SERVER_ERROR, self.0.to_string()).into_response()
    }
}

impl<E: Into<anyhow::Error>> From<E> for ApiError {
    fn from(err: E) -> Self {
        Self(err.into())
    }
}
