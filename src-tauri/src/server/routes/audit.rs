use crate::config::{
    crate_staging_dir, generate_hex_key, legacy_incoming_dir, save_config,
    slskd_staging_complete_dir, slskd_staging_incomplete_dir, PublicSettings,
};
use crate::db::LocalTrack;
use crate::forensics::{
    audit_audio_file, compute_file_fingerprint, is_fingerprint_match, FileFingerprint,
    ForensicsReport, VerdictKind,
};
use crate::library::scanner::scan_library;
use crate::server::is_direct_local_request;
use crate::server::state::{ApiError, AppState, IntegritySweepStatus};
use axum::extract::{ConnectInfo, FromRequestParts, Path, Query, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use chrono::Utc;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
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
    let snap = st.integrity_sweep.status.read().unwrap().clone();
    Json(snap)
}

pub async fn cancel_integrity_sweep(
    State(st): State<AppState>,
) -> Json<serde_json::Value> {
    st.integrity_sweep.cancel_requested.store(true, Ordering::SeqCst);
    let snap = st.integrity_sweep.status.read().unwrap().clone();
    Json(serde_json::json!({ "cancelling": snap.running, "status": snap }))
}

struct SweepRunningGuard {
    sweep: std::sync::Arc<crate::server::state::IntegritySweepState>,
}

impl Drop for SweepRunningGuard {
    fn drop(&mut self) {
        self.sweep.running.store(false, Ordering::SeqCst);
        if let Ok(mut s) = self.sweep.status.write() {
            if s.running {
                s.running = false;
                s.current_file = None;
                if s.finished_at.is_none() {
                    s.finished_at = Some(Utc::now().timestamp());
                }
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
        let snap = st.integrity_sweep.status.read().unwrap().clone();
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
        let mut g = st.integrity_sweep.status.write().unwrap();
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
                        *sweep.status.write().unwrap() = status.clone();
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
            *sweep.status.write().unwrap() = status.clone();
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
        *sweep.status.write().unwrap() = status.clone();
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

pub async fn get_settings(State(st): State<AppState>) -> Json<PublicSettings> {
    let cfg = st.cfg.read().unwrap();
    Json(PublicSettings::from(&*cfg))
}

#[derive(Deserialize)]
pub struct UpdateSettingsBody {
    pub library_path: Option<String>,
    pub soulseek_username: Option<String>,
    pub soulseek_password: Option<String>,
    pub listen_port: Option<u16>,
    pub upnp_enabled: Option<bool>,
    pub allow_lossy_fallback: Option<bool>,
    pub prefer_hires_24bit: Option<bool>,
    pub manual_source_selection: Option<bool>,
    pub forensics_mode: Option<String>,
    pub fetch_lyrics_on_import: Option<bool>,
    pub max_concurrent_downloads: Option<usize>,
    pub min_peer_speed_kbps: Option<u64>,
    pub auto_clear_completed_mins: Option<u64>,
    pub filename_template: Option<String>,
    pub minimize_to_tray_on_close: Option<bool>,
    pub desktop_notifications_on_import: Option<bool>,
    pub excluded_share_dirs: Option<Vec<String>>,
    pub local_only_folders: Option<Vec<String>>,
    pub launch_at_startup: Option<bool>,
    pub remote_public_url: Option<String>,
    pub remote_access_enabled: Option<bool>,
    pub custom_titlebar: Option<bool>,
    pub app_icon: Option<String>,
    pub live_media_local_enabled: Option<bool>,
    pub live_media_apple_enabled: Option<bool>,
    pub live_media_ytdlp_enabled: Option<bool>,
    pub upload_slots: Option<usize>,
    pub upload_speed_limit_kib: Option<u32>,
    pub trash_retention_days: Option<u32>,
}

pub async fn update_settings(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<UpdateSettingsBody>,
) -> Result<axum::response::Response, ApiError> {
    let server_port = st.cfg.read().unwrap().server_port;
    let is_local = is_direct_local_request(peer, &headers, server_port);

    let touches_host_sensitive = body.library_path.is_some()
        || body.excluded_share_dirs.is_some()
        || body.remote_public_url.is_some()
        || body.remote_access_enabled.is_some()
        || body.launch_at_startup.is_some()
        || body.soulseek_username.is_some()
        || body.soulseek_password.is_some()
        || body.listen_port.is_some()
        || body.upnp_enabled.is_some()
        || body.app_icon.is_some()
        || body.custom_titlebar.is_some()
        || body.minimize_to_tray_on_close.is_some()
        || body.filename_template.is_some()
        || body.local_only_folders.is_some()
        || body.live_media_ytdlp_enabled.is_some()
        || body.upload_slots.is_some()
        || body.upload_speed_limit_kib.is_some()
        || body.trash_retention_days.is_some();
    if touches_host_sensitive && !is_local {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "Host-sensitive settings can only be modified from local desktop"
            })),
        )
            .into_response());
    }

    let mut needs_slskd_restart = false;
    let mut launch_changed: Option<bool> = None;
    let mut custom_titlebar_changed: Option<bool> = None;
    let mut app_icon_changed: Option<String> = None;
    let mut lib_path_changed = false;
    let updated = {
        let mut cfg = st.cfg.write().unwrap();
        if let Some(lp) = body.library_path {
            let trimmed = lp.trim().to_string();
            if !trimmed.is_empty() && cfg.library_path != trimmed {
                cfg.library_path = trimmed;
                lib_path_changed = true;
                needs_slskd_restart = true;
            }
        }
        if let Some(u) = body.soulseek_username {
            if cfg.soulseek_username != u {
                cfg.soulseek_username = u;
                needs_slskd_restart = true;
            }
        }
        if let Some(p) = body.soulseek_password {
            if !p.is_empty() {
                cfg.soulseek_password = p;
                needs_slskd_restart = true;
            }
        }
        if let Some(lp) = body.listen_port {
            if cfg.listen_port != lp {
                cfg.listen_port = lp;
                needs_slskd_restart = true;
            }
        }
        if let Some(upnp) = body.upnp_enabled {
            if cfg.upnp_enabled != upnp {
                cfg.upnp_enabled = upnp;
                needs_slskd_restart = true;
            }
        }
        if let Some(lf) = body.allow_lossy_fallback {
            cfg.allow_lossy_fallback = lf;
        }
        if let Some(hr) = body.prefer_hires_24bit {
            cfg.prefer_hires_24bit = hr;
        }
        if let Some(ms) = body.manual_source_selection {
            cfg.manual_source_selection = ms;
        }
        if let Some(fm) = body.forensics_mode {
            let norm = if fm.eq_ignore_ascii_case("strict") {
                "strict"
            } else {
                "smart"
            };
            cfg.forensics_mode = norm.to_string();
        }
        if let Some(fl) = body.fetch_lyrics_on_import {
            cfg.fetch_lyrics_on_import = fl;
        }
        if let Some(mc) = body.max_concurrent_downloads {
            cfg.max_concurrent_downloads = mc.clamp(1, 4);
        }
        if let Some(mps) = body.min_peer_speed_kbps {
            cfg.min_peer_speed_kbps = mps;
        }
        if let Some(acm) = body.auto_clear_completed_mins {
            cfg.auto_clear_completed_mins = acm;
        }
        if let Some(ft) = body.filename_template {
            let trimmed = ft.trim().to_string();
            if !trimmed.is_empty() {
                cfg.filename_template = trimmed;
            }
        }
        if let Some(mtt) = body.minimize_to_tray_on_close {
            cfg.minimize_to_tray_on_close = mtt;
        }
        if let Some(dni) = body.desktop_notifications_on_import {
            cfg.desktop_notifications_on_import = dni;
        }
        if let Some(esd) = body.excluded_share_dirs {
            let cleaned: Vec<String> = esd
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if cfg.excluded_share_dirs != cleaned {
                cfg.excluded_share_dirs = cleaned;
                needs_slskd_restart = true;
            }
        }
        if let Some(lof) = body.local_only_folders {
            cfg.local_only_folders = lof
                .into_iter()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
        if let Some(la) = body.launch_at_startup {
            if cfg.launch_at_startup != la {
                cfg.launch_at_startup = la;
                launch_changed = Some(la);
            }
        }
        if let Some(url) = body.remote_public_url {
            cfg.remote_public_url = url.trim().trim_end_matches('/').to_string();
        }
        if let Some(ra) = body.remote_access_enabled {
            cfg.remote_access_enabled = ra;
        }
        if let Some(ct) = body.custom_titlebar {
            if cfg.custom_titlebar != ct {
                cfg.custom_titlebar = ct;
                custom_titlebar_changed = Some(ct);
            }
        }
        if let Some(ai) = body.app_icon {
            let norm = crate::config::normalize_app_icon(&ai).to_string();
            if cfg.app_icon != norm {
                cfg.app_icon = norm.clone();
                app_icon_changed = Some(norm);
            }
        }
        if let Some(v) = body.live_media_local_enabled {
            cfg.live_media_local_enabled = v;
        }
        if let Some(v) = body.live_media_apple_enabled {
            cfg.live_media_apple_enabled = v;
        }
        if let Some(v) = body.live_media_ytdlp_enabled {
            cfg.live_media_ytdlp_enabled = v;
        }
        if let Some(v) = body.upload_slots {
            let clamped = v.clamp(1, 20);
            if cfg.upload_slots != clamped {
                cfg.upload_slots = clamped;
                needs_slskd_restart = true;
            }
        }
        if let Some(v) = body.upload_speed_limit_kib {
            let normalized = if v == 0 { 0 } else { v.max(50) };
            if cfg.upload_speed_limit_kib != normalized {
                cfg.upload_speed_limit_kib = normalized;
                needs_slskd_restart = true;
            }
        }
        if let Some(trd) = body.trash_retention_days {
            cfg.trash_retention_days = trd.min(3650);
        }
        cfg.clone()
    };

    let cfg_to_save = updated.clone();
    tokio::task::spawn_blocking(move || save_config(&cfg_to_save))
        .await
        .map_err(|e| ApiError(e.into()))??;

    if lib_path_changed {
        let _ = st
            .library_watcher_tx
            .send(PathBuf::from(&updated.library_path));
        let db = st.db.clone();
        let cfg_scan = updated.clone();
        let ev = st.events.clone();
        tokio::spawn(async move {
            let _ = scan_library(db, cfg_scan, ev).await;
        });
    }

    if let Some(enable) = launch_changed {
        use tauri_plugin_autostart::ManagerExt;
        if let Some(handle) = st.app_handle.read().unwrap().as_ref() {
            let al = handle.autolaunch();
            let res = if enable { al.enable() } else { al.disable() };
            if let Err(err) = res {
                tracing::warn!("Failed to update Windows startup registration: {}", err);
            }
        }
    }

    if let Some(use_custom) = custom_titlebar_changed {
        use tauri::Manager;
        if let Some(handle) = st.app_handle.read().unwrap().as_ref() {
            if let Some(win) = handle.get_webview_window("main") {
                if let Err(err) = win.set_decorations(!use_custom) {
                    tracing::warn!("Failed to update window decorations: {}", err);
                }
            }
        }
    }

    if let Some(variant) = app_icon_changed {
        if let Some(handle) = st.app_handle.read().unwrap().as_ref() {
            crate::apply_app_icon(handle, &variant);
        }
    }

    if needs_slskd_restart && !st.slskd.is_paused() {
        let slskd = st.slskd.clone();
        let cfg_restart = updated.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _ = slskd.restart(&cfg_restart);
        })
        .await;
    }

    Ok(Json(PublicSettings::from(&updated)).into_response())
}

#[derive(Deserialize)]
pub struct UiZoomBody {
    pub zoom: f64,
}

pub async fn set_ui_zoom(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<UiZoomBody>,
) -> axum::response::Response {
    use tauri::Manager;
    let server_port = st.cfg.read().unwrap().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "UI zoom is only available from local desktop" })),
        )
            .into_response();
    }
    let clamped = body.zoom.clamp(0.8, 1.5);
    let mut applied_native = false;
    if let Some(handle) = st.app_handle.read().unwrap().as_ref() {
        if let Some(win) = handle.get_webview_window("main") {
            if win.set_zoom(clamped).is_ok() {
                applied_native = true;
            }
        }
    }
    Json(serde_json::json!({ "applied_native": applied_native, "zoom": clamped })).into_response()
}

pub async fn get_window_state(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> axum::response::Response {
    use tauri::Manager;
    let server_port = st.cfg.read().unwrap().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Window state is only available from local desktop" })),
        )
            .into_response();
    }
    let mut maximized = false;
    if let Some(handle) = st.app_handle.read().unwrap().as_ref() {
        if let Some(win) = handle.get_webview_window("main") {
            maximized = win.is_maximized().unwrap_or(false);
        }
    }
    Json(serde_json::json!({ "maximized": maximized })).into_response()
}

#[derive(Deserialize)]
pub struct WindowActionBody {
    pub action: String,
}

pub async fn window_action(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
    Json(body): Json<WindowActionBody>,
) -> axum::response::Response {
    use tauri::Manager;
    let server_port = st.cfg.read().unwrap().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Window controls are only available from local desktop" })),
        )
            .into_response();
    }
    let Some(handle) = st.app_handle.read().unwrap().clone() else {
        return Json(serde_json::json!({ "ok": false, "maximized": false })).into_response();
    };
    let Some(win) = handle.get_webview_window("main") else {
        return Json(serde_json::json!({ "ok": false, "maximized": false })).into_response();
    };

    let ok = match body.action.as_str() {
        "minimize" => win.minimize().is_ok(),
        "toggle_maximize" => {
            if win.is_maximized().unwrap_or(false) {
                win.unmaximize().is_ok()
            } else {
                win.maximize().is_ok()
            }
        }
        "close" => win.close().is_ok(),
        "start_dragging" => win.start_dragging().is_ok(),
        _ => false,
    };
    let maximized = win.is_maximized().unwrap_or(false);
    Json(serde_json::json!({ "ok": ok, "maximized": maximized })).into_response()
}

pub async fn get_health() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "ok": true,
        "app": "Crate",
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

pub struct OptionalPeerAddr(pub Option<SocketAddr>);

impl<S: Send + Sync> FromRequestParts<S> for OptionalPeerAddr {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let addr = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
        Ok(Self(addr))
    }
}

#[derive(Serialize)]
pub struct RemotePairingResponse {
    pub url: String,
    pub token: String,
    pub remote_access_enabled: bool,
    pub server_port: u16,
}

pub async fn get_remote_pairing(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> axum::response::Response {
    let server_port = st.cfg.read().unwrap().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Pairing is only available from local desktop" })),
        )
            .into_response();
    }
    let cfg = st.cfg.read().unwrap();
    Json(RemotePairingResponse {
        url: cfg.remote_public_url.clone(),
        token: cfg.remote_api_token.clone(),
        remote_access_enabled: cfg.remote_access_enabled,
        server_port: cfg.server_port,
    })
    .into_response()
}

pub async fn regenerate_remote_token(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> Result<axum::response::Response, ApiError> {
    let server_port = st.cfg.read().unwrap().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Token regeneration is only available from local desktop" })),
        )
            .into_response());
    }
    let updated = {
        let mut cfg = st.cfg.write().unwrap();
        cfg.remote_api_token = generate_hex_key(32);
        cfg.clone()
    };
    st.media_tickets.invalidate_all();
    let cfg_to_save = updated.clone();
    tokio::task::spawn_blocking(move || save_config(&cfg_to_save))
        .await
        .map_err(|e| ApiError(e.into()))??;
    Ok(Json(RemotePairingResponse {
        url: updated.remote_public_url,
        token: updated.remote_api_token,
        remote_access_enabled: updated.remote_access_enabled,
        server_port: updated.server_port,
    })
    .into_response())
}

#[derive(Serialize)]
pub struct UpdaterCheckResponse {
    pub current_version: String,
    pub available: bool,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub error: Option<String>,
}

pub async fn check_desktop_update(State(st): State<AppState>) -> Json<UpdaterCheckResponse> {
    use tauri_plugin_updater::UpdaterExt;
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let handle = st.app_handle.read().unwrap().clone();
    let Some(handle) = handle else {
        return Json(UpdaterCheckResponse {
            current_version,
            available: false,
            version: None,
            notes: None,
            pub_date: None,
            error: Some("Desktop updater is unavailable in headless mode".to_string()),
        });
    };

    let updater = match handle.updater() {
        Ok(u) => u,
        Err(e) => {
            return Json(UpdaterCheckResponse {
                current_version,
                available: false,
                version: None,
                notes: None,
                pub_date: None,
                error: Some(e.to_string()),
            });
        }
    };

    match updater.check().await {
        Ok(Some(upd)) => Json(UpdaterCheckResponse {
            current_version,
            available: true,
            version: Some(upd.version.clone()),
            notes: upd.body.clone(),
            pub_date: upd.date.map(|d| d.to_string()),
            error: None,
        }),
        Ok(None) => Json(UpdaterCheckResponse {
            current_version,
            available: false,
            version: None,
            notes: None,
            pub_date: None,
            error: None,
        }),
        Err(e) => Json(UpdaterCheckResponse {
            current_version,
            available: false,
            version: None,
            notes: None,
            pub_date: None,
            error: Some(e.to_string()),
        }),
    }
}

pub async fn install_desktop_update(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> axum::response::Response {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;
    use tauri_plugin_updater::UpdaterExt;

    let server_port = st.cfg.read().unwrap().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Desktop updates can only be installed locally" })),
        )
            .into_response();
    }

    let handle = st.app_handle.read().unwrap().clone();
    let Some(handle) = handle else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Desktop updater is unavailable in headless mode" })),
        )
            .into_response();
    };

    let events = st.events.clone();
    let slskd = st.slskd.clone();

    tokio::spawn(async move {
        let _ = events.send(serde_json::json!({
            "type": "updater_progress",
            "data": { "stage": "checking", "percent": 0.0, "downloaded": 0, "total": null }
        }));

        let updater = match handle.updater() {
            Ok(u) => u,
            Err(e) => {
                let _ = events.send(serde_json::json!({
                    "type": "updater_progress",
                    "data": { "stage": "error", "error": e.to_string() }
                }));
                return;
            }
        };

        let update = match updater.check().await {
            Ok(Some(u)) => u,
            Ok(None) => {
                let _ = events.send(serde_json::json!({
                    "type": "updater_progress",
                    "data": { "stage": "up_to_date" }
                }));
                return;
            }
            Err(e) => {
                let _ = events.send(serde_json::json!({
                    "type": "updater_progress",
                    "data": { "stage": "error", "error": e.to_string() }
                }));
                return;
            }
        };

        let downloaded_acc = Arc::new(AtomicU64::new(0));
        let dl_counter = downloaded_acc.clone();
        let ev_chunk = events.clone();
        let ev_done = events.clone();

        let res = update
            .download_and_install(
                move |chunk_len, content_len| {
                    let prev = dl_counter.fetch_add(chunk_len as u64, Ordering::Relaxed);
                    let cur = prev + chunk_len as u64;
                    let pct = content_len
                        .filter(|&t| t > 0)
                        .map(|t| ((cur as f64 / t as f64) * 100.0).min(100.0))
                        .unwrap_or(0.0);
                    let _ = ev_chunk.send(serde_json::json!({
                        "type": "updater_progress",
                        "data": {
                            "stage": "downloading",
                            "downloaded": cur,
                            "total": content_len,
                            "percent": pct
                        }
                    }));
                },
                move || {
                    let _ = ev_done.send(serde_json::json!({
                        "type": "updater_progress",
                        "data": { "stage": "installing", "percent": 100.0 }
                    }));
                },
            )
            .await;

        match res {
            Ok(()) => {
                // Cleanly stop slskd before relaunching Crate
                slskd.stop();
                handle.restart();
            }
            Err(e) => {
                let _ = events.send(serde_json::json!({
                    "type": "updater_progress",
                    "data": { "stage": "error", "error": e.to_string() }
                }));
            }
        }
    });

    Json(serde_json::json!({ "started": true })).into_response()
}

pub async fn pick_library_folder(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> axum::response::Response {
    let server_port = st.cfg.read().unwrap().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Folder picker is only available on local desktop" })),
        )
            .into_response();
    }
    let current = st.cfg.read().unwrap().library_path.clone();
    let chosen = tokio::task::spawn_blocking(move || {
        let mut dlg = rfd::FileDialog::new().set_title("Select Music Library Folder");
        let cur_path = PathBuf::from(&current);
        if cur_path.exists() {
            dlg = dlg.set_directory(&cur_path);
        }
        dlg.pick_folder()
    })
    .await
    .ok()
    .flatten();

    Json(serde_json::json!({
        "path": chosen.map(|p| p.to_string_lossy().to_string())
    }))
    .into_response()
}

pub async fn cleanup_staging(
    State(st): State<AppState>,
    headers: HeaderMap,
    OptionalPeerAddr(peer): OptionalPeerAddr,
) -> Result<axum::response::Response, ApiError> {
    let server_port = st.cfg.read().unwrap().server_port;
    if !is_direct_local_request(peer, &headers, server_port) {
        return Ok((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Staging cleanup is only available on local desktop" })),
        )
            .into_response());
    }

    let (active_jobs, review_paths): (i64, Vec<String>) = st
        .db
        .run(|conn| {
            let active: i64 = conn.query_row(
                "SELECT COUNT(*) FROM download_jobs
                 WHERE status IN ('searching', 'downloading', 'verifying', 'importing')",
                [],
                |r| r.get(0),
            )?;
            let mut stmt = conn.prepare(
                "SELECT staging_path FROM download_jobs
                 WHERE status = 'needs_review'
                   AND staging_path IS NOT NULL",
            )?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            let paths: Vec<String> = rows.flatten().collect();
            Ok((active, paths))
        })
        .await?;

    if active_jobs > 0 {
        return Ok(Json(serde_json::json!({
            "removed_files": 0,
            "freed_bytes": 0,
            "skipped": true,
            "active_jobs": active_jobs
        }))
        .into_response());
    }

    let lib_path = st.cfg.read().unwrap().library_path.clone();
    let dirs_to_clean = vec![
        crate_staging_dir(),
        slskd_staging_incomplete_dir(),
        slskd_staging_complete_dir(),
        legacy_incoming_dir(&PathBuf::from(&lib_path)),
    ];

    let (removed_files, freed_bytes) = tokio::task::spawn_blocking(move || {
        let protected_canon: std::collections::HashSet<PathBuf> = review_paths
            .iter()
            .filter_map(|p| std::fs::canonicalize(p).ok())
            .collect();
        let protected_raw: std::collections::HashSet<String> = review_paths
            .iter()
            .map(|p| p.to_ascii_lowercase())
            .collect();

        let mut removed = 0usize;
        let mut freed = 0u64;
        for dir in dirs_to_clean {
            if !dir.exists() {
                continue;
            }
            for entry in walkdir::WalkDir::new(&dir).into_iter().flatten() {
                if entry.file_type().is_file() {
                    if let Ok(canon) = std::fs::canonicalize(entry.path()) {
                        if protected_canon.contains(&canon) {
                            continue;
                        }
                    }
                    let p_str = entry.path().to_string_lossy().to_ascii_lowercase();
                    if protected_raw.contains(&p_str) {
                        continue;
                    }
                    let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    if std::fs::remove_file(entry.path()).is_ok() {
                        removed += 1;
                        freed += sz;
                    }
                }
            }
        }
        (removed, freed)
    })
    .await
    .map_err(|e| ApiError(e.into()))?;

    Ok(Json(serde_json::json!({
        "removed_files": removed_files,
        "freed_bytes": freed_bytes
    }))
    .into_response())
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
