use crate::forensics::loudness::{LoudnessAccumulator, LoudnessMetrics};
use anyhow::{Context, Result};
use md5::{Digest, Md5};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant, UNIX_EPOCH};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{
    CodecType, DecoderOptions, CODEC_TYPE_AAC, CODEC_TYPE_ALAC, CODEC_TYPE_FLAC, CODEC_TYPE_MP3,
    CODEC_TYPE_NULL, CODEC_TYPE_OPUS, CODEC_TYPE_PCM_F32BE, CODEC_TYPE_PCM_F32LE,
    CODEC_TYPE_PCM_F32LE_PLANAR, CODEC_TYPE_PCM_F64BE, CODEC_TYPE_PCM_F64LE,
    CODEC_TYPE_PCM_F64LE_PLANAR, CODEC_TYPE_PCM_S16BE, CODEC_TYPE_PCM_S16LE,
    CODEC_TYPE_PCM_S16LE_PLANAR, CODEC_TYPE_PCM_S24BE, CODEC_TYPE_PCM_S24LE,
    CODEC_TYPE_PCM_S24LE_PLANAR, CODEC_TYPE_PCM_S32BE, CODEC_TYPE_PCM_S32LE,
    CODEC_TYPE_PCM_S32LE_PLANAR, CODEC_TYPE_PCM_S8, CODEC_TYPE_PCM_U16BE, CODEC_TYPE_PCM_U16LE,
    CODEC_TYPE_PCM_U24BE, CODEC_TYPE_PCM_U24LE, CODEC_TYPE_PCM_U32BE, CODEC_TYPE_PCM_U32LE,
    CODEC_TYPE_PCM_U8, CODEC_TYPE_VORBIS,
};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileFingerprint {
    pub file_size: i64,
    pub mtime: i64,
    pub first_64kb_hash: String,
}

/// Computes the composite skip-cache fingerprint `(file_size, mtime, first_64kb_hash)`
/// using MD5 over the first 64 KiB of the file (reusing the existing `md-5` crate).
pub fn compute_file_fingerprint(path: &Path) -> Result<FileFingerprint> {
    let mut f = File::open(path).with_context(|| format!("open file for fingerprint {:?}", path))?;
    let meta = f.metadata().context("read file metadata")?;
    let file_size = meta.len() as i64;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let mut hasher = Md5::new();
    let mut remaining = 65_536usize;
    let mut buf = [0u8; 8192];
    while remaining > 0 {
        let to_read = remaining.min(buf.len());
        let n = f.read(&mut buf[..to_read])?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        remaining -= n;
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }

    Ok(FileFingerprint {
        file_size,
        mtime,
        first_64kb_hash: hex,
    })
}

/// Computes a streaming MD5 hex digest over the entire file (reusing `md-5`)
/// so rolled-back fake candidates can be persistently blocked by content hash.
pub fn compute_full_file_md5(path: &Path) -> Result<String> {
    let mut f = File::open(path).with_context(|| format!("open file for md5 {:?}", path))?;
    let mut hasher = Md5::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(32);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    Ok(hex)
}

/// Returns true only when file size, mtime, and first-64KB hash all match the cached record.
pub fn is_fingerprint_match(
    cached_size: i64,
    cached_mtime: i64,
    cached_hash: Option<&str>,
    current: &FileFingerprint,
) -> bool {
    cached_size == current.file_size
        && cached_mtime == current.mtime
        && cached_hash == Some(current.first_64kb_hash.as_str())
}

#[derive(Debug, Clone)]
pub struct DecodedAudio {
    pub codec: String,
    pub sample_rate: u32,
    #[allow(dead_code)]
    pub channels: usize,
    pub bit_depth: Option<u32>,
    /// Mono-mixed samples normalized in [-1.0, 1.0] for FFT spectral analysis
    pub mono_samples: Vec<f32>,
    /// Raw >=24-bit integer LSBs checked for zero-padding (stored as sample & 0xFF)
    pub lsb_zero_ratio: Option<f64>,
    /// Embedded FLAC STREAMINFO MD5 check (None if non-FLAC or MD5 all zeros)
    pub md5_valid: Option<bool>,
    /// Exact integrity verdict: "ok" | "corrupt" | "md5_mismatch" | "truncated" | "no_md5_crc_ok"
    pub integrity_status: String,
    /// Optional detail when integrity_status is corrupt/truncated/md5_mismatch
    pub integrity_error: Option<String>,
    /// Streaming ITU-R BS.1770-4 loudness, true peak, DR14, clipping, DC offset & peak windows
    pub loudness: LoudnessMetrics,
}

pub(crate) fn canonical_codec_name(codec: CodecType, fallback_ext: &str) -> String {
    match codec {
        CODEC_TYPE_FLAC => "flac".to_string(),
        CODEC_TYPE_ALAC => "alac".to_string(),
        CODEC_TYPE_MP3 => "mp3".to_string(),
        CODEC_TYPE_AAC => "aac".to_string(),
        CODEC_TYPE_VORBIS => "ogg".to_string(),
        CODEC_TYPE_OPUS => "opus".to_string(),
        CODEC_TYPE_PCM_S8
        | CODEC_TYPE_PCM_U8
        | CODEC_TYPE_PCM_S16LE
        | CODEC_TYPE_PCM_S16BE
        | CODEC_TYPE_PCM_S24LE
        | CODEC_TYPE_PCM_S24BE
        | CODEC_TYPE_PCM_S32LE
        | CODEC_TYPE_PCM_S32BE
        | CODEC_TYPE_PCM_F32LE
        | CODEC_TYPE_PCM_F32BE
        | CODEC_TYPE_PCM_F64LE
        | CODEC_TYPE_PCM_F64BE
        | CODEC_TYPE_PCM_U16LE
        | CODEC_TYPE_PCM_U16BE
        | CODEC_TYPE_PCM_U24LE
        | CODEC_TYPE_PCM_U24BE
        | CODEC_TYPE_PCM_U32LE
        | CODEC_TYPE_PCM_U32BE
        | CODEC_TYPE_PCM_S16LE_PLANAR
        | CODEC_TYPE_PCM_S24LE_PLANAR
        | CODEC_TYPE_PCM_S32LE_PLANAR
        | CODEC_TYPE_PCM_F32LE_PLANAR
        | CODEC_TYPE_PCM_F64LE_PLANAR => {
            if matches!(fallback_ext, "aiff" | "aif") {
                "aiff".to_string()
            } else {
                "wav".to_string()
            }
        }
        _ => fallback_ext.to_string(),
    }
}

/// Reads the 16-byte MD5 signature from a FLAC STREAMINFO block if present and non-zero.
/// Skips an optional prepended ID3v2 header if present.
fn read_flac_streaminfo_md5(path: &Path) -> Option<[u8; 16]> {
    let mut f = File::open(path).ok()?;
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic).ok()?;

    if &magic[0..3] == b"ID3" {
        // Skip ID3v2 header (10 bytes total; size is synchsafe int in bytes 6..10)
        let mut rest = [0u8; 6];
        f.read_exact(&mut rest).ok()?;
        let id3_size = ((rest[2] as u64 & 0x7F) << 21)
            | ((rest[3] as u64 & 0x7F) << 14)
            | ((rest[4] as u64 & 0x7F) << 7)
            | (rest[5] as u64 & 0x7F);
        f.seek(SeekFrom::Start(10 + id3_size)).ok()?;
        f.read_exact(&mut magic).ok()?;
    }

    if &magic != b"fLaC" {
        return None;
    }

    // Metadata block 0 must be STREAMINFO (type 0): 4-byte block header + 34-byte STREAMINFO.
    // Last 16 bytes of STREAMINFO are the raw PCM MD5 signature.
    let mut block = [0u8; 38];
    f.read_exact(&mut block).ok()?;
    let block_type = block[0] & 0x7F;
    if block_type != 0 {
        return None;
    }
    let mut md5 = [0u8; 16];
    md5.copy_from_slice(&block[22..38]);
    if md5.iter().all(|&b| b == 0) {
        None
    } else {
        Some(md5)
    }
}

/// Decodes the audio file completely via Symphonia, checking frame CRC/integrity,
/// FLAC STREAMINFO MD5 checksum, >=24-bit zero-padding statistics, and streaming
/// EBU R128 LUFS / True Peak / LRA / DR14 loudness analysis.
pub fn decode_and_verify_integrity(path: &Path) -> Result<DecodedAudio> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let expected_flac_md5 = if ext == "flac" {
        read_flac_streaminfo_md5(path)
    } else {
        None
    };

    let file = File::open(path).with_context(|| format!("open audio file {:?}", path))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if !ext.is_empty() {
        hint.with_extension(&ext);
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .context("unsupported or corrupt audio container")?;

    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| anyhow::anyhow!("no playable audio track found"))?
        .clone();

    let track_id = track.id;
    let detected_codec = canonical_codec_name(track.codec_params.codec, &ext);
    let sample_rate = track.codec_params.sample_rate.unwrap_or(44100);
    let channels = track.codec_params.channels.map(|c| c.count()).unwrap_or(2);
    let bit_depth = track.codec_params.bits_per_sample;
    let expected_n_frames = track.codec_params.n_frames;

    // Also try FLAC MD5 if container is FLAC even when extension was spoofed
    let expected_flac_md5 = if detected_codec == "flac" && expected_flac_md5.is_none() {
        read_flac_streaminfo_md5(path)
    } else {
        expected_flac_md5
    };

    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .context("create audio decoder")?;

    let mut md5_hasher = expected_flac_md5.map(|_| Md5::new());
    let mut mono_samples: Vec<f32> = Vec::new();
    let mut non_silent_24: u64 = 0;
    let mut zero_lsb_24: u64 = 0;
    let mut decoded_frames: u64 = 0;
    let mut loudness_acc: Option<LoudnessAccumulator> = None;

    let mut sample_buf_f32: Option<SampleBuffer<f32>> = None;
    let mut sample_buf_i32: Option<SampleBuffer<i32>> = None;
    let mut decode_err: Option<(String, String)> = None; // (integrity_status, message)

    const MAX_RESETS: u32 = 16;
    const DECODE_DEADLINE: Duration = Duration::from_secs(20);
    let decode_started = Instant::now();
    let mut reset_count: u32 = 0;

    loop {
        if decode_started.elapsed() > DECODE_DEADLINE {
            return Err(anyhow::anyhow!(
                "DSP_DECODE_TIMEOUT: audio decode exceeded 20s deadline"
            ));
        }

        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymphoniaError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                reset_count += 1;
                if reset_count > MAX_RESETS {
                    decode_err = Some((
                        "corrupt".to_string(),
                        format!("DSP_DECODE_RESET_LOOP: exceeded {} codec resets", MAX_RESETS),
                    ));
                    break;
                }
                decoder.reset();
                continue;
            }
            Err(e) => {
                let msg = format!("container read error: {}", e);
                let status = if msg.to_ascii_lowercase().contains("eof")
                    || msg.to_ascii_lowercase().contains("truncat")
                {
                    "truncated"
                } else {
                    "corrupt"
                };
                decode_err = Some((status.to_string(), msg));
                break;
            }
        };

        if packet.track_id() != track_id {
            continue;
        }

        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(e) => {
                decode_err = Some((
                    "corrupt".to_string(),
                    format!("CORRUPT_FRAME_CRC: {}", e),
                ));
                break;
            }
        };
        let spec = *decoded.spec();
        let ch_count = spec.channels.count().max(1);
        let frames = decoded.frames();
        decoded_frames += frames as u64;

        let check_lsb = bit_depth.unwrap_or(0) >= 24;
        if md5_hasher.is_some() || check_lsb {
            if sample_buf_i32
                .as_ref()
                .map(|b| b.capacity() < frames * ch_count)
                .unwrap_or(true)
            {
                sample_buf_i32 = Some(SampleBuffer::<i32>::new(frames as u64, spec));
            }
            let buf_i = sample_buf_i32.as_mut().unwrap();
            buf_i.copy_interleaved_ref(decoded.clone());
            let ints = buf_i.samples();

            if check_lsb {
                for &s in ints {
                    let s24 = s >> 8;
                    if s24.abs() > 256 {
                        non_silent_24 += 1;
                        if (s24 & 0xFF) == 0 {
                            zero_lsb_24 += 1;
                        }
                    }
                }
            }

            if let Some(hasher) = md5_hasher.as_mut() {
                match bit_depth.unwrap_or(16) {
                    16 => {
                        let mut bytes = Vec::with_capacity(ints.len() * 2);
                        for &s in ints {
                            let s16 = (s >> 16) as i16;
                            bytes.extend_from_slice(&s16.to_le_bytes());
                        }
                        hasher.update(&bytes);
                    }
                    24 => {
                        let mut bytes = Vec::with_capacity(ints.len() * 3);
                        for &s in ints {
                            let s24 = s >> 8;
                            let le = s24.to_le_bytes();
                            bytes.extend_from_slice(&le[0..3]);
                        }
                        hasher.update(&bytes);
                    }
                    _ => {}
                }
            }
        }

        if sample_buf_f32
            .as_ref()
            .map(|b| b.capacity() < frames * ch_count)
            .unwrap_or(true)
        {
            sample_buf_f32 = Some(SampleBuffer::<f32>::new(frames as u64, spec));
        }
        let buf_f = sample_buf_f32.as_mut().unwrap();
        buf_f.copy_interleaved_ref(decoded);
        let floats = buf_f.samples();

        let acc = loudness_acc.get_or_insert_with(|| {
            LoudnessAccumulator::new(ch_count, spec.rate.max(1))
        });
        acc.push_interleaved(floats);

        for frame in floats.chunks_exact(ch_count) {
            let sum: f32 = frame.iter().copied().sum();
            mono_samples.push(sum / ch_count as f32);
        }
    }

    let md5_valid = if decode_err.is_none() {
        match (expected_flac_md5, md5_hasher) {
            (Some(exp), Some(hasher)) if matches!(bit_depth, Some(16) | Some(24)) => {
                let actual: [u8; 16] = hasher.finalize().into();
                Some(actual == exp)
            }
            _ => None,
        }
    } else {
        None
    };

    // Detect truncated lossless files when container declared >2% and >1s more frames than decoded
    let is_truncated = decode_err.is_none()
        && detected_codec == "flac"
        && expected_n_frames
            .map(|expected| {
                expected > 0
                    && decoded_frames.saturating_add(sample_rate as u64) < expected
                    && decoded_frames.saturating_mul(100) < expected.saturating_mul(98)
            })
            .unwrap_or(false);

    let (integrity_status, integrity_error) = if let Some((st, msg)) = decode_err {
        (st, Some(msg))
    } else if is_truncated {
        (
            "truncated".to_string(),
            Some(format!(
                "TRUNCATED_AUDIO: decoded {} frames of {} declared",
                decoded_frames,
                expected_n_frames.unwrap_or(0)
            )),
        )
    } else if md5_valid == Some(false) {
        (
            "md5_mismatch".to_string(),
            Some("CORRUPT_FLAC_MD5: Decoded PCM does not match FLAC STREAMINFO MD5".to_string()),
        )
    } else if detected_codec == "flac" && md5_valid.is_none() {
        ("no_md5_crc_ok".to_string(), None)
    } else {
        ("ok".to_string(), None)
    };

    let lsb_zero_ratio = if bit_depth.unwrap_or(0) >= 24 && non_silent_24 >= 4096 {
        Some(zero_lsb_24 as f64 / non_silent_24 as f64)
    } else {
        None
    };

    let loudness = loudness_acc
        .unwrap_or_else(|| LoudnessAccumulator::new(channels, sample_rate))
        .finalize();

    Ok(DecodedAudio {
        codec: detected_codec,
        sample_rate,
        channels,
        bit_depth,
        mono_samples,
        lsb_zero_ratio,
        md5_valid,
        integrity_status,
        integrity_error,
        loudness,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn canonical_codec_ignores_spoofed_extension() {
        assert_eq!(canonical_codec_name(CODEC_TYPE_MP3, "flac"), "mp3");
        assert_eq!(canonical_codec_name(CODEC_TYPE_AAC, "flac"), "aac");
        assert_eq!(canonical_codec_name(CODEC_TYPE_VORBIS, "wav"), "ogg");
        assert_eq!(canonical_codec_name(CODEC_TYPE_FLAC, "flac"), "flac");
        assert_eq!(canonical_codec_name(CODEC_TYPE_PCM_S16LE, "mp3"), "wav");
        assert_eq!(canonical_codec_name(CODEC_TYPE_PCM_S16BE, "aiff"), "aiff");
    }

    #[test]
    fn decode_derives_codec_from_container_not_filename_extension() {
        let dir = tempfile::tempdir().unwrap();
        let spoofed_path = dir.path().join("actually_wav.mp3");

        let mut f = File::create(&spoofed_path).unwrap();
        let samples = vec![0i16; 256];
        let data_len = (samples.len() * 2) as u32;
        let riff_len = 36 + data_len;
        f.write_all(b"RIFF").unwrap();
        f.write_all(&riff_len.to_le_bytes()).unwrap();
        f.write_all(b"WAVE").unwrap();
        f.write_all(b"fmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap();
        f.write_all(&44100u32.to_le_bytes()).unwrap();
        f.write_all(&(44100u32 * 2).to_le_bytes()).unwrap();
        f.write_all(&2u16.to_le_bytes()).unwrap();
        f.write_all(&16u16.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_len.to_le_bytes()).unwrap();
        for s in samples {
            f.write_all(&s.to_le_bytes()).unwrap();
        }
        drop(f);

        let decoded = decode_and_verify_integrity(&spoofed_path).unwrap();
        assert_eq!(decoded.codec, "wav");
        assert_eq!(decoded.integrity_status, "ok");
    }
}
