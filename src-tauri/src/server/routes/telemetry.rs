use crate::db::telemetry::{
    record_play_event_with_status as db_record_play_event_with_status, PlayEventAck, PlayEventInput,
};
use crate::server::state::{ApiError, AppState};
use axum::extract::State;
use axum::Json;
use chrono::Utc;
use std::sync::atomic::{AtomicU64, Ordering};

static PLAYS_SINCE_EXPLORE_REFRESH: AtomicU64 = AtomicU64::new(0);

pub fn note_new_play_and_maybe_refresh(st: &AppState) {
    let count = PLAYS_SINCE_EXPLORE_REFRESH.fetch_add(1, Ordering::Relaxed) + 1;
    if count >= 5 {
        PLAYS_SINCE_EXPLORE_REFRESH.store(0, Ordering::Relaxed);
        st.catalog.refresh_explore_in_background();
    }
}

pub async fn record_play_event(
    State(st): State<AppState>,
    Json(body): Json<PlayEventInput>,
) -> Result<Json<PlayEventAck>, ApiError> {
    let now = Utc::now().timestamp();
    let (id, is_new_play) = st
        .db
        .run(move |conn| db_record_play_event_with_status(conn, &body, now))
        .await?;
    if is_new_play {
        note_new_play_and_maybe_refresh(&st);
    }
    Ok(Json(PlayEventAck {
        ok: id.is_some(),
        id,
    }))
}
