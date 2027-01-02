use crate::catalog::types::{
    CatalogAlbumResult, CatalogArtistResult, CatalogSearchResponse, CatalogTrackResult,
};
use crate::missing::diff::normalize_title;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

/// Validates that a remote artist portrait URL is an actual portrait rather than
/// Deezer's empty/default silhouette placeholder (MD5 of `""` = `d41d8cd98f00b204e9800998ecf8427e`).
pub fn is_valid_artist_portrait_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("d41d8cd98f00b204e9800998ecf8427e")
        || lower.contains("/images/artist//")
        || lower.contains("default_artist")
        || lower.contains("placeholder")
    {
        return false;
    }
    lower.starts_with("https://") || lower.starts_with("http://")
}

pub fn pick_deezer_artist_portrait(
    picture_xl: Option<String>,
    picture_big: Option<String>,
    picture_medium: Option<String>,
) -> Option<String> {
    [picture_xl, picture_big, picture_medium]
        .into_iter()
        .flatten()
        .find(|u| is_valid_artist_portrait_url(u))
}

pub fn is_extra_release_title(title: &str) -> bool {
    static PAREN_RE: OnceLock<Regex> = OnceLock::new();
    static PHRASE_RE: OnceLock<Regex> = OnceLock::new();
    let paren = PAREN_RE.get_or_init(|| {
        Regex::new(r"(?i)(\(\s*[^)]*\b(remix(es)?|instrumental(s)?|live|acapella|a cappella|karaoke|sped up|slowed|commentary)\b[^)]*\)|\[\s*[^\]]*\b(remix(es)?|instrumental(s)?|live|acapella|a cappella|karaoke|sped up|slowed|commentary)\b[^\]]*\])").unwrap()
    });
    let phrase = PHRASE_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(remixes|remix album|instrumentals|live at|live from|live in)\b").unwrap()
    });
    paren.is_match(title) || phrase.is_match(title)
}

fn canonical_suffix_paren_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\s*[\(\[]\s*(single|ep|super\s+deluxe|digital\s+deluxe|deluxe(\s+edition)?|explicit|clean|bonus(\s+tracks?)?|complete(\s+edition)?|expanded(\s+edition)?|extended(\s+edition)?|anniversary(\s+edition)?|special(\s+edition)?|collector'?s?(\s+edition)?|remaster(ed)?)\s*[\)\]]").unwrap()
    })
}

fn canonical_suffix_tail_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\s*[-–—]\s*(single|ep|super\s+deluxe|digital\s+deluxe|deluxe(\s+edition)?|explicit|clean|bonus(\s+tracks?)?|complete(\s+edition)?|expanded(\s+edition)?|extended(\s+edition)?)\s*$").unwrap()
    })
}

/// Beets-style lexical normalization for release deduplication & local matching:
/// strips trailing ` - Single`, ` - EP`, `(Deluxe)`, `(Deluxe Edition)`, `[Explicit]`,
/// `(Explicit)`, `(Bonus Tracks)`, `[Clean]`, `(Complete)`, and featured credits while
/// preserving meaningful variant markers like `[Instrumental]` or `[Remix]`.
pub fn canonical_release_title(title: &str) -> String {
    let mut cur = title.trim().to_string();
    for _ in 0..4 {
        let next = canonical_suffix_tail_regex().replace_all(&cur, "").to_string();
        let next2 = canonical_suffix_paren_regex().replace_all(&next, " ").to_string();
        if next2.trim() == cur.trim() {
            break;
        }
        cur = next2;
    }
    normalize_title(&cur)
}

pub fn has_single_title_suffix(title: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)(?:\s*[-–—]\s*single|\s*[\(\[]\s*single\s*[\)\]])\s*$").unwrap()
    });
    re.is_match(title.trim())
}

pub fn has_ep_title_suffix(title: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)(?:\s*[-–—]\s*ep|\s*[\(\[]\s*ep\s*[\)\]])\s*$").unwrap()
    });
    re.is_match(title.trim())
}

pub fn is_remix_or_instrumental_title(title: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)\b(remix(es)?|instrumental(s)?)\b").unwrap()
    });
    re.is_match(title)
}

/// Strict release-type classifier shared across iTunes, Deezer, and Local Library:
/// - Releases with `1-3` tracks OR title ending in `- Single` / `(Single)` -> `"single"`.
/// - Releases tagged `Remix` or `Instrumental` with `<= 5` tracks -> `"single"` (1-3) or `"ep"` (4-5)
///   so they stay in `Singles & EPs` and NEVER pollute studio `Albums`.
/// - Releases ending in `- EP` / `(EP)` or with `4-6` tracks -> `"ep"`.
/// - Full-length extras (`> 5` tracks remix/instrumental/live/compilation) -> `"compilation"`.
pub fn classify_release_type(
    title: &str,
    provider_type: Option<&str>,
    track_count: Option<i64>,
) -> String {
    if has_single_title_suffix(title) {
        return "single".to_string();
    }
    if let Some(n) = track_count.filter(|&c| c > 0) {
        if n <= 3 {
            return "single".to_string();
        }
        if is_remix_or_instrumental_title(title) && n <= 5 {
            return "ep".to_string();
        }
    }
    if has_ep_title_suffix(title) {
        return "ep".to_string();
    }
    let prov = provider_type
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if prov == "single" {
        return "single".to_string();
    }
    if prov == "ep" {
        return "ep".to_string();
    }
    if is_extra_release_title(title) || prov == "compilation" || prov == "compile" {
        // Short unknown-track-count remixes/instrumentals stay in Singles & EPs rather than Albums.
        if is_remix_or_instrumental_title(title) && track_count.is_none() {
            return "single".to_string();
        }
        return "compilation".to_string();
    }
    match track_count.filter(|&c| c > 0) {
        Some(n) if n <= 3 => "single".to_string(),
        Some(n) if n <= 6 => "ep".to_string(),
        _ => "album".to_string(),
    }
}

pub(super) fn normalize_record_type(raw: Option<&str>, nb_tracks: Option<i64>) -> String {
    classify_release_type("", raw, nb_tracks)
}

pub(super) fn s_is_non_studio(sec: &[String]) -> bool {
    let set: HashSet<String> = sec.iter().map(|s| s.to_ascii_lowercase()).collect();
    set.contains("compilation") || set.contains("live") || set.contains("remix")
}

/// Classify an iTunes collection result into `"album" | "ep" | "single" | "compilation"`.
pub fn classify_itunes_collection_type(
    title: &str,
    collection_type: Option<&str>,
    track_count: Option<i64>,
) -> String {
    classify_release_type(title, collection_type, track_count)
}

fn release_dedupe_key(title: &str) -> String {
    canonical_release_title(title)
}

fn strip_display_release_suffix(title: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)\s*[-–—]\s*(single|ep)\s*$").unwrap()
    });
    re.replace(title.trim(), "").trim().to_string()
}

fn merge_two_album_entries(existing: &mut CatalogAlbumResult, incoming: CatalogAlbumResult) {
    let incoming_tracks = incoming.track_count.unwrap_or(0);
    let existing_tracks = existing.track_count.unwrap_or(0);
    let incoming_has_clean_title = !has_single_title_suffix(&incoming.title) && !has_ep_title_suffix(&incoming.title);
    let existing_has_clean_title = !has_single_title_suffix(&existing.title) && !has_ep_title_suffix(&existing.title);

    // Choose richer entry as primary while preserving IDs & metadata from BOTH sides:
    // 1. Real remote provider beats placeholder "local" entry (while keeping local_album_id/owned_tracks)
    // 2. Significantly higher track count wins (e.g. Deluxe/complete edition over stripped entry)
    // 3. Explicit edition beats clean edition when track counts are equal
    // 4. Non-empty cover artwork beats missing artwork
    let incoming_is_richer = if existing.provider == "local" && incoming.provider != "local" {
        true
    } else if incoming.provider == "local" && existing.provider != "local" {
        false
    } else if incoming_tracks > existing_tracks && (incoming.explicit || !existing.explicit || incoming_tracks >= existing_tracks + 2) {
        true
    } else if existing_tracks > incoming_tracks {
        false
    } else if !existing.explicit && incoming.explicit {
        true
    } else if existing.explicit && !incoming.explicit {
        false
    } else if existing.cover_url.is_none() && incoming.cover_url.is_some() {
        true
    } else {
        false
    };

    let (mut primary, secondary) = if incoming_is_richer {
        (incoming, existing.clone())
    } else {
        (existing.clone(), incoming)
    };

    // Always preserve BOTH iTunes/Apple Music and Deezer identifiers on the merged release.
    if primary.itunes_collection_id.is_none() {
        primary.itunes_collection_id = secondary.itunes_collection_id.or_else(|| {
            if secondary.provider == "itunes" {
                Some(secondary.id.clone())
            } else {
                None
            }
        });
    }
    if primary.apple_music_url.is_none() {
        primary.apple_music_url = secondary.apple_music_url;
    }
    if primary.deezer_id.is_none() {
        primary.deezer_id = secondary.deezer_id.or_else(|| {
            if secondary.provider == "deezer" {
                Some(secondary.id.clone())
            } else {
                None
            }
        });
    }
    if primary.local_album_id.is_none() {
        primary.local_album_id = secondary.local_album_id;
    }
    primary.owned_tracks = primary.owned_tracks.max(secondary.owned_tracks);
    if primary.track_count.unwrap_or(0) <= 0 {
        primary.track_count = secondary.track_count;
    } else if let Some(sec_tc) = secondary.track_count {
        if sec_tc > primary.track_count.unwrap_or(0) {
            primary.track_count = Some(sec_tc);
        }
    }
    if primary.release_date.is_none() {
        primary.release_date = secondary.release_date;
    }
    if primary.cover_url.is_none() {
        primary.cover_url = secondary.cover_url;
    }
    if !primary.explicit && secondary.explicit {
        primary.explicit = true;
    }

    // Re-classify release type using BOTH titles so `- Single` info is never lost even when
    // we clean up the display title (`ALL RED - Single` + `ALL RED` -> title `ALL RED`, type `single`).
    let either_single = has_single_title_suffix(&primary.title)
        || has_single_title_suffix(&secondary.title)
        || primary.release_type == "single"
        || secondary.release_type == "single";
    let merged_type = classify_release_type(
        &primary.title,
        Some(if either_single { "single" } else { primary.release_type.as_str() }),
        primary.track_count,
    );
    primary.release_type = merged_type;

    // Prefer cleaner display title without trailing " - Single" / " - EP" when both refer to the same release
    if !incoming_has_clean_title || !existing_has_clean_title {
        let cleaned = strip_display_release_suffix(&primary.title);
        if !cleaned.is_empty() {
            primary.title = cleaned;
        }
    }

    *existing = primary;
}

/// Strictly bucket releases into `(albums, eps, singles, extras)` without allowing
/// 1-3 track singles or short (`<= 5` track) Remix/Instrumental releases to pollute `Albums`.
pub fn bucket_artist_releases(
    all_releases: Vec<CatalogAlbumResult>,
) -> (
    Vec<CatalogAlbumResult>,
    Vec<CatalogAlbumResult>,
    Vec<CatalogAlbumResult>,
    Vec<CatalogAlbumResult>,
) {
    let mut albums = Vec::new();
    let mut eps = Vec::new();
    let mut singles = Vec::new();
    let mut extras = Vec::new();

    for mut alb in all_releases {
        alb.release_type =
            classify_release_type(&alb.title, Some(&alb.release_type), alb.track_count);
        match alb.release_type.as_str() {
            "album" => albums.push(alb),
            "ep" => eps.push(alb),
            "single" => singles.push(alb),
            _ => extras.push(alb),
        }
    }

    (albums, eps, singles, extras)
}

/// Deduplicate and merge releases across iTunes (primary) and Deezer (parallel supplemental).
/// Uses Beets-style canonical normalization (`ALL RED` + `ALL RED - Single` -> 1 release),
/// keeps the richer entry, and preserves BOTH `itunes_collection_id`/`apple_music_url` and `deezer_id`.
pub fn merge_artist_releases(
    itunes_releases: Vec<CatalogAlbumResult>,
    deezer_releases: Vec<CatalogAlbumResult>,
) -> Vec<CatalogAlbumResult> {
    let mut merged: HashMap<String, CatalogAlbumResult> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for mut alb in itunes_releases {
        alb.release_type =
            classify_release_type(&alb.title, Some(&alb.release_type), alb.track_count);
        let key = release_dedupe_key(&alb.title);
        if key.is_empty() {
            continue;
        }
        match merged.get_mut(&key) {
            None => {
                order.push(key.clone());
                merged.insert(key, alb);
            }
            Some(existing) => {
                merge_two_album_entries(existing, alb);
            }
        }
    }

    for mut dz in deezer_releases {
        dz.release_type =
            classify_release_type(&dz.title, Some(&dz.release_type), dz.track_count);
        let key = release_dedupe_key(&dz.title);
        if key.is_empty() {
            continue;
        }
        match merged.get_mut(&key) {
            None => {
                order.push(key.clone());
                merged.insert(key, dz);
            }
            Some(existing) => {
                merge_two_album_entries(existing, dz);
            }
        }
    }

    order
        .into_iter()
        .filter_map(|k| merged.remove(&k))
        .collect()
}

/// Deduplicate search album results across artists using `(norm_artist, canonical_release_title)`.
pub fn dedupe_search_albums(albums: Vec<CatalogAlbumResult>) -> Vec<CatalogAlbumResult> {
    let mut merged: HashMap<String, CatalogAlbumResult> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for mut alb in albums {
        alb.release_type =
            classify_release_type(&alb.title, Some(&alb.release_type), alb.track_count);
        let key = format!(
            "{}::{}",
            normalize_title(&alb.artist_name),
            canonical_release_title(&alb.title)
        );
        if key == "::" {
            continue;
        }
        match merged.get_mut(&key) {
            None => {
                order.push(key.clone());
                merged.insert(key, alb);
            }
            Some(existing) => {
                merge_two_album_entries(existing, alb);
            }
        }
    }

    order
        .into_iter()
        .filter_map(|k| merged.remove(&k))
        .collect()
}

/// Merge progressive search snapshots (e.g. Chunk 1 Local + Chunk 2 Deezer + Chunk 3 iTunes)
/// without duplicates, upgrading local artist portraits whenever a verified remote portrait arrives.
pub fn merge_search_snapshots(
    query: &str,
    base: CatalogSearchResponse,
    incoming: CatalogSearchResponse,
) -> CatalogSearchResponse {
    // 1. Merge artists (deduped by normalized name; prefer real remote portrait over missing/placeholder)
    let mut artist_map: HashMap<String, CatalogArtistResult> = HashMap::new();
    let mut artist_order: Vec<String> = Vec::new();
    for art in base.artists.into_iter().chain(incoming.artists.into_iter()) {
        let key = normalize_title(&art.name);
        if key.is_empty() {
            continue;
        }
        match artist_map.get_mut(&key) {
            None => {
                artist_order.push(key.clone());
                artist_map.insert(key, art);
            }
            Some(existing) => {
                let incoming_local_banner = art
                    .image_url
                    .as_deref()
                    .filter(|u| u.starts_with("/api/v1/artwork/artist/"))
                    .map(str::to_string);
                let incoming_remote_portrait = art
                    .image_url
                    .as_deref()
                    .filter(|u| is_valid_artist_portrait_url(u))
                    .map(str::to_string);
                let existing_has_local_banner = existing
                    .image_url
                    .as_deref()
                    .map(|u| u.starts_with("/api/v1/artwork/artist/"))
                    .unwrap_or(false);
                let existing_has_valid_portrait = existing_has_local_banner
                    || existing
                        .image_url
                        .as_deref()
                        .map(is_valid_artist_portrait_url)
                        .unwrap_or(false);

                // Prefer real catalog provider/ID over local placeholder while retaining local linkage
                if existing.provider == "local" && art.provider != "local" {
                    existing.provider = art.provider;
                    existing.id = art.id;
                }
                if existing.local_artist_id.is_none() {
                    existing.local_artist_id = art.local_artist_id;
                }
                existing.in_library = existing.in_library || art.in_library;
                existing.track_discography = existing.track_discography || art.track_discography;
                if existing.nb_fan.is_none() {
                    existing.nb_fan = art.nb_fan;
                }
                // Explicit local `artist.jpg` banner (`/api/v1/artwork/artist/...`) always takes
                // priority over remote Deezer portraits (which can be album covers), matching ArtistDetailPage.
                if let Some(banner_url) = incoming_local_banner {
                    existing.image_url = Some(banner_url);
                } else if !existing_has_local_banner && !existing_has_valid_portrait {
                    if let Some(remote_img) = incoming_remote_portrait {
                        existing.image_url = Some(remote_img);
                    }
                }
            }
        }
    }
    let mut artists: Vec<CatalogArtistResult> = artist_order
        .into_iter()
        .filter_map(|k| artist_map.remove(&k))
        .collect();
    artists.truncate(12);

    // 2. Merge albums via Beets-style canonical deduplication
    let mut combined_albums = base.albums;
    combined_albums.extend(incoming.albums);
    let mut albums = dedupe_search_albums(combined_albums);
    albums.truncate(20);

    // 3. Merge tracks (deduped by local_track_id or `(norm_artist, norm_title, norm_album)`)
    let mut track_map: HashMap<String, CatalogTrackResult> = HashMap::new();
    let mut track_order: Vec<String> = Vec::new();
    for tr in base.tracks.into_iter().chain(incoming.tracks.into_iter()) {
        let key = format!(
            "{}::{}",
            normalize_title(&tr.artist_name),
            normalize_title(&tr.title)
        );
        if key == "::" {
            continue;
        }
        match track_map.get_mut(&key) {
            None => {
                track_order.push(key.clone());
                track_map.insert(key, tr);
            }
            Some(existing) => {
                if existing.provider == "local" && tr.provider != "local" {
                    let keep_local_id = existing.local_track_id;
                    let keep_tier = existing.local_quality_tier.clone();
                    let keep_codec = existing.local_codec.clone();
                    *existing = tr;
                    if existing.local_track_id.is_none() {
                        existing.local_track_id = keep_local_id;
                        existing.local_quality_tier = keep_tier;
                        existing.local_codec = keep_codec;
                    }
                } else {
                    if existing.local_track_id.is_none() {
                        existing.local_track_id = tr.local_track_id;
                        existing.local_quality_tier = tr.local_quality_tier;
                        existing.local_codec = tr.local_codec;
                    }
                    if existing.preview_url.is_none() {
                        existing.preview_url = tr.preview_url;
                    }
                    if existing.cover_url.is_none() {
                        existing.cover_url = tr.cover_url;
                    }
                    if existing.rank.is_none() {
                        existing.rank = tr.rank;
                    }
                }
            }
        }
    }
    let mut tracks: Vec<CatalogTrackResult> = track_order
        .into_iter()
        .filter_map(|k| track_map.remove(&k))
        .collect();
    tracks.truncate(25);

    CatalogSearchResponse {
        query: query.to_string(),
        corrected_query: incoming.corrected_query.or(base.corrected_query),
        artists,
        albums,
        tracks,
        url_intent: incoming.url_intent.or(base.url_intent),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::itunes::{self, upscale_itunes_artwork_600};
    use crate::catalog::types::{encode_ndjson_line, SearchStreamChunk};
    #[test]
    fn classifies_remix_instrumental_and_live_titles_as_extras() {
        assert!(is_extra_release_title("to hell with it (Remixes)"));
        assert!(is_extra_release_title("Heaven Knows (Remix)"));
        assert!(is_extra_release_title("Fancy That [Instrumental]"));
        assert!(is_extra_release_title("Live at Royal Albert Hall"));
        assert!(is_extra_release_title("Concert (Live)"));

        assert!(!is_extra_release_title("to hell with it"));
        assert!(!is_extra_release_title("Fancy That"));
        assert!(!is_extra_release_title("Fancy Some More"));
        assert!(!is_extra_release_title("Live Forever"));
    }

    #[test]
    fn itunes_lookup_parser_and_deezer_merge_retain_both_provider_ids() {
        let sample = r#"{
            "resultCount": 3,
            "results": [
                {
                    "wrapperType": "artist",
                    "artistId": 442122051,
                    "artistName": "Frank Ocean",
                    "artistLinkUrl": "https://music.apple.com/us/artist/frank-ocean/442122051"
                },
                {
                    "wrapperType": "collection",
                    "artistId": 442122051,
                    "collectionId": 1146195596,
                    "artistName": "Frank Ocean",
                    "collectionName": "Blonde",
                    "collectionType": "Album",
                    "collectionViewUrl": "https://music.apple.com/us/album/blonde/1146195596",
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/a/100x100bb.jpg",
                    "releaseDate": "2016-08-20T07:00:00Z",
                    "trackCount": 17,
                    "collectionExplicitness": "explicit"
                },
                {
                    "wrapperType": "collection",
                    "artistId": 442122051,
                    "collectionId": 1146195999,
                    "artistName": "Frank Ocean",
                    "collectionName": "Blonde",
                    "collectionType": "Album",
                    "collectionViewUrl": "https://music.apple.com/us/album/blonde-clean/1146195999",
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/b/100x100bb.jpg",
                    "releaseDate": "2016-08-20T07:00:00Z",
                    "trackCount": 17,
                    "collectionExplicitness": "cleaned"
                }
            ]
        }"#;

        let (artist, collections) =
            itunes::parse_itunes_artist_lookup(sample).expect("parse itunes lookup");
        assert_eq!(artist.unwrap().artist_id, Some(442122051));
        assert_eq!(collections.len(), 2);

        let it_releases: Vec<CatalogAlbumResult> = collections
            .into_iter()
            .map(|c| CatalogAlbumResult {
                provider: "itunes".to_string(),
                id: c.collection_id.unwrap().to_string(),
                title: c.collection_name.unwrap(),
                artist_id: c.artist_id.unwrap().to_string(),
                artist_name: c.artist_name.unwrap(),
                cover_url: upscale_itunes_artwork_600(c.artwork_url100.as_deref()),
                release_type: classify_itunes_collection_type(
                    "Blonde",
                    c.collection_type.as_deref(),
                    c.track_count,
                ),
                release_date: c.release_date.map(|d| d[..10].to_string()),
                track_count: c.track_count,
                explicit: c.collection_explicitness.as_deref() == Some("explicit"),
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: c.collection_id.map(|v| v.to_string()),
                apple_music_url: c.collection_view_url,
                deezer_id: None,
                fans: None,
            })
            .collect();

        let dz_releases = vec![
            CatalogAlbumResult {
                provider: "deezer".to_string(),
                id: "13825210".to_string(),
                title: "Blonde".to_string(),
                artist_id: "4495513".to_string(),
                artist_name: "Frank Ocean".to_string(),
                cover_url: Some("https://cdn-images.dzcdn.net/blonde.jpg".to_string()),
                release_type: "album".to_string(),
                release_date: Some("2016-08-20".to_string()),
                track_count: Some(17),
                explicit: true,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: None,
                apple_music_url: None,
                deezer_id: Some("13825210".to_string()),
                fans: None,
            },
            CatalogAlbumResult {
                provider: "deezer".to_string(),
                id: "99988877".to_string(),
                title: "Endless (Underground Drop)".to_string(),
                artist_id: "4495513".to_string(),
                artist_name: "Frank Ocean".to_string(),
                cover_url: Some("https://cdn-images.dzcdn.net/endless.jpg".to_string()),
                release_type: "album".to_string(),
                release_date: Some("2016-08-19".to_string()),
                track_count: Some(18),
                explicit: false,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: None,
                apple_music_url: None,
                deezer_id: Some("99988877".to_string()),
                fans: None,
            },
        ];

        let merged = merge_artist_releases(it_releases, dz_releases);
        assert_eq!(merged.len(), 2);

        let blonde = &merged[0];
        assert!(blonde.explicit, "explicit edition must win over clean");
        assert_eq!(blonde.itunes_collection_id.as_deref(), Some("1146195596"));
        assert_eq!(
            blonde.apple_music_url.as_deref(),
            Some("https://music.apple.com/us/album/blonde/1146195596")
        );
        assert_eq!(blonde.deezer_id.as_deref(), Some("13825210"));
        assert_eq!(
            blonde.cover_url.as_deref(),
            Some("https://is1-ssl.mzstatic.com/image/thumb/a/600x600bb.jpg")
        );

        let endless = &merged[1];
        assert_eq!(endless.provider, "deezer");
        assert_eq!(endless.deezer_id.as_deref(), Some("99988877"));
    }

    #[test]
    fn canonical_dedupe_and_strict_bucketing_fix_carti_and_che_bugs() {
        let it_all_red = CatalogAlbumResult {
            provider: "itunes".to_string(),
            id: "1767879100".to_string(),
            title: "ALL RED - Single".to_string(),
            artist_id: "982372505".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: Some("https://is1-ssl.mzstatic.com/allred/600x600bb.jpg".to_string()),
            release_type: classify_itunes_collection_type("ALL RED - Single", Some("Album"), Some(1)),
            release_date: Some("2024-09-13".to_string()),
            track_count: Some(1),
            explicit: true,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: Some("1767879100".to_string()),
            apple_music_url: Some("https://music.apple.com/us/album/all-red-single/1767879100".to_string()),
            deezer_id: None,
            fans: None,
        };
        let dz_all_red = CatalogAlbumResult {
            provider: "deezer".to_string(),
            id: "643018721".to_string(),
            title: "ALL RED".to_string(),
            artist_id: "75491".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: Some("https://cdn-images.dzcdn.net/allred.jpg".to_string()),
            release_type: classify_release_type("ALL RED", Some("single"), Some(1)),
            release_date: Some("2024-09-13".to_string()),
            track_count: Some(1),
            explicit: true,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: None,
            apple_music_url: None,
            deezer_id: Some("643018721".to_string()),
            fans: None,
        };
        let timeless_inst = CatalogAlbumResult {
            provider: "itunes".to_string(),
            id: "1771000001".to_string(),
            title: "Timeless [Instrumental] - Single".to_string(),
            artist_id: "982372505".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: None,
            release_type: classify_itunes_collection_type(
                "Timeless [Instrumental] - Single",
                Some("Album"),
                Some(1),
            ),
            release_date: Some("2024-09-27".to_string()),
            track_count: Some(1),
            explicit: false,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: Some("1771000001".to_string()),
            apple_music_url: None,
            deezer_id: None,
            fans: None,
        };
        let summer_remix = CatalogAlbumResult {
            provider: "itunes".to_string(),
            id: "1771000002".to_string(),
            title: "Summer Bummer [Remix] - Single".to_string(),
            artist_id: "982372505".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: None,
            release_type: classify_itunes_collection_type(
                "Summer Bummer [Remix] - Single",
                Some("Album"),
                Some(2),
            ),
            release_date: Some("2017-07-12".to_string()),
            track_count: Some(2),
            explicit: true,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: Some("1771000002".to_string()),
            apple_music_url: None,
            deezer_id: None,
            fans: None,
        };
        let remix_pack_5 = CatalogAlbumResult {
            provider: "deezer".to_string(),
            id: "55555".to_string(),
            title: "Timeless (Remixes)".to_string(),
            artist_id: "75491".to_string(),
            artist_name: "Playboi Carti".to_string(),
            cover_url: None,
            release_type: classify_release_type("Timeless (Remixes)", Some("album"), Some(5)),
            release_date: Some("2024-10-01".to_string()),
            track_count: Some(5),
            explicit: false,
            local_album_id: None,
            owned_tracks: 0,
            itunes_collection_id: None,
            apple_music_url: None,
            deezer_id: Some("55555".to_string()),
            fans: None,
        };

        // 1. ALL RED + ALL RED - Single MUST collapse into ONE canonical release preserving BOTH IDs
        let merged = merge_artist_releases(
            vec![it_all_red, timeless_inst, summer_remix],
            vec![dz_all_red, remix_pack_5],
        );
        let all_red_hits: Vec<&CatalogAlbumResult> = merged
            .iter()
            .filter(|a| canonical_release_title(&a.title) == "all red")
            .collect();
        assert_eq!(all_red_hits.len(), 1, "ALL RED and ALL RED - Single must collapse into 1");
        assert_eq!(all_red_hits[0].title, "ALL RED");
        assert_eq!(all_red_hits[0].release_type, "single");
        assert_eq!(all_red_hits[0].itunes_collection_id.as_deref(), Some("1767879100"));
        assert_eq!(all_red_hits[0].deezer_id.as_deref(), Some("643018721"));
        assert!(all_red_hits[0].apple_music_url.is_some());

        // 2. Strict release-type bucketing: singles and <=5 track remixes/instrumentals NEVER pollute Albums
        let (albums, eps, singles, extras) = bucket_artist_releases(merged);
        assert!(albums.is_empty(), "none of these singles/remixes should pollute Albums");
        assert!(extras.is_empty(), "short remix/instrumental singles must not land in extras/compilation");
        assert_eq!(singles.len(), 3);
        assert!(singles.iter().any(|s| s.title.contains("Timeless [Instrumental]")));
        assert!(singles.iter().any(|s| s.title.contains("Summer Bummer [Remix]")));
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0].title, "Timeless (Remixes)");
    }

    #[test]
    fn artist_portrait_validation_and_ndjson_chunk_serialization() {
        assert!(!is_valid_artist_portrait_url(
            "https://e-cdns-images.dzcdn.net/images/artist/d41d8cd98f00b204e9800998ecf8427e/1000x1000-000000-80-0-0.jpg"
        ));
        assert!(!is_valid_artist_portrait_url(
            "https://cdn-images.dzcdn.net/images/artist//1000x1000-000000-80-0-0.jpg"
        ));
        assert!(is_valid_artist_portrait_url(
            "https://cdn-images.dzcdn.net/images/artist/7a1b2c3d4e5f/1000x1000-000000-80-0-0.jpg"
        ));

        // Merging local artist (no portrait) with Deezer artist upgrades to real portrait
        let local_snap = CatalogSearchResponse {
            query: "che".to_string(),
            corrected_query: None,
            artists: vec![CatalogArtistResult {
                provider: "local".to_string(),
                id: "local:4".to_string(),
                name: "che".to_string(),
                image_url: None,
                local_artist_id: Some(4),
                in_library: true,
                track_discography: false,
                nb_fan: None,
            }],
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
        };
        let dz_snap = CatalogSearchResponse {
            query: "che".to_string(),
            corrected_query: None,
            artists: vec![CatalogArtistResult {
                provider: "deezer".to_string(),
                id: "14987654".to_string(),
                name: "Che".to_string(),
                image_url: Some("https://cdn-images.dzcdn.net/images/artist/realhash/1000x1000.jpg".to_string()),
                local_artist_id: Some(4),
                in_library: true,
                track_discography: false,
                nb_fan: None,
            }],
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
        };
        let merged = merge_search_snapshots("che", local_snap, dz_snap);
        assert_eq!(merged.artists.len(), 1);
        assert_eq!(merged.artists[0].provider, "deezer");
        assert_eq!(
            merged.artists[0].image_url.as_deref(),
            Some("https://cdn-images.dzcdn.net/images/artist/realhash/1000x1000.jpg")
        );

        // Explicit local artist.jpg banner must be preserved over remote Deezer portraits
        let local_banner_snap = CatalogSearchResponse {
            query: "bleood".to_string(),
            corrected_query: None,
            artists: vec![CatalogArtistResult {
                provider: "local".to_string(),
                id: "local:4".to_string(),
                name: "bleood".to_string(),
                image_url: Some("/api/v1/artwork/artist/4?size=320".to_string()),
                local_artist_id: Some(4),
                in_library: true,
                track_discography: false,
                nb_fan: None,
            }],
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
        };
        let dz_bleood_snap = CatalogSearchResponse {
            query: "bleood".to_string(),
            corrected_query: None,
            artists: vec![CatalogArtistResult {
                provider: "deezer".to_string(),
                id: "243491891".to_string(),
                name: "Bleood".to_string(),
                image_url: Some("https://cdn-images.dzcdn.net/images/artist/albumcoverhash/1000x1000.jpg".to_string()),
                local_artist_id: Some(4),
                in_library: true,
                track_discography: false,
                nb_fan: None,
            }],
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
        };
        let merged_bleood = merge_search_snapshots("bleood", local_banner_snap, dz_bleood_snap);
        assert_eq!(merged_bleood.artists.len(), 1);
        assert_eq!(
            merged_bleood.artists[0].image_url.as_deref(),
            Some("/api/v1/artwork/artist/4?size=320")
        );

        // NDJSON chunk serialization produces a single newline-delimited JSON line
        let chunk = SearchStreamChunk {
            stage: "local".to_string(),
            query: "che".to_string(),
            corrected_query: None,
            artists: merged.artists,
            albums: Vec::new(),
            tracks: Vec::new(),
            url_intent: None,
            done: false,
            elapsed_ms: 4,
        };
        let line = encode_ndjson_line(&chunk).unwrap();
        assert!(line.ends_with('\n'));
        assert_eq!(line.matches('\n').count(), 1);
        let decoded: SearchStreamChunk = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(decoded.stage, "local");
        assert!(!decoded.done);
        assert_eq!(decoded.artists.len(), 1);
    }
}
