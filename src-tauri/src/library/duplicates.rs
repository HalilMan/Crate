use crate::db::local_search::{delete_local_entity_fts, fold_search_text};
use crate::db::Database;
use crate::importer::tagger::{move_file_atomic, move_file_to_trash_in};
use anyhow::{Context, Result};
use chromaprint::{Algorithm, Fingerprinter};
use chrono::Utc;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

/// Max audio seconds decoded for acoustic fingerprinting (Chromaprint standard window).
const MAX_FINGERPRINT_SECS: f64 = 90.0;
/// Duration tolerance (±1.5s) required for duplicate candidacy.
pub const DUPLICATE_DURATION_TOLERANCE_MS: i64 = 1500;
/// Minimum Chromaprint sub-fingerprint bitwise similarity to flag as acoustic duplicate.
pub const ACOUSTIC_SIMILARITY_THRESHOLD: f64 = 0.80;
/// Maximum sub-fingerprint alignment offset (±16 frames ≈ ±2.0s) to absorb MP3 encoder delay.
const MAX_ALIGNMENT_SHIFT: isize = 16;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateTrackItem {
    pub track_id: i64,
    pub album_id: i64,
    pub artist_id: i64,
    pub artist_name: String,
    pub album_title: String,
    pub title: String,
    pub file_path: String,
    pub filename: String,
    pub file_size: i64,
    pub codec: String,
    pub bit_depth: Option<i64>,
    pub sample_rate: Option<i64>,
    pub bitrate_kbps: Option<i64>,
    pub duration_ms: Option<i64>,
    pub quality_tier: String,
    pub integrity_status: Option<String>,
    pub dr_score: Option<f64>,
    pub fake_24bit: bool,
    pub upsampled: bool,
    pub is_recommended_keeper: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateGroup {
    pub group_id: String,
    pub match_kind: String, // "acoustic" | "metadata"
    pub similarity: f64,
    pub recommended_keeper_id: i64,
    pub keeper_reason: String,
    pub reclaimable_bytes: i64,
    pub tracks: Vec<DuplicateTrackItem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DuplicateScanStatus {
    pub running: bool,
    pub total: usize,
    pub processed: usize,
    pub cached_hits: usize,
    pub fingerprinted: usize,
    pub group_count: usize,
    pub reclaimable_bytes: i64,
    pub current_file: Option<String>,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicatesResponse {
    pub status: DuplicateScanStatus,
    pub groups: Vec<DuplicateGroup>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateResolutionItem {
    pub keeper_track_id: i64,
    pub remove_track_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoMovedFileEntry {
    pub track_id: i64,
    pub title: String,
    pub artist_name: String,
    pub album_title: String,
    pub original_path: String,
    pub trash_path: String,
    pub file_size: i64,
    #[serde(default)]
    pub copied_sidecars: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateResolveResult {
    pub dry_run: bool,
    pub undo_id: Option<String>,
    pub moved_count: usize,
    pub preserved_lyrics_count: usize,
    pub freed_bytes: i64,
    pub preview_files: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoResult {
    pub ok: bool,
    pub undo_id: String,
    pub action_type: String,
    pub summary: String,
    pub restored_count: usize,
    pub errors: Vec<String>,
}

/// Computes a pure-Rust Chromaprint fingerprint from interleaved i16 PCM samples.
#[allow(dead_code)]
pub fn compute_pcm_fingerprint(
    samples: &[i16],
    sample_rate: u32,
    channels: u16,
) -> Result<(Vec<u32>, u32)> {
    if samples.is_empty() || sample_rate == 0 || channels == 0 {
        anyhow::bail!("empty PCM buffer or invalid audio parameters");
    }
    let mut fp = Fingerprinter::new(Algorithm::default());
    fp.start(sample_rate, channels)
        .map_err(|e| anyhow::anyhow!("chromaprint start failed: {}", e))?;
    fp.feed(samples)
        .map_err(|e| anyhow::anyhow!("chromaprint feed failed: {}", e))?;
    fp.finish()
        .map_err(|e| anyhow::anyhow!("chromaprint finish failed: {}", e))?;

    let raw = fp.fingerprint().to_vec();
    let hash = fp.hash();
    Ok((raw, hash))
}

/// Decodes up to `MAX_FINGERPRINT_SECS` of an audio file via `symphonia` and computes
/// its pure-Rust Chromaprint fingerprint + SimHash + decoded duration estimate.
pub fn compute_audio_file_fingerprint(path: &Path) -> Result<(Vec<u32>, u32, Option<i64>)> {
    crate::forensics::integrity::run_parser_guarded("symphonia-fingerprint", path, || {
        compute_audio_file_fingerprint_inner(path)
    })
}

fn compute_audio_file_fingerprint_inner(path: &Path) -> Result<(Vec<u32>, u32, Option<i64>)> {
    let file = File::open(path).with_context(|| format!("open audio file {:?}", path))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .with_context(|| format!("probe audio container {:?}", path))?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != symphonia::core::codecs::CODEC_TYPE_NULL)
        .context("no decodable audio stream found")?;

    let track_id = track.id;
    let sample_rate = track.codec_params.sample_rate.unwrap_or(44100);
    let channels = track
        .codec_params
        .channels
        .map(|c| c.count() as u16)
        .unwrap_or(2)
        .max(1);
    let duration_ms = track
        .codec_params
        .n_frames
        .and_then(|n| {
            if sample_rate > 0 {
                Some(((n as f64 / sample_rate as f64) * 1000.0).round() as i64)
            } else {
                None
            }
        });

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .with_context(|| format!("create symphonia decoder for {:?}", path))?;

    let max_samples_interleaved =
        ((sample_rate as f64 * MAX_FINGERPRINT_SECS) as usize).saturating_mul(channels as usize);

    let mut fp = Fingerprinter::new(Algorithm::default());
    let mut fp_started = false;
    let mut actual_sr = sample_rate;
    let mut actual_ch = channels;
    let mut total_fed: usize = 0;
    let mut sample_buf: Option<SampleBuffer<i16>> = None;
    let decode_started = std::time::Instant::now();
    const DECODE_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15);
    const MAX_RESETS: u32 = 16;
    let mut reset_count: u32 = 0;

    loop {
        if total_fed >= max_samples_interleaved {
            break;
        }
        if decode_started.elapsed() > DECODE_DEADLINE {
            anyhow::bail!("fingerprint decode exceeded 15s deadline for {:?}", path);
        }
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(e))
                if e.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                reset_count += 1;
                if reset_count > MAX_RESETS {
                    break;
                }
                decoder.reset();
                continue;
            }
            Err(_) => break,
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(_) => break,
        };

        let spec = *decoded.spec();
        if !fp_started {
            actual_sr = spec.rate.max(1);
            actual_ch = (spec.channels.count() as u16).max(1);
            fp.start(actual_sr, actual_ch)
                .map_err(|e| anyhow::anyhow!("chromaprint start failed: {}", e))?;
            fp_started = true;
        }

        let needed_samples = decoded.frames() * spec.channels.count().max(1);
        if sample_buf
            .as_ref()
            .map(|b| b.capacity() < needed_samples)
            .unwrap_or(true)
        {
            sample_buf = Some(SampleBuffer::<i16>::new(decoded.capacity() as u64, spec));
        }
        let buf = sample_buf.as_mut().unwrap();
        buf.copy_interleaved_ref(decoded);
        let samples = buf.samples();
        let remaining = max_samples_interleaved.saturating_sub(total_fed);
        let slice = if samples.len() > remaining {
            &samples[..remaining]
        } else {
            samples
        };
        if !slice.is_empty() {
            fp.feed(slice)
                .map_err(|e| anyhow::anyhow!("chromaprint feed failed: {}", e))?;
            total_fed += slice.len();
        }
    }

    if !fp_started || total_fed == 0 {
        anyhow::bail!("no audio samples decoded from {:?}", path);
    }

    fp.finish()
        .map_err(|e| anyhow::anyhow!("chromaprint finish failed: {}", e))?;

    let mut raw = fp.fingerprint().to_vec();
    if raw.len() > 720 {
        raw.truncate(720);
    }
    let hash = fp.hash();
    let est_dur = duration_ms.or_else(|| {
        if actual_sr > 0 && actual_ch > 0 {
            let frames = total_fed / (actual_ch as usize);
            Some(((frames as f64 / actual_sr as f64) * 1000.0).round() as i64)
        } else {
            None
        }
    });
    Ok((raw, hash, est_dur))
}

pub fn encode_fp_blob(fp: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(fp.len() * 4);
    for &v in fp {
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

pub fn decode_fp_blob(blob: &[u8]) -> Vec<u32> {
    blob.chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect()
}

/// Computes normalized bitwise Chromaprint similarity in `[0.0, 1.0]` with small
/// frame-offset alignment (`±16` sub-fingerprints) so MP3 encoder padding or minor
/// intro trims still match the corresponding lossless FLAC accurately.
pub fn compute_fingerprint_similarity(a: &[u32], b: &[u32]) -> f64 {
    if a.len() < 4 || b.len() < 4 {
        return 0.0;
    }
    let min_len = a.len().min(b.len());
    let min_overlap = min_len.min(12).max(4);
    let max_shift = MAX_ALIGNMENT_SHIFT.min((min_len as isize) / 2);

    let mut best = 0.0f64;
    for shift in -max_shift..=max_shift {
        let (a_start, b_start) = if shift >= 0 {
            (shift as usize, 0usize)
        } else {
            (0usize, (-shift) as usize)
        };
        let overlap = (a.len().saturating_sub(a_start)).min(b.len().saturating_sub(b_start));
        if overlap < min_overlap {
            continue;
        }
        let mut differing_bits: u64 = 0;
        for i in 0..overlap {
            differing_bits += (a[a_start + i] ^ b[b_start + i]).count_ones() as u64;
        }
        let total_bits = (overlap as u64) * 32;
        let sim = 1.0 - (differing_bits as f64 / total_bits as f64);
        if sim > best {
            best = sim;
        }
    }
    best
}

pub fn durations_within_tolerance(a_ms: Option<i64>, b_ms: Option<i64>) -> bool {
    match (a_ms, b_ms) {
        (Some(a), Some(b)) if a > 0 && b > 0 => (a - b).abs() <= DUPLICATE_DURATION_TOLERANCE_MS,
        _ => true,
    }
}

fn is_corrupted_integrity(status: Option<&str>) -> bool {
    matches!(status, Some("corrupt") | Some("md5_mismatch") | Some("truncated"))
}

fn is_lossless_codec(codec: &str) -> bool {
    matches!(
        codec.trim().to_ascii_lowercase().as_str(),
        "flac" | "wav" | "alac" | "aiff" | "aif"
    )
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct KeeperRank {
    /// 2 = ok / no_md5_crc_ok / unverified, 1 = suspect without corrupt integrity, 0 = corrupt/md5_mismatch/truncated
    integrity_rank: u8,
    /// 3 = genuine lossless, 2 = lossless flagged fake_24bit/upsampled, 1 = suspect lossless, 0 = lossy
    true_lossless_rank: u8,
    /// Effective bit depth (true 24-bit > 16-bit > lossy 0)
    effective_bit_depth: u32,
    /// Effective sample rate (for lossless only)
    effective_sample_rate: u32,
    /// Bitrate kbps (or estimated from file size/duration)
    effective_bitrate: u32,
    /// Dynamic range score * 10
    dr_tenths: i32,
    /// Prefer FLAC (metadata + smaller) over raw WAV when tied
    prefer_flac: u8,
    /// Larger file size as gentle tie-breaker
    file_size: i64,
    /// Lower track_id wins deterministic ties (negated so higher Ord wins)
    neg_id: i64,
}

fn rank_track_for_keeper(t: &DuplicateTrackItem) -> KeeperRank {
    let integrity_rank = if is_corrupted_integrity(t.integrity_status.as_deref()) {
        0
    } else if t.quality_tier == "suspect" {
        1
    } else {
        2
    };

    let lossless = is_lossless_codec(&t.codec);
    let true_lossless_rank = if !lossless {
        0
    } else if t.quality_tier == "suspect" {
        1
    } else if t.fake_24bit || t.upsampled {
        2
    } else {
        3
    };

    let effective_bit_depth = if !lossless {
        0
    } else if t.fake_24bit {
        16
    } else {
        t.bit_depth.unwrap_or(16).max(0) as u32
    };

    let effective_sample_rate = if !lossless {
        0
    } else if t.upsampled {
        44100
    } else {
        t.sample_rate.unwrap_or(44100).max(0) as u32
    };

    let effective_bitrate = if let Some(br) = t.bitrate_kbps {
        br.max(0) as u32
    } else if let Some(dur) = t.duration_ms {
        if dur > 0 {
            ((t.file_size.max(0) as u64 * 8) / (dur as u64)).min(u32::MAX as u64) as u32
        } else {
            0
        }
    } else {
        0
    };

    let dr_tenths = t
        .dr_score
        .map(|d| (d * 10.0).round() as i32)
        .unwrap_or(-100);

    let prefer_flac = if t.codec.eq_ignore_ascii_case("flac") {
        1
    } else {
        0
    };

    KeeperRank {
        integrity_rank,
        true_lossless_rank,
        effective_bit_depth,
        effective_sample_rate,
        effective_bitrate,
        dr_tenths,
        prefer_flac,
        file_size: t.file_size,
        neg_id: -t.track_id,
    }
}

fn describe_keeper_reason(keeper: &DuplicateTrackItem, runner_up: &DuplicateTrackItem) -> String {
    let kr = rank_track_for_keeper(keeper);
    let rr = rank_track_for_keeper(runner_up);
    if kr.integrity_rank > rr.integrity_rank {
        return "Clean integrity over damaged or suspect copy".to_string();
    }
    if kr.true_lossless_rank > rr.true_lossless_rank {
        if !is_lossless_codec(&runner_up.codec) {
            return format!(
                "True lossless {} over {}",
                keeper.codec.to_uppercase(),
                runner_up.codec.to_uppercase()
            );
        }
        return "Genuine lossless master over upsampled/fake copy".to_string();
    }
    if kr.effective_bit_depth > rr.effective_bit_depth
        || kr.effective_sample_rate > rr.effective_sample_rate
    {
        let khz = keeper
            .sample_rate
            .map(|s| format!("{:.1}kHz", s as f64 / 1000.0))
            .unwrap_or_default();
        return format!(
            "Higher resolution ({}-bit {})",
            kr.effective_bit_depth, khz
        )
        .trim()
        .to_string();
    }
    if kr.effective_bitrate > rr.effective_bitrate && !is_lossless_codec(&keeper.codec) {
        return format!(
            "Higher bitrate ({} kbps vs {} kbps)",
            kr.effective_bitrate, rr.effective_bitrate
        );
    }
    if kr.dr_tenths > rr.dr_tenths && keeper.dr_score.is_some() {
        return format!(
            "Higher dynamic range (DR{:.0})",
            keeper.dr_score.unwrap_or(0.0)
        );
    }
    if kr.prefer_flac > rr.prefer_flac {
        return "FLAC preferred over uncompressed WAV".to_string();
    }
    format!(
        "Best available {} copy",
        keeper.codec.to_uppercase()
    )
}

#[derive(Debug, Clone)]
pub struct TrackScanCandidate {
    pub item: DuplicateTrackItem,
    pub mtime: i64,
    pub cached_fp: Option<Vec<u32>>,
    pub cached_simhash: Option<u32>,
    pub cached_valid: bool,
}

pub fn load_tracks_with_cached_fingerprints(conn: &Connection) -> Result<Vec<TrackScanCandidate>> {
    let mut stmt = conn.prepare(
        "SELECT t.id, t.album_id, t.artist_id, ar.display_name, al.title,
                t.title, t.file_path, t.filename, t.file_size, t.mtime, t.codec,
                t.bit_depth, t.sample_rate, t.bitrate_kbps, t.duration_ms,
                t.quality_tier, t.integrity_status, t.dr_score,
                t.fake_24bit, t.upsampled,
                fp.file_size, fp.mtime, fp.simhash, fp.fingerprint_blob
         FROM local_tracks t
         JOIN local_artists ar ON ar.id = t.artist_id
         JOIN local_albums al ON al.id = t.album_id
         LEFT JOIN track_fingerprints fp ON fp.track_id = t.id
         ORDER BY t.id ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let file_size: i64 = r.get(8)?;
        let mtime: i64 = r.get(9)?;
        let fp_size: Option<i64> = r.get(20)?;
        let fp_mtime: Option<i64> = r.get(21)?;
        let fp_simhash: Option<i64> = r.get(22)?;
        let fp_blob: Option<Vec<u8>> = r.get(23)?;
        let cached_valid = fp_size == Some(file_size)
            && fp_mtime == Some(mtime)
            && fp_blob.as_ref().map(|b| !b.is_empty()).unwrap_or(false);

        Ok(TrackScanCandidate {
            item: DuplicateTrackItem {
                track_id: r.get(0)?,
                album_id: r.get(1)?,
                artist_id: r.get(2)?,
                artist_name: r.get(3)?,
                album_title: r.get(4)?,
                title: r.get(5)?,
                file_path: r.get(6)?,
                filename: r.get(7)?,
                file_size,
                codec: r.get(10)?,
                bit_depth: r.get(11)?,
                sample_rate: r.get(12)?,
                bitrate_kbps: r.get(13)?,
                duration_ms: r.get(14)?,
                quality_tier: r.get(15)?,
                integrity_status: r.get(16)?,
                dr_score: r.get(17)?,
                fake_24bit: r.get::<_, i64>(18).unwrap_or(0) != 0,
                upsampled: r.get::<_, i64>(19).unwrap_or(0) != 0,
                is_recommended_keeper: false,
            },
            mtime,
            cached_fp: if cached_valid {
                fp_blob.as_deref().map(decode_fp_blob)
            } else {
                None
            },
            cached_simhash: if cached_valid {
                fp_simhash.map(|v| v as u32)
            } else {
                None
            },
            cached_valid,
        })
    })?;
    Ok(rows.flatten().collect())
}

pub fn save_track_fingerprint(
    conn: &Connection,
    track_id: i64,
    file_size: i64,
    mtime: i64,
    duration_ms: Option<i64>,
    simhash: u32,
    fp: &[u32],
) -> Result<()> {
    let now = Utc::now().timestamp();
    let blob = encode_fp_blob(fp);
    conn.execute(
        "INSERT INTO track_fingerprints (track_id, file_size, mtime, duration_ms, simhash, fingerprint_blob, algorithm, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'chromaprint_v2', ?7)
         ON CONFLICT(track_id) DO UPDATE SET
            file_size = excluded.file_size,
            mtime = excluded.mtime,
            duration_ms = excluded.duration_ms,
            simhash = excluded.simhash,
            fingerprint_blob = excluded.fingerprint_blob,
            algorithm = excluded.algorithm,
            updated_at = excluded.updated_at",
        params![track_id, file_size, mtime, duration_ms, simhash as i64, blob, now],
    )?;
    Ok(())
}

struct DisjointSet {
    parent: Vec<usize>,
}

impl DisjointSet {
    fn new(n: usize) -> Self {
        Self {
            parent: (0..n).collect(),
        }
    }
    fn find(&mut self, x: usize) -> usize {
        if self.parent[x] != x {
            let root = self.find(self.parent[x]);
            self.parent[x] = root;
        }
        self.parent[x]
    }
    fn union(&mut self, a: usize, b: usize) {
        let ra = self.find(a);
        let rb = self.find(b);
        if ra != rb {
            self.parent[rb] = ra;
        }
    }
}

/// Groups candidate duplicates using:
/// 1. Pure-Rust Chromaprint acoustic similarity (`>= 0.80`) + duration within `±1.5s`.
/// 2. Fast normalized `(artist, title)` + duration `±1.5s` fallback for tracks without fingerprints.
/// Recommends the best keeper per group using the Batch M2 hierarchy.
pub fn build_duplicate_groups(
    tracks: &[DuplicateTrackItem],
    fingerprints: &HashMap<i64, (Vec<u32>, u32)>,
) -> Vec<DuplicateGroup> {
    let n = tracks.len();
    if n < 2 {
        return Vec::new();
    }

    let mut dsu = DisjointSet::new(n);
    let mut pair_sim: HashMap<(usize, usize), (f64, bool)> = HashMap::new(); // (sim, is_acoustic)

    // Pass 1: Acoustic fingerprint matching (partition timed vs unknown-duration tracks to avoid O(N^2))
    let (mut timed_indices, untimed_indices): (Vec<usize>, Vec<usize>) = (0..n)
        .filter(|&i| {
            fingerprints
                .get(&tracks[i].track_id)
                .map(|(v, _)| v.len() >= 4)
                .unwrap_or(false)
        })
        .partition(|&i| tracks[i].duration_ms.unwrap_or(0) > 0);

    timed_indices.sort_by_key(|&i| tracks[i].duration_ms.unwrap_or(0));

    let mut compare_bucket = |bucket: &[usize], use_duration_break: bool| {
        for pos_a in 0..bucket.len() {
            let i = bucket[pos_a];
            let ti = &tracks[i];
            let Some((fp_a, hash_a)) = fingerprints.get(&ti.track_id) else {
                continue;
            };
            let dur_a = ti.duration_ms;

            for &j in &bucket[(pos_a + 1)..] {
                let tj = &tracks[j];
                if use_duration_break {
                    if let (Some(da), Some(db)) = (dur_a, tj.duration_ms) {
                        if da > 0 && db > 0 && db - da > DUPLICATE_DURATION_TOLERANCE_MS {
                            break;
                        }
                    }
                }
                if !durations_within_tolerance(dur_a, tj.duration_ms) {
                    continue;
                }
                let Some((fp_b, hash_b)) = fingerprints.get(&tj.track_id) else {
                    continue;
                };

                // Fast SimHash pre-filter for full-length tracks (>= 32 frames)
                if fp_a.len() >= 32 && fp_b.len() >= 32 {
                    let hdist = (*hash_a ^ *hash_b).count_ones();
                    if hdist > 14 {
                        continue;
                    }
                }

                let sim = compute_fingerprint_similarity(fp_a, fp_b);
                if sim >= ACOUSTIC_SIMILARITY_THRESHOLD {
                    dsu.union(i, j);
                    let key = if i < j { (i, j) } else { (j, i) };
                    pair_sim.insert(key, (sim, true));
                }
            }
        }
    };

    compare_bucket(&timed_indices, true);
    compare_bucket(&untimed_indices, false);

    // Pass 2: Fast normalized tag-fallback for tracks without decoded acoustic fingerprints
    let mut tag_buckets: HashMap<(String, String), Vec<usize>> = HashMap::new();
    for (i, t) in tracks.iter().enumerate() {
        let has_fp = fingerprints
            .get(&t.track_id)
            .map(|(v, _)| v.len() >= 4)
            .unwrap_or(false);
        if has_fp {
            continue;
        }
        let na = fold_search_text(&t.artist_name);
        let nt = fold_search_text(&t.title);
        if na.len() < 2 || nt.len() < 2 {
            continue;
        }
        tag_buckets.entry((na, nt)).or_default().push(i);
    }

    for indices in tag_buckets.values() {
        if indices.len() < 2 {
            continue;
        }
        for a_idx in 0..indices.len() {
            for b_idx in (a_idx + 1)..indices.len() {
                let i = indices[a_idx];
                let j = indices[b_idx];
                if durations_within_tolerance(tracks[i].duration_ms, tracks[j].duration_ms) {
                    dsu.union(i, j);
                    let key = if i < j { (i, j) } else { (j, i) };
                    pair_sim.entry(key).or_insert((0.95, false));
                }
            }
        }
    }

    // Collect connected components with >= 2 tracks
    let mut components: HashMap<usize, Vec<usize>> = HashMap::new();
    for i in 0..n {
        let root = dsu.find(i);
        components.entry(root).or_default().push(i);
    }

    let mut groups: Vec<DuplicateGroup> = Vec::new();
    for member_indices in components.into_values() {
        if member_indices.len() < 2 {
            continue;
        }

        let mut max_sim = 0.0f64;
        let mut any_acoustic = false;
        for a_idx in 0..member_indices.len() {
            for b_idx in (a_idx + 1)..member_indices.len() {
                let i = member_indices[a_idx];
                let j = member_indices[b_idx];
                let key = if i < j { (i, j) } else { (j, i) };
                if let Some(&(sim, is_ac)) = pair_sim.get(&key) {
                    if sim > max_sim {
                        max_sim = sim;
                    }
                    if is_ac {
                        any_acoustic = true;
                    }
                }
            }
        }

        let mut items: Vec<DuplicateTrackItem> = member_indices
            .iter()
            .map(|&idx| tracks[idx].clone())
            .collect();

        // Sort descending by Batch M2 keeper hierarchy (best keeper at index 0)
        items.sort_by(|a, b| rank_track_for_keeper(b).cmp(&rank_track_for_keeper(a)));

        let recommended_keeper_id = items[0].track_id;
        items[0].is_recommended_keeper = true;
        let keeper_reason = describe_keeper_reason(&items[0], &items[1]);
        let reclaimable_bytes: i64 = items[1..].iter().map(|t| t.file_size.max(0)).sum();

        let mut id_parts: Vec<i64> = items.iter().map(|t| t.track_id).collect();
        id_parts.sort_unstable();
        let group_id = format!(
            "dup_{}",
            id_parts
                .iter()
                .map(|id| id.to_string())
                .collect::<Vec<_>>()
                .join("_")
        );

        groups.push(DuplicateGroup {
            group_id,
            match_kind: if any_acoustic {
                "acoustic".to_string()
            } else {
                "metadata".to_string()
            },
            similarity: (max_sim * 1000.0).round() / 1000.0,
            recommended_keeper_id,
            keeper_reason,
            reclaimable_bytes,
            tracks: items,
        });
    }

    groups.sort_by(|a, b| {
        b.reclaimable_bytes
            .cmp(&a.reclaimable_bytes)
            .then_with(|| a.group_id.cmp(&b.group_id))
    });
    groups
}

/// Copies `.lrc` / `.elrc` sidecars from `removed_audio` to `keeper_audio` ONLY if the
/// keeper lacks that sidecar extension. Uses `OpenOptions::create_new(true)` so existing
/// lyrics files can NEVER be overwritten.
pub fn preserve_lyrics_sidecars_for_keeper(
    removed_audio: &Path,
    keeper_audio: &Path,
) -> Result<Vec<PathBuf>> {
    let mut copied = Vec::new();
    for ext in ["lrc", "elrc"] {
        let src_sidecar = removed_audio.with_extension(ext);
        if !src_sidecar.is_file() {
            continue;
        }
        let dst_sidecar = keeper_audio.with_extension(ext);
        if dst_sidecar.exists() {
            continue;
        }
        let bytes = std::fs::read(&src_sidecar)
            .with_context(|| format!("read sidecar {:?}", src_sidecar))?;
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dst_sidecar)
        {
            Ok(mut f) => {
                f.write_all(&bytes)
                    .with_context(|| format!("write sidecar {:?}", dst_sidecar))?;
                f.sync_all()?;
                copied.push(dst_sidecar);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                // Concurrent safety: never overwrite existing lyrics
            }
            Err(e) => return Err(e.into()),
        }
    }
    Ok(copied)
}

/// Removes deleted track IDs from SQLite (`local_tracks`, `tracks_fts`, `library_search_fts`),
/// recalculates affected album `owned_tracks`, and prunes empty albums/artists cleanly.
pub fn remove_tracks_from_db(conn: &mut Connection, track_ids: &[i64]) -> Result<()> {
    if track_ids.is_empty() {
        return Ok(());
    }
    let tx = conn.transaction()?;
    let mut affected_albums: HashSet<i64> = HashSet::new();
    let mut affected_artists: HashSet<i64> = HashSet::new();

    for &tid in track_ids {
        if let Ok((alb_id, art_id)) = tx.query_row(
            "SELECT album_id, artist_id FROM local_tracks WHERE id = ?1",
            params![tid],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
        ) {
            affected_albums.insert(alb_id);
            affected_artists.insert(art_id);
        }
        tx.execute("DELETE FROM local_tracks WHERE id = ?1", params![tid])?;
        let _ = delete_local_entity_fts(&tx, "track", tid);
    }

    for alb_id in affected_albums {
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM local_tracks WHERE album_id = ?1",
            params![alb_id],
            |r| r.get(0),
        )?;
        if count == 0 {
            tx.execute("DELETE FROM local_albums WHERE id = ?1", params![alb_id])?;
            let _ = delete_local_entity_fts(&tx, "album", alb_id);
        } else {
            tx.execute(
                "UPDATE local_albums SET owned_tracks = ?1, updated_at = ?2 WHERE id = ?3",
                params![count, Utc::now().timestamp(), alb_id],
            )?;
        }
    }

    for art_id in affected_artists {
        let count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM local_tracks WHERE artist_id = ?1",
            params![art_id],
            |r| r.get(0),
        )?;
        let alb_count: i64 = tx.query_row(
            "SELECT COUNT(*) FROM local_albums WHERE artist_id = ?1",
            params![art_id],
            |r| r.get(0),
        )?;
        if count == 0 && alb_count == 0 {
            tx.execute(
                "DELETE FROM local_artists WHERE id = ?1 AND track_discography = 0",
                params![art_id],
            )?;
            let still_exists: bool = tx
                .query_row("SELECT 1 FROM local_artists WHERE id = ?1", params![art_id], |_| Ok(true))
                .unwrap_or(false);
            if !still_exists {
                let _ = delete_local_entity_fts(&tx, "artist", art_id);
            }
        }
    }

    tx.commit()?;
    Ok(())
}

pub fn record_undo_entry(
    conn: &Connection,
    action_type: &str,
    summary: &str,
    entries: &[UndoMovedFileEntry],
) -> Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = Utc::now().timestamp();
    let entries_json = serde_json::to_string(entries)?;
    conn.execute(
        "INSERT INTO library_undo_log (id, action_type, summary, entries_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, action_type, summary, entries_json, now],
    )?;
    Ok(id)
}

/// Safely resolves duplicate groups by preserving keeper `.lrc`/`.elrc` sidecars (never
/// overwriting existing lyrics), moving removed files into Crate's AppData trash,
/// updating SQLite + FTS5, and recording a `library_undo_log` entry for 1-click Undo.
pub async fn resolve_duplicates(
    db: &Database,
    library_root: &Path,
    resolutions: Vec<DuplicateResolutionItem>,
    dry_run: bool,
) -> Result<DuplicateResolveResult> {
    let tdir = crate::config::crate_trash_dir();
    resolve_duplicates_with_trash_dir(db, library_root, &tdir, resolutions, dry_run).await
}

pub async fn resolve_duplicates_with_trash_dir(
    db: &Database,
    library_root: &Path,
    target_trash_dir: &Path,
    resolutions: Vec<DuplicateResolutionItem>,
    dry_run: bool,
) -> Result<DuplicateResolveResult> {
    let mut plan_pairs: Vec<(i64, i64)> = Vec::new();
    let mut seen_remove: HashSet<i64> = HashSet::new();
    for res in resolutions {
        for rid in res.remove_track_ids {
            if rid != res.keeper_track_id && seen_remove.insert(rid) {
                plan_pairs.push((res.keeper_track_id, rid));
            }
        }
    }

    if plan_pairs.is_empty() {
        return Ok(DuplicateResolveResult {
            dry_run,
            undo_id: None,
            moved_count: 0,
            preserved_lyrics_count: 0,
            freed_bytes: 0,
            preview_files: Vec::new(),
            errors: Vec::new(),
        });
    }

    #[derive(Clone)]
    struct PlannedMove {
        keeper_path: PathBuf,
        remove_track_id: i64,
        remove_path: PathBuf,
        title: String,
        artist_name: String,
        album_title: String,
        file_size: i64,
    }

    let resolved_moves: Vec<PlannedMove> = db
        .run_read(move |conn| {
            let mut out = Vec::new();
            for (keeper_id, remove_id) in plan_pairs {
                let keeper_path: Option<String> = conn
                    .query_row(
                        "SELECT file_path FROM local_tracks WHERE id = ?1",
                        params![keeper_id],
                        |r| r.get(0),
                    )
                    .ok();
                let remove_row = conn
                    .query_row(
                        "SELECT t.file_path, t.title, ar.display_name, al.title, t.file_size
                         FROM local_tracks t
                         JOIN local_artists ar ON ar.id = t.artist_id
                         JOIN local_albums al ON al.id = t.album_id
                         WHERE t.id = ?1",
                        params![remove_id],
                        |r| {
                            Ok((
                                r.get::<_, String>(0)?,
                                r.get::<_, String>(1)?,
                                r.get::<_, String>(2)?,
                                r.get::<_, String>(3)?,
                                r.get::<_, i64>(4)?,
                            ))
                        },
                    )
                    .ok();
                if let (Some(kp), Some((rp, title, artist_name, album_title, file_size))) =
                    (keeper_path, remove_row)
                {
                    if kp != rp {
                        out.push(PlannedMove {
                            keeper_path: PathBuf::from(kp),
                            remove_track_id: remove_id,
                            remove_path: PathBuf::from(rp),
                            title,
                            artist_name,
                            album_title,
                            file_size,
                        });
                    }
                }
            }
            Ok(out)
        })
        .await?;

    if dry_run {
        let freed_bytes: i64 = resolved_moves.iter().map(|m| m.file_size.max(0)).sum();
        let preview_files: Vec<String> = resolved_moves
            .iter()
            .map(|m| m.remove_path.to_string_lossy().to_string())
            .collect();
        return Ok(DuplicateResolveResult {
            dry_run: true,
            undo_id: None,
            moved_count: resolved_moves.len(),
            preserved_lyrics_count: 0,
            freed_bytes,
            preview_files,
            errors: Vec::new(),
        });
    }

    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let lib_root_owned = library_root.to_path_buf();
    let trash_dir_owned = target_trash_dir.to_path_buf();

    let (moved_entries, preserved_lyrics_count, errors) =
        tokio::task::spawn_blocking(move || -> (Vec<UndoMovedFileEntry>, usize, Vec<String>) {
            let mut entries = Vec::new();
            let mut lyrics_copied = 0usize;
            let mut errs = Vec::new();

            for m in resolved_moves {
                if !m.remove_path.exists() {
                    errs.push(format!("File already missing: {}", m.remove_path.display()));
                    continue;
                }
                let copied_sidecars =
                    match preserve_lyrics_sidecars_for_keeper(&m.remove_path, &m.keeper_path) {
                        Ok(list) => {
                            lyrics_copied += list.len();
                            list.into_iter()
                                .map(|p| p.to_string_lossy().to_string())
                                .collect()
                        }
                        Err(e) => {
                            errs.push(format!(
                                "Sidecar preserve warning for {}: {}",
                                m.title, e
                            ));
                            Vec::new()
                        }
                    };

                match move_file_to_trash_in(&m.remove_path, &lib_root_owned, &trash_dir_owned) {
                    Ok(trash_path) => {
                        entries.push(UndoMovedFileEntry {
                            track_id: m.remove_track_id,
                            title: m.title,
                            artist_name: m.artist_name,
                            album_title: m.album_title,
                            original_path: m.remove_path.to_string_lossy().to_string(),
                            trash_path: trash_path.to_string_lossy().to_string(),
                            file_size: m.file_size,
                            copied_sidecars,
                        });
                    }
                    Err(e) => {
                        errs.push(format!("Failed to trash {}: {}", m.title, e));
                    }
                }
            }
            (entries, lyrics_copied, errs)
        })
        .await
        .context("duplicate resolve move task panicked")?;

    let moved_count = moved_entries.len();
    let freed_bytes: i64 = moved_entries.iter().map(|e| e.file_size.max(0)).sum();
    let removed_ids: Vec<i64> = moved_entries.iter().map(|e| e.track_id).collect();
    let preview_files: Vec<String> = moved_entries
        .iter()
        .map(|e| e.original_path.clone())
        .collect();

    let undo_id = if !moved_entries.is_empty() {
        let entries_db = moved_entries.clone();
        let ids_db = removed_ids.clone();
        let summary = format!(
            "Moved {} duplicate {} to Trash",
            moved_count,
            if moved_count == 1 { "track" } else { "tracks" }
        );
        let id = db
            .run(move |conn| {
                remove_tracks_from_db(conn, &ids_db)?;
                record_undo_entry(conn, "duplicate_resolve", &summary, &entries_db)
            })
            .await?;
        Some(id)
    } else {
        None
    };

    Ok(DuplicateResolveResult {
        dry_run: false,
        undo_id,
        moved_count,
        preserved_lyrics_count,
        freed_bytes,
        preview_files,
        errors,
    })
}

/// Restores moved files from EITHER Crate's AppData trash OR legacy `<library_root>/.trash/`
/// back to their original paths using the recorded `library_undo_log` entry
/// (latest non-undone entry if `undo_id` is `None`).
pub async fn undo_library_trash(
    db: &Database,
    library_root: &Path,
    requested_undo_id: Option<String>,
) -> Result<UndoResult> {
    let tdir = crate::config::crate_trash_dir();
    undo_library_trash_with_trash_dir(db, library_root, &tdir, requested_undo_id).await
}

pub async fn undo_library_trash_with_trash_dir(
    db: &Database,
    library_root: &Path,
    app_trash_dir: &Path,
    requested_undo_id: Option<String>,
) -> Result<UndoResult> {
    let row: Option<(String, String, String, String)> = db
        .run(move |conn| {
            let res = if let Some(uid) = requested_undo_id {
                conn.query_row(
                    "SELECT id, action_type, summary, entries_json
                     FROM library_undo_log
                     WHERE id = ?1 AND undone_at IS NULL",
                    params![uid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
            } else {
                conn.query_row(
                    "SELECT id, action_type, summary, entries_json
                     FROM library_undo_log
                     WHERE undone_at IS NULL
                     ORDER BY created_at DESC
                     LIMIT 1",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
            };
            Ok(res.ok())
        })
        .await?;

    let Some((undo_id, action_type, summary, entries_json)) = row else {
        anyhow::bail!("No undoable library action found");
    };

    let entries: Vec<UndoMovedFileEntry> =
        serde_json::from_str(&entries_json).context("parse library_undo_log entries")?;
    let _suppress = crate::library::watcher::begin_library_op_suppression();
    let lib_root_owned = library_root.to_path_buf();
    let app_trash_owned = app_trash_dir.to_path_buf();

    let (restored_count, errors) =
        tokio::task::spawn_blocking(move || -> Result<(usize, Vec<String>)> {
            let canon_root = std::fs::canonicalize(&lib_root_owned)
                .with_context(|| format!("canonicalize library root {:?}", lib_root_owned))?;
            let mut allowed_trash_roots: Vec<PathBuf> = Vec::new();
            if let Ok(p) = std::fs::canonicalize(&app_trash_owned) {
                allowed_trash_roots.push(p);
            }
            let legacy_trash_root = crate::config::legacy_trash_dir(&canon_root);
            if let Ok(p) = std::fs::canonicalize(&legacy_trash_root) {
                allowed_trash_roots.push(p);
            }

            let mut restored = 0usize;
            let mut errs = Vec::new();

            for entry in entries {
                let trash_path = PathBuf::from(&entry.trash_path);
                let orig_path = PathBuf::from(&entry.original_path);

                if !trash_path.exists() {
                    errs.push(format!("Trashed file not found: {}", trash_path.display()));
                    continue;
                }
                let canon_src = match std::fs::canonicalize(&trash_path) {
                    Ok(p) => p,
                    Err(e) => {
                        errs.push(format!("Cannot access trashed file: {}", e));
                        continue;
                    }
                };
                if !allowed_trash_roots.iter().any(|r| canon_src.starts_with(r)) {
                    errs.push(format!(
                        "Refusing to restore file outside Trash: {}",
                        trash_path.display()
                    ));
                    continue;
                }
                if orig_path
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
                {
                    errs.push(format!(
                        "Refusing to restore path with parent traversal: {}",
                        orig_path.display()
                    ));
                    continue;
                }
                if orig_path.exists() {
                    errs.push(format!(
                        "Original path already exists, skipping restore: {}",
                        orig_path.display()
                    ));
                    continue;
                }
                if let Some(parent) = orig_path.parent() {
                    // Verify nearest existing ancestor canonicalizes under canon_root BEFORE create_dir_all
                    let mut existing_ancestor: Option<&Path> = Some(parent);
                    while let Some(anc) = existing_ancestor {
                        if anc.exists() {
                            break;
                        }
                        existing_ancestor = anc.parent();
                    }
                    let Some(anc) = existing_ancestor else {
                        errs.push(format!(
                            "Refusing to restore outside library root: {}",
                            orig_path.display()
                        ));
                        continue;
                    };
                    let canon_anc = match std::fs::canonicalize(anc) {
                        Ok(p) => p,
                        Err(e) => {
                            errs.push(format!("Failed to verify destination ancestor: {}", e));
                            continue;
                        }
                    };
                    if !canon_anc.starts_with(&canon_root) {
                        errs.push(format!(
                            "Refusing to restore outside library root: {}",
                            orig_path.display()
                        ));
                        continue;
                    }
                    if let Err(e) = std::fs::create_dir_all(parent) {
                        errs.push(format!("Failed to recreate folder {}: {}", parent.display(), e));
                        continue;
                    }
                    let canon_parent = match std::fs::canonicalize(parent) {
                        Ok(p) => p,
                        Err(e) => {
                            errs.push(format!("Failed to verify destination folder: {}", e));
                            continue;
                        }
                    };
                    if !canon_parent.starts_with(&canon_root) {
                        errs.push(format!(
                            "Refusing to restore outside library root: {}",
                            orig_path.display()
                        ));
                        continue;
                    }
                }
                match move_file_atomic(&canon_src, &orig_path) {
                    Ok(()) => {
                        restored += 1;
                    }
                    Err(e) => {
                        errs.push(format!("Failed to restore {}: {}", entry.title, e));
                    }
                }
            }
            Ok((restored, errs))
        })
        .await
        .context("undo restore task panicked")??;

    let undo_id_db = undo_id.clone();
    db.run(move |conn| {
        conn.execute(
            "UPDATE library_undo_log SET undone_at = ?1 WHERE id = ?2",
            params![Utc::now().timestamp(), undo_id_db],
        )?;
        Ok(())
    })
    .await?;

    Ok(UndoResult {
        ok: restored_count > 0 || errors.is_empty(),
        undo_id,
        action_type,
        summary,
        restored_count,
        errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;
    use std::f64::consts::PI;

    /// Synthesizes a multi-chord melodic PCM stream long enough (~8s) for Chromaprint
    /// to emit rich 32-bit sub-fingerprints.
    fn synth_melody_pcm(sample_rate: u32, secs: f64, seed_shift: f64, gain: f64) -> Vec<i16> {
        let total_frames = (sample_rate as f64 * secs) as usize;
        let chords: &[[f64; 3]] = &[
            [261.63, 329.63, 392.00], // C major
            [293.66, 349.23, 440.00], // D minor
            [329.63, 392.00, 493.88], // E minor
            [349.23, 440.00, 523.25], // F major
            [392.00, 493.88, 587.33], // G major
            [220.00, 261.63, 329.63], // A minor
        ];
        let mut out = Vec::with_capacity(total_frames);
        for i in 0..total_frames {
            let t = i as f64 / sample_rate as f64;
            let chord_idx = (((t * 1.25) + seed_shift) as usize) % chords.len();
            let chord = chords[chord_idx];
            let env = 0.65 + 0.35 * (2.0 * PI * 2.0 * t).sin();
            let sig = (2.0 * PI * chord[0] * t).sin() * 0.40
                + (2.0 * PI * chord[1] * t).sin() * 0.30
                + (2.0 * PI * chord[2] * t).sin() * 0.22
                + (2.0 * PI * (chord[0] * 2.0) * t).sin() * 0.08;
            let sample = (sig * env * gain * 24000.0).clamp(-32767.0, 32767.0) as i16;
            out.push(sample);
        }
        out
    }

    fn write_wav_pcm16(path: &Path, sample_rate: u32, samples: &[i16]) {
        let data_bytes = (samples.len() * 2) as u32;
        let riff_size = 36 + data_bytes;
        let mut f = File::create(path).unwrap();
        f.write_all(b"RIFF").unwrap();
        f.write_all(&riff_size.to_le_bytes()).unwrap();
        f.write_all(b"WAVEfmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
        f.write_all(&1u16.to_le_bytes()).unwrap(); // Mono
        f.write_all(&sample_rate.to_le_bytes()).unwrap();
        f.write_all(&(sample_rate * 2).to_le_bytes()).unwrap();
        f.write_all(&2u16.to_le_bytes()).unwrap();
        f.write_all(&16u16.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_bytes.to_le_bytes()).unwrap();
        for &s in samples {
            f.write_all(&s.to_le_bytes()).unwrap();
        }
        f.flush().unwrap();
    }

    #[test]
    fn acoustic_fingerprint_matches_same_audio_different_encoding_and_rejects_unrelated() {
        let tmp = tempfile::tempdir().unwrap();
        let wav_hires = tmp.path().join("master_48k.wav");
        let wav_lossy_sim = tmp.path().join("transcode_44k_noisy.wav");
        let wav_unrelated = tmp.path().join("other_song.wav");

        // Same musical content at 48kHz vs 44.1kHz with mild quantization/attenuation (simulating MP3 vs FLAC)
        let pcm_48k = synth_melody_pcm(48000, 10.0, 0.0, 1.0);
        let mut pcm_44k = synth_melody_pcm(44100, 10.0, 0.0, 0.85);
        // Simulate gentle MP3 quantization + 100ms leading encoder delay
        let mut delayed = vec![0i16; 4410];
        for (idx, s) in pcm_44k.iter_mut().enumerate() {
            let quant = (*s / 16) * 16;
            let jitter = if idx % 7 == 0 { 12 } else { -10 };
            *s = quant.saturating_add(jitter);
        }
        delayed.extend_from_slice(&pcm_44k[..(pcm_44k.len() - 4410)]);

        // Completely different progression & higher octave
        let total_other = 44100 * 10;
        let pcm_other: Vec<i16> = (0..total_other)
            .map(|i| {
                let t = i as f64 / 44100.0;
                let f1 = if ((t * 3.0) as usize) % 2 == 0 { 659.25 } else { 783.99 };
                let f2 = if ((t * 5.0) as usize) % 2 == 0 { 987.77 } else { 1174.66 };
                (((2.0 * PI * f1 * t).sin() * 0.5 + (2.0 * PI * f2 * t).sin() * 0.4) * 20000.0)
                    as i16
            })
            .collect();

        write_wav_pcm16(&wav_hires, 48000, &pcm_48k);
        write_wav_pcm16(&wav_lossy_sim, 44100, &delayed);
        write_wav_pcm16(&wav_unrelated, 44100, &pcm_other);

        let (fp_hires, hash_hires, _) = compute_audio_file_fingerprint(&wav_hires).unwrap();
        let (fp_sim, hash_sim, _) = compute_audio_file_fingerprint(&wav_lossy_sim).unwrap();
        let (fp_other, hash_other, _) = compute_audio_file_fingerprint(&wav_unrelated).unwrap();

        assert!(fp_hires.len() >= 12, "expected rich Chromaprint frames, got {}", fp_hires.len());
        assert!(fp_sim.len() >= 12);

        let sim_same = compute_fingerprint_similarity(&fp_hires, &fp_sim);
        let sim_diff = compute_fingerprint_similarity(&fp_hires, &fp_other);
        assert!(
            sim_same >= ACOUSTIC_SIMILARITY_THRESHOLD,
            "same melody across 48k/44.1k + delay should match, got sim={:.3}",
            sim_same
        );
        assert!(
            sim_diff < ACOUSTIC_SIMILARITY_THRESHOLD,
            "unrelated song must not match, got sim={:.3}",
            sim_diff
        );

        // Verify grouping picks FLAC 24/96 keeper over MP3 320 duplicate even with different titles
        let tracks = vec![
            DuplicateTrackItem {
                track_id: 1,
                album_id: 10,
                artist_id: 1,
                artist_name: "Artist A".to_string(),
                album_title: "Album Deluxe".to_string(),
                title: "01 - Track (MP3 Rip)".to_string(),
                file_path: wav_lossy_sim.to_string_lossy().to_string(),
                filename: "01.mp3".to_string(),
                file_size: 4_000_000,
                codec: "mp3".to_string(),
                bit_depth: None,
                sample_rate: Some(44100),
                bitrate_kbps: Some(320),
                duration_ms: Some(10_000),
                quality_tier: "lossy_upgradeable".to_string(),
                integrity_status: Some("ok".to_string()),
                dr_score: Some(8.0),
                fake_24bit: false,
                upsampled: false,
                is_recommended_keeper: false,
            },
            DuplicateTrackItem {
                track_id: 2,
                album_id: 11,
                artist_id: 1,
                artist_name: "Artist A".to_string(),
                album_title: "Album Master".to_string(),
                title: "Totally Different Filename".to_string(),
                file_path: wav_hires.to_string_lossy().to_string(),
                filename: "master.flac".to_string(),
                file_size: 28_000_000,
                codec: "flac".to_string(),
                bit_depth: Some(24),
                sample_rate: Some(96000),
                bitrate_kbps: Some(2800),
                duration_ms: Some(10_200),
                quality_tier: "hires_verified".to_string(),
                integrity_status: Some("ok".to_string()),
                dr_score: Some(12.0),
                fake_24bit: false,
                upsampled: false,
                is_recommended_keeper: false,
            },
            DuplicateTrackItem {
                track_id: 3,
                album_id: 12,
                artist_id: 2,
                artist_name: "Artist B".to_string(),
                album_title: "Other".to_string(),
                title: "Unrelated".to_string(),
                file_path: wav_unrelated.to_string_lossy().to_string(),
                filename: "other.flac".to_string(),
                file_size: 20_000_000,
                codec: "flac".to_string(),
                bit_depth: Some(16),
                sample_rate: Some(44100),
                bitrate_kbps: Some(900),
                duration_ms: Some(10_000),
                quality_tier: "cd_verified".to_string(),
                integrity_status: Some("ok".to_string()),
                dr_score: Some(10.0),
                fake_24bit: false,
                upsampled: false,
                is_recommended_keeper: false,
            },
        ];

        let mut fps = HashMap::new();
        fps.insert(1, (fp_sim, hash_sim));
        fps.insert(2, (fp_hires, hash_hires));
        fps.insert(3, (fp_other, hash_other));

        let groups = build_duplicate_groups(&tracks, &fps);
        assert_eq!(groups.len(), 1, "expected exactly 1 duplicate group");
        assert_eq!(groups[0].match_kind, "acoustic");
        assert_eq!(groups[0].recommended_keeper_id, 2, "must recommend Hi-Res FLAC keeper");
        assert_eq!(groups[0].tracks.len(), 2);
        assert!(groups[0].tracks[0].is_recommended_keeper);
    }

    #[tokio::test]
    async fn resolve_duplicates_trashes_dupe_preserves_lrc_and_undo_restores_cleanly() {
        let tmp = tempfile::tempdir().unwrap();
        let lib_root = tmp.path();
        let album_dir = lib_root.join("Radiohead").join("In Rainbows");
        std::fs::create_dir_all(&album_dir).unwrap();

        let keeper_flac = album_dir.join("01 - 15 Step.flac");
        let dupe_mp3 = album_dir.join("01 - 15 Step.mp3");
        let dupe_lrc = album_dir.join("01 - 15 Step (copy).lrc");
        let dupe_mp3_alt = album_dir.join("01 - 15 Step (copy).mp3");
        std::fs::write(&keeper_flac, b"fake-flac-keeper-bytes").unwrap();
        std::fs::write(&dupe_mp3_alt, b"fake-mp3-dupe-bytes").unwrap();
        std::fs::write(&dupe_lrc, b"[00:05.00] How come I end up where I started").unwrap();
        let _ = dupe_mp3;

        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        let (keeper_id, dupe_id) = db
            .run({
                let kp = keeper_flac.to_string_lossy().to_string();
                let dp = dupe_mp3_alt.to_string_lossy().to_string();
                let alb = album_dir.to_string_lossy().to_string();
                move |conn| {
                    conn.execute(
                        "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Radiohead', 'Radiohead', ?1)",
                        params![now],
                    )?;
                    let ar_id = conn.last_insert_rowid();
                    conn.execute(
                        "INSERT INTO local_albums (artist_id, folder_path, title, owned_tracks, updated_at) VALUES (?1, ?2, 'In Rainbows', 2, ?3)",
                        params![ar_id, alb, now],
                    )?;
                    let al_id = conn.last_insert_rowid();
                    conn.execute(
                        "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, updated_at)
                         VALUES (?1, ?2, ?3, '01 - 15 Step.flac', ?4, 22, 'flac', '15 Step', ?4)",
                        params![al_id, ar_id, kp, now],
                    )?;
                    let kid = conn.last_insert_rowid();
                    conn.execute(
                        "INSERT INTO local_tracks (album_id, artist_id, file_path, filename, mtime, file_size, codec, title, updated_at)
                         VALUES (?1, ?2, ?3, '01 - 15 Step (copy).mp3', ?4, 19, 'mp3', '15 Step', ?4)",
                        params![al_id, ar_id, dp, now],
                    )?;
                    let did = conn.last_insert_rowid();
                    Ok((kid, did))
                }
            })
            .await
            .unwrap();

        let app_trash_tmp = tempfile::tempdir().unwrap();
        let app_trash_dir = app_trash_tmp.path().join("trash");

        let res = resolve_duplicates_with_trash_dir(
            &db,
            lib_root,
            &app_trash_dir,
            vec![DuplicateResolutionItem {
                keeper_track_id: keeper_id,
                remove_track_ids: vec![dupe_id],
            }],
            false,
        )
        .await
        .unwrap();

        assert_eq!(res.moved_count, 1);
        assert_eq!(res.preserved_lyrics_count, 1);
        assert!(res.undo_id.is_some());
        assert!(keeper_flac.exists());
        assert!(!dupe_mp3_alt.exists(), "duplicate should be moved to AppData trash");
        assert!(
            keeper_flac.with_extension("lrc").exists(),
            "keeper must inherit .lrc sidecar from duplicate"
        );
        assert!(
            dupe_lrc.exists(),
            "original .lrc sidecar must never be deleted"
        );
        assert!(
            !lib_root.join(".trash").exists(),
            "Music library must not create .trash for new deletions"
        );
        assert_eq!(
            std::fs::read_dir(&app_trash_dir).unwrap().count(),
            1
        );

        // Undo must restore the moved duplicate file cleanly from AppData trash
        let undo = undo_library_trash_with_trash_dir(&db, lib_root, &app_trash_dir, res.undo_id)
            .await
            .unwrap();
        assert!(undo.ok);
        assert_eq!(undo.restored_count, 1);
        assert!(dupe_mp3_alt.exists(), "undo must restore trashed file");
        assert_eq!(
            std::fs::read_dir(&app_trash_dir).unwrap().count(),
            0
        );

        // Backwards compatibility: undo must also restore files recorded in legacy <library>/.trash
        let legacy_trash = lib_root.join(".trash");
        std::fs::create_dir_all(&legacy_trash).unwrap();
        let legacy_trashed_file = legacy_trash.join("legacy_deleted.mp3");
        let legacy_restore_dest = album_dir.join("02 - Bodysnatchers.mp3");
        std::fs::write(&legacy_trashed_file, b"legacy-mp3-data").unwrap();
        let legacy_undo_id = db
            .run({
                let entries = vec![UndoMovedFileEntry {
                    track_id: 999,
                    original_path: legacy_restore_dest.to_string_lossy().to_string(),
                    trash_path: legacy_trashed_file.to_string_lossy().to_string(),
                    title: "Bodysnatchers".to_string(),
                    artist_name: "Radiohead".to_string(),
                    album_title: "In Rainbows".to_string(),
                    file_size: 15,
                    copied_sidecars: Vec::new(),
                }];
                move |conn| record_undo_entry(conn, "batch_trash", "legacy undo", &entries)
            })
            .await
            .unwrap();
        let legacy_undo =
            undo_library_trash_with_trash_dir(&db, lib_root, &app_trash_dir, Some(legacy_undo_id))
                .await
                .unwrap();
        assert!(legacy_undo.ok);
        assert_eq!(legacy_undo.restored_count, 1);
        assert!(
            legacy_restore_dest.exists(),
            "undo must remain backwards-compatible with legacy Music/.trash"
        );
        assert!(!legacy_trashed_file.exists());
    }

    #[tokio::test]
    async fn undo_library_trash_rejects_out_of_root_paths_without_creating_directories() {
        let root_tmp = tempfile::tempdir().unwrap();
        let outside_tmp = tempfile::tempdir().unwrap();
        let lib_root = root_tmp.path();
        let db = Database::open(&root_tmp.path().join("undo_escape.db")).unwrap();

        let trash_dir = lib_root.join(".trash");
        std::fs::create_dir_all(&trash_dir).unwrap();
        let trashed_a = trash_dir.join("song_a.flac");
        let trashed_b = trash_dir.join("song_b.flac");
        std::fs::write(&trashed_a, b"audio-a").unwrap();
        std::fs::write(&trashed_b, b"audio-b").unwrap();

        let evil_outside_dir = outside_tmp.path().join("must_not_be_created_outside");
        let evil_outside_file = evil_outside_dir.join("escaped.flac");

        let evil_traversal_dir = lib_root
            .join("Artist")
            .join("..")
            .join("..")
            .join("must_not_traverse");
        let evil_traversal_file = evil_traversal_dir.join("escaped2.flac");

        let undo_id = db
            .run({
                let entries = vec![
                    UndoMovedFileEntry {
                        track_id: 1,
                        original_path: evil_outside_file.to_string_lossy().to_string(),
                        trash_path: trashed_a.to_string_lossy().to_string(),
                        title: "Escaped Outside".to_string(),
                        artist_name: "Evil".to_string(),
                        album_title: "Escape".to_string(),
                        file_size: 7,
                        copied_sidecars: Vec::new(),
                    },
                    UndoMovedFileEntry {
                        track_id: 2,
                        original_path: evil_traversal_file.to_string_lossy().to_string(),
                        trash_path: trashed_b.to_string_lossy().to_string(),
                        title: "Escaped Traversal".to_string(),
                        artist_name: "Evil".to_string(),
                        album_title: "Escape".to_string(),
                        file_size: 7,
                        copied_sidecars: Vec::new(),
                    },
                ];
                move |conn| record_undo_entry(conn, "batch_trash", "malicious undo", &entries)
            })
            .await
            .unwrap();

        let res = undo_library_trash(&db, lib_root, Some(undo_id))
            .await
            .unwrap();
        assert_eq!(res.restored_count, 0, "no out-of-root files may be restored");
        assert_eq!(res.errors.len(), 2);
        assert!(
            !evil_outside_dir.exists(),
            "undo_library_trash must NOT create directories outside library_root before rejecting"
        );
        assert!(
            !evil_outside_file.exists(),
            "outside file must not exist"
        );
        assert!(trashed_a.exists(), "trashed file A must remain in .trash");
        assert!(trashed_b.exists(), "trashed file B must remain in .trash");
    }
}
