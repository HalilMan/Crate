use crate::db::LocalTrack;
use crate::forensics::{
    audit_audio_file, compute_file_fingerprint, is_fingerprint_match, FileFingerprint,
    ForensicsReport, VerdictKind,
};
use crate::server::state::{ApiError, AppState, IntegritySweepStatus};
use axum::extract::{Path, Query, State};
use axum::Json;
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::Ordering;

#[derive(Serialize)]
pub struct AuditSummary {
    pub total_tracks: i64,
    pub mp3_tracks: Vec<LocalTrack>,
    pub lossy_tracks: Vec<LocalTrack>,
    pub wav_tracks: Vec<LocalTrack>,
    pub corrupted_count: i64,
    pub corrupted_tracks: Vec<LocalTrack>,
    pub suspect_tracks: Vec<LocalTrack>,
    pub verified_hires_count: i64,
    pub verified_cd_count: i64,
    pub unverified_flac_count: i64,
    pub best_available_count: i64,
    pub best_available_tracks: Vec<LocalTrack>,
}

fn query_tracks(conn: &mut rusqlite::Connection, where_clause: &str) -> anyhow::Result<Vec<LocalTrack>> {
    let sql = format!(
        "SELECT t.id, t.album_id, t.artist_id, ar.display_name, al.title,
                t.file_path, t.filename, t.file_size, t.codec, t.bit_depth,
                t.sample_rate, t.bitrate_kbps, t.duration_ms, t.title,
                t.track_number, t.disc_number, t.isrc, t.quality_tier, t.audit_json,
                t.master_ceiling, t.master_ceiling_source, t.integrity_status
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id
         WHERE {}
         ORDER BY ar.display_name COLLATE NOCASE, al.title COLLATE NOCASE, t.filename",
        where_clause
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map([], |r| {
        Ok(LocalTrack {
            id: r.get(0)?,
            album_id: r.get(1)?,
            artist_id: r.get(2)?,
            artist_name: r.get(3)?,
            album_title: r.get(4)?,
            file_path: r.get(5)?,
            filename: r.get(6)?,
            file_size: r.get(7)?,
            codec: r.get(8)?,
            bit_depth: r.get(9)?,
            sample_rate: r.get(10)?,
            bitrate_kbps: r.get(11)?,
            duration_ms: r.get(12)?,
            title: r.get(13)?,
            track_number: r.get(14)?,
            disc_number: r.get(15)?,
            isrc: r.get(16)?,
            quality_tier: r.get(17)?,
            audit_json: r.get(18)?,
            master_ceiling: r.get(19)?,
            master_ceiling_source: r.get(20)?,
            integrity_status: r.get(21)?,
        })
    })?;
    Ok(rows.flatten().collect())
}

pub fn load_audit_summary_db(conn: &mut rusqlite::Connection) -> anyhow::Result<AuditSummary> {
    let total_tracks: i64 =
        conn.query_row("SELECT COUNT(*) FROM local_tracks", [], |r| r.get(0))?;
    let verified_hires_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM local_tracks WHERE quality_tier = 'hires_verified'",
        [],
        |r| r.get(0),
    )?;
    let verified_cd_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM local_tracks WHERE quality_tier = 'cd_verified'",
        [],
        |r| r.get(0),
    )?;
    let unverified_flac_count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM local_tracks WHERE codec = 'flac' AND quality_tier = 'unverified'",
        [],
        |r| r.get(0),
    )?;
    let corrupted_tracks = query_tracks(
        conn,
        "COALESCE(t.integrity_status, '') IN ('corrupt', 'md5_mismatch', 'truncated')",
    )?;
    let corrupted_count = corrupted_tracks.len() as i64;
    let mp3_tracks = query_tracks(
        conn,
        "t.codec = 'mp3'
         AND COALESCE(t.master_ceiling, '') NOT IN ('confirmed_best', 'lossy_best')
         AND COALESCE(t.integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')",
    )?;
    let lossy_tracks = query_tracks(
        conn,
        "(t.codec IN ('mp3', 'aac', 'ogg', 'opus', 'wma')
          OR (t.codec = 'm4a' AND t.bit_depth IS NULL AND COALESCE(t.bitrate_kbps, 0) < 500))
         AND COALESCE(t.master_ceiling, '') NOT IN ('confirmed_best', 'lossy_best')
         AND COALESCE(t.integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')",
    )?;
    let wav_tracks = query_tracks(conn, "t.codec = 'wav'")?;
    let suspect_tracks = query_tracks(
        conn,
        "t.quality_tier = 'suspect'
         AND COALESCE(t.integrity_status, '') NOT IN ('corrupt', 'md5_mismatch', 'truncated')",
    )?;
    let best_available_tracks = query_tracks(
        conn,
        "COALESCE(t.master_ceiling, '') IN ('confirmed_best', 'lossy_best')",
    )?;
    let best_available_count = best_available_tracks.len() as i64;
    Ok(AuditSummary {
        total_tracks,
        mp3_tracks,
        lossy_tracks,
        wav_tracks,
        corrupted_count,
        corrupted_tracks,
        suspect_tracks,
        verified_hires_count,
        verified_cd_count,
        unverified_flac_count,
        best_available_count,
        best_available_tracks,
    })
}

pub async fn get_audit_summary(State(st): State<AppState>) -> Result<Json<AuditSummary>, ApiError> {
    let summary = st.db.run_read(load_audit_summary_db).await?;
    Ok(Json(summary))
}

#[derive(Deserialize, Default)]
pub struct BestAvailableBody {
    pub ceiling: Option<String>,
}

pub async fn set_track_best_available(
    State(st): State<AppState>,
    Path(track_id): Path<i64>,
    body: Option<Json<BestAvailableBody>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let requested = body
        .and_then(|b| b.ceiling.clone())
        .unwrap_or_else(|| "confirmed_best".to_string());
    let ceiling = match requested.trim().to_ascii_lowercase().as_str() {
        "lossy_best" => "lossy_best",
        "cd_16" => "cd_16",
        _ => "confirmed_best",
    }
    .to_string();
    let ceiling_db = ceiling.clone();
    let track = st
        .db
        .run(move |conn| {
            let changed = conn.execute(
                "UPDATE local_tracks
                 SET master_ceiling = ?1, master_ceiling_source = 'manual'
                 WHERE id = ?2",
                params![ceiling_db, track_id],
            )?;
            if changed == 0 {
                anyhow::bail!("Track {} not found", track_id);
            }
            let mut list = query_tracks(conn, &format!("t.id = {}", track_id))?;
            Ok(list.pop().ok_or_else(|| anyhow::anyhow!("Track missing"))?)
        })
        .await?;
    let _ = st.events.send(serde_json::json!({
        "type": "master_ceiling_updated",
        "data": {
            "track_id": track_id,
            "master_ceiling": ceiling,
            "master_ceiling_source": "manual",
        }
    }));
    Ok(Json(serde_json::json!({
        "track": track,
        "master_ceiling": ceiling,
        "master_ceiling_source": "manual",
    })))
}

pub async fn clear_track_best_available(
    State(st): State<AppState>,
    Path(track_id): Path<i64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let track = st
        .db
        .run(move |conn| {
            let changed = conn.execute(
                "UPDATE local_tracks
                 SET master_ceiling = NULL, master_ceiling_source = NULL
                 WHERE id = ?1",
                params![track_id],
            )?;
            if changed == 0 {
                anyhow::bail!("Track {} not found", track_id);
            }
            let mut list = query_tracks(conn, &format!("t.id = {}", track_id))?;
            Ok(list.pop().ok_or_else(|| anyhow::anyhow!("Track missing"))?)
        })
        .await?;
    let _ = st.events.send(serde_json::json!({
        "type": "master_ceiling_updated",
        "data": {
            "track_id": track_id,
            "master_ceiling": serde_json::Value::Null,
            "master_ceiling_source": serde_json::Value::Null,
        }
    }));
    Ok(Json(serde_json::json!({
        "track": track,
        "master_ceiling": serde_json::Value::Null,
        "master_ceiling_source": serde_json::Value::Null,
    })))
}

struct CachedAuditRow {
    file_path: String,
    file_size: i64,
    mtime: i64,
    first_64kb_hash: Option<String>,
    integrity_status: Option<String>,
    audit_json: Option<String>,
}

fn persist_audit_report(
    conn: &mut rusqlite::Connection,
    track_id: i64,
    fp: &FileFingerprint,
    report: &ForensicsReport,
) -> anyhow::Result<()> {
    let tier = report.recommended_quality_tier();
    let json_str = serde_json::to_string(report)?;
    let now = Utc::now().timestamp();
    conn.execute(
        "UPDATE local_tracks SET
            quality_tier = ?1,
            audit_json = ?2,
            first_64kb_hash = ?3,
            integrity_status = ?4,
            lufs = ?5,
            true_peak_db = ?6,
            dr_score = ?7,
            fake_24bit = ?8,
            upsampled = ?9,
            soft_high_end = ?10,
            audit_fingerprint_verified_at = ?11,
            mtime = ?12,
            file_size = ?13
         WHERE id = ?14",
        params![
            tier,
            json_str,
            fp.first_64kb_hash,
            report.integrity_status,
            report.lufs.map(|v| v as f64),
            report.true_peak_db.map(|v| v as f64),
            report.dr_score.map(|v| v as f64),
            if report.fake_24bit == Some(true) { 1i64 } else { 0i64 },
            if report.upsampled == Some(true) { 1i64 } else { 0i64 },
            if report.soft_high_end == Some(true) { 1i64 } else { 0i64 },
            now,
            fp.mtime,
            fp.file_size,
            track_id,
        ],
    )?;
    Ok(())
}

fn try_cached_report(row: &CachedAuditRow, cur_fp: &FileFingerprint) -> Option<ForensicsReport> {
    if row.integrity_status.is_none() {
        return None;
    }
    if !is_fingerprint_match(
        row.file_size,
        row.mtime,
        row.first_64kb_hash.as_deref(),
        cur_fp,
    ) {
        return None;
    }
    row.audit_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<ForensicsReport>(raw).ok())
}

#[derive(Deserialize, Default)]
pub struct AuditTrackQuery {
    pub force: Option<bool>,
}

pub async fn audit_single_track(
    State(st): State<AppState>,
    Path(track_id): Path<i64>,
    Query(q): Query<AuditTrackQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let force = q.force.unwrap_or(false);
    let cached: CachedAuditRow = st
        .db
        .run_read(move |conn| {
            Ok(conn.query_row(
                "SELECT file_path, file_size, mtime, first_64kb_hash, integrity_status, audit_json
                 FROM local_tracks WHERE id = ?1",
                params![track_id],
                |r| {
                    Ok(CachedAuditRow {
                        file_path: r.get(0)?,
                        file_size: r.get(1)?,
                        mtime: r.get(2)?,
                        first_64kb_hash: r.get(3)?,
                        integrity_status: r.get(4)?,
                        audit_json: r.get(5)?,
                    })
                },
            )?)
        })
        .await?;

    let fp_path = PathBuf::from(&cached.file_path);
    let cur_fp = tokio::task::spawn_blocking(move || compute_file_fingerprint(&fp_path))
        .await??;

    if !force {
        if let Some(report) = try_cached_report(&cached, &cur_fp) {
            let track = st
                .db
                .run_read(move |conn| {
                    let mut list = query_tracks(conn, &format!("t.id = {}", track_id))?;
                    Ok(list.pop().ok_or_else(|| anyhow::anyhow!("Track missing"))?)
                })
                .await?;
            return Ok(Json(serde_json::json!({
                "track": track,
                "report": report,
                "skipped": true,
            })));
        }
    }

    let audit_path = PathBuf::from(&cached.file_path);
    let report = tokio::time::timeout(
        std::time::Duration::from_secs(65),
        tokio::task::spawn_blocking(move || audit_audio_file(&audit_path)),
    )
    .await
    .map_err(|_| anyhow::anyhow!("DSP_DECODE_TIMEOUT: single-track audit exceeded 65s"))???;
    let report_for_db = report.clone();

    let track = st
        .db
        .run(move |conn| {
            persist_audit_report(conn, track_id, &cur_fp, &report_for_db)?;
            let mut list = query_tracks(conn, &format!("t.id = {}", track_id))?;
            Ok(list.pop().ok_or_else(|| anyhow::anyhow!("Track missing"))?)
        })
        .await?;

    Ok(Json(serde_json::json!({
        "track": track,
        "report": report,
        "skipped": false,
    })))
}

#[derive(Deserialize)]
pub struct BatchQuery {
    pub limit: Option<i64>,
    pub force: Option<bool>,
}

pub async fn audit_batch_flacs(
    State(st): State<AppState>,
    Query(q): Query<BatchQuery>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let limit = q.limit.unwrap_or(25).clamp(1, 100);
    let force = q.force.unwrap_or(false);
    let targets: Vec<(i64, CachedAuditRow)> = st
        .db
        .run_read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT id, file_path, file_size, mtime, first_64kb_hash, integrity_status, audit_json
                 FROM local_tracks
                 WHERE codec = 'flac' AND quality_tier = 'unverified'
                 LIMIT ?1",
            )?;
            let rows = stmt.query_map(params![limit], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    CachedAuditRow {
                        file_path: r.get(1)?,
                        file_size: r.get(2)?,
                        mtime: r.get(3)?,
                        first_64kb_hash: r.get(4)?,
                        integrity_status: r.get(5)?,
                        audit_json: r.get(6)?,
                    },
                ))
            })?;
            Ok(rows.flatten().collect())
        })
        .await?;

    let mut audited = 0usize;
    let mut skipped = 0usize;
    for (id, cached) in targets {
        let fp_path = PathBuf::from(&cached.file_path);
        let Ok(Ok(cur_fp)) =
            tokio::task::spawn_blocking(move || compute_file_fingerprint(&fp_path)).await
        else {
            continue;
        };
        if !force && try_cached_report(&cached, &cur_fp).is_some() {
            skipped += 1;
            continue;
        }
        let audit_path = PathBuf::from(&cached.file_path);
        if let Ok(Ok(Ok(report))) = tokio::time::timeout(
            std::time::Duration::from_secs(65),
            tokio::task::spawn_blocking(move || audit_audio_file(&audit_path)),
        )
        .await
        {
            let _ = st
                .db
                .run(move |conn| persist_audit_report(conn, id, &cur_fp, &report))
                .await;
            audited += 1;
        }
    }

    Ok(Json(serde_json::json!({ "audited": audited, "skipped": skipped })))
}

#[derive(Deserialize, Default)]
pub struct IntegritySweepBody {
    pub force: Option<bool>,
}

pub async fn get_integrity_sweep_status(
    State(st): State<AppState>,
) -> Json<IntegritySweepStatus> {
    let snap = st.integrity_sweep.status.read().clone();
    Json(snap)
}

pub async fn cancel_integrity_sweep(
    State(st): State<AppState>,
) -> Json<serde_json::Value> {
    st.integrity_sweep.cancel_requested.store(true, Ordering::SeqCst);
    let snap = st.integrity_sweep.status.read().clone();
    Json(serde_json::json!({ "cancelling": snap.running, "status": snap }))
}

struct SweepRunningGuard {
    sweep: std::sync::Arc<crate::server::state::IntegritySweepState>,
}

impl Drop for SweepRunningGuard {
    fn drop(&mut self) {
        self.sweep.running.store(false, Ordering::SeqCst);
        let mut s = self.sweep.status.write();
        if s.running {
            s.running = false;
            s.current_file = None;
            if s.finished_at.is_none() {
                s.finished_at = Some(Utc::now().timestamp());
            }
        }
    }
}

pub async fn start_integrity_sweep(
    State(st): State<AppState>,
    body: Option<Json<IntegritySweepBody>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let force = body.and_then(|b| b.force).unwrap_or(false);

    if st
        .integrity_sweep
        .running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        let snap = st.integrity_sweep.status.read().clone();
        return Ok(Json(serde_json::json!({
            "started": false,
            "already_running": true,
            "status": snap,
        })));
    }
    let running_guard = SweepRunningGuard {
        sweep: st.integrity_sweep.clone(),
    };
    st.integrity_sweep.cancel_requested.store(false, Ordering::SeqCst);

    let targets: Vec<(i64, String, CachedAuditRow)> = st
        .db
        .run_read(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, filename, file_path, file_size, mtime, first_64kb_hash, integrity_status, audit_json
                 FROM local_tracks
                 WHERE codec IN ('flac', 'wav', 'alac', 'aiff')
                 ORDER BY CASE WHEN codec = 'flac' THEN 0 ELSE 1 END, id ASC",
            )?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    CachedAuditRow {
                        file_path: r.get(2)?,
                        file_size: r.get(3)?,
                        mtime: r.get(4)?,
                        first_64kb_hash: r.get(5)?,
                        integrity_status: r.get(6)?,
                        audit_json: r.get(7)?,
                    },
                ))
            })?;
            Ok(rows.flatten().collect())
        })
        .await?;

    let init_status = IntegritySweepStatus {
        running: true,
        cancelled: false,
        total: targets.len(),
        processed: 0,
        skipped: 0,
        ok_count: 0,
        no_md5_crc_ok_count: 0,
        corrupt_count: 0,
        md5_mismatch_count: 0,
        truncated_count: 0,
        current_file: None,
        started_at: Some(Utc::now().timestamp()),
        finished_at: None,
    };
    {
        let mut g = st.integrity_sweep.status.write();
        *g = init_status.clone();
    }
    let _ = st.events.send(serde_json::json!({
        "type": "integrity_sweep_progress",
        "data": init_status,
    }));

    let db = st.db.clone();
    let sweep = st.integrity_sweep.clone();
    let events = st.events.clone();

    let mut status = init_status.clone();
    tokio::spawn(async move {
        for (idx, (id, filename, cached)) in targets.into_iter().enumerate() {
            if sweep.cancel_requested.load(Ordering::SeqCst) {
                status.cancelled = true;
                break;
            }
            status.current_file = Some(filename);

            let fp_path = PathBuf::from(&cached.file_path);
            let fp_res = tokio::task::spawn_blocking(move || compute_file_fingerprint(&fp_path))
                .await
                .ok()
                .and_then(|r| r.ok());

            let Some(cur_fp) = fp_res else {
                status.processed += 1;
                status.corrupt_count += 1;
                let report = ForensicsReport {
                    verdict: VerdictKind::Fail,
                    reason: Some("FILE_UNREADABLE: Could not read file for integrity sweep".to_string()),
                    integrity_status: Some("corrupt".to_string()),
                    ..Default::default()
                };
                let _ = db
                    .run(move |conn| {
                        let json_str = serde_json::to_string(&report)?;
                        conn.execute(
                            "UPDATE local_tracks SET quality_tier = 'suspect', integrity_status = 'corrupt', audit_json = ?1 WHERE id = ?2",
                            params![json_str, id],
                        )?;
                        Ok(())
                    })
                    .await;
                continue;
            };

            if !force {
                if let Some(existing) = try_cached_report(&cached, &cur_fp) {
                    status.processed += 1;
                    status.skipped += 1;
                    match existing.integrity_status.as_deref() {
                        Some("ok") => status.ok_count += 1,
                        Some("no_md5_crc_ok") => status.no_md5_crc_ok_count += 1,
                        Some("md5_mismatch") => status.md5_mismatch_count += 1,
                        Some("truncated") => status.truncated_count += 1,
                        Some("corrupt") => status.corrupt_count += 1,
                        _ => status.ok_count += 1,
                    }
                    if idx % 10 == 0 || status.processed == status.total {
                        *sweep.status.write() = status.clone();
                        let _ = events.send(serde_json::json!({
                            "type": "integrity_sweep_progress",
                            "data": status,
                        }));
                    }
                    tokio::task::yield_now().await;
                    continue;
                }
            }

            let audit_path = PathBuf::from(&cached.file_path);
            let report = match tokio::time::timeout(
                std::time::Duration::from_secs(65),
                tokio::task::spawn_blocking(move || audit_audio_file(&audit_path)),
            )
            .await
            {
                Ok(Ok(Ok(r))) => r,
                Ok(Ok(Err(e))) => ForensicsReport {
                    verdict: VerdictKind::Fail,
                    reason: Some(format!("CORRUPT_DECODE: {}", e)),
                    integrity_status: Some("corrupt".to_string()),
                    ..Default::default()
                },
                Ok(Err(e)) => ForensicsReport {
                    verdict: VerdictKind::Fail,
                    reason: Some(format!("DECODE_PANIC: {}", e)),
                    integrity_status: Some("corrupt".to_string()),
                    ..Default::default()
                },
                Err(_) => ForensicsReport {
                    verdict: VerdictKind::Fail,
                    reason: Some("DSP_DECODE_TIMEOUT: integrity decode exceeded 65s".to_string()),
                    integrity_status: Some("corrupt".to_string()),
                    ..Default::default()
                },
            };

            match report.integrity_status.as_deref() {
                Some("ok") => status.ok_count += 1,
                Some("no_md5_crc_ok") => status.no_md5_crc_ok_count += 1,
                Some("md5_mismatch") => status.md5_mismatch_count += 1,
                Some("truncated") => status.truncated_count += 1,
                Some("corrupt") => status.corrupt_count += 1,
                _ => status.ok_count += 1,
            }

            let _ = db
                .run(move |conn| persist_audit_report(conn, id, &cur_fp, &report))
                .await;

            status.processed += 1;
            *sweep.status.write() = status.clone();
            let _ = events.send(serde_json::json!({
                "type": "integrity_sweep_progress",
                "data": status,
            }));

            // Low-priority pacing so playback & interactive search remain snappy
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }

        status.running = false;
        status.current_file = None;
        status.finished_at = Some(Utc::now().timestamp());
        *sweep.status.write() = status.clone();
        drop(running_guard);
        let _ = events.send(serde_json::json!({
            "type": "integrity_sweep_progress",
            "data": status,
        }));
    });

    Ok(Json(serde_json::json!({
        "started": true,
        "already_running": false,
        "status": init_status,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    #[test]
    fn master_ceiling_suppresses_upgrade_nagging_and_restores_on_unlock() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        let track_id = db
            .with_conn(|conn| {
                conn.execute(
                    "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Artist', 'Artist', ?1)",
                    params![now],
                )?;
                let ar_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_albums (artist_id, folder_path, title, updated_at) VALUES (?1, 'C:\\lib\\Artist\\Alb', 'Alb', ?2)",
                    params![ar_id, now],
                )?;
                let al_id = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, quality_tier, updated_at)
                     VALUES (?1, ?2, 'C:\\lib\\Artist\\Alb\\01.mp3', '01.mp3', ?3, 1000, 'mp3', 'Song', 'lossy_upgradeable', ?3)",
                    params![al_id, ar_id, now],
                )?;
                Ok(conn.last_insert_rowid())
            })
            .unwrap();

        let s0 = db.with_conn(load_audit_summary_db).unwrap();
        assert_eq!(s0.lossy_tracks.len(), 1);
        assert_eq!(s0.best_available_count, 0);

        // Lock as confirmed_best -> suppressed
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE local_tracks SET master_ceiling = 'confirmed_best', master_ceiling_source = 'manual' WHERE id = ?1",
                params![track_id],
            )?;
            Ok(())
        })
        .unwrap();
        let s1 = db.with_conn(load_audit_summary_db).unwrap();
        assert_eq!(s1.lossy_tracks.len(), 0);
        assert_eq!(s1.mp3_tracks.len(), 0);
        assert_eq!(s1.best_available_count, 1);

        // lossy_best -> also suppressed
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE local_tracks SET master_ceiling = 'lossy_best', master_ceiling_source = 'swarm_consensus' WHERE id = ?1",
                params![track_id],
            )?;
            Ok(())
        })
        .unwrap();
        let s2 = db.with_conn(load_audit_summary_db).unwrap();
        assert_eq!(s2.lossy_tracks.len(), 0);
        assert_eq!(s2.best_available_count, 1);

        // Unlock -> restored
        db.with_conn(|conn| {
            conn.execute(
                "UPDATE local_tracks SET master_ceiling = NULL, master_ceiling_source = NULL WHERE id = ?1",
                params![track_id],
            )?;
            Ok(())
        })
        .unwrap();
        let s3 = db.with_conn(load_audit_summary_db).unwrap();
        assert_eq!(s3.lossy_tracks.len(), 1);
        assert_eq!(s3.best_available_count, 0);
    }

    #[test]
    fn audit_summary_separates_corrupted_from_suspect_and_lossy() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Artist', 'Artist', ?1)",
                params![now],
            )?;
            let ar_id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO local_albums (artist_id, folder_path, title, updated_at) VALUES (?1, 'C:\\lib\\Artist\\Alb', 'Alb', ?2)",
                params![ar_id, now],
            )?;
            let al_id = conn.last_insert_rowid();

            // 1. Corrupted FLAC (md5_mismatch, marked suspect by sweep) -> MUST appear ONLY in corrupted_tracks
            conn.execute(
                "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, quality_tier, integrity_status, updated_at)
                 VALUES (?1, ?2, 'C:\\lib\\Artist\\Alb\\01.flac', '01.flac', ?3, 1000, 'flac', 'Bad MD5', 'suspect', 'md5_mismatch', ?3)",
                params![al_id, ar_id, now],
            )?;
            // 2. Truncated FLAC -> corrupted_tracks
            conn.execute(
                "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, quality_tier, integrity_status, updated_at)
                 VALUES (?1, ?2, 'C:\\lib\\Artist\\Alb\\02.flac', '02.flac', ?3, 1000, 'flac', 'Truncated', 'suspect', 'truncated', ?3)",
                params![al_id, ar_id, now],
            )?;
            // 3. Fake lossless FLAC (integrity ok, spectral suspect) -> MUST appear ONLY in suspect_tracks
            conn.execute(
                "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, quality_tier, integrity_status, updated_at)
                 VALUES (?1, ?2, 'C:\\lib\\Artist\\Alb\\03.flac', '03.flac', ?3, 1000, 'flac', 'Fake Transcode', 'suspect', 'ok', ?3)",
                params![al_id, ar_id, now],
            )?;
            // 4. Clean MP3 -> lossy_tracks
            conn.execute(
                "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, quality_tier, integrity_status, updated_at)
                 VALUES (?1, ?2, 'C:\\lib\\Artist\\Alb\\04.mp3', '04.mp3', ?3, 1000, 'mp3', 'Lossy Song', 'lossy_upgradeable', 'ok', ?3)",
                params![al_id, ar_id, now],
            )?;
            Ok(())
        })
        .unwrap();

        let summary = db.with_conn(load_audit_summary_db).unwrap();
        assert_eq!(summary.corrupted_count, 2);
        assert_eq!(summary.corrupted_tracks.len(), 2);
        assert_eq!(summary.suspect_tracks.len(), 1);
        assert_eq!(summary.suspect_tracks[0].title, "Fake Transcode");
        assert_eq!(summary.lossy_tracks.len(), 1);
        assert_eq!(summary.lossy_tracks[0].title, "Lossy Song");
        assert!(summary
            .corrupted_tracks
            .iter()
            .all(|t| matches!(t.integrity_status.as_deref(), Some("md5_mismatch") | Some("truncated"))));
    }
}
