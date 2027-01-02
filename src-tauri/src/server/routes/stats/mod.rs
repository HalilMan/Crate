mod collector;
mod export;
mod listening;

pub use collector::extract_collaborators;
pub use export::{
    delete_genre_alias, export_stats, get_quick_dig, list_genre_aliases, upsert_genre_alias,
};
pub use listening::get_stats_overview;

use crate::db::telemetry::normalize_affinity_key;
use crate::server::is_direct_local_request;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::DateTime;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;

pub(super) fn require_direct_local(
    peer: Option<SocketAddr>,
    headers: &HeaderMap,
    server_port: u16,
) -> Result<(), Response> {
    if is_direct_local_request(peer, headers, server_port) {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "local_only",
                "message": "Genre alias mutations are restricted to direct local loopback requests"
            })),
        )
            .into_response())
    }
}

pub(super) fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

pub(super) fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

pub(super) fn format_utc_date(ts: i64) -> String {
    DateTime::from_timestamp(ts, 0)
        .map(|dt| dt.format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".to_string())
}

pub(super) fn format_utc_month(ts: i64) -> String {
    DateTime::from_timestamp(ts, 0)
        .map(|dt| dt.format("%Y-%m").to_string())
        .unwrap_or_else(|| "1970-01".to_string())
}

pub(super) fn parse_range_cutoff(raw: Option<&str>, now_ts: i64) -> (&'static str, Option<i64>) {
    match raw.unwrap_or("all").trim().to_ascii_lowercase().as_str() {
        "7d" | "7" | "week" => ("7d", Some(now_ts - 7 * 86_400)),
        "30d" | "30" | "month" => ("30d", Some(now_ts - 30 * 86_400)),
        "year" | "365d" | "1y" => ("year", Some(now_ts - 365 * 86_400)),
        _ => ("all", None),
    }
}

#[derive(Debug, Deserialize)]
pub struct StatsOverviewQuery {
    #[serde(default)]
    pub range: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopArtistStat {
    pub artist_key: String,
    pub artist_name: String,
    pub artist: String,
    pub local_artist_id: Option<i64>,
    pub play_count: i64,
    pub recorded_plays: i64,
    pub external_plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopAlbumStat {
    pub album_key: String,
    pub album_title: String,
    pub artist_name: String,
    pub artist: String,
    pub album_id: Option<i64>,
    pub cover_url: Option<String>,
    pub play_count: i64,
    pub recorded_plays: i64,
    pub external_plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopTrackStat {
    pub track_title: String,
    pub artist_name: String,
    pub artist: String,
    pub album_title: String,
    pub track_id: Option<i64>,
    pub album_id: Option<i64>,
    pub cover_url: Option<String>,
    pub play_count: i64,
    pub recorded_plays: i64,
    pub external_plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ListeningHourBucket {
    pub hour: u32,
    pub plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ListeningDowBucket {
    pub dow: u32,
    pub label: String,
    pub plays: i64,
    pub total_duration_ms: i64,
    pub total_minutes: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RisingObsessionStat {
    pub artist_key: String,
    pub artist_name: String,
    pub artist: String,
    pub local_artist_id: Option<i64>,
    pub plays_14d: i64,
    pub plays_90d: i64,
    pub baseline_14d_avg: f64,
    pub velocity_pct: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecentlyForgottenStat {
    pub artist_key: String,
    pub artist_name: String,
    pub artist: String,
    pub local_artist_id: Option<i64>,
    pub total_plays: i64,
    pub last_played_at: i64,
    pub days_since_last_play: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AlbumVsTrackRatio {
    pub full_album_sessions: i64,
    pub track_jumper_sessions: i64,
    pub total_sessions: i64,
    pub full_album_ratio_pct: f64,
    pub track_jumper_ratio_pct: f64,
    pub classification: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MonthlyTopArtistStat {
    pub month: String,
    pub artist_key: String,
    pub artist_name: String,
    pub artist: String,
    pub local_artist_id: Option<i64>,
    pub play_count: i64,
    pub total_duration_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ListeningStats {
    pub total_plays: i64,
    pub recorded_plays: i64,
    pub external_plays: i64,
    pub all_time_external_plays: i64,
    pub total_duration_ms: i64,
    pub total_listening_minutes: f64,
    pub unique_artists: i64,
    pub unique_albums: i64,
    pub unique_tracks: i64,
    pub top_artists: Vec<TopArtistStat>,
    pub top_albums: Vec<TopAlbumStat>,
    pub top_tracks: Vec<TopTrackStat>,
    pub hours: Vec<ListeningHourBucket>,
    pub dow: Vec<ListeningDowBucket>,
    pub rising_obsessions: Vec<RisingObsessionStat>,
    pub recently_forgotten: Vec<RecentlyForgottenStat>,
    pub album_vs_track_ratio: AlbumVsTrackRatio,
    pub monthly_top_artists: Vec<MonthlyTopArtistStat>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MonthlyGrowthPoint {
    pub month: String,
    pub tracks_added: i64,
    pub cumulative_tracks: i64,
    pub bytes_added: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LibraryGrowthStats {
    pub total_artists: i64,
    pub total_albums: i64,
    pub total_tracks: i64,
    pub total_size_bytes: i64,
    pub monthly_additions: Vec<MonthlyGrowthPoint>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MonthlyCountPoint {
    pub month: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpgradeLedgerEntry {
    pub job_id: String,
    pub artist: String,
    pub album: String,
    pub title: String,
    pub imported_path: Option<String>,
    pub imported_at: i64,
    pub codec: Option<String>,
    pub quality_tier: Option<String>,
    pub bit_depth: Option<i64>,
    pub sample_rate: Option<i64>,
    pub album_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpgradesCompletedStats {
    pub total_upgrades: i64,
    pub timeline: Vec<MonthlyCountPoint>,
    pub recent_ledger: Vec<UpgradeLedgerEntry>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FakesBlockedStats {
    pub total_fakes_blocked: i64,
    pub rejected_hashes_count: i64,
    pub peer_fake_strikes_total: i64,
    pub peer_fake_count_total: i64,
    pub shadow_banned_peers: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct CorruptedHealedStats {
    pub healed_count: i64,
    pub currently_corrupted_count: i64,
    pub verified_ok_count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SonicAveragesStats {
    pub avg_dr14: Option<f64>,
    pub avg_lufs: Option<f64>,
    pub avg_true_peak_db: Option<f64>,
    pub hires_pct: f64,
    pub lossless_pct: f64,
    pub hires_tracks: i64,
    pub lossless_tracks: i64,
    pub measured_dr_tracks: i64,
    pub measured_lufs_tracks: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct EraDecadeStat {
    pub decade: i64,
    pub label: String,
    pub album_count: i64,
    pub track_count: i64,
    pub play_count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct GenreStat {
    pub genre: String,
    pub track_count: i64,
    pub album_count: i64,
    pub play_count: i64,
    pub raw_variants: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CollaboratorMvpStat {
    pub artist: String,
    pub artist_key: String,
    pub local_artist_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    pub collaboration_tracks: i64,
    pub total_plays: i64,
    pub co_credited_with: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BpmHourStat {
    pub hour: u32,
    pub avg_bpm: Option<f64>,
    pub min_bpm: Option<f64>,
    pub max_bpm: Option<f64>,
    pub sample_count: i64,
    pub dominant_key: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CollectorStats {
    pub library_growth: LibraryGrowthStats,
    pub upgrades_completed: UpgradesCompletedStats,
    pub fakes_blocked: FakesBlockedStats,
    pub corrupted_files_healed: CorruptedHealedStats,
    pub sonic_averages: SonicAveragesStats,
    pub era_curve: Vec<EraDecadeStat>,
    pub top_genres: Vec<GenreStat>,
    pub collaborator_mvp: Vec<CollaboratorMvpStat>,
    pub bpm_energy_by_hour: Vec<BpmHourStat>,
    pub has_bpm_data: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatsOverviewResponse {
    pub range: String,
    pub generated_at: i64,
    pub listening: ListeningStats,
    pub collector: CollectorStats,
}

pub(super) fn load_local_artist_lookup(conn: &Connection) -> anyhow::Result<HashMap<String, (i64, String)>> {
    let mut map = HashMap::new();
    let mut stmt = conn.prepare("SELECT id, display_name FROM local_artists")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
    for (id, name) in rows.flatten() {
        let key = normalize_affinity_key(&name);
        if !key.is_empty() {
            map.entry(key).or_insert((id, name));
        }
    }
    Ok(map)
}

#[cfg(test)]
pub(super) mod test_helpers {
    use crate::catalog::CatalogService;
    use crate::config::AppConfig;
    use crate::db::Database;
    use crate::server::state::AppState;
    use crate::soulseek::client::new_search_limiter;
    use crate::soulseek::daemon::SlskdManager;
    use axum::body::{to_bytes, Body};
    use axum::extract::ConnectInfo;
    use axum::http::{Method, Request};
    use parking_lot::RwLock;
    use std::net::SocketAddr;
    use std::sync::Arc;
    use tokio::sync::broadcast;

    pub(crate) fn test_stats_state() -> AppState {
        let tmp = std::env::temp_dir().join(format!(
            "crate_stats_test_{}.db",
            uuid::Uuid::new_v4()
        ));
        let db = Database::open(&tmp).expect("open test db");
        let mut cfg = AppConfig::default();
        cfg.remote_api_token = "0123456789abcdef0123456789abcdef".to_string();
        cfg.remote_access_enabled = true;
        let catalog = CatalogService::new(db.clone());
        let (events, _) = broadcast::channel(16);
        let (library_watcher_tx, _) =
            tokio::sync::watch::channel(std::path::PathBuf::from(&cfg.library_path));
        AppState {
            db,
            cfg: Arc::new(RwLock::new(cfg)),
            catalog,
            slskd: SlskdManager::new(),
            slskd_limiter: new_search_limiter(4500),
            events,
            app_handle: Arc::new(RwLock::new(None)),
            remote_player: Arc::new(RwLock::new(
                crate::server::routes::player::RemotePlayerState::default(),
            )),
            mobile_ws_count: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            library_watcher_tx,
            integrity_sweep: Arc::new(crate::server::state::IntegritySweepState::default()),
            duplicate_scan: Arc::new(crate::server::state::DuplicateScanState::default()),
            auth_throttle: Arc::new(crate::server::state::AuthThrottle::new()),
            media_tickets: Arc::new(crate::server::state::MediaTicketStore::new()),
        }
    }

    pub(crate) fn make_req(
        method: Method,
        uri: &str,
        peer: SocketAddr,
        headers: Vec<(&str, &str)>,
        json_body: Option<serde_json::Value>,
    ) -> Request<Body> {
        let mut builder = Request::builder().method(method).uri(uri);
        if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
            builder = builder.header("host", "127.0.0.1:48120");
        }
        for (k, v) in headers {
            builder = builder.header(k, v);
        }
        let body = if let Some(val) = json_body {
            builder = builder.header("content-type", "application/json");
            Body::from(serde_json::to_vec(&val).unwrap())
        } else {
            Body::empty()
        };
        let mut req = builder.body(body).unwrap();
        req.extensions_mut().insert(ConnectInfo(peer));
        req
    }

    pub(crate) async fn read_text(resp: axum::response::Response) -> String {
        let bytes = to_bytes(resp.into_body(), 4 * 1024 * 1024).await.unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }
}
