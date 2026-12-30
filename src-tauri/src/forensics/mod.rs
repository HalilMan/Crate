pub mod bitdepth;
pub mod identity;
pub mod integrity;
pub mod loudness;
pub mod spectral;

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::Path;

pub use integrity::{compute_file_fingerprint, compute_full_file_md5, is_fingerprint_match, FileFingerprint};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum VerdictKind {
    Pass,
    Suspect,
    Fail,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ForensicsReport {
    pub verdict: VerdictKind,
    pub reason: Option<String>,
    pub codec: String,
    pub bit_depth: Option<u32>,
    pub sample_rate: Option<u32>,
    pub md5_valid: Option<bool>,
    pub zero_padded_ratio: Option<f64>,
    pub detected_cutoff_hz: Option<f32>,
    pub cliff_drop_db: Option<f32>,
    pub upper_floor_db: Option<f32>,
    pub spectrum_bins_db: Vec<f32>,
    pub max_freq_hz: f32,
    // v2.5.0 Mastering & Integrity telemetry (serde default for backward-compat with cached audit_json)
    #[serde(default)]
    pub integrity_status: Option<String>,
    #[serde(default)]
    pub lufs: Option<f32>,
    #[serde(default)]
    pub lra: Option<f32>,
    #[serde(default)]
    pub true_peak_db: Option<f32>,
    #[serde(default)]
    pub dr_score: Option<f32>,
    #[serde(default)]
    pub clipping_detected: Option<bool>,
    #[serde(default)]
    pub dc_offset: Option<f32>,
    #[serde(default)]
    pub fake_24bit: Option<bool>,
    #[serde(default)]
    pub upsampled: Option<bool>,
    #[serde(default)]
    pub soft_high_end: Option<bool>,
}

impl Default for ForensicsReport {
    fn default() -> Self {
        Self {
            verdict: VerdictKind::Pass,
            reason: None,
            codec: "flac".to_string(),
            bit_depth: None,
            sample_rate: None,
            md5_valid: None,
            zero_padded_ratio: None,
            detected_cutoff_hz: None,
            cliff_drop_db: None,
            upper_floor_db: None,
            spectrum_bins_db: Vec::new(),
            max_freq_hz: 22_050.0,
            integrity_status: None,
            lufs: None,
            lra: None,
            true_peak_db: None,
            dr_score: None,
            clipping_detected: None,
            dc_offset: None,
            fake_24bit: None,
            upsampled: None,
            soft_high_end: None,
        }
    }
}

impl ForensicsReport {
    pub fn recommended_quality_tier(&self) -> &'static str {
        let is_lossless = matches!(self.codec.as_str(), "flac" | "wav" | "alac" | "aiff");
        if !is_lossless {
            return "lossy_upgradeable";
        }
        if matches!(
            self.integrity_status.as_deref(),
            Some("corrupt" | "md5_mismatch" | "truncated")
        ) {
            return "suspect";
        }
        match self.verdict {
            VerdictKind::Fail | VerdictKind::Suspect => "suspect",
            VerdictKind::Pass => {
                let genuine_hires = (self.bit_depth.unwrap_or(16) >= 24
                    && self.fake_24bit != Some(true))
                    || (self.sample_rate.unwrap_or(44100) > 48000
                        && self.upsampled != Some(true));
                if genuine_hires {
                    "hires_verified"
                } else {
                    "cd_verified"
                }
            }
        }
    }
}

pub fn audit_audio_file(path: &Path) -> Result<ForensicsReport> {
    let decoded = integrity::decode_and_verify_integrity(path)?;
    let loudness = decoded.loudness;
    let fake_24bit = bitdepth::classify_fake_24bit(decoded.bit_depth, decoded.lsb_zero_ratio);

    if matches!(
        decoded.integrity_status.as_str(),
        "corrupt" | "md5_mismatch" | "truncated"
    ) {
        return Ok(ForensicsReport {
            verdict: VerdictKind::Fail,
            reason: decoded.integrity_error.or_else(|| {
                Some(format!("INTEGRITY_ERROR: {}", decoded.integrity_status))
            }),
            codec: decoded.codec,
            bit_depth: decoded.bit_depth,
            sample_rate: Some(decoded.sample_rate),
            md5_valid: decoded.md5_valid,
            zero_padded_ratio: decoded.lsb_zero_ratio,
            detected_cutoff_hz: None,
            cliff_drop_db: None,
            upper_floor_db: None,
            spectrum_bins_db: vec![-90.0; 128],
            max_freq_hz: decoded.sample_rate as f32 / 2.0,
            integrity_status: Some(decoded.integrity_status),
            lufs: loudness.lufs,
            lra: loudness.lra,
            true_peak_db: loudness.true_peak_db,
            dr_score: loudness.dr_score,
            clipping_detected: Some(loudness.clipping_detected),
            dc_offset: loudness.dc_offset,
            fake_24bit,
            upsampled: None,
            soft_high_end: None,
        });
    }

    let window_starts = if loudness.loudest_window_starts.is_empty() {
        None
    } else {
        Some(loudness.loudest_window_starts.as_slice())
    };
    let spec = spectral::analyze_spectrum_with_windows(
        &decoded.mono_samples,
        decoded.sample_rate,
        &decoded.codec,
        window_starts,
    );

    if bitdepth::is_zero_padded_24bit(decoded.bit_depth, decoded.lsb_zero_ratio) {
        return Ok(ForensicsReport {
            verdict: VerdictKind::Fail,
            reason: Some(
                "FAKE_24BIT_ZEROPADDED: 24-bit container has >99.9% zeroed bottom 8 bits (no true 24-bit dither floor)"
                    .to_string(),
            ),
            codec: decoded.codec,
            bit_depth: decoded.bit_depth,
            sample_rate: Some(decoded.sample_rate),
            md5_valid: decoded.md5_valid,
            zero_padded_ratio: decoded.lsb_zero_ratio,
            detected_cutoff_hz: spec.detected_cutoff_hz,
            cliff_drop_db: spec.cliff_drop_db,
            upper_floor_db: spec.upper_floor_db,
            spectrum_bins_db: spec.spectrum_bins_db,
            max_freq_hz: spec.max_freq_hz,
            integrity_status: Some(decoded.integrity_status),
            lufs: loudness.lufs,
            lra: loudness.lra,
            true_peak_db: loudness.true_peak_db,
            dr_score: loudness.dr_score,
            clipping_detected: Some(loudness.clipping_detected),
            dc_offset: loudness.dc_offset,
            fake_24bit: Some(true),
            upsampled: Some(spec.upsampled),
            soft_high_end: Some(spec.soft_high_end),
        });
    }

    let (verdict, reason) = match spec.verdict {
        spectral::SpectralVerdict::Pass => (VerdictKind::Pass, spec.advisory_note),
        spectral::SpectralVerdict::Suspect(r) => (VerdictKind::Suspect, Some(r)),
        spectral::SpectralVerdict::Fail(r) => (VerdictKind::Fail, Some(r)),
    };

    Ok(ForensicsReport {
        verdict,
        reason,
        codec: decoded.codec,
        bit_depth: decoded.bit_depth,
        sample_rate: Some(decoded.sample_rate),
        md5_valid: decoded.md5_valid,
        zero_padded_ratio: decoded.lsb_zero_ratio,
        detected_cutoff_hz: spec.detected_cutoff_hz,
        cliff_drop_db: spec.cliff_drop_db,
        upper_floor_db: spec.upper_floor_db,
        spectrum_bins_db: spec.spectrum_bins_db,
        max_freq_hz: spec.max_freq_hz,
        integrity_status: Some(decoded.integrity_status),
        lufs: loudness.lufs,
        lra: loudness.lra,
        true_peak_db: loudness.true_peak_db,
        dr_score: loudness.dr_score,
        clipping_detected: Some(loudness.clipping_detected),
        dc_offset: loudness.dc_offset,
        fake_24bit,
        upsampled: Some(spec.upsampled),
        soft_high_end: Some(spec.soft_high_end),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;

    fn write_wav_pcm(path: &Path, sample_rate: u32, bit_depth: u16, samples: &[i32]) {
        use std::io::Write;
        let mut f = std::fs::File::create(path).unwrap();
        let bytes_per_sample = (bit_depth / 8) as u32;
        let data_len = (samples.len() as u32) * bytes_per_sample;
        let riff_len = 36 + data_len;
        f.write_all(b"RIFF").unwrap();
        f.write_all(&riff_len.to_le_bytes()).unwrap();
        f.write_all(b"WAVE").unwrap();
        f.write_all(b"fmt ").unwrap();
        f.write_all(&16u32.to_le_bytes()).unwrap();
        f.write_all(&1u16.to_le_bytes()).unwrap(); // PCM
        f.write_all(&1u16.to_le_bytes()).unwrap(); // Mono
        f.write_all(&sample_rate.to_le_bytes()).unwrap();
        f.write_all(&(sample_rate * bytes_per_sample).to_le_bytes()).unwrap();
        f.write_all(&(bytes_per_sample as u16).to_le_bytes()).unwrap();
        f.write_all(&bit_depth.to_le_bytes()).unwrap();
        f.write_all(b"data").unwrap();
        f.write_all(&data_len.to_le_bytes()).unwrap();
        for &s in samples {
            if bit_depth == 16 {
                f.write_all(&(s as i16).to_le_bytes()).unwrap();
            } else {
                let le = s.to_le_bytes();
                f.write_all(&le[0..3]).unwrap();
            }
        }
    }

    fn synth_multitone_plus_noise(
        sr: u32,
        secs: f32,
        max_freq: f32,
        amplitude: f32,
        rolloff_gentle: bool,
    ) -> Vec<f32> {
        let n = (sr as f32 * secs) as usize;
        let mut out = vec![0.0_f64; n];
        let mut freq = 250.0_f64;
        let mut k = 1u32;
        while freq <= max_freq as f64 {
            let weight = if rolloff_gentle {
                (-((freq - 12000.0).max(0.0)) / 3200.0).exp()
            } else {
                1.0
            };
            for (i, sample) in out.iter_mut().enumerate() {
                let t = i as f64 / sr as f64;
                *sample += (amplitude as f64)
                    * 0.04
                    * weight
                    * (2.0 * std::f64::consts::PI * freq * t + k as f64).sin();
            }
            freq += 250.0;
            k += 1;
        }
        out.into_iter().map(|v| v as f32).collect()
    }

    #[test]
    fn spectral_passes_genuine_cd_and_hires_and_rejects_fakes() {
        // 1. Clean 16/44.1 up to 21.5 kHz -> Pass
        let cd = synth_multitone_plus_noise(44100, 3.0, 21_500.0, 0.5, false);
        let r_cd = spectral::analyze_spectrum(&cd, 44100, "flac");
        assert_eq!(r_cd.verdict, spectral::SpectralVerdict::Pass);

        // 2. Clean 24/96 up to 44 kHz -> Pass
        let hires = synth_multitone_plus_noise(96000, 2.0, 44_000.0, 0.5, false);
        let r_hr = spectral::analyze_spectrum(&hires, 96000, "flac");
        assert_eq!(r_hr.verdict, spectral::SpectralVerdict::Pass);

        // 3. Upsampled 44.1 -> 96kHz (energy stops at 21 kHz in 96kHz container) -> Fail + upsampled
        let fake_hr = synth_multitone_plus_noise(96000, 2.0, 21_000.0, 0.5, false);
        let r_fhr = spectral::analyze_spectrum(&fake_hr, 96000, "flac");
        assert!(
            matches!(r_fhr.verdict, spectral::SpectralVerdict::Fail(ref m) if m.contains("FAKE_HIRES_UPSAMPLE")),
            "expected FAKE_HIRES_UPSAMPLE, got {:?}",
            r_fhr
        );
        assert!(r_fhr.upsampled);

        // 4. 128k MP3 transcode (stops at 15.2 kHz) -> Fail
        let fake_128 = synth_multitone_plus_noise(44100, 3.0, 15_200.0, 0.5, false);
        let r_128 = spectral::analyze_spectrum(&fake_128, 44100, "flac");
        assert!(matches!(r_128.verdict, spectral::SpectralVerdict::Fail(ref m) if m.contains("FAKE_LOSSLESS_TRANSCODE")));

        // 5. ~19.8kHz cutoff (possible 320k MP3 transcode or lossy-beat master) -> Suspect
        let fake_320 = synth_multitone_plus_noise(44100, 3.0, 19_000.0, 0.5, false);
        let r_320 = spectral::analyze_spectrum(&fake_320, 44100, "flac");
        assert!(matches!(r_320.verdict, spectral::SpectralVerdict::Suspect(ref m) if m.contains("SUSPECT_19_8KHZ_CUTOFF")));

        // 6. Warm acoustic gentle rolloff -> Must NOT false-positive
        let acoustic = synth_multitone_plus_noise(44100, 3.0, 21_500.0, 0.5, true);
        let r_ac = spectral::analyze_spectrum(&acoustic, 44100, "flac");
        assert_eq!(r_ac.verdict, spectral::SpectralVerdict::Pass);

        // 7. Dark bass-heavy mix (~ -54 dBFS air above 16 kHz, not dead digital silence) -> Pass
        let base = synth_multitone_plus_noise(44100, 3.0, 15_200.0, 0.5, false);
        let mut dark = base.clone();
        let mut hf = 17_000.0_f32;
        while hf <= 21_500.0 {
            for (i, sample) in dark.iter_mut().enumerate() {
                let t = i as f32 / 44100.0;
                *sample += 0.00018 * (2.0 * PI * hf * t).sin();
            }
            hf += 350.0;
        }
        let r_dark = spectral::analyze_spectrum(&dark, 44100, "flac");
        assert_eq!(r_dark.verdict, spectral::SpectralVerdict::Pass);
    }

    #[test]
    fn dark_lossless_organic_rolloff_passes_as_soft_high_end() {
        // Gentle exponential roll-off from 6 kHz upward simulating a dark mix / acoustic ballad
        let sr = 44100u32;
        let n = (sr * 4) as usize;
        let mut out = vec![0.0_f64; n];
        let mut freq = 120.0_f64;
        let mut k = 1u32;
        while freq <= 21_500.0 {
            let weight = if freq <= 6_000.0 {
                1.0
            } else {
                // Smooth ~ -6 dB per 2.2 kHz organic rolloff
                (-((freq - 6_000.0) / 1_900.0)).exp()
            };
            for (i, sample) in out.iter_mut().enumerate() {
                let t = i as f64 / sr as f64;
                *sample += 0.04 * weight * (2.0 * std::f64::consts::PI * freq * t + k as f64).sin();
            }
            freq += 250.0;
            k += 1;
        }
        let sig: Vec<f32> = out.into_iter().map(|v| v as f32).collect();
        let res = spectral::analyze_spectrum(&sig, sr, "flac");
        assert_eq!(res.verdict, spectral::SpectralVerdict::Pass);
        assert!(res.soft_high_end, "expected soft_high_end = true, got {:?}", res.advisory_note);
        assert_eq!(
            res.advisory_note.as_deref(),
            Some("Soft high end (organic roll-off)")
        );
    }

    #[test]
    fn hard_16khz_brickwall_flagged_as_suspect_tier() {
        let dir = tempfile::tempdir().unwrap();
        let wav_path = dir.path().join("fake_128k.wav");
        let sig = synth_multitone_plus_noise(44100, 3.5, 15_200.0, 0.5, false);
        let peak = sig.iter().fold(0.0_f32, |m, &x| m.max(x.abs())).max(1e-6);
        let pcm: Vec<i32> = sig
            .iter()
            .map(|&s| ((s / peak) * 28000.0) as i32)
            .collect();
        write_wav_pcm(&wav_path, 44100, 16, &pcm);

        let report = audit_audio_file(&wav_path).unwrap();
        assert_eq!(report.recommended_quality_tier(), "suspect");
        assert!(matches!(report.verdict, VerdictKind::Fail | VerdictKind::Suspect));
        assert!(report.detected_cutoff_hz.is_some());
    }

    #[test]
    fn zero_padded_24bit_wav_is_detected() {
        let dir = tempfile::tempdir().unwrap();
        let wav_path = dir.path().join("fake24.wav");

        let floats = synth_multitone_plus_noise(44100, 1.5, 20_000.0, 0.4, false);
        let padded: Vec<i32> = floats
            .iter()
            .map(|&f| (((f * 30000.0) as i16) as i32) << 8)
            .collect();
        write_wav_pcm(&wav_path, 44100, 24, &padded);

        let report = audit_audio_file(&wav_path).unwrap();
        assert_eq!(report.verdict, VerdictKind::Fail);
        assert_eq!(report.fake_24bit, Some(true));
        assert!(report.reason.unwrap().contains("FAKE_24BIT_ZEROPADDED"));
    }

    #[test]
    fn true_24bit_wav_is_not_flagged_fake() {
        let dir = tempfile::tempdir().unwrap();
        let wav_path = dir.path().join("true24.wav");

        let floats = synth_multitone_plus_noise(44100, 1.5, 21_500.0, 0.4, false);
        let peak = floats.iter().fold(0.0_f32, |m, &x| m.max(x.abs())).max(1e-6);
        let mut lcg = 0x1234_5678_u32;
        let true24: Vec<i32> = floats
            .iter()
            .map(|&f| {
                // Full 24-bit amplitude with deterministic TPDF-like bottom-8-bit dither
                lcg = lcg.wrapping_mul(1664525).wrapping_add(1013904223);
                let dither = ((lcg >> 24) as i32) - 128;
                let base = ((f / peak) * 7_500_000.0) as i32;
                (base + dither).clamp(-8_388_607, 8_388_607)
            })
            .collect();
        write_wav_pcm(&wav_path, 44100, 24, &true24);

        let report = audit_audio_file(&wav_path).unwrap();
        assert_eq!(report.fake_24bit, Some(false));
        assert_eq!(report.verdict, VerdictKind::Pass);
        assert_eq!(report.recommended_quality_tier(), "hires_verified");
    }

    #[test]
    fn pure_rust_dr14_matches_expected_sine_and_dynamic_range() {
        let sr = 44100u32;

        // 1. Continuous sine wave -> DR14 = ~0.0 dB (sqrt(2) RMS scaling matches peak)
        let mut acc_sine = loudness::LoudnessAccumulator::new(1, sr);
        let sine: Vec<f32> = (0..(sr * 6))
            .map(|i| 0.5 * (2.0 * PI * 1000.0 * (i as f32) / (sr as f32)).sin())
            .collect();
        acc_sine.push_interleaved(&sine);
        let m_sine = acc_sine.finalize();
        let dr_sine = m_sine.dr_score.expect("sine DR14");
        assert!(dr_sine.abs() < 0.25, "expected DR14 ~0 dB for sine, got {}", dr_sine);
        assert!(m_sine.lufs.is_some());
        assert!(m_sine.true_peak_db.is_some());
        assert!(!m_sine.clipping_detected);

        // 2. Dynamic signal: 5 quiet/medium 3s blocks + 1 loud peak block with ~12 dB crest -> DR14 > 5 dB
        let mut acc_dyn = loudness::LoudnessAccumulator::new(1, sr);
        let mut dyn_sig = Vec::with_capacity((sr * 15) as usize);
        for b in 0..5 {
            let amp = if b == 2 || b == 3 { 0.85 } else { 0.20 };
            for i in 0..(sr * 3) {
                let t = i as f32 / sr as f32;
                // Modulated envelope creates clear peak-to-RMS dynamic headroom
                let env = if (i % (sr / 4)) < (sr / 40) { 1.0 } else { 0.15 };
                dyn_sig.push(amp * env * (2.0 * PI * 440.0 * t).sin());
            }
        }
        acc_dyn.push_interleaved(&dyn_sig);
        let m_dyn = acc_dyn.finalize();
        let dr_dyn = m_dyn.dr_score.expect("dynamic DR14");
        assert!(dr_dyn >= 5.0 && dr_dyn <= 16.0, "expected dynamic DR14 in [5, 16], got {}", dr_dyn);
        assert!(!m_dyn.loudest_window_starts.is_empty());

        // 3. Stereo dynamic track (2 channels) must never apply 10x decimal scaling
        let mut acc_stereo = loudness::LoudnessAccumulator::new(2, sr);
        let mut stereo_sig = Vec::with_capacity((sr * 15 * 2) as usize);
        for b in 0..5 {
            let amp = if b == 2 || b == 3 { 0.90 } else { 0.25 };
            for i in 0..(sr * 3) {
                let t = i as f32 / sr as f32;
                let env = if (i % (sr / 4)) < (sr / 50) { 1.0 } else { 0.14 };
                let s = amp * env * (2.0 * PI * 440.0 * t).sin();
                stereo_sig.push(s);
                stereo_sig.push(s * 0.95);
            }
        }
        acc_stereo.push_interleaved(&stereo_sig);
        let m_stereo = acc_stereo.finalize();
        let dr_stereo = m_stereo.dr_score.expect("stereo DR14");
        assert!(
            dr_stereo >= 7.0 && dr_stereo <= 18.0,
            "expected realistic stereo DR14 in [7, 18], got {}",
            dr_stereo
        );
        assert!(m_stereo.lufs.is_some());
    }

    #[test]
    fn composite_fingerprint_skip_cache_matches_and_invalidates() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("track.bin");
        let mut data = vec![0x42u8; 70_000];
        std::fs::write(&p, &data).unwrap();

        let fp1 = compute_file_fingerprint(&p).unwrap();
        assert!(is_fingerprint_match(
            fp1.file_size,
            fp1.mtime,
            Some(&fp1.first_64kb_hash),
            &fp1
        ));

        // Same file, missing cached hash -> miss
        assert!(!is_fingerprint_match(fp1.file_size, fp1.mtime, None, &fp1));

        // Mutate byte inside first 64KB (same size!) -> hash changes -> invalidated
        data[1234] = 0x99;
        std::fs::write(&p, &data).unwrap();
        let fp2 = compute_file_fingerprint(&p).unwrap();
        assert_ne!(fp1.first_64kb_hash, fp2.first_64kb_hash);
        assert!(!is_fingerprint_match(
            fp1.file_size,
            fp1.mtime,
            Some(&fp1.first_64kb_hash),
            &fp2
        ));

        // Change file size -> invalidated
        data.push(0x01);
        std::fs::write(&p, &data).unwrap();
        let fp3 = compute_file_fingerprint(&p).unwrap();
        assert_ne!(fp2.file_size, fp3.file_size);
        assert!(!is_fingerprint_match(
            fp2.file_size,
            fp2.mtime,
            Some(&fp2.first_64kb_hash),
            &fp3
        ));
    }
}
