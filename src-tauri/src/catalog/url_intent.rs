use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UrlIntentSource {
    AppleMusic,
    Deezer,
    Spotify,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UrlIntentKind {
    Artist,
    Album,
    Track,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUrlIntent {
    pub source: UrlIntentSource,
    pub kind: UrlIntentKind,
    pub id: String,
    /// Optional secondary track ID for Apple Music `?i=<track_id>` links inside an album URL.
    pub track_id: Option<String>,
    pub country: Option<String>,
    pub canonical_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UrlIntentResolution {
    pub source: UrlIntentSource,
    pub kind: UrlIntentKind,
    pub provider: String,
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub album_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SpotifyOembedResponse {
    pub title: Option<String>,
    pub thumbnail_url: Option<String>,
}

/// Strictly SSRF-safe URL Intent Parser for Search.
/// Detects pasted Apple Music (`music.apple.com`), Deezer (`deezer.com`), or Spotify
/// (`open.spotify.com` / `spotify:` URI) artist, album, or track links.
pub fn parse_url_intent(raw: &str) -> Option<ParsedUrlIntent> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 1024 {
        return None;
    }

    // Support Spotify URI shorthand: spotify:album:<id>, spotify:artist:<id>, spotify:track:<id>
    if let Some(rest) = trimmed.strip_prefix("spotify:") {
        let mut parts = rest.split(':');
        let kind_str = parts.next()?.to_ascii_lowercase();
        let id = parts.next()?.trim();
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return None;
        }
        let (kind, seg) = match kind_str.as_str() {
            "artist" => (UrlIntentKind::Artist, "artist"),
            "album" => (UrlIntentKind::Album, "album"),
            "track" => (UrlIntentKind::Track, "track"),
            _ => return None,
        };
        return Some(ParsedUrlIntent {
            source: UrlIntentSource::Spotify,
            kind,
            id: id.to_string(),
            track_id: None,
            country: None,
            canonical_url: format!("https://open.spotify.com/{}/{}", seg, id),
        });
    }

    // Must look like an HTTP(S) URL or scheme-less known domain
    let normalized_url = if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        trimmed.to_string()
    } else if trimmed.starts_with("music.apple.com/")
        || trimmed.starts_with("deezer.com/")
        || trimmed.starts_with("www.deezer.com/")
        || trimmed.starts_with("open.spotify.com/")
    {
        format!("https://{}", trimmed)
    } else {
        return None;
    };

    let parsed = reqwest::Url::parse(&normalized_url).ok()?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return None;
    }
    let host = parsed.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    let segs: Vec<&str> = parsed
        .path()
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();

    if host == "music.apple.com" {
        return parse_apple_music_segments(&parsed, &segs);
    }
    if host == "deezer.com" || host == "www.deezer.com" {
        return parse_deezer_segments(&segs);
    }
    if host == "open.spotify.com" {
        return parse_spotify_segments(&segs);
    }

    None
}

fn parse_apple_music_segments(parsed: &reqwest::Url, segs: &[&str]) -> Option<ParsedUrlIntent> {
    if segs.len() < 2 {
        return None;
    }
    let (country, kind_idx) = if segs[0].len() == 2 && segs[0].bytes().all(|b| b.is_ascii_alphabetic()) {
        (Some(segs[0].to_ascii_lowercase()), 1usize)
    } else {
        (None, 0usize)
    };
    let kind_seg = segs.get(kind_idx)?.to_ascii_lowercase();
    let base_kind = match kind_seg.as_str() {
        "artist" => UrlIntentKind::Artist,
        "album" => UrlIntentKind::Album,
        "song" => UrlIntentKind::Track,
        _ => return None,
    };

    // Numeric ID is at kind_idx + 2 (with slug) or kind_idx + 1 (without slug)
    let id_seg = segs.get(kind_idx + 2).or_else(|| segs.get(kind_idx + 1))?;
    if id_seg.is_empty() || !id_seg.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }

    let query_track_id = parsed.query_pairs().find_map(|(k, v)| {
        if k == "i" && !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) {
            Some(v.into_owned())
        } else {
            None
        }
    });

    let kind = if base_kind == UrlIntentKind::Album && query_track_id.is_some() {
        UrlIntentKind::Track
    } else {
        base_kind
    };

    let cc = country.clone().unwrap_or_else(|| "us".to_string());
    let path_kind = match base_kind {
        UrlIntentKind::Artist => "artist",
        UrlIntentKind::Album => "album",
        UrlIntentKind::Track => "song",
    };
    let canonical_url = match (&base_kind, &query_track_id) {
        (UrlIntentKind::Album, Some(tid)) => {
            format!("https://music.apple.com/{}/{}/{}?i={}", cc, path_kind, id_seg, tid)
        }
        _ => format!("https://music.apple.com/{}/{}/{}", cc, path_kind, id_seg),
    };

    Some(ParsedUrlIntent {
        source: UrlIntentSource::AppleMusic,
        kind,
        id: (*id_seg).to_string(),
        track_id: query_track_id,
        country,
        canonical_url,
    })
}

fn parse_deezer_segments(segs: &[&str]) -> Option<ParsedUrlIntent> {
    if segs.len() < 2 {
        return None;
    }
    let kind_idx = if segs[0].len() == 2 && segs[0].bytes().all(|b| b.is_ascii_alphabetic()) {
        1usize
    } else {
        0usize
    };
    let kind_seg = segs.get(kind_idx)?.to_ascii_lowercase();
    let kind = match kind_seg.as_str() {
        "artist" => UrlIntentKind::Artist,
        "album" => UrlIntentKind::Album,
        "track" => UrlIntentKind::Track,
        _ => return None,
    };
    let id_seg = segs.get(kind_idx + 1)?;
    if id_seg.is_empty() || !id_seg.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(ParsedUrlIntent {
        source: UrlIntentSource::Deezer,
        kind,
        id: (*id_seg).to_string(),
        track_id: None,
        country: None,
        canonical_url: format!("https://www.deezer.com/{}/{}", kind_seg, id_seg),
    })
}

fn parse_spotify_segments(segs: &[&str]) -> Option<ParsedUrlIntent> {
    if segs.len() < 2 {
        return None;
    }
    let mut idx = 0usize;
    if segs
        .get(idx)
        .map(|s| s.to_ascii_lowercase().starts_with("intl-"))
        .unwrap_or(false)
    {
        idx += 1;
    }
    if segs
        .get(idx)
        .map(|s| s.eq_ignore_ascii_case("embed"))
        .unwrap_or(false)
    {
        idx += 1;
    }
    let kind_seg = segs.get(idx)?.to_ascii_lowercase();
    let kind = match kind_seg.as_str() {
        "artist" => UrlIntentKind::Artist,
        "album" => UrlIntentKind::Album,
        "track" => UrlIntentKind::Track,
        _ => return None,
    };
    let id_seg = segs.get(idx + 1)?;
    if id_seg.is_empty() || !id_seg.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return None;
    }
    Some(ParsedUrlIntent {
        source: UrlIntentSource::Spotify,
        kind,
        id: (*id_seg).to_string(),
        track_id: None,
        country: None,
        canonical_url: format!("https://open.spotify.com/{}/{}", kind_seg, id_seg),
    })
}

/// Fetch metadata for a Spotify URL via Spotify's zero-auth public oEmbed endpoint.
pub async fn fetch_spotify_oembed(
    http: &reqwest::Client,
    canonical_spotify_url: &str,
) -> Result<SpotifyOembedResponse> {
    let endpoint = format!(
        "https://open.spotify.com/oembed?url={}",
        urlencoding::encode(canonical_spotify_url)
    );
    let resp = tokio::time::timeout(
        Duration::from_secs(4),
        http.get(&endpoint).send(),
    )
    .await
    .map_err(|_| anyhow::anyhow!("Spotify oEmbed timed out"))??
    .error_for_status()?;
    let parsed: SpotifyOembedResponse = resp.json().await?;
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_apple_music_deezer_and_spotify_url_intents_safely() {
        let am_alb = parse_url_intent(
            "https://music.apple.com/us/album/whole-lotta-red/1546163603",
        )
        .expect("apple music album");
        assert_eq!(am_alb.source, UrlIntentSource::AppleMusic);
        assert_eq!(am_alb.kind, UrlIntentKind::Album);
        assert_eq!(am_alb.id, "1546163603");
        assert_eq!(am_alb.track_id, None);
        assert_eq!(am_alb.country.as_deref(), Some("us"));

        let am_track = parse_url_intent(
            "https://music.apple.com/us/album/whole-lotta-red/1546163603?i=1546163605",
        )
        .expect("apple music track via ?i=");
        assert_eq!(am_track.source, UrlIntentSource::AppleMusic);
        assert_eq!(am_track.kind, UrlIntentKind::Track);
        assert_eq!(am_track.id, "1546163603");
        assert_eq!(am_track.track_id.as_deref(), Some("1546163605"));

        let am_artist = parse_url_intent(
            "https://music.apple.com/gb/artist/playboi-carti/982372505",
        )
        .expect("apple music artist");
        assert_eq!(am_artist.source, UrlIntentSource::AppleMusic);
        assert_eq!(am_artist.kind, UrlIntentKind::Artist);
        assert_eq!(am_artist.id, "982372505");

        let dz_alb = parse_url_intent("https://www.deezer.com/en/album/195125622")
            .expect("deezer album");
        assert_eq!(dz_alb.source, UrlIntentSource::Deezer);
        assert_eq!(dz_alb.kind, UrlIntentKind::Album);
        assert_eq!(dz_alb.id, "195125622");

        let dz_artist = parse_url_intent("https://deezer.com/artist/75491")
            .expect("deezer artist");
        assert_eq!(dz_artist.source, UrlIntentSource::Deezer);
        assert_eq!(dz_artist.kind, UrlIntentKind::Artist);
        assert_eq!(dz_artist.id, "75491");

        let dz_track = parse_url_intent("https://www.deezer.com/us/track/1184267072")
            .expect("deezer track");
        assert_eq!(dz_track.source, UrlIntentSource::Deezer);
        assert_eq!(dz_track.kind, UrlIntentKind::Track);
        assert_eq!(dz_track.id, "1184267072");

        let sp_alb = parse_url_intent(
            "https://open.spotify.com/album/2QRedhP5PlkJiVH10vbF2m?si=xyz",
        )
        .expect("spotify album");
        assert_eq!(sp_alb.source, UrlIntentSource::Spotify);
        assert_eq!(sp_alb.kind, UrlIntentKind::Album);
        assert_eq!(sp_alb.id, "2QRedhP5PlkJiVH10vbF2m");
        assert_eq!(
            sp_alb.canonical_url,
            "https://open.spotify.com/album/2QRedhP5PlkJiVH10vbF2m"
        );

        let sp_artist = parse_url_intent(
            "https://open.spotify.com/intl-de/artist/699OTQXzgjhIYAHMy9RyPD",
        )
        .expect("spotify intl artist");
        assert_eq!(sp_artist.source, UrlIntentSource::Spotify);
        assert_eq!(sp_artist.kind, UrlIntentKind::Artist);
        assert_eq!(sp_artist.id, "699OTQXzgjhIYAHMy9RyPD");

        let sp_uri = parse_url_intent("spotify:track:29TPjc8wxfz4XMn21O7VsZ")
            .expect("spotify track uri");
        assert_eq!(sp_uri.source, UrlIntentSource::Spotify);
        assert_eq!(sp_uri.kind, UrlIntentKind::Track);
        assert_eq!(sp_uri.id, "29TPjc8wxfz4XMn21O7VsZ");

        // Reject arbitrary queries, playlists, and SSRF hosts
        for bad in [
            "playboi carti",
            "https://evil.example.com/album/12345",
            "https://127.0.0.1/album/12345",
            "https://music.apple.com:8443/us/album/foo/12345",
            "https://user:pass@deezer.com/album/12345",
            "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
            "https://music.apple.com/us/playlist/foo/pl.u-123",
        ] {
            assert!(
                parse_url_intent(bad).is_none(),
                "expected query/url to not match URL intent: {}",
                bad
            );
        }
    }
}
