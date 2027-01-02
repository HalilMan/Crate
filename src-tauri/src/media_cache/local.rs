use super::{LocalDetectedMedia, MediaKind};
use std::fs;
use std::path::{Path, PathBuf};

const LOCAL_ALBUM_CANDIDATES: [&str; 3] = ["cover.mp4", "cover.webm", "cover.gif"];
const LOCAL_ARTIST_CANDIDATES: [&str; 6] = [
    "banner.mp4",
    "banner.webm",
    "artist.mp4",
    "artist.webm",
    "banner.gif",
    "artist.gif",
];

pub fn classify_media_path(path: &Path) -> Option<(String, MediaKind)> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "mp4" | "m4v" => Some(("video/mp4".to_string(), MediaKind::Video)),
        "webm" => Some(("video/webm".to_string(), MediaKind::Video)),
        "gif" => Some(("image/gif".to_string(), MediaKind::Gif)),
        _ => None,
    }
}

fn find_matching_file_in_dir(dir: &Path, candidates: &[&str]) -> Option<LocalDetectedMedia> {
    if !dir.is_dir() {
        return None;
    }
    let entries: Vec<(String, PathBuf)> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.is_file() {
                let name = e.file_name().to_string_lossy().to_ascii_lowercase();
                Some((name, p))
            } else {
                None
            }
        })
        .collect();

    for cand in candidates {
        if let Some((_, path)) = entries.iter().find(|(name, _)| name == cand) {
            if let Some((mime, media_kind)) = classify_media_path(path) {
                if fs::metadata(path).map(|m| m.len() > 0).unwrap_or(false) {
                    return Some(LocalDetectedMedia {
                        path: path.clone(),
                        mime,
                        media_kind,
                    });
                }
            }
        }
    }
    None
}

/// Detect local animated/video cover inside an album folder without modifying any library files.
pub fn detect_local_album_media(album_folder: &Path) -> Option<LocalDetectedMedia> {
    find_matching_file_in_dir(album_folder, &LOCAL_ALBUM_CANDIDATES)
}

/// Detect local animated/video banner inside an artist folder without modifying any library files.
pub fn detect_local_artist_media(artist_folder: &Path) -> Option<LocalDetectedMedia> {
    find_matching_file_in_dir(artist_folder, &LOCAL_ARTIST_CANDIDATES)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use uuid::Uuid;

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("crate_media_test_{}_{}", label, Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn detects_local_album_and_artist_media_with_priority_and_without_mutating() {
        let album_dir = make_temp_dir("album");
        let artist_dir = make_temp_dir("artist");

        // Empty folders return None
        assert!(detect_local_album_media(&album_dir).is_none());
        assert!(detect_local_artist_media(&artist_dir).is_none());

        // Write cover.gif and cover.mp4 -> cover.mp4 should win priority
        fs::write(album_dir.join("cover.gif"), b"GIF89a...").unwrap();
        fs::write(album_dir.join("COVER.MP4"), b"\x00\x00\x00\x18ftypmp42").unwrap();
        let album_hit = detect_local_album_media(&album_dir).expect("should detect cover.mp4");
        assert_eq!(album_hit.mime, "video/mp4");
        assert_eq!(album_hit.media_kind, MediaKind::Video);

        // Zero-byte files are ignored; artist.mp4 detected when banner.mp4 is absent
        fs::write(artist_dir.join("banner.mp4"), b"").unwrap();
        fs::write(artist_dir.join("artist.webm"), b"\x1a\x45\xdf\xa3webm").unwrap();
        let artist_hit =
            detect_local_artist_media(&artist_dir).expect("should detect artist.webm");
        assert_eq!(artist_hit.mime, "video/webm");
        assert_eq!(artist_hit.media_kind, MediaKind::Video);

        let _ = fs::remove_dir_all(&album_dir);
        let _ = fs::remove_dir_all(&artist_dir);
    }
}
