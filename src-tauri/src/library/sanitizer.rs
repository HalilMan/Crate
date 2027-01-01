use anyhow::{Context, Result};
use std::path::{Path, PathBuf};

const WINDOWS_RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub fn sanitize_windows_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let mapped = match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => ' ',
            c if c.is_control() => ' ',
            c => c,
        };
        out.push(mapped);
    }

    // Neutralize any path-traversal dot sequences ("..") and dot-only segments.
    while out.contains("..") {
        out = out.replace("..", ".");
    }
    let collapsed = out
        .split_whitespace()
        .filter(|tok| !tok.chars().all(|c| c == '.'))
        .collect::<Vec<_>>()
        .join(" ");

    let mut safe = collapsed
        .trim_matches(|c| c == '.' || c == ' ')
        .to_string();

    if safe.chars().count() > 120 {
        safe = safe
            .chars()
            .take(120)
            .collect::<String>()
            .trim_matches(|c| c == '.' || c == ' ')
            .to_string();
    }

    if safe.is_empty() {
        return "Unknown".to_string();
    }

    let upper = safe.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or("").trim();
    if WINDOWS_RESERVED.contains(&stem) {
        format!("_{}", safe)
    } else {
        safe
    }
}

/// Strictly sanitizes a file extension to lowercase ASCII alphanumeric characters (1..=10 chars).
pub fn sanitize_audio_extension(raw_ext: &str) -> String {
    let cleaned: String = raw_ext
        .trim()
        .trim_start_matches('.')
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .take(10)
        .collect();
    if cleaned.is_empty() {
        "flac".to_string()
    } else {
        cleaned
    }
}

/// Verifies that `candidate` resolves canonically inside `root` (preventing symlink or traversal escapes).
pub fn verify_canonical_containment(root: &Path, candidate: &Path) -> Result<PathBuf> {
    let canon_root = std::fs::canonicalize(root)
        .with_context(|| format!("canonicalize library root {:?}", root))?;
    let canon_candidate = std::fs::canonicalize(candidate)
        .with_context(|| format!("canonicalize target path {:?}", candidate))?;
    if !canon_candidate.starts_with(&canon_root) {
        anyhow::bail!(
            "Path escapes library root: {:?} is outside {:?}",
            canon_candidate,
            canon_root
        );
    }
    Ok(canon_candidate)
}

pub(crate) fn canonical_folder_key(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Resolves an existing album subdirectory under `artist_dir` using a case-insensitive
/// normalized match so `Heaven Knows` locks onto an existing `Heaven knows` folder.
pub fn resolve_existing_album_dir(artist_dir: &Path, album: &str) -> Option<String> {
    let sanitized = sanitize_windows_component(album);
    let target_key = canonical_folder_key(&sanitized);
    if target_key.is_empty() {
        return None;
    }

    let entries = std::fs::read_dir(artist_dir).ok()?;
    let mut fuzzy_match: Option<String> = None;
    for entry in entries.flatten() {
        if let Ok(ft) = entry.file_type() {
            if !ft.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            if name.eq_ignore_ascii_case(&sanitized) {
                return Some(name);
            }
            if fuzzy_match.is_none() && canonical_folder_key(&name) == target_key {
                fuzzy_match = Some(name);
            }
        }
    }

    fuzzy_match
}

/// Resolves an artist folder name against existing directories in `library_root`
/// so `MF DOOM` maps to `MFDOOM` and `Tyler, The Creator` maps cleanly without duplicates.
pub fn resolve_existing_artist_dir(library_root: &Path, artist: &str) -> String {
    let sanitized = sanitize_windows_component(artist);
    let target_key = canonical_folder_key(&sanitized);
    if target_key.is_empty() {
        return sanitized;
    }

    if let Ok(entries) = std::fs::read_dir(library_root) {
        for entry in entries.flatten() {
            if let Ok(ft) = entry.file_type() {
                if !ft.is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                if name.eq_ignore_ascii_case(&sanitized) || canonical_folder_key(&name) == target_key
                {
                    return name;
                }
            }
        }
    }

    sanitized
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_windows_chars_and_trailing_dots() {
        assert_eq!(sanitize_windows_component("Tyler: The/Creator?"), "Tyler The Creator");
        assert_eq!(sanitize_windows_component("Mr. Morale... "), "Mr. Morale");
        assert_eq!(sanitize_windows_component("Pz'"), "Pz'");
        assert_eq!(sanitize_windows_component("CON"), "_CON");
    }

    #[test]
    fn neutralizes_ntfs_reserved_ads_traversal_unc_and_trailing_dots() {
        assert_eq!(sanitize_windows_component("CON.flac"), "_CON.flac");
        assert_eq!(sanitize_windows_component("aux"), "_aux");
        assert_eq!(sanitize_windows_component("LPT9.mp3"), "_LPT9.mp3");
        assert_eq!(sanitize_windows_component("COM1 .flac"), "_COM1 .flac");

        let ads = sanitize_windows_component("evil.flac:ads");
        assert!(!ads.contains(':'), "ADS colon must be removed: {}", ads);

        let trav = sanitize_windows_component(r"..\..\escape.flac");
        assert!(!trav.contains(".."), "traversal dots must be removed: {}", trav);
        assert!(!trav.contains('\\'), "backslashes must be removed: {}", trav);
        assert_eq!(trav, "escape.flac");

        let unc = sanitize_windows_component(r"\\server\share");
        assert!(!unc.starts_with('\\'), "UNC prefix must be removed: {}", unc);
        assert!(!unc.contains('\\'), "UNC slashes must be removed: {}", unc);
        assert_eq!(unc, "server share");

        let dots = sanitize_windows_component("track.name...  ");
        assert!(!dots.ends_with('.'), "trailing dots must be stripped: {}", dots);
        assert_eq!(dots, "track.name");

        assert_eq!(sanitize_windows_component("..."), "Unknown");
        assert_eq!(sanitize_audio_extension("flac:ads"), "flac");
        assert_eq!(sanitize_audio_extension("..mp3"), "mp3");

        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let inside = root.path().join("Artist").join("Album");
        std::fs::create_dir_all(&inside).unwrap();
        assert!(verify_canonical_containment(root.path(), &inside).is_ok());
        assert!(verify_canonical_containment(root.path(), outside.path()).is_err());
    }

    #[test]
    fn resolves_existing_artist_folder_case_and_spaces() {
        let dir = std::env::temp_dir().join(format!("mm_sanitizer_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("MFDOOM")).unwrap();
        std::fs::create_dir_all(dir.join("Tyler, The Creator")).unwrap();

        assert_eq!(resolve_existing_artist_dir(&dir, "MF DOOM"), "MFDOOM");
        assert_eq!(
            resolve_existing_artist_dir(&dir, "tyler the creator"),
            "Tyler, The Creator"
        );
        assert_eq!(resolve_existing_artist_dir(&dir, "New Artist?"), "New Artist");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
