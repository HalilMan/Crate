use crate::forensics::{ForensicsReport, VerdictKind};

pub const DR_REGRESSION_EPSILON: f32 = 0.5;

#[derive(Debug, Clone, PartialEq)]
pub struct CandidateQualityScore {
    /// 2 = ok / no_md5_crc_ok (or clean pass without integrity failure)
    /// 1 = suspect without explicit integrity error
    /// 0 = corrupt / md5_mismatch / truncated
    pub integrity_rank: u8,
    /// 2 = verified Pass (including organic soft_high_end)
    /// 1 = Suspect
    /// 0 = Fail (fake transcode / MP3-in-FLAC / corrupt)
    pub authenticity_rank: u8,
    /// 4 = genuine 24-bit+ / >48kHz Hi-Res
    /// 3 = genuine 16-bit CD lossless
    /// 2 = lossless container flagged fake_24bit or upsampled
    /// 1 = lossy (MP3/AAC/OGG/Opus/M4A)
    pub format_tier: u8,
    pub dr_score: Option<f32>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SwapDecision {
    Accept { reason: String },
    Reject { reason: String, is_fake_strike: bool },
}

fn is_lossless_codec_name(codec: &str) -> bool {
    matches!(
        codec.trim().to_ascii_lowercase().as_str(),
        "flac" | "wav" | "alac" | "aiff"
    )
}

pub fn score_forensics_report(report: &ForensicsReport) -> CandidateQualityScore {
    let integrity_rank = match report.integrity_status.as_deref() {
        Some("corrupt") | Some("md5_mismatch") | Some("truncated") => 0,
        Some("ok") | Some("no_md5_crc_ok") => 2,
        _ => match report.verdict {
            VerdictKind::Pass => 2,
            VerdictKind::Suspect => 1,
            VerdictKind::Fail => 0,
        },
    };

    let authenticity_rank = match report.verdict {
        VerdictKind::Fail => 0,
        VerdictKind::Suspect => 1,
        VerdictKind::Pass => 2,
    };

    let is_lossless = is_lossless_codec_name(&report.codec);
    let format_tier = if !is_lossless {
        1
    } else if report.fake_24bit == Some(true) || report.upsampled == Some(true) {
        2
    } else if report.bit_depth.unwrap_or(16) >= 24 || report.sample_rate.unwrap_or(44100) > 48000 {
        4
    } else {
        3
    };

    CandidateQualityScore {
        integrity_rank,
        authenticity_rank,
        format_tier,
        dr_score: report.dr_score,
    }
}

/// Strictly compares existing `Candidate A` against newly downloaded `Candidate B`:
/// 1. Integrity (`ok` / `no_md5_crc_ok` > `corrupt` / `md5_mismatch` / `truncated`)
/// 2. Forensic Authenticity (clean Pass / `soft_high_end` > `suspect` / fake transcode)
/// 3. True Bit-Depth / Sample Rate / Format Tier (true 24-bit > fake 24-bit / upsampled; lossless > lossy)
/// 4. Dynamic Range (`dr_score` on equal tier)
pub fn evaluate_swap_matrix(
    existing_a: &ForensicsReport,
    incoming_b: &ForensicsReport,
) -> SwapDecision {
    let a = score_forensics_report(existing_a);
    let b = score_forensics_report(incoming_b);

    // 1. Integrity check
    if b.integrity_rank < a.integrity_rank {
        let status = incoming_b
            .integrity_status
            .as_deref()
            .unwrap_or("corrupt");
        return SwapDecision::Reject {
            reason: format!(
                "Swap rejected: incoming file failed integrity ({}) vs clean existing copy",
                status
            ),
            is_fake_strike: true,
        };
    }
    if b.integrity_rank > a.integrity_rank {
        return SwapDecision::Accept {
            reason: "Accepted: incoming file restores clean integrity over damaged existing copy"
                .to_string(),
        };
    }

    // 2. Forensic Authenticity check
    if b.authenticity_rank < a.authenticity_rank {
        let detail = incoming_b
            .reason
            .as_deref()
            .unwrap_or("suspect/fake transcode");
        let is_fake = incoming_b.verdict == VerdictKind::Fail;
        return SwapDecision::Reject {
            reason: format!(
                "Swap rejected: incoming candidate failed forensic authenticity ({}) vs clean existing copy",
                detail
            ),
            is_fake_strike: is_fake,
        };
    }
    if b.authenticity_rank > a.authenticity_rank {
        return SwapDecision::Accept {
            reason: "Accepted: incoming file has higher forensic authenticity than existing copy"
                .to_string(),
        };
    }

    // 3. True Bit-Depth / Sample Rate / Format Tier
    if b.format_tier < a.format_tier {
        let fake_hi_res = incoming_b.fake_24bit == Some(true) || incoming_b.upsampled == Some(true);
        let reason = if fake_hi_res {
            "Swap rejected: incoming candidate is zero-padded/upsampled fake hi-res vs genuine existing master".to_string()
        } else {
            format!(
                "Swap rejected: incoming format tier ({}) is strictly worse than existing copy ({})",
                incoming_b.codec.to_uppercase(),
                existing_a.codec.to_uppercase()
            )
        };
        return SwapDecision::Reject {
            reason,
            is_fake_strike: fake_hi_res,
        };
    }
    if b.format_tier > a.format_tier {
        return SwapDecision::Accept {
            reason: format!(
                "Accepted: genuine quality upgrade ({} -> {})",
                existing_a.codec.to_uppercase(),
                incoming_b.codec.to_uppercase()
            ),
        };
    }

    // 4. Dynamic Range preservation on equal tier
    if let (Some(dr_a), Some(dr_b)) = (a.dr_score, b.dr_score) {
        if dr_b + DR_REGRESSION_EPSILON < dr_a {
            return SwapDecision::Reject {
                reason: format!(
                    "Swap rejected: incoming master is more compressed (DR {:.1} vs existing DR {:.1}), preserving higher dynamic range",
                    dr_b, dr_a
                ),
                is_fake_strike: false,
            };
        }
        if dr_b > dr_a + DR_REGRESSION_EPSILON {
            return SwapDecision::Accept {
                reason: format!(
                    "Accepted: improved dynamic range on equal format tier (DR {:.1} -> DR {:.1})",
                    dr_a, dr_b
                ),
            };
        }
    }

    SwapDecision::Accept {
        reason: "Accepted: incoming candidate meets or exceeds existing track quality".to_string(),
    }
}

#[allow(clippy::too_many_arguments)]
pub fn build_baseline_report_from_db_row(
    codec: &str,
    bit_depth: Option<i64>,
    sample_rate: Option<i64>,
    integrity_status: Option<&str>,
    dr_score: Option<f64>,
    fake_24bit: bool,
    upsampled: bool,
    soft_high_end: bool,
    quality_tier: &str,
) -> ForensicsReport {
    let verdict = match integrity_status {
        Some("corrupt") | Some("md5_mismatch") | Some("truncated") => VerdictKind::Fail,
        _ if quality_tier == "suspect" => VerdictKind::Suspect,
        _ => VerdictKind::Pass,
    };
    ForensicsReport {
        verdict,
        codec: codec.to_ascii_lowercase(),
        bit_depth: bit_depth.map(|v| v as u32),
        sample_rate: sample_rate.map(|v| v as u32),
        integrity_status: integrity_status.map(str::to_string),
        dr_score: dr_score.map(|v| v as f32),
        fake_24bit: Some(fake_24bit),
        upsampled: Some(upsampled),
        soft_high_end: Some(soft_high_end),
        ..Default::default()
    }
}

pub fn is_19_8khz_suspect_flac(report: &ForensicsReport) -> bool {
    report.verdict == VerdictKind::Suspect
        && report
            .reason
            .as_deref()
            .map(|r| r.contains("SUSPECT_19_8KHZ_CUTOFF"))
            .unwrap_or(false)
        && report.codec.eq_ignore_ascii_case("flac")
        && report.bit_depth.unwrap_or(16) == 16
        && report.sample_rate.unwrap_or(44100) <= 48_000
}

pub fn should_defer_19_8_suspect_for_consensus(
    report: &ForensicsReport,
    forensics_mode: &str,
    explicit_pick: bool,
    has_more_candidates: bool,
    same_cutoff_peers: usize,
) -> bool {
    forensics_mode.eq_ignore_ascii_case("smart")
        && !explicit_pick
        && has_more_candidates
        && is_19_8khz_suspect_flac(report)
        && same_cutoff_peers < 2
}

pub fn apply_smart_19_8_policy(
    report: &mut ForensicsReport,
    forensics_mode: &str,
    same_cutoff_peers: usize,
) -> bool {
    if !forensics_mode.eq_ignore_ascii_case("smart") || !is_19_8khz_suspect_flac(report) {
        return false;
    }
    if report.md5_valid == Some(true) || same_cutoff_peers >= 2 {
        report.verdict = VerdictKind::Pass;
        report.reason = Some("Master roll-off ~19.8 kHz (verified FLAC)".to_string());
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smart_19_8_policy_accepts_verified_or_consensus_and_strict_pauses() {
        let base_report = || ForensicsReport {
            verdict: VerdictKind::Suspect,
            reason: Some(
                "SUSPECT_19_8KHZ_CUTOFF: Sharp ~19.8kHz cutoff (possible 320k transcode or lossy-beat master, review or approve)"
                    .to_string(),
            ),
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            md5_valid: Some(true),
            zero_padded_ratio: None,
            detected_cutoff_hz: Some(19_800.0),
            cliff_drop_db: Some(30.0),
            upper_floor_db: Some(-78.0),
            spectrum_bins_db: vec![-90.0; 128],
            max_freq_hz: 22_050.0,
            ..Default::default()
        };

        // Smart mode + MD5 OK -> auto-imported with soft advisory note
        let mut r1 = base_report();
        assert!(apply_smart_19_8_policy(&mut r1, "smart", 1));
        assert_eq!(r1.verdict, VerdictKind::Pass);
        assert!(r1.reason.as_deref().unwrap_or("").contains("Master roll-off ~19.8 kHz"));

        // Smart mode + unverified MD5 + 2 agreeing peers -> auto-imported
        let mut r2 = base_report();
        r2.md5_valid = None;
        assert!(!apply_smart_19_8_policy(&mut r2, "smart", 1));
        assert!(apply_smart_19_8_policy(&mut r2, "smart", 2));
        assert_eq!(r2.verdict, VerdictKind::Pass);

        // Strict mode pauses ~19.8kHz as Suspect even with MD5 OK
        let mut r3 = base_report();
        assert!(!apply_smart_19_8_policy(&mut r3, "strict", 3));
        assert_eq!(r3.verdict, VerdictKind::Suspect);

        // Consensus deferral: Smart mode + 1st peer without MD5 + more candidates -> defer to check 2nd peer
        let mut r4 = base_report();
        r4.md5_valid = None;
        assert!(should_defer_19_8_suspect_for_consensus(&r4, "smart", false, true, 1));
        assert!(!should_defer_19_8_suspect_for_consensus(&r4, "smart", true, true, 1));
        assert!(!should_defer_19_8_suspect_for_consensus(&r4, "smart", false, false, 1));
        assert!(!should_defer_19_8_suspect_for_consensus(&r4, "strict", false, true, 1));
    }

    #[test]
    fn swap_matrix_rejects_corrupt_fake_transcode_fake_24bit_and_lower_dr() {
        // 1. Corrupt Candidate B rejected against clean Candidate A
        let clean_flac = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            dr_score: Some(9.0),
            ..Default::default()
        };
        let corrupt_flac = ForensicsReport {
            verdict: VerdictKind::Fail,
            codec: "flac".to_string(),
            bit_depth: Some(24),
            sample_rate: Some(96000),
            integrity_status: Some("corrupt".to_string()),
            ..Default::default()
        };
        match evaluate_swap_matrix(&clean_flac, &corrupt_flac) {
            SwapDecision::Reject { is_fake_strike, .. } => assert!(is_fake_strike),
            other => panic!("expected corrupt reject, got {:?}", other),
        }

        // 2. Fake MP3-in-FLAC rejected against clean 320k MP3
        let clean_mp3 = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "mp3".to_string(),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            ..Default::default()
        };
        let fake_flac = ForensicsReport {
            verdict: VerdictKind::Fail,
            reason: Some("FAKE_TRANSCODE: hard 16kHz shelf".to_string()),
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            ..Default::default()
        };
        match evaluate_swap_matrix(&clean_mp3, &fake_flac) {
            SwapDecision::Reject { is_fake_strike, .. } => assert!(is_fake_strike),
            other => panic!("expected fake transcode reject, got {:?}", other),
        }
        // Genuine soft_high_end FLAC beats clean MP3
        let soft_flac = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("no_md5_crc_ok".to_string()),
            soft_high_end: Some(true),
            ..Default::default()
        };
        assert!(matches!(
            evaluate_swap_matrix(&clean_mp3, &soft_flac),
            SwapDecision::Accept { .. }
        ));

        // 3. True 24-bit beats zero-padded fake 24-bit (even if verdict were Pass)
        let true_24 = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(24),
            sample_rate: Some(96000),
            integrity_status: Some("ok".to_string()),
            fake_24bit: Some(false),
            upsampled: Some(false),
            dr_score: Some(10.0),
            ..Default::default()
        };
        let padded_24 = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(24),
            sample_rate: Some(96000),
            integrity_status: Some("ok".to_string()),
            fake_24bit: Some(true),
            ..Default::default()
        };
        match evaluate_swap_matrix(&true_24, &padded_24) {
            SwapDecision::Reject { is_fake_strike, .. } => assert!(is_fake_strike),
            other => panic!("expected fake 24-bit reject, got {:?}", other),
        }

        // 4. Higher DR wins equal-tier tie (and lower DR is rejected without fake strike)
        let brickwalled_flac = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            dr_score: Some(5.0),
            ..Default::default()
        };
        let dynamic_flac = ForensicsReport {
            verdict: VerdictKind::Pass,
            codec: "flac".to_string(),
            bit_depth: Some(16),
            sample_rate: Some(44100),
            integrity_status: Some("ok".to_string()),
            dr_score: Some(11.0),
            ..Default::default()
        };
        match evaluate_swap_matrix(&dynamic_flac, &brickwalled_flac) {
            SwapDecision::Reject {
                is_fake_strike,
                reason,
            } => {
                assert!(!is_fake_strike, "DR regression must not count as fake strike");
                assert!(reason.contains("dynamic range"));
            }
            other => panic!("expected brickwalled DR reject, got {:?}", other),
        }
        assert!(matches!(
            evaluate_swap_matrix(&brickwalled_flac, &dynamic_flac),
            SwapDecision::Accept { .. }
        ));
    }
}
