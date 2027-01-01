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
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, watch};

pub const AUTH_THROTTLE_MAX_FAILURES: u32 = 10;
pub const AUTH_THROTTLE_WINDOW: Duration = Duration::from_secs(60);
const AUTH_THROTTLE_MAX_ENTRIES: usize = 4096;

#[derive(Debug, Clone)]
struct AuthFailureRecord {
    window_start: Instant,
    failures: u32,
}

#[derive(Default)]
pub struct AuthThrottle {
    inner: Mutex<HashMap<String, AuthFailureRecord>>,
}

impl AuthThrottle {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn check_limited(&self, ip: &str, now: Instant) -> Option<u64> {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let rec = map.get(ip)?;
        let elapsed = now.saturating_duration_since(rec.window_start);
        if elapsed >= AUTH_THROTTLE_WINDOW {
            map.remove(ip);
            return None;
        }
        if rec.failures >= AUTH_THROTTLE_MAX_FAILURES {
            let remaining = AUTH_THROTTLE_WINDOW.saturating_sub(elapsed).as_secs();
            return Some(remaining.max(1));
        }
        None
    }

    pub fn record_failure(&self, ip: &str, now: Instant) {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(rec) = map.get_mut(ip) {
            if now.saturating_duration_since(rec.window_start) >= AUTH_THROTTLE_WINDOW {
                rec.window_start = now;
                rec.failures = 1;
            } else {
                rec.failures = rec.failures.saturating_add(1);
            }
            return;
        }
        if map.len() >= AUTH_THROTTLE_MAX_ENTRIES {
            map.retain(|_, v| {
                now.saturating_duration_since(v.window_start) < AUTH_THROTTLE_WINDOW
            });
            if map.len() >= AUTH_THROTTLE_MAX_ENTRIES {
                if let Some(oldest_key) = map
                    .iter()
                    .min_by_key(|(_, v)| v.window_start)
                    .map(|(k, _)| k.clone())
                {
                    map.remove(&oldest_key);
                }
            }
        }
        map.insert(
            ip.to_string(),
            AuthFailureRecord {
                window_start: now,
                failures: 1,
            },
        );
    }

    pub fn record_success(&self, ip: &str) {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(ip);
    }
}

pub const MEDIA_TICKET_TTL: Duration = Duration::from_secs(15 * 60);
const MAX_MEDIA_TICKETS: usize = 512;

#[derive(Default)]
pub struct MediaTicketStore {
    inner: Mutex<HashMap<String, Instant>>,
}

fn encode_base64url_no_pad(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((bytes.len() * 4).div_ceil(3));
    let mut i = 0;
    while i < bytes.len() {
        let b0 = bytes[i];
        let b1 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b2 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };
        let n = ((b0 as u32) << 16) | ((b1 as u32) << 8) | (b2 as u32);
        out.push(ALPHABET[((n >> 18) & 0x3f) as usize] as char);
        out.push(ALPHABET[((n >> 12) & 0x3f) as usize] as char);
        if i + 1 < bytes.len() {
            out.push(ALPHABET[((n >> 6) & 0x3f) as usize] as char);
        }
        if i + 2 < bytes.len() {
            out.push(ALPHABET[(n & 0x3f) as usize] as char);
        }
        i += 3;
    }
    out
}

impl MediaTicketStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn mint(&self, now: Instant) -> String {
        self.mint_with_ttl(now, MEDIA_TICKET_TTL)
    }

    pub fn mint_with_ttl(&self, now: Instant, ttl: Duration) -> String {
        use rand::RngCore;
        let mut raw = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut raw);
        let ticket = encode_base64url_no_pad(&raw);
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, exp| *exp > now);
        if map.len() >= MAX_MEDIA_TICKETS {
            if let Some(soonest) = map
                .iter()
                .min_by_key(|(_, exp)| **exp)
                .map(|(k, _)| k.clone())
            {
                map.remove(&soonest);
            }
        }
        map.insert(ticket.clone(), now + ttl);
        ticket
    }

    pub fn validate_and_slide(&self, ticket: &str, now: Instant) -> bool {
        if ticket.is_empty() || ticket.len() > 128 {
            return false;
        }
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        match map.get_mut(ticket) {
            Some(exp) if *exp > now => {
                *exp = now + MEDIA_TICKET_TTL;
                true
            }
            Some(_) => {
                map.remove(ticket);
                false
            }
            None => false,
        }
    }

    pub fn invalidate_all(&self) {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        map.clear();
    }
}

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
    pub auth_throttle: Arc<AuthThrottle>,
    pub media_tickets: Arc<MediaTicketStore>,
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
