use crate::catalog::CatalogService;
use crate::config::AppConfig;
use crate::db::Database;
use crate::library::duplicates::{DuplicateGroup, DuplicateScanStatus};
use crate::server::routes::player::RemotePlayerState;
use crate::soulseek::client::SharedSearchLimiter;
use crate::soulseek::daemon::SlskdManager;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::{Arc, RwLock};
use tokio::sync::{broadcast, watch};

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct IntegritySweepStatus {
    pub running: bool,
    pub cancelled: bool,
    pub total: usize,
    pub processed: usize,
    pub skipped: usize,
    pub ok_count: usize,
    pub no_md5_crc_ok_count: usize,
    pub corrupt_count: usize,
    pub md5_mismatch_count: usize,
    pub truncated_count: usize,
    pub current_file: Option<String>,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
}

#[derive(Default)]
pub struct IntegritySweepState {
    pub running: AtomicBool,
    pub cancel_requested: AtomicBool,
    pub status: RwLock<IntegritySweepStatus>,
}

#[derive(Default)]
pub struct DuplicateScanState {
    pub running: AtomicBool,
    pub status: RwLock<DuplicateScanStatus>,
    pub groups: RwLock<Vec<DuplicateGroup>>,
}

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
    pub integrity_sweep: Arc<IntegritySweepState>,
    pub duplicate_scan: Arc<DuplicateScanState>,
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
