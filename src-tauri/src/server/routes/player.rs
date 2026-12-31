use crate::server::state::AppState;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::Json;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RemotePlayerTrack {
    pub title: String,
    pub artist: String,
    #[serde(default)]
    pub album: Option<String>,
    #[serde(default, rename = "coverUrl")]
    pub cover_url: Option<String>,
    #[serde(rename = "srcUrl")]
    pub src_url: String,
    #[serde(default, rename = "isPreview")]
    pub is_preview: Option<bool>,
    #[serde(default, rename = "localTrackId")]
    pub local_track_id: Option<i64>,
    #[serde(default, rename = "localAlbumId")]
    pub local_album_id: Option<i64>,
    #[serde(default, rename = "catalogProvider")]
    pub catalog_provider: Option<String>,
    #[serde(default, rename = "catalogId")]
    pub catalog_id: Option<String>,
    #[serde(default, rename = "localArtistId")]
    pub local_artist_id: Option<i64>,
    #[serde(default, rename = "catalogArtistProvider")]
    pub catalog_artist_provider: Option<String>,
    #[serde(default, rename = "catalogArtistId")]
    pub catalog_artist_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RemotePlayerState {
    pub track: Option<RemotePlayerTrack>,
    pub queue: Vec<RemotePlayerTrack>,
    pub queue_index: i32,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub playing: bool,
    pub active_device: Option<String>,
    pub updated_at: i64,
    #[serde(default)]
    pub server_now_ms: i64,
    #[serde(default)]
    pub mobile_connected: bool,
}

impl Default for RemotePlayerState {
    fn default() -> Self {
        Self {
            track: None,
            queue: Vec::new(),
            queue_index: -1,
            position_ms: 0,
            duration_ms: 0,
            playing: false,
            active_device: None,
            updated_at: 0,
            server_now_ms: 0,
            mobile_connected: false,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct RemotePlayerReport {
    pub device: String,
    #[serde(default)]
    pub track: Option<RemotePlayerTrack>,
    #[serde(default)]
    pub queue: Vec<RemotePlayerTrack>,
    #[serde(default)]
    pub queue_index: Option<i32>,
    #[serde(default)]
    pub position_ms: u64,
    #[serde(default)]
    pub duration_ms: u64,
    #[serde(default)]
    pub playing: bool,
    #[serde(default)]
    pub force_takeover: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemotePlayerCommand {
    pub command: String,
    #[serde(default)]
    pub target_device: Option<String>,
    #[serde(default)]
    pub source_device: Option<String>,
    #[serde(default)]
    pub position_ms: Option<u64>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub track: Option<RemotePlayerTrack>,
    #[serde(default)]
    pub queue: Option<Vec<RemotePlayerTrack>>,
    #[serde(default)]
    pub queue_index: Option<i32>,
    #[serde(default)]
    pub playing: Option<bool>,
}

fn is_valid_device(device: &str) -> bool {
    matches!(device, "desktop" | "mobile")
}

fn is_valid_command(cmd: &str) -> bool {
    matches!(
        cmd,
        "play"
            | "pause"
            | "toggle"
            | "seek"
            | "next"
            | "prev"
            | "stop"
            | "handoff_to_desktop"
            | "handoff_to_mobile"
    )
}

fn clamp_queue_index(idx: i32, queue_len: usize) -> i32 {
    if queue_len == 0 {
        -1
    } else {
        idx.clamp(0, (queue_len - 1) as i32)
    }
}

pub async fn get_remote_player(State(st): State<AppState>) -> Json<RemotePlayerState> {
    let mut snapshot = st
        .remote_player
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    snapshot.server_now_ms = Utc::now().timestamp_millis();
    snapshot.mobile_connected = st.mobile_ws_count.load(Ordering::SeqCst) > 0;
    Json(snapshot)
}

pub async fn report_remote_player(
    State(st): State<AppState>,
    Json(body): Json<RemotePlayerReport>,
) -> impl IntoResponse {
    if !is_valid_device(&body.device) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "invalid_device" })),
        )
            .into_response();
    }

    let now_ms = Utc::now().timestamp_millis();
    let mut changed = false;
    let snapshot = {
        let mut guard = st
            .remote_player
            .write()
            .unwrap_or_else(|e| e.into_inner());
        let is_current_owner = guard.active_device.as_deref() == Some(body.device.as_str());
        let has_no_owner = guard.active_device.is_none();

        if let Some(track) = body.track {
            if is_current_owner || has_no_owner || body.playing || body.force_takeover {
                let queue = if body.queue.is_empty() {
                    vec![track.clone()]
                } else {
                    body.queue
                };
                let raw_index = body.queue_index.unwrap_or_else(|| {
                    queue
                        .iter()
                        .position(|t| t.src_url == track.src_url)
                        .map(|i| i as i32)
                        .unwrap_or(0)
                });
                let queue_index = clamp_queue_index(raw_index, queue.len());
                guard.track = Some(track);
                guard.queue = queue;
                guard.queue_index = queue_index;
                guard.position_ms = body.position_ms;
                guard.duration_ms = body.duration_ms;
                guard.playing = body.playing;
                guard.active_device = Some(body.device);
                guard.updated_at = now_ms;
                changed = true;
            }
        } else if is_current_owner {
            guard.track = None;
            guard.queue.clear();
            guard.queue_index = -1;
            guard.position_ms = 0;
            guard.duration_ms = 0;
            guard.playing = false;
            guard.active_device = None;
            guard.updated_at = now_ms;
            changed = true;
        }
        guard.server_now_ms = now_ms;
        guard.mobile_connected = st.mobile_ws_count.load(Ordering::SeqCst) > 0;
        guard.clone()
    };

    if changed {
        let _ = st.events.send(serde_json::json!({
            "type": "remote_player_state",
            "data": snapshot,
        }));
    }

    (StatusCode::OK, Json(snapshot)).into_response()
}

pub async fn send_remote_command(
    State(st): State<AppState>,
    Json(mut body): Json<RemotePlayerCommand>,
) -> impl IntoResponse {
    if !is_valid_command(&body.command) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "invalid_command" })),
        )
            .into_response();
    }

    if let Some(ref target) = body.target_device {
        if !is_valid_device(target) {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "invalid_target_device" })),
            )
                .into_response();
        }
    }

    let now_ms = Utc::now().timestamp_millis();

    let snapshot = {
        let mut guard = st
            .remote_player
            .write()
            .unwrap_or_else(|e| e.into_inner());

        match body.command.as_str() {
            "handoff_to_desktop" | "handoff_to_mobile" => {
                let target = if body.command == "handoff_to_desktop" {
                    "desktop".to_string()
                } else {
                    "mobile".to_string()
                };
                body.target_device = Some(target.clone());

                if let Some(track) = body.track.clone() {
                    let queue = match body.queue.clone() {
                        Some(q) if !q.is_empty() => q,
                        _ => vec![track.clone()],
                    };
                    let raw_idx = body.queue_index.unwrap_or_else(|| {
                        queue
                            .iter()
                            .position(|t| t.src_url == track.src_url)
                            .map(|i| i as i32)
                            .unwrap_or(0)
                    });
                    let idx = clamp_queue_index(raw_idx, queue.len());
                    body.queue_index = Some(idx);
                    guard.track = Some(track);
                    guard.queue = queue;
                    guard.queue_index = idx;
                } else if body.track.is_none() && guard.track.is_some() {
                    // Preserve existing track & queue on handoff if caller omitted them
                    let idx = clamp_queue_index(guard.queue_index, guard.queue.len());
                    guard.queue_index = idx;
                    body.track = guard.track.clone();
                    body.queue = Some(guard.queue.clone());
                    body.queue_index = Some(idx);
                }

                if let Some(pos) = body.position_ms {
                    guard.position_ms = pos;
                } else {
                    body.position_ms = Some(guard.position_ms);
                }
                if let Some(dur) = body.duration_ms {
                    guard.duration_ms = dur;
                } else {
                    body.duration_ms = Some(guard.duration_ms);
                }

                let next_playing = body.playing.unwrap_or(guard.playing);
                body.playing = Some(next_playing);
                guard.playing = next_playing;
                guard.active_device = Some(target);
                guard.updated_at = now_ms;
            }
            "play" => {
                if body.target_device.is_none() {
                    body.target_device = guard.active_device.clone();
                }
                guard.playing = true;
                guard.updated_at = now_ms;
            }
            "pause" => {
                if body.target_device.is_none() {
                    body.target_device = guard.active_device.clone();
                }
                guard.playing = false;
                guard.updated_at = now_ms;
            }
            "toggle" => {
                if body.target_device.is_none() {
                    body.target_device = guard.active_device.clone();
                }
                guard.playing = !guard.playing;
                guard.updated_at = now_ms;
            }
            "seek" => {
                if body.target_device.is_none() {
                    body.target_device = guard.active_device.clone();
                }
                if let Some(pos) = body.position_ms {
                    guard.position_ms = pos;
                }
                guard.updated_at = now_ms;
            }
            "next" => {
                if body.target_device.is_none() {
                    body.target_device = guard.active_device.clone();
                }
                if guard.queue.len() > 1 && guard.queue_index >= 0 {
                    let next_idx = (guard.queue_index as usize).saturating_add(1);
                    if let Some(next_track) = guard.queue.get(next_idx).cloned() {
                        guard.queue_index = next_idx as i32;
                        guard.track = Some(next_track);
                        guard.position_ms = 0;
                        guard.playing = true;
                        guard.updated_at = now_ms;
                    } else {
                        guard.queue_index = clamp_queue_index(guard.queue_index, guard.queue.len());
                    }
                }
            }
            "prev" => {
                if body.target_device.is_none() {
                    body.target_device = guard.active_device.clone();
                }
                if guard.position_ms > 3000 {
                    guard.position_ms = 0;
                    guard.updated_at = now_ms;
                } else if guard.queue.len() > 1 && guard.queue_index > 0 {
                    let prev_idx = (guard.queue_index as usize) - 1;
                    if let Some(prev_track) = guard.queue.get(prev_idx).cloned() {
                        guard.queue_index = prev_idx as i32;
                        guard.track = Some(prev_track);
                        guard.position_ms = 0;
                        guard.playing = true;
                        guard.updated_at = now_ms;
                    } else {
                        guard.queue_index = clamp_queue_index(guard.queue_index, guard.queue.len());
                        guard.position_ms = 0;
                        guard.updated_at = now_ms;
                    }
                } else {
                    guard.position_ms = 0;
                    guard.updated_at = now_ms;
                }
            }
            "stop" => {
                if body.target_device.is_none() {
                    body.target_device = guard.active_device.clone();
                }
                guard.track = None;
                guard.queue.clear();
                guard.queue_index = -1;
                guard.position_ms = 0;
                guard.duration_ms = 0;
                guard.playing = false;
                guard.active_device = None;
                guard.updated_at = now_ms;
            }
            _ => {}
        }

        guard.server_now_ms = now_ms;
        guard.mobile_connected = st.mobile_ws_count.load(Ordering::SeqCst) > 0;
        guard.clone()
    };

    let _ = st.events.send(serde_json::json!({
        "type": "remote_player_command",
        "data": {
            "command": body.command,
            "target_device": body.target_device,
            "source_device": body.source_device,
            "position_ms": body.position_ms,
            "duration_ms": body.duration_ms,
            "track": body.track,
            "queue": body.queue,
            "queue_index": body.queue_index,
            "playing": body.playing,
            "issued_at": now_ms,
        }
    }));

    let _ = st.events.send(serde_json::json!({
        "type": "remote_player_state",
        "data": snapshot,
    }));

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "state": snapshot,
        })),
    )
        .into_response()
}
