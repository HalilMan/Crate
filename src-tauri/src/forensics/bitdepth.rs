/// Checks whether a declared >=24-bit file is actually a 16-bit source zero-padded into 24/32 bits.
/// Returns `true` if fake zero-padded 24-bit is detected.
pub fn is_zero_padded_24bit(bit_depth: Option<u32>, lsb_zero_ratio: Option<f64>) -> bool {
    if bit_depth.unwrap_or(0) < 24 {
        return false;
    }
    match lsb_zero_ratio {
        Some(ratio) => ratio > 0.999,
        None => false,
    }
}

/// Returns explicit Option<bool> fake_24bit status for >=24-bit containers:
/// Some(true) when >99.9% zeroed bottom 8 bits, Some(false) when verified real LSB/dither floor,
/// None for <24-bit or insufficient non-silent samples.
pub fn classify_fake_24bit(bit_depth: Option<u32>, lsb_zero_ratio: Option<f64>) -> Option<bool> {
    if bit_depth.unwrap_or(0) < 24 {
        return None;
    }
    lsb_zero_ratio.map(|ratio| ratio > 0.999)
}
