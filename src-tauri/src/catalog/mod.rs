pub mod album;
pub mod artist;
pub mod deezer;
pub mod explore;
pub mod itunes;
pub mod listenbrainz;
pub mod local_match;
pub mod musicbrainz;
pub mod normalize;
pub mod playlist;
pub mod preview;
pub mod search;
pub mod singleflight;
pub mod types;
pub mod url_intent;

#[allow(unused_imports)]
pub use explore::{
    build_home_recommendations_pool, canonical_album_key, dedupe_explore_sections,
    filter_unowned_recommendations, new_releases_cutoff_date, rank_explore_candidates,
};
#[allow(unused_imports)]
pub use local_match::{
    find_local_album_match, match_local_track, match_local_track_in_bundle, LocalLookupBundle,
    LocalTrackLookup, LocalTrackMatch,
};
#[allow(unused_imports)]
pub use normalize::{
    bucket_artist_releases, canonical_release_title, classify_itunes_collection_type,
    classify_release_type, dedupe_search_albums, has_ep_title_suffix, has_single_title_suffix,
    is_extra_release_title, is_remix_or_instrumental_title, is_valid_artist_portrait_url,
    merge_artist_releases, merge_search_snapshots, pick_deezer_artist_portrait,
};
pub use types::*;

use crate::db::affinity::{ListeningAffinityIndex, SearchAffinityResponse};
use crate::db::Database;
use crate::missing::diff::normalize_title;
use anyhow::Result;
use chrono::Utc;
use deezer::DeezerClient;
use itunes::ItunesClient;
use listenbrainz::ListenBrainzClient;
use musicbrainz::MusicBrainzClient;
use parking_lot::{Mutex, RwLock};
use rusqlite::params;
use singleflight::Singleflight;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;

const CATALOG_HTTP_TIMEOUT: Duration = Duration::from_secs(5);
const CATALOG_HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
pub(crate) const CATALOG_REQ_TIMEOUT: Duration = Duration::from_secs(4);
pub(super) const CATALOG_DEEZER_PARALLEL_TIMEOUT: Duration = Duration::from_millis(2500);
pub(super) const CATALOG_MB_TIMEOUT: Duration = Duration::from_secs(3);
pub(super) const CATALOG_ARTIST_BG_HYDRATE_LIMIT: usize = 12;

pub const ALBUM_DETAIL_TTL_SECS: i64 = 7 * 24 * 3600;
pub const ALBUM_DETAIL_RECENT_TTL_SECS: i64 = 24 * 3600;
pub const ARTIST_DETAIL_TTL_SECS: i64 = 24 * 3600;
pub const ARTIST_RESOLVE_TTL_SECS: i64 = 7 * 24 * 3600;
pub const SEARCH_CACHE_TTL_SECS: i64 = 6 * 3600;
pub const EXPLORE_CACHE_KEY: &str = "catalog:explore_v1";
pub(super) const EXPLORE_TTL_SECS: i64 = 6 * 3600;
pub(super) const DEEZER_CHART_FALLBACK_KEY: &str = "catalog:deezer_chart_fallback_v1";
pub(super) const DEEZER_CHART_FALLBACK_TTL_SECS: i64 = 6 * 3600;

pub(super) fn norm_cache_segment(s: &str) -> String {
    s.trim().to_ascii_lowercase()
}

pub(crate) fn album_detail_cache_key(provider: &str, id: &str) -> String {
    format!(
        "album_detail:{}:{}",
        norm_cache_segment(provider),
        norm_cache_segment(id)
    )
}

pub(crate) fn artist_detail_cache_key(provider: &str, id: &str) -> String {
    format!(
        "artist_detail_v2:{}:{}",
        norm_cache_segment(provider),
        norm_cache_segment(id)
    )
}

pub(crate) fn artist_resolve_cache_key(name: &str) -> String {
    format!("artist_resolve:{}", normalize_title(name))
}

pub(crate) fn search_cache_key(query: &str) -> String {
    let norm = query
        .trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    format!("search_v1:{}", norm)
}

pub(super) fn album_detail_ttl_secs(release_date: Option<&str>) -> i64 {
    if let Some(raw) = release_date {
        let prefix = raw.trim().get(..10).unwrap_or(raw.trim());
        if let Ok(d) = chrono::NaiveDate::parse_from_str(prefix, "%Y-%m-%d") {
            let age_days = (Utc::now().date_naive() - d).num_days();
            if (0..=60).contains(&age_days) {
                return ALBUM_DETAIL_RECENT_TTL_SECS;
            }
        }
    }
    ALBUM_DETAIL_TTL_SECS
}

pub(super) struct CachedEntry {
    pub(super) payload_json: String,
    pub(super) is_stale: bool,
}

pub(crate) async fn fetch_with_timeout<T>(dur: Duration, fut: impl Future<Output = Result<T>>) -> Option<T> {
    tokio::time::timeout(dur, fut).await.ok()?.ok()
}

#[derive(Clone)]
pub struct CatalogService {
    pub db: Database,
    pub(super) http: reqwest::Client,
    pub deezer: DeezerClient,
    pub mb: MusicBrainzClient,
    pub itunes: ItunesClient,
    pub lb: ListenBrainzClient,
    pub(super) inflight_refreshes: Arc<Mutex<HashSet<String>>>,
    pub(super) interactive_inflight: Arc<AtomicUsize>,
    pub(super) local_lookup_cache: Arc<RwLock<Option<Arc<LocalLookupBundle>>>>,
    pub(super) affinity_index: ListeningAffinityIndex,
    pub(super) cfg: Option<Arc<RwLock<crate::config::AppConfig>>>,
    pub(super) events_tx: Option<broadcast::Sender<serde_json::Value>>,
    pub(super) sf_search: Singleflight<CatalogSearchResponse>,
    pub(super) sf_deezer_search: Singleflight<CatalogSearchResponse>,
    pub(super) sf_itunes_search: Singleflight<Vec<CatalogAlbumResult>>,
    pub(super) sf_url_intent: Singleflight<CatalogSearchResponse>,
    pub(super) sf_artist_resolve: Singleflight<Vec<CatalogArtistResult>>,
    pub(super) sf_artist_detail: Singleflight<CatalogArtistDetail>,
    pub(super) sf_artist_top_tracks: Singleflight<Vec<CatalogTrackResult>>,
    pub(super) sf_artist_related: Singleflight<Vec<CatalogArtistResult>>,
    pub(super) sf_album_detail: Singleflight<CatalogAlbumDetail>,
}

pub struct InteractivePriorityGuard {
    counter: Arc<AtomicUsize>,
}

impl Drop for InteractivePriorityGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::Release);
    }
}

pub(super) struct InflightGuard {
    set: Arc<Mutex<HashSet<String>>>,
    key: String,
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.set.lock().remove(&self.key);
    }
}

impl CatalogService {
    pub fn new(db: Database) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("Crate/2.4 (local-music-manager)")
            .connect_timeout(CATALOG_HTTP_CONNECT_TIMEOUT)
            .timeout(CATALOG_HTTP_TIMEOUT)
            .pool_max_idle_per_host(8)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(30))
            .http2_keep_alive_interval(Some(Duration::from_secs(30)))
            .http2_keep_alive_while_idle(true)
            .http2_adaptive_window(true)
            .build()
            .unwrap_or_default();
        Self {
            db,
            http: http.clone(),
            deezer: DeezerClient::new(http.clone()),
            mb: MusicBrainzClient::new(http.clone()),
            itunes: ItunesClient::new(http.clone()),
            lb: ListenBrainzClient::new(http),
            inflight_refreshes: Arc::new(Mutex::new(HashSet::new())),
            interactive_inflight: Arc::new(AtomicUsize::new(0)),
            local_lookup_cache: Arc::new(RwLock::new(None)),
            affinity_index: ListeningAffinityIndex::new(),
            cfg: None,
            events_tx: None,
            sf_search: Singleflight::new(),
            sf_deezer_search: Singleflight::new(),
            sf_itunes_search: Singleflight::new(),
            sf_url_intent: Singleflight::new(),
            sf_artist_resolve: Singleflight::new(),
            sf_artist_detail: Singleflight::new(),
            sf_artist_top_tracks: Singleflight::new(),
            sf_artist_related: Singleflight::new(),
            sf_album_detail: Singleflight::new(),
        }
    }

    pub fn set_config(&mut self, cfg: Arc<RwLock<crate::config::AppConfig>>) {
        self.cfg = Some(cfg);
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    /// Optional Fanart.tv verified artist portrait lookup when `fanart_tv` BYOK is enabled
    /// and a MusicBrainz artist UUID is known. Silently returns `None` when disabled or unconfigured.
    pub async fn enrich_artist_portrait_with_fanart(
        &self,
        mbid: &str,
        artist_name: &str,
    ) -> Option<String> {
        let cfg_snapshot = self.cfg.as_ref().map(|c| c.read().clone())?;
        if !cfg_snapshot.byok.fanart_tv.enabled {
            return None;
        }
        let clean_mbid = mbid.trim();
        if clean_mbid.len() < 16 {
            return None;
        }
        let cache_key = format!("fanart_portrait_v1:{}", clean_mbid.to_ascii_lowercase());
        if let Some(cached_json) = self.get_cached(&cache_key).await {
            if let Ok(url) = serde_json::from_str::<String>(&cached_json) {
                if is_valid_artist_portrait_url(&url) {
                    return Some(url);
                }
            }
        }
        let url = crate::byok::lookup_fanart_portrait_if_enabled(&self.http, &cfg_snapshot, clean_mbid)
            .await?;
        if let Ok(json) = serde_json::to_string(&url) {
            self.set_cached(&cache_key, "fanart_tv", &json, ARTIST_RESOLVE_TTL_SECS)
                .await;
        }
        let url_db = url.clone();
        let name_db = artist_name.to_string();
        let mbid_db = clean_mbid.to_string();
        let _ = self
            .db
            .run(move |conn| {
                let _ = conn.execute(
                    "UPDATE local_artists
                     SET image_url = ?1
                     WHERE (mbid = ?2 OR LOWER(display_name) = LOWER(?3) OR LOWER(folder_name) = LOWER(?3))
                       AND (image_url IS NULL OR image_url = '' OR image_url LIKE '%d41d8cd98f00b204e9800998ecf8427e%')",
                    params![url_db, mbid_db, name_db],
                );
                Ok(())
            })
            .await;
        Some(url)
    }

    /// Quiet, non-blocking boot pre-warm that establishes DNS + TLS connection pools
    /// to Deezer and iTunes AND pre-populates the RAM LocalLookupBundle so the user's
    /// first interactive search skips cold handshakes and cold lookup builds.
    pub fn spawn_boot_prewarm(&self) {
        let http = self.http.clone();
        let svc = self.clone();
        tokio::spawn(async move {
            let dz_fut = async {
                let _ = tokio::time::timeout(
                    Duration::from_secs(3),
                    http.head("https://api.deezer.com/").send(),
                )
                .await;
            };
            let it_fut = async {
                let _ = tokio::time::timeout(
                    Duration::from_secs(3),
                    http.head("https://itunes.apple.com/").send(),
                )
                .await;
            };
            let lookup_fut = async {
                let _ = svc.load_local_lookup().await;
            };
            tokio::join!(dz_fut, it_fut, lookup_fut);
            tracing::debug!("Catalog connection pool & LocalLookupBundle pre-warmed (Deezer + iTunes)");
        });
    }

    pub fn set_events_tx(&mut self, tx: broadcast::Sender<serde_json::Value>) {
        self.events_tx = Some(tx);
    }

    pub fn enter_interactive(&self) -> InteractivePriorityGuard {
        self.interactive_inflight.fetch_add(1, Ordering::AcqRel);
        InteractivePriorityGuard {
            counter: self.interactive_inflight.clone(),
        }
    }

    pub fn invalidate_local_lookup(&self) {
        *self.local_lookup_cache.write() = None;
        self.affinity_index.invalidate();
    }

    pub fn invalidate_affinity(&self) {
        self.affinity_index.invalidate();
    }

    pub async fn get_search_affinity(&self) -> SearchAffinityResponse {
        let map = self.affinity_index.get_or_load(&self.db).await;
        map.to_api_response()
    }

    pub fn spawn_local_lookup_invalidator(&self) {
        let Some(ref tx) = self.events_tx else {
            return;
        };
        let mut rx = tx.subscribe();
        let svc = self.clone();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(ev) => {
                        let ev_type = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if matches!(
                            ev_type,
                            "library_updated" | "scan_complete" | "track_imported" | "import_complete"
                        ) {
                            svc.invalidate_local_lookup();
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        svc.invalidate_local_lookup();
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    pub fn has_interactive_inflight(&self) -> bool {
        self.interactive_inflight.load(Ordering::Acquire) > 0
    }

    /// Politely yield background work while interactive artist/album detail requests are in flight.
    /// Caps waiting at ~5s so background tasks can never starve indefinitely.
    pub async fn yield_if_interactive(&self) {
        let mut waited_ms = 0u64;
        while self.has_interactive_inflight() && waited_ms < 5_000 {
            tokio::time::sleep(Duration::from_millis(80)).await;
            waited_ms += 80;
        }
    }

    pub(super) fn emit_event(&self, payload: serde_json::Value) {
        if let Some(ref tx) = self.events_tx {
            let _ = tx.send(payload);
        }
    }

    pub async fn invalidate_artist_cache(&self, artist_name: &str, itunes_id: Option<&str>, deezer_id: Option<&str>) {
        let mut keys = Vec::new();
        let norm_name = artist_resolve_cache_key(artist_name);
        if !artist_name.trim().is_empty() {
            keys.push(norm_name);
        }
        if let Some(iid) = itunes_id.filter(|s| !s.trim().is_empty()) {
            keys.push(artist_detail_cache_key("itunes", iid));
        }
        if let Some(did) = deezer_id.filter(|s| !s.trim().is_empty()) {
            keys.push(artist_detail_cache_key("deezer", did));
        }
        if keys.is_empty() {
            return;
        }
        let _ = self
            .db
            .run(move |conn| {
                for key in keys {
                    let _ = conn.execute(
                        "DELETE FROM catalog_cache WHERE cache_key = ?1",
                        params![key],
                    );
                }
                Ok(())
            })
            .await;
    }

    pub async fn invalidate_album_cache(&self, itunes_id: Option<&str>, deezer_id: Option<&str>) {
        let mut keys = Vec::new();
        if let Some(iid) = itunes_id.filter(|s| !s.trim().is_empty()) {
            keys.push(album_detail_cache_key("itunes", iid));
        }
        if let Some(did) = deezer_id.filter(|s| !s.trim().is_empty()) {
            keys.push(album_detail_cache_key("deezer", did));
        }
        if keys.is_empty() {
            return;
        }
        let _ = self
            .db
            .run(move |conn| {
                for key in keys {
                    let _ = conn.execute(
                        "DELETE FROM catalog_cache WHERE cache_key = ?1",
                        params![key],
                    );
                }
                Ok(())
            })
            .await;
    }

    pub(super) fn begin_refresh_guard(&self, key: &str) -> Option<InflightGuard> {
        let mut guard = self.inflight_refreshes.lock();
        if guard.insert(key.to_string()) {
            Some(InflightGuard {
                set: self.inflight_refreshes.clone(),
                key: key.to_string(),
            })
        } else {
            None
        }
    }

    pub(super) async fn load_cached_album_details(
        &self,
        album_keys: Vec<String>,
    ) -> HashMap<String, CatalogAlbumDetail> {
        if album_keys.is_empty() {
            return HashMap::new();
        }
        let raw_entries: Vec<(String, String)> = self
            .db
            .run_read(move |conn| {
                let mut rows_out = Vec::new();
                for chunk in album_keys.chunks(900) {
                    let placeholders = chunk
                        .iter()
                        .enumerate()
                        .map(|(i, _)| format!("?{}", i + 1))
                        .collect::<Vec<_>>()
                        .join(",");
                    let sql = format!(
                        "SELECT cache_key, payload_json FROM catalog_cache WHERE cache_key IN ({})",
                        placeholders
                    );
                    let mut st = conn.prepare(&sql)?;
                    let params_ref: Vec<&dyn rusqlite::ToSql> =
                        chunk.iter().map(|s| s as &dyn rusqlite::ToSql).collect();
                    let rows = st.query_map(params_ref.as_slice(), |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                    })?;
                    for row in rows.flatten() {
                        rows_out.push(row);
                    }
                }
                Ok(rows_out)
            })
            .await
            .unwrap_or_default();

        // Deserialize JSON outside the SQLite mutex so concurrent DB calls never stall.
        let mut map = HashMap::with_capacity(raw_entries.len());
        for (k, json) in raw_entries {
            if let Ok(parsed) = serde_json::from_str::<CatalogAlbumDetail>(&json) {
                map.insert(k, parsed);
            }
        }
        map
    }

    pub(super) async fn get_cached_entry(&self, key: &str) -> Option<CachedEntry> {
        let key = key.to_string();
        let now = Utc::now().timestamp();
        self.db
            .run_read(move |conn| {
                let res = conn.query_row(
                    "SELECT payload_json, expires_at FROM catalog_cache WHERE cache_key = ?1",
                    params![key],
                    |r| {
                        let payload_json: String = r.get(0)?;
                        let expires_at: i64 = r.get(1)?;
                        Ok(CachedEntry {
                            payload_json,
                            is_stale: expires_at <= now,
                        })
                    },
                );
                Ok(res.ok())
            })
            .await
            .ok()
            .flatten()
    }

    pub(super) async fn get_cached(&self, key: &str) -> Option<String> {
        let entry = self.get_cached_entry(key).await?;
        if entry.is_stale {
            None
        } else {
            Some(entry.payload_json)
        }
    }

    pub(super) async fn set_cached(&self, key: &str, provider: &str, payload_json: &str, ttl_secs: i64) {
        let key = key.to_string();
        let provider = provider.to_string();
        let payload = payload_json.to_string();
        let exp = Utc::now().timestamp() + ttl_secs;
        let _ = self
            .db
            .run(move |conn| {
                conn.execute(
                    "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, expires_at = excluded.expires_at",
                    params![key, provider, payload, exp],
                )?;
                Ok(())
            })
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::local_search::search_local_library;
    use std::time::Instant;

    #[tokio::test]
    async fn test_fetch_with_timeout_returns_none_on_slow_future() {
        let slow = fetch_with_timeout(Duration::from_millis(25), async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            Ok::<_, anyhow::Error>(42)
        })
        .await;
        assert_eq!(slow, None);

        let fast = fetch_with_timeout(Duration::from_millis(200), async {
            Ok::<_, anyhow::Error>(7)
        })
        .await;
        assert_eq!(fast, Some(7));
    }

    #[test]
    fn normalizes_cache_keys_and_recent_album_ttl() {
        assert_eq!(album_detail_cache_key("  Deezer ", " 12345 "), "album_detail:deezer:12345");
        assert_eq!(
            artist_detail_cache_key("DEEZER", " 999 "),
            "artist_detail_v2:deezer:999"
        );
        assert_eq!(
            artist_resolve_cache_key("  PinkPantheress  "),
            artist_resolve_cache_key("pinkpantheress")
        );
        assert_eq!(
            search_cache_key("  Frank   Ocean "),
            "search_v1:frank ocean"
        );

        let today = Utc::now().date_naive().format("%Y-%m-%d").to_string();
        assert_eq!(album_detail_ttl_secs(Some(&today)), ALBUM_DETAIL_RECENT_TTL_SECS);
        assert_eq!(album_detail_ttl_secs(Some("2016-08-20")), ALBUM_DETAIL_TTL_SECS);
        assert_eq!(album_detail_ttl_secs(None), ALBUM_DETAIL_TTL_SECS);
    }

    #[test]
    fn inflight_guard_releases_key_on_drop_and_prevents_duplicates() {
        let db = Database::open_in_memory().expect("in-memory db");
        let svc = CatalogService::new(db);

        let g1 = svc.begin_refresh_guard("artist_detail_v2:deezer:42");
        assert!(g1.is_some());
        assert!(svc.begin_refresh_guard("artist_detail_v2:deezer:42").is_none());

        drop(g1);
        let g2 = svc.begin_refresh_guard("artist_detail_v2:deezer:42");
        assert!(g2.is_some());
    }

    #[tokio::test]
    async fn database_run_read_does_not_block_behind_active_write_transaction() {
        let tmp = tempfile::tempdir().unwrap();
        let db_file = tmp.path().join("wal_concurrency.db");
        let db = Database::open(&db_file).unwrap();
        let now = Utc::now().timestamp();
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Playboi Carti', 'Playboi Carti', ?1)",
                params![now],
            )?;
            crate::db::local_search::rebuild_library_search_fts(conn)?;
            Ok(())
        })
        .await
        .unwrap();

        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
        let writer_db = db.clone();
        let writer = tokio::spawn(async move {
            let _ = writer_db
                .run(move |conn| {
                    let tx = conn.transaction()?;
                    tx.execute(
                        "INSERT INTO catalog_cache (cache_key, provider, payload_json, expires_at) VALUES ('k', 'deezer', '{}', 9999999999)",
                        [],
                    )?;
                    let _ = entered_tx.send(());
                    std::thread::sleep(Duration::from_millis(200));
                    tx.commit()?;
                    Ok(())
                })
                .await;
        });

        let _ = entered_rx.await;
        let t0 = Instant::now();
        let hits = db
            .run_read(|conn| search_local_library(conn, "carti", 8, 12, 15))
            .await
            .unwrap();
        let read_ms = t0.elapsed().as_millis();
        writer.await.unwrap();

        assert_eq!(hits.artists.len(), 1);
        assert!(
            read_ms < 120,
            "WAL reader stalled behind writer lock ({}ms >= 120ms)",
            read_ms
        );
    }
}
