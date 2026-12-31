use anyhow::{Context, Result};
use governor::{Quota, RateLimiter};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fmt;
use std::num::NonZeroU32;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SlskdEnqueueError {
    RateLimited429(String),
    RemoteRejected(String),
    DaemonError(String),
}

impl fmt::Display for SlskdEnqueueError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RateLimited429(msg) => write!(f, "slskd rate limited (429): {}", msg),
            Self::RemoteRejected(msg) => write!(f, "remote peer rejected: {}", msg),
            Self::DaemonError(msg) => write!(f, "slskd daemon error: {}", msg),
        }
    }
}

impl std::error::Error for SlskdEnqueueError {}

pub fn classify_enqueue_http_error(status: u16, body: &str) -> SlskdEnqueueError {
    let lower = body.to_ascii_lowercase();
    if status == 429 || lower.contains("only one concurrent operation") {
        return SlskdEnqueueError::RateLimited429(body.to_string());
    }
    if matches!(status, 400 | 403 | 404 | 409 | 422)
        || lower.contains("rejected")
        || lower.contains("not shared")
        || lower.contains("offline")
        || lower.contains("denied")
        || lower.contains("file not found")
    {
        return SlskdEnqueueError::RemoteRejected(format!("HTTP {}: {}", status, body));
    }
    SlskdEnqueueError::DaemonError(format!("HTTP {}: {}", status, body))
}

fn global_search_guard() -> &'static tokio::sync::Mutex<()> {
    static GUARD: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GUARD.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub type SharedSearchLimiter = Arc<
    RateLimiter<
        governor::state::NotKeyed,
        governor::state::InMemoryState,
        governor::clock::DefaultClock,
    >,
>;

pub fn new_search_limiter(search_interval_ms: u64) -> SharedSearchLimiter {
    let secs = (search_interval_ms.max(2000)) / 1000;
    let quota = Quota::with_period(Duration::from_secs(secs))
        .unwrap_or_else(|| Quota::per_second(NonZeroU32::new(1).unwrap()));
    Arc::new(RateLimiter::direct(quota))
}

#[derive(Clone)]
pub struct SlskdClient {
    http: reqwest::Client,
    base_url: String,
    api_key: String,
    search_limiter: SharedSearchLimiter,
}

fn shared_slskd_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()
            .unwrap_or_default()
    })
}

impl SlskdClient {
    pub fn with_limiter(port: u16, api_key: String, search_limiter: SharedSearchLimiter) -> Self {
        Self {
            http: shared_slskd_http_client().clone(),
            base_url: format!("http://127.0.0.1:{}/api/v0", port),
            api_key,
            search_limiter,
        }
    }

    #[allow(dead_code)]
    pub fn new(port: u16, api_key: String, search_interval_ms: u64) -> Self {
        Self::with_limiter(port, api_key, new_search_limiter(search_interval_ms))
    }

    pub async fn get_application(&self) -> Result<SlskdAppState> {
        let resp = self
            .http
            .get(format!("{}/application", self.base_url))
            .header("X-API-Key", &self.api_key)
            .send()
            .await?;
        if !resp.status().is_success() {
            anyhow::bail!("slskd /application returned {}", resp.status());
        }
        Ok(resp.json().await?)
    }

    pub async fn start_search(&self, query: &str, filter_responses: bool) -> Result<String> {
        let _search_guard = global_search_guard().lock().await;
        self.search_limiter.until_ready().await;
        let body = serde_json::json!({
            "searchText": query,
            "filterResponses": filter_responses,
            "maximumPeerQueueLength": 200,
            "minimumPeerUploadSpeed": 0,
            "responseLimit": 150,
            "searchTimeout": 18000
        });
        let backoffs_ms = [500u64, 1000, 2000, 3000];
        let mut last_err = String::new();
        for attempt in 0..=backoffs_ms.len() {
            let resp = self
                .http
                .post(format!("{}/searches", self.base_url))
                .header("X-API-Key", &self.api_key)
                .json(&body)
                .send()
                .await
                .context("POST /searches")?;
            let status = resp.status();
            if status.is_success() {
                let parsed: serde_json::Value = resp.json().await?;
                return Ok(parsed
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string());
            }
            let txt = resp.text().await.unwrap_or_default();
            let is_429 = status.as_u16() == 429
                || txt.to_ascii_lowercase().contains("only one concurrent operation");
            last_err = format!("HTTP {}: {}", status.as_u16(), txt);
            if is_429 && attempt < backoffs_ms.len() {
                tracing::debug!(
                    "slskd POST /searches 429 (attempt {}), backing off {}ms",
                    attempt + 1,
                    backoffs_ms[attempt]
                );
                tokio::time::sleep(Duration::from_millis(backoffs_ms[attempt])).await;
                continue;
            }
            anyhow::bail!("slskd search failed: {}", last_err);
        }
        anyhow::bail!("slskd search failed after 429 retries: {}", last_err)
    }

    pub async fn get_search_state(&self, search_id: &str) -> Result<SlskdSearchState> {
        let resp = self
            .http
            .get(format!(
                "{}/searches/{}?includeResponses=false",
                self.base_url,
                urlencoding::encode(search_id)
            ))
            .header("X-API-Key", &self.api_key)
            .send()
            .await?;
        if !resp.status().is_success() {
            anyhow::bail!("slskd search state returned {}", resp.status());
        }
        Ok(resp.json().await?)
    }

    pub async fn search_and_wait(
        &self,
        query: &str,
        max_wait: Duration,
        early_stop_responses: usize,
    ) -> Result<Vec<SlskdSearchResponse>> {
        self.search_and_wait_opts(query, max_wait, early_stop_responses, true)
            .await
    }

    pub async fn search_and_wait_opts(
        &self,
        query: &str,
        max_wait: Duration,
        early_stop_responses: usize,
        filter_responses: bool,
    ) -> Result<Vec<SlskdSearchResponse>> {
        let sid = self.start_search(query, filter_responses).await?;
        let started = std::time::Instant::now();
        let mut completed = false;
        loop {
            tokio::time::sleep(Duration::from_millis(700)).await;
            if let Ok(state) = self.get_search_state(&sid).await {
                if state.is_complete {
                    completed = true;
                    break;
                }
                if started.elapsed() >= Duration::from_secs(3)
                    && state.response_count >= early_stop_responses
                {
                    break;
                }
            }
            if started.elapsed() >= max_wait {
                break;
            }
        }
        if !completed {
            self.stop_search(&sid).await;
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let resps = self.get_search_responses(&sid).await.unwrap_or_default();
        // Do NOT call DELETE /searches/{id} immediately: slskd's EF Core finalizer can race
        // with DELETE; retention.search (30 min) cleans up completed searches automatically.
        Ok(resps)
    }

    pub async fn stop_search(&self, search_id: &str) {
        let _ = self
            .http
            .put(format!(
                "{}/searches/{}",
                self.base_url,
                urlencoding::encode(search_id)
            ))
            .header("X-API-Key", &self.api_key)
            .send()
            .await;
    }

    pub async fn get_search_responses(&self, search_id: &str) -> Result<Vec<SlskdSearchResponse>> {
        let resp = self
            .http
            .get(format!(
                "{}/searches/{}/responses",
                self.base_url,
                urlencoding::encode(search_id)
            ))
            .header("X-API-Key", &self.api_key)
            .send()
            .await?;
        if !resp.status().is_success() {
            return Ok(vec![]);
        }
        Ok(resp.json().await.unwrap_or_default())
    }

    #[allow(dead_code)]
    pub async fn delete_search(&self, search_id: &str) {
        let _ = self
            .http
            .delete(format!(
                "{}/searches/{}",
                self.base_url,
                urlencoding::encode(search_id)
            ))
            .header("X-API-Key", &self.api_key)
            .send()
            .await;
    }

    pub async fn enqueue_download(
        &self,
        username: &str,
        filename: &str,
        size: i64,
    ) -> std::result::Result<Option<String>, SlskdEnqueueError> {
        let body = serde_json::json!([
            {
                "filename": filename,
                "size": size
            }
        ]);
        let resp = self
            .http
            .post(format!(
                "{}/transfers/downloads/{}",
                self.base_url,
                urlencoding::encode(username)
            ))
            .header("X-API-Key", &self.api_key)
            .json(&body)
            .send()
            .await
            .map_err(|e| SlskdEnqueueError::DaemonError(e.to_string()))?;
        let status = resp.status();
        let txt = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(classify_enqueue_http_error(status.as_u16(), &txt));
        }
        let returned_id = serde_json::from_str::<serde_json::Value>(&txt)
            .ok()
            .and_then(|v| {
                v.get("enqueued")
                    .and_then(|arr| arr.as_array())
                    .and_then(|arr| arr.first())
                    .and_then(|item| item.get("id"))
                    .and_then(|id| id.as_str())
                    .or_else(|| v.get("id").and_then(|id| id.as_str()))
                    .map(|s| s.to_string())
            })
            .filter(|s| !s.is_empty());
        Ok(returned_id)
    }

    pub async fn get_downloads(&self) -> Result<Vec<SlskdUserTransfers>> {
        let resp = self
            .http
            .get(format!("{}/transfers/downloads", self.base_url))
            .header("X-API-Key", &self.api_key)
            .send()
            .await?;
        if !resp.status().is_success() {
            return Ok(vec![]);
        }
        Ok(resp.json().await.unwrap_or_default())
    }

    pub async fn get_uploads(&self) -> Result<Vec<SlskdUserTransfers>> {
        let resp = self
            .http
            .get(format!("{}/transfers/uploads", self.base_url))
            .header("X-API-Key", &self.api_key)
            .send()
            .await?;
        if !resp.status().is_success() {
            return Ok(vec![]);
        }
        Ok(resp.json().await.unwrap_or_default())
    }

    pub async fn get_shares(&self) -> Result<Vec<SlskdShareInfo>> {
        let resp = self
            .http
            .get(format!("{}/shares", self.base_url))
            .header("X-API-Key", &self.api_key)
            .send()
            .await?;
        if !resp.status().is_success() {
            return Ok(vec![]);
        }
        let val: serde_json::Value = resp.json().await.unwrap_or(serde_json::Value::Null);
        Ok(parse_slskd_shares_json(&val))
    }

    pub async fn cancel_download(&self, username: &str, transfer_id: &str) {
        let _ = self
            .http
            .delete(format!(
                "{}/transfers/downloads/{}/{}?remove=true",
                self.base_url,
                urlencoding::encode(username),
                urlencoding::encode(transfer_id)
            ))
            .header("X-API-Key", &self.api_key)
            .send()
            .await;
    }

    /// Removes any pre-existing terminal transfers for `(username, filename)` so a fresh
    /// enqueue cannot collide with retained slskd history. Returns any IDs that were seen
    /// before the new enqueue.
    pub async fn clear_terminal_transfers_for_file(
        &self,
        username: &str,
        filename: &str,
    ) -> HashSet<String> {
        let mut seen_ids = HashSet::new();
        if let Ok(list) = self.get_downloads().await {
            for u in list {
                if u.username == username {
                    for d in u.directories {
                        for f in d.files {
                            if f.filename == filename {
                                seen_ids.insert(f.id.clone());
                                let lower = f.state.to_ascii_lowercase();
                                let is_terminal = lower.contains("completed")
                                    || lower.contains("succeeded")
                                    || lower.contains("errored")
                                    || lower.contains("rejected")
                                    || lower.contains("cancelled")
                                    || lower.contains("canceled")
                                    || lower.contains("aborted")
                                    || lower.contains("timedout")
                                    || lower.contains("failed");
                                if is_terminal {
                                    self.cancel_download(username, &f.id).await;
                                }
                            }
                        }
                    }
                }
            }
        }
        seen_ids
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskdAppState {
    pub server: Option<SlskdServerState>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskdServerState {
    pub is_connected: Option<bool>,
    pub is_logged_in: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskdSearchState {
    #[serde(default)]
    pub is_complete: bool,
    #[serde(default)]
    pub response_count: usize,
    #[serde(default)]
    pub file_count: usize,
    #[serde(default)]
    pub state: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskdSearchResponse {
    pub username: String,
    #[serde(default)]
    pub has_free_upload_slot: bool,
    #[serde(default)]
    pub queue_length: i64,
    #[serde(default)]
    pub upload_speed: i64,
    #[serde(default)]
    pub files: Vec<SlskdFileEntry>,
    #[serde(default)]
    pub locked_files: Vec<SlskdFileEntry>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskdFileEntry {
    pub filename: String,
    #[serde(default)]
    pub size: i64,
    pub bit_rate: Option<i64>,
    pub bit_depth: Option<i64>,
    pub sample_rate: Option<i64>,
    pub length: Option<i64>,
    pub extension: Option<String>,
    #[serde(default)]
    pub is_locked: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskdUserTransfers {
    pub username: String,
    #[serde(default)]
    pub directories: Vec<SlskdTransferDir>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskdTransferDir {
    pub directory: String,
    #[serde(default)]
    pub files: Vec<SlskdTransferFile>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskdTransferFile {
    pub id: String,
    pub username: Option<String>,
    pub filename: String,
    #[serde(default)]
    pub size: i64,
    #[serde(default)]
    pub bytes_transferred: i64,
    #[serde(default)]
    pub average_speed: f64,
    #[serde(default)]
    pub percent_complete: f64,
    pub state: String,
    pub state_description: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SlskdShareInfo {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub alias: String,
    #[serde(default)]
    pub is_excluded: bool,
    #[serde(default)]
    pub local_path: String,
    #[serde(default)]
    pub directories: i64,
    #[serde(default)]
    pub files: i64,
}

/// Parses `GET /api/v0/shares` across both array and `{ local: [...] }` slskd response shapes.
pub fn parse_slskd_shares_json(val: &serde_json::Value) -> Vec<SlskdShareInfo> {
    if let Ok(list) = serde_json::from_value::<Vec<SlskdShareInfo>>(val.clone()) {
        return list;
    }
    if let Some(local) = val.get("local") {
        if let Ok(list) = serde_json::from_value::<Vec<SlskdShareInfo>>(local.clone()) {
            return list;
        }
    }
    Vec::new()
}
