use ebur128::{EbuR128, Mode};

/// Streaming ITU-R BS.1770-4 loudness (LUFS / LRA / 4x True Peak), clipping,
/// DC offset, pure-Rust DR14 dynamic range, and loudest-peak 3.0s window selector.
pub struct LoudnessAccumulator {
    ebu: Option<EbuR128>,
    channels: usize,
    sample_rate: u32,
    block_target_frames: usize,
    total_frames: usize,
    /// Per-channel current 3.0s block sum of squares and peak
    cur_sq_sum: Vec<f64>,
    cur_peak: Vec<f64>,
    cur_block_frames: usize,
    cur_block_start_frame: usize,
    /// Completed 3.0s blocks: (block_start_frame, per_ch_rms_sq_x2, per_ch_peak, short_term_lufs)
    blocks: Vec<DrBlock>,
    /// Per-channel running sum for DC offset and consecutive full-scale sample counter
    total_sum: Vec<f64>,
    consec_full_scale: Vec<u32>,
    clipping_samples: bool,
    /// Scratch buffer for interleaved f32 -> EbuR128 in 100ms chunks for short-term tracking
    pending_frames: usize,
}

#[derive(Debug, Clone)]
struct DrBlock {
    start_frame: usize,
    /// Scaled RMS = sqrt(2 * mean(x^2)) per channel (classic TT DR14 +3.01 dB normalization)
    rms_scaled: Vec<f64>,
    peak: Vec<f64>,
    /// EBU R128 short-term (3.0s) loudness at end of block, if available
    shortterm_lufs: Option<f64>,
}

#[derive(Debug, Clone, Default)]
pub struct LoudnessMetrics {
    pub lufs: Option<f32>,
    pub lra: Option<f32>,
    pub true_peak_db: Option<f32>,
    pub dr_score: Option<f32>,
    pub clipping_detected: bool,
    pub dc_offset: Option<f32>,
    /// Up to 5 distributed 3.0s loudest-peak window start indices (in mono frames)
    #[allow(dead_code)]
    pub loudest_window_starts: Vec<usize>,
}

impl LoudnessAccumulator {
    pub fn new(channels: usize, sample_rate: u32) -> Self {
        let ch = channels.max(1);
        let sr = sample_rate.max(1);
        let ebu = EbuR128::new(
            ch as u32,
            sr,
            Mode::I | Mode::S | Mode::LRA | Mode::TRUE_PEAK,
        )
        .ok();
        let block_target_frames = (sr as usize).saturating_mul(3).max(1);
        Self {
            ebu,
            channels: ch,
            sample_rate: sr,
            block_target_frames,
            total_frames: 0,
            cur_sq_sum: vec![0.0; ch],
            cur_peak: vec![0.0; ch],
            cur_block_frames: 0,
            cur_block_start_frame: 0,
            blocks: Vec::new(),
            total_sum: vec![0.0; ch],
            consec_full_scale: vec![0; ch],
            clipping_samples: false,
            pending_frames: 0,
        }
    }

    pub fn push_interleaved(&mut self, interleaved: &[f32]) {
        let ch = self.channels;
        let frames = interleaved.len() / ch;
        if frames == 0 {
            return;
        }

        if let Some(ebu) = self.ebu.as_mut() {
            let _ = ebu.add_frames_f32(&interleaved[..frames * ch]);
        }
        self.pending_frames += frames;

        for frame in interleaved.chunks_exact(ch) {
            for (c, &s_f32) in frame.iter().enumerate() {
                let s = s_f32 as f64;
                let abs_s = s.abs();
                self.cur_sq_sum[c] += s * s;
                if abs_s > self.cur_peak[c] {
                    self.cur_peak[c] = abs_s;
                }
                self.total_sum[c] += s;
                if abs_s >= 0.9999 {
                    self.consec_full_scale[c] = self.consec_full_scale[c].saturating_add(1);
                    if self.consec_full_scale[c] >= 3 {
                        self.clipping_samples = true;
                    }
                } else {
                    self.consec_full_scale[c] = 0;
                }
            }
            self.cur_block_frames += 1;
            self.total_frames += 1;

            if self.cur_block_frames >= self.block_target_frames {
                self.flush_current_block();
            }
        }
    }

    fn flush_current_block(&mut self) {
        if self.cur_block_frames == 0 {
            return;
        }
        let n = self.cur_block_frames as f64;
        let rms_scaled: Vec<f64> = self
            .cur_sq_sum
            .iter()
            .map(|&sq| (2.0 * sq / n).sqrt())
            .collect();
        let peak = self.cur_peak.clone();
        let shortterm_lufs = self
            .ebu
            .as_ref()
            .and_then(|ebu| ebu.loudness_shortterm().ok())
            .filter(|v| v.is_finite() && *v > -70.0);

        self.blocks.push(DrBlock {
            start_frame: self.cur_block_start_frame,
            rms_scaled,
            peak,
            shortterm_lufs,
        });

        self.cur_sq_sum.fill(0.0);
        self.cur_peak.fill(0.0);
        self.cur_block_frames = 0;
        self.cur_block_start_frame = self.total_frames;
        self.pending_frames = 0;
    }

    pub fn finalize(mut self) -> LoudnessMetrics {
        // Include trailing partial block only if no full blocks exist OR it's >= 1.0s long
        let min_tail = self.sample_rate as usize;
        if self.cur_block_frames > 0 && (self.blocks.is_empty() || self.cur_block_frames >= min_tail)
        {
            self.flush_current_block();
        }

        let (lufs, lra, true_peak_db) = if let Some(ebu) = self.ebu.as_ref() {
            let lufs = ebu
                .loudness_global()
                .ok()
                .filter(|v| v.is_finite() && *v > -70.0)
                .map(|v| v as f32);
            let lra = ebu
                .loudness_range()
                .ok()
                .filter(|v| v.is_finite() && *v >= 0.0)
                .map(|v| v as f32);
            let mut max_tp = 0.0_f64;
            let mut got_tp = false;
            for c in 0..self.channels {
                if let Ok(tp) = ebu.true_peak(c as u32) {
                    if tp.is_finite() && tp > 0.0 {
                        max_tp = max_tp.max(tp);
                        got_tp = true;
                    }
                }
            }
            let tp_db = if got_tp {
                Some((20.0 * max_tp.max(1e-12).log10()) as f32)
            } else {
                None
            };
            (lufs, lra, tp_db)
        } else {
            (None, None, None)
        };

        let dr_score = compute_dr14(&self.blocks, self.channels);
        let loudest_window_starts = select_loudest_windows(&self.blocks);

        let dc_offset = if self.total_frames > 0 {
            let max_dc = self
                .total_sum
                .iter()
                .map(|&s| (s / self.total_frames as f64).abs())
                .fold(0.0_f64, f64::max);
            Some(max_dc as f32)
        } else {
            None
        };

        let clipping_detected =
            self.clipping_samples || true_peak_db.map(|tp| tp > 0.0).unwrap_or(false);

        LoudnessMetrics {
            lufs,
            lra,
            true_peak_db,
            dr_score,
            clipping_detected,
            dc_offset,
            loudest_window_starts,
        }
    }
}

/// Classic TT Dynamic Range (DR14):
/// For each channel, sort 3.0s blocks by scaled RMS (`sqrt(2 * mean(x^2))`), take top 20%
/// loudest blocks' quadratic mean, and compare against the 2nd-highest block peak.
fn compute_dr14(blocks: &[DrBlock], channels: usize) -> Option<f32> {
    if blocks.is_empty() || channels == 0 {
        return None;
    }

    let mut ch_drs = Vec::with_capacity(channels);
    for c in 0..channels {
        let mut rms_vals: Vec<f64> = blocks
            .iter()
            .map(|b| b.rms_scaled[c])
            .filter(|v| v.is_finite() && *v > 1e-9)
            .collect();
        let mut peak_vals: Vec<f64> = blocks
            .iter()
            .map(|b| b.peak[c])
            .filter(|v| v.is_finite() && *v > 1e-9)
            .collect();
        if rms_vals.is_empty() || peak_vals.is_empty() {
            continue;
        }
        rms_vals.sort_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));
        peak_vals.sort_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));

        let top_n = ((rms_vals.len() as f64) * 0.2).ceil() as usize;
        let top_n = top_n.max(1).min(rms_vals.len());
        let mean_sq = rms_vals[..top_n].iter().map(|r| r * r).sum::<f64>() / (top_n as f64);
        let top_rms = mean_sq.sqrt();
        if top_rms <= 1e-9 {
            continue;
        }
        let ref_peak = if peak_vals.len() >= 2 {
            peak_vals[1]
        } else {
            peak_vals[0]
        };
        let dr = 20.0 * (ref_peak / top_rms).log10();
        if dr.is_finite() {
            ch_drs.push(dr.max(0.0));
        }
    }

    if ch_drs.is_empty() {
        None
    } else {
        Some((ch_drs.iter().sum::<f64>() / ch_drs.len() as f64) as f32)
    }
}

/// Selects the top 20% loudest 3.0s blocks (up to 5 distributed chorus-peak windows)
/// using EBU R128 short-term loudness when available, falling back to block RMS energy.
fn select_loudest_windows(blocks: &[DrBlock]) -> Vec<usize> {
    if blocks.is_empty() {
        return Vec::new();
    }
    let mut scored: Vec<(usize, f64)> = blocks
        .iter()
        .map(|b| {
            let energy = b
                .shortterm_lufs
                .unwrap_or_else(|| {
                    let mean_rms =
                        b.rms_scaled.iter().sum::<f64>() / (b.rms_scaled.len().max(1) as f64);
                    if mean_rms > 1e-9 {
                        20.0 * mean_rms.log10()
                    } else {
                        -120.0
                    }
                });
            (b.start_frame, energy)
        })
        .filter(|&(_, e)| e > -60.0)
        .collect();

    if scored.is_empty() {
        return Vec::new();
    }
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let target = (((blocks.len() as f64) * 0.2).ceil() as usize)
        .max(1)
        .min(5)
        .min(scored.len());
    scored.into_iter().take(target).map(|(s, _)| s).collect()
}
