use rustfft::{num_complex::Complex, FftPlanner};
use serde::{Deserialize, Serialize};
use std::f32::consts::PI;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum SpectralVerdict {
    Pass,
    Suspect(String),
    Fail(String),
}

#[derive(Debug, Clone)]
pub struct SpectralAnalysis {
    pub verdict: SpectralVerdict,
    pub detected_cutoff_hz: Option<f32>,
    pub cliff_drop_db: Option<f32>,
    pub upper_floor_db: Option<f32>,
    pub spectrum_bins_db: Vec<f32>,
    pub max_freq_hz: f32,
    pub upsampled: bool,
    pub soft_high_end: bool,
    pub advisory_note: Option<String>,
}

const FFT_SIZE: usize = 4096;
const HOP_SIZE: usize = 2048;

/// 4-term Blackman-Harris window (-92 dB highest sidelobe).
fn blackman_harris_window(n: usize) -> Vec<f32> {
    let a0 = 0.35875_f32;
    let a1 = 0.48829_f32;
    let a2 = 0.14128_f32;
    let a3 = 0.01168_f32;
    (0..n)
        .map(|i| {
            let x = 2.0 * PI * (i as f32) / (n as f32);
            a0 - a1 * x.cos() + a2 * (2.0 * x).cos() - a3 * (3.0 * x).cos()
        })
        .collect()
}

fn band_power_db(power_slice: &[f64], ref_power: f64) -> f32 {
    if power_slice.is_empty() {
        return -120.0;
    }
    let mean_p = power_slice.iter().sum::<f64>() / (power_slice.len() as f64);
    let norm = (mean_p / ref_power).max(1e-14);
    (10.0 * norm.log10()) as f32
}

/// Computes top 20% loudest 3.0s window starts (up to 5 distributed windows) from mono PCM
/// when precomputed EBU R128 short-term windows are not passed in.
#[cfg(test)]
fn pick_loudest_fallback_windows(mono_samples: &[f32], sample_rate: u32) -> Vec<usize> {
    let block_len = (sample_rate as usize).saturating_mul(3).max(FFT_SIZE);
    if mono_samples.len() <= block_len {
        return vec![0];
    }
    let mut blocks: Vec<(usize, f32)> = Vec::new();
    let mut start = 0usize;
    while start + FFT_SIZE <= mono_samples.len() {
        let end = (start + block_len).min(mono_samples.len());
        let slice = &mono_samples[start..end];
        let rms = (slice.iter().map(|s| s * s).sum::<f32>() / slice.len().max(1) as f32).sqrt();
        if rms >= 0.002 {
            blocks.push((start, rms));
        }
        start += block_len;
    }
    if blocks.is_empty() {
        return Vec::new();
    }
    blocks.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let take = (((blocks.len() as f64) * 0.2).ceil() as usize)
        .max(1)
        .min(5)
        .min(blocks.len());
    blocks.into_iter().take(take).map(|(s, _)| s).collect()
}

/// Measures whether a suspicious shelf displays codec-like flat empty shelf & sharp brickwall slope
/// (consistent with MP3 576-sample PQMF or AAC 1024-sample MDCT lapped-transform hard lowpass).
/// Returns `(is_hard_brickwall, drop_db, slope_db_per_khz, shelf_floor_db, codec_periodicity)`.
fn evaluate_brickwall_and_shelf(
    avg_power: &[f64],
    ref_power: f64,
    bin_for_hz: impl Fn(f32) -> usize,
    below_lo: f32,
    below_hi: f32,
    above_lo: f32,
    above_hi: f32,
    nyquist: f32,
    max_above_db: f32,
    min_drop_db: f32,
    min_slope_db_per_khz: f32,
) -> Option<(f32, f32, f32, bool)> {
    if above_lo >= nyquist - 250.0 {
        return None;
    }
    let b0 = bin_for_hz(below_lo);
    let b1 = bin_for_hz(below_hi).max(b0 + 1);
    let a0 = bin_for_hz(above_lo);
    let a1 = bin_for_hz(above_hi.min(nyquist - 150.0)).max(a0 + 1);
    if a1 <= a0 {
        return None;
    }

    let lvl_below = band_power_db(&avg_power[b0..b1], ref_power);
    let lvl_above = band_power_db(&avg_power[a0..a1], ref_power);
    let drop = lvl_below - lvl_above;
    let span_khz = ((above_lo - below_hi).max(400.0)) / 1000.0;
    let slope_db_per_khz = drop / span_khz;

    if lvl_below <= -65.0 || lvl_above > max_above_db || drop < min_drop_db {
        return None;
    }

    // Check shelf consistency: split upper band into sub-bands and verify energy stays
    // uniformly suppressed (dead empty shelf) rather than gently decaying organic air.
    let sub_len = (a1 - a0).max(1);
    let third = (sub_len / 3).max(1);
    let shelf_early = band_power_db(&avg_power[a0..(a0 + third).min(a1)], ref_power);
    let shelf_late = band_power_db(&avg_power[a1.saturating_sub(third)..a1], ref_power);
    let shelf_is_flat_empty = shelf_early <= max_above_db + 3.0 && shelf_late <= max_above_db + 4.0;

    let hard_cliff = slope_db_per_khz >= min_slope_db_per_khz && shelf_is_flat_empty;
    Some((drop, lvl_above, slope_db_per_khz, hard_cliff))
}

/// Checks for subtle frame-boundary energy modulation characteristic of MP3 (576-sample PQMF)
/// or AAC (1024-sample MDCT) lapped transform coding in the high band (10..16 kHz).
fn has_codec_frame_periodicity_segment(seg: &[f32], sample_rate: u32) -> bool {
    if sample_rate < 44_100 || seg.len() < 16_384 {
        return false;
    }
    let analyze_len = (sample_rate as usize * 2).min(seg.len());
    let seg = &seg[..analyze_len];
    // High-pass first difference emphasizes subband pre-echo / block-switching edges
    let mut hp_env = Vec::with_capacity(seg.len() / 64);
    for chunk in seg.chunks_exact(64) {
        let mut e = 0.0_f64;
        for w in chunk.windows(2) {
            let d = (w[1] - w[0]) as f64;
            e += d * d;
        }
        hp_env.push(e.sqrt());
    }
    let mean = hp_env.iter().sum::<f64>() / (hp_env.len().max(1) as f64);
    if mean <= 1e-6 {
        return false;
    }
    let ac = |lag: usize| -> f64 {
        if lag == 0 || lag >= hp_env.len() {
            return 0.0;
        }
        let mut num = 0.0_f64;
        let mut den = 0.0_f64;
        for i in 0..(hp_env.len() - lag) {
            let a = hp_env[i] - mean;
            let b = hp_env[i + lag] - mean;
            num += a * b;
            den += a * a;
        }
        if den <= 1e-12 {
            0.0
        } else {
            num / den
        }
    };
    // 576 / 64 = 9 (MP3 granule); 1024 / 64 = 16 (AAC MDCT frame); compare against off-grid neighbors
    let mp3_peak = ac(9) - 0.5 * (ac(8) + ac(10));
    let aac_peak = ac(16) - 0.5 * (ac(15) + ac(17));
    mp3_peak > 0.14 || aac_peak > 0.14
}

#[cfg(test)]
pub fn analyze_spectrum(mono_samples: &[f32], sample_rate: u32, codec: &str) -> SpectralAnalysis {
    analyze_spectrum_with_windows(mono_samples, sample_rate, codec, None)
}

#[cfg(test)]
pub fn analyze_spectrum_with_windows(
    mono_samples: &[f32],
    sample_rate: u32,
    codec: &str,
    loudest_window_starts: Option<&[usize]>,
) -> SpectralAnalysis {
    let fallback_windows;
    let window_starts: &[usize] = match loudest_window_starts {
        Some(w) if !w.is_empty() => w,
        _ => {
            fallback_windows = pick_loudest_fallback_windows(mono_samples, sample_rate);
            &fallback_windows
        }
    };

    let slice_len = (FFT_SIZE * 4).min(mono_samples.len());
    let slices: Vec<&[f32]> = if mono_samples.len() < FFT_SIZE {
        Vec::new()
    } else {
        window_starts
            .iter()
            .map(|&win_start| {
                let start = win_start.min(mono_samples.len().saturating_sub(slice_len));
                &mono_samples[start..start + slice_len]
            })
            .collect()
    };

    let periodicity_seg = if mono_samples.len() >= 44_100 {
        let window_start = mono_samples.len() / 3;
        let analyze_len =
            (sample_rate as usize * 2).min(mono_samples.len().saturating_sub(window_start));
        &mono_samples[window_start..window_start + analyze_len]
    } else {
        &[]
    };

    analyze_spectrum_slices(&slices, periodicity_seg, sample_rate, codec)
}

/// Analyzes spectrum directly from the bounded streaming reservoir (up to 5 loudest 3.0s blocks
/// plus a single 2.0s mid-track periodicity slice) without buffering full-file PCM.
pub fn analyze_spectrum_from_reservoir(
    loudest_blocks: &[Vec<f32>],
    mid_track_mono: &[f32],
    sample_rate: u32,
    codec: &str,
) -> SpectralAnalysis {
    let slices: Vec<&[f32]> = loudest_blocks
        .iter()
        .filter(|b| b.len() >= FFT_SIZE)
        .map(|b| {
            let slice_len = (FFT_SIZE * 4).min(b.len());
            &b[..slice_len]
        })
        .collect();
    analyze_spectrum_slices(&slices, mid_track_mono, sample_rate, codec)
}

fn analyze_spectrum_slices(
    slices: &[&[f32]],
    periodicity_seg: &[f32],
    sample_rate: u32,
    codec: &str,
) -> SpectralAnalysis {
    let nyquist = sample_rate as f32 / 2.0;
    let half_bins = FFT_SIZE / 2;

    if slices.is_empty() {
        return SpectralAnalysis {
            verdict: SpectralVerdict::Pass,
            detected_cutoff_hz: None,
            cliff_drop_db: None,
            upper_floor_db: None,
            spectrum_bins_db: vec![-90.0; 128],
            max_freq_hz: nyquist,
            upsampled: false,
            soft_high_end: false,
            advisory_note: None,
        };
    }

    let window = blackman_harris_window(FFT_SIZE);
    let mut planner = FftPlanner::<f32>::new();
    let fft = planner.plan_fft_forward(FFT_SIZE);

    let mut avg_power = vec![0.0_f64; half_bins];
    let mut frames_counted = 0usize;

    for &slice in slices {
        if slice.len() < FFT_SIZE {
            continue;
        }

        let rms: f32 =
            (slice.iter().map(|s| s * s).sum::<f32>() / slice.len().max(1) as f32).sqrt();
        if rms < 0.002 {
            continue;
        }

        let mut pos = 0usize;
        while pos + FFT_SIZE <= slice.len() {
            let mut buf: Vec<Complex<f32>> = (0..FFT_SIZE)
                .map(|i| Complex::new(slice[pos + i] * window[i], 0.0))
                .collect();
            fft.process(&mut buf);
            for (b, c) in buf.iter().take(half_bins).enumerate() {
                avg_power[b] += c.norm_sqr() as f64;
            }
            frames_counted += 1;
            pos += HOP_SIZE;
        }
    }

    if frames_counted == 0 {
        return SpectralAnalysis {
            verdict: SpectralVerdict::Pass,
            detected_cutoff_hz: None,
            cliff_drop_db: None,
            upper_floor_db: None,
            spectrum_bins_db: vec![-90.0; 128],
            max_freq_hz: nyquist,
            upsampled: false,
            soft_high_end: false,
            advisory_note: None,
        };
    }

    let hz_per_bin = sample_rate as f32 / FFT_SIZE as f32;
    let bin_for_hz = |hz: f32| -> usize {
        ((hz / hz_per_bin).round() as usize).min(half_bins - 1)
    };

    // Track's own spectral peak reference in 100Hz..10kHz (never an arbitrary fixed dB floor)
    let ref_lo = bin_for_hz(100.0);
    let ref_hi = bin_for_hz(10_000.0).max(ref_lo + 1);
    let ref_power = avg_power[ref_lo..ref_hi]
        .iter()
        .copied()
        .fold(1e-18_f64, f64::max);

    let spectrum_db: Vec<f32> = avg_power
        .iter()
        .map(|&p| {
            let norm = (p / ref_power).max(1e-14);
            (10.0 * norm.log10()) as f32
        })
        .collect();

    // Downsample to 128 UI bins for MasteringCertificateModal
    let mut ui_bins = Vec::with_capacity(128);
    for i in 0..128 {
        let b0 = (i * half_bins) / 128;
        let b1 = (((i + 1) * half_bins) / 128).max(b0 + 1).min(half_bins);
        let peak = spectrum_db[b0..b1]
            .iter()
            .copied()
            .fold(-120.0_f32, f32::max);
        ui_bins.push(peak);
    }

    let is_lossless = matches!(codec, "flac" | "wav" | "alac" | "aiff");
    if !is_lossless {
        return SpectralAnalysis {
            verdict: SpectralVerdict::Pass,
            detected_cutoff_hz: None,
            cliff_drop_db: None,
            upper_floor_db: None,
            spectrum_bins_db: ui_bins,
            max_freq_hz: nyquist,
            upsampled: false,
            soft_high_end: false,
            advisory_note: None,
        };
    }

    // Measure highest frequency remaining within ~65 dB of the track's own spectral peak
    let mut effective_top_hz = 0.0_f32;
    let smooth_bins = 4usize;
    for b in (ref_lo..half_bins.saturating_sub(smooth_bins)).rev() {
        let band_db = band_power_db(&avg_power[b..b + smooth_bins], ref_power);
        if band_db >= -65.0 {
            effective_top_hz = ((b + smooth_bins) as f32) * hz_per_bin;
            break;
        }
    }

    // 1. Upsampled sample-rate check (>= 48 kHz container brickwalling at 22.05 kHz / 44.1 kHz Nyquist)
    if sample_rate > 48_000 {
        if let Some((drop, floor, _slope, true)) = evaluate_brickwall_and_shelf(
            &avg_power,
            ref_power,
            bin_for_hz,
            18_000.0,
            21_200.0,
            22_600.0,
            nyquist - 1000.0,
            nyquist,
            -68.0,
            26.0,
            10.0,
        ) {
            return SpectralAnalysis {
                verdict: SpectralVerdict::Fail(
                    "FAKE_HIRES_UPSAMPLE: Container is >48kHz, but spectrum brickwalls at ~22.05 kHz (44.1kHz Nyquist)"
                        .to_string(),
                ),
                detected_cutoff_hz: Some(22_050.0),
                cliff_drop_db: Some(drop),
                upper_floor_db: Some(floor),
                spectrum_bins_db: ui_bins,
                max_freq_hz: nyquist,
                upsampled: true,
                soft_high_end: false,
                advisory_note: None,
            };
        }
    } else if sample_rate == 48_000 {
        // Strict dead-shelf check at 44.1 kHz Nyquist inside a 48 kHz container (avoid native 48k master rolloff)
        if let Some((drop, floor, _slope, true)) = evaluate_brickwall_and_shelf(
            &avg_power,
            ref_power,
            bin_for_hz,
            19_200.0,
            21_400.0,
            22_250.0,
            23_750.0,
            nyquist,
            -76.0,
            36.0,
            22.0,
        ) {
            return SpectralAnalysis {
                verdict: SpectralVerdict::Suspect(
                    "UPSAMPLED_44_1_IN_48KHZ: Hard brickwall shelf right at 22.05 kHz inside 48 kHz container"
                        .to_string(),
                ),
                detected_cutoff_hz: Some(22_050.0),
                cliff_drop_db: Some(drop),
                upper_floor_db: Some(floor),
                spectrum_bins_db: ui_bins,
                max_freq_hz: nyquist,
                upsampled: true,
                soft_high_end: false,
                advisory_note: None,
            };
        }
    }

    // 2. Hard brickwall ~16 kHz cutoff (128kbps MP3 transcode into lossless container)
    if let Some((drop, floor, slope, hard_cliff)) = evaluate_brickwall_and_shelf(
        &avg_power,
        ref_power,
        bin_for_hz,
        13_500.0,
        15_400.0,
        16_800.0,
        21_500.0,
        nyquist,
        -72.0,
        30.0,
        14.0,
    ) {
        let codec_lattice = has_codec_frame_periodicity_segment(periodicity_seg, sample_rate);
        if hard_cliff || (codec_lattice && drop >= 30.0 && floor <= -70.0) {
            return SpectralAnalysis {
                verdict: SpectralVerdict::Fail(format!(
                    "FAKE_LOSSLESS_TRANSCODE: Sharp ~16kHz brickwall ({:.1} dB/kHz slope, likely 128k MP3 transcode)",
                    slope
                )),
                detected_cutoff_hz: Some(16_000.0),
                cliff_drop_db: Some(drop),
                upper_floor_db: Some(floor),
                spectrum_bins_db: ui_bins,
                max_freq_hz: nyquist,
                upsampled: false,
                soft_high_end: false,
                advisory_note: None,
            };
        }
    }

    // 3. Suspect ~19.8 kHz cutoff (possible 320k transcode or lossy-beat master)
    // Require corroborating sharp brickwall + empty digital shelf (or PQMF/MDCT frame periodicity)
    // so dark/warm organic lossless mixes never trigger false Suspect flags.
    if let Some((drop, floor, slope, hard_cliff)) = evaluate_brickwall_and_shelf(
        &avg_power,
        ref_power,
        bin_for_hz,
        17_200.0,
        19_000.0,
        20_700.0,
        22_000.0,
        nyquist,
        -62.0,
        26.0,
        12.0,
    ) {
        let codec_lattice = has_codec_frame_periodicity_segment(periodicity_seg, sample_rate);
        if hard_cliff || (codec_lattice && floor <= -62.0) {
            return SpectralAnalysis {
                verdict: SpectralVerdict::Suspect(format!(
                    "SUSPECT_19_8KHZ_CUTOFF: Sharp ~19.8kHz cutoff ({:.1} dB/kHz slope; possible 320k transcode or lossy-beat master — review or approve)",
                    slope
                )),
                detected_cutoff_hz: Some(19_800.0),
                cliff_drop_db: Some(drop),
                upper_floor_db: Some(floor),
                spectrum_bins_db: ui_bins,
                max_freq_hz: nyquist,
                upsampled: false,
                soft_high_end: false,
                advisory_note: None,
            };
        }
    }

    // Organic soft/dark roll-off check: highest frequency within 65 dB of peak is below 19.5 kHz,
    // yet there is NO hard brickwall cliff or codec lattice -> Verified Lossless with calm note.
    let soft_high_end = effective_top_hz > 1_000.0 && effective_top_hz < 19_500.0;
    let advisory_note = if soft_high_end {
        Some("Soft high end (organic roll-off)".to_string())
    } else {
        None
    };

    SpectralAnalysis {
        verdict: SpectralVerdict::Pass,
        detected_cutoff_hz: None,
        cliff_drop_db: None,
        upper_floor_db: None,
        spectrum_bins_db: ui_bins,
        max_freq_hz: nyquist,
        upsampled: false,
        soft_high_end,
        advisory_note,
    }
}
