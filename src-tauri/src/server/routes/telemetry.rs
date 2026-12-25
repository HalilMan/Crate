use crate::db::telemetry::{record_play_event as db_record_play_event, PlayEventAck, PlayEventInput};
use crate::server::state::{ApiError, AppState};
use axum::extract::State;
use axum::Json;
use chrono::Utc;

pub async fn record_play_event(
    State(st): State<AppState>,
    Json(body): Json<PlayEventInput>,
) -> Result<Json<PlayEventAck>, ApiError> {
    let now = Utc::now().timestamp();
    let id = st
        .db
        .run(move |conn| db_record_play_event(conn, &body, now))
        .await?;
    Ok(Json(PlayEventAck {
        ok: id.is_some(),
        id,
    }))
}
