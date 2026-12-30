use anyhow::Result;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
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

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SpotifyMetadata {
    pub title: Option<String>,
    pub artist: Option<String>,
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

fn decode_html_entities(raw: &str) -> String {
    let mut out = raw
        .replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&#X27;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&middot;", "·")
        .replace("&#xb7;", "·")
        .replace("&#xB7;", "·")
        .replace("&#183;", "·")
        .replace("&nbsp;", " ")
        .replace("&#x2019;", "'")
        .replace("&#8217;", "'")
        .replace("&#x2013;", "-")
        .replace("&#8211;", "-");

    static DEC_ENTITY_RE: OnceLock<Regex> = OnceLock::new();
    let dec_re = DEC_ENTITY_RE.get_or_init(|| Regex::new(r"&#([0-9]{2,6});").unwrap());
    out = dec_re
        .replace_all(&out, |caps: &regex::Captures| {
            caps.get(1)
                .and_then(|m| m.as_str().parse::<u32>().ok())
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_else(|| caps[0].to_string())
        })
        .into_owned();

    static HEX_ENTITY_RE: OnceLock<Regex> = OnceLock::new();
    let hex_re = HEX_ENTITY_RE.get_or_init(|| Regex::new(r"(?i)&#x([0-9a-f]{2,6});").unwrap());
    out = hex_re
        .replace_all(&out, |caps: &regex::Captures| {
            caps.get(1)
                .and_then(|m| u32::from_str_radix(m.as_str(), 16).ok())
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_else(|| caps[0].to_string())
        })
        .into_owned();

    out
}

fn extract_meta_tag_content(html: &str, attr_key: &str) -> Option<String> {
    static META_TAG_RE: OnceLock<Regex> = OnceLock::new();
    static ATTR_RE: OnceLock<Regex> = OnceLock::new();
    let meta_re = META_TAG_RE.get_or_init(|| Regex::new(r"(?is)<meta\b[^>]*>").unwrap());
    let attr_re = ATTR_RE.get_or_init(|| {
        Regex::new(r#"(?is)([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')"#).unwrap()
    });

    for m in meta_re.find_iter(html) {
        let tag = m.as_str();
        let mut key_matches = false;
        let mut content_val: Option<String> = None;
        for cap in attr_re.captures_iter(tag) {
            let name = cap.get(1).map(|v| v.as_str()).unwrap_or("");
            let val = cap
                .get(2)
                .or_else(|| cap.get(3))
                .map(|v| v.as_str())
                .unwrap_or("");
            if name.eq_ignore_ascii_case("property") || name.eq_ignore_ascii_case("name") {
                if val.eq_ignore_ascii_case(attr_key) {
                    key_matches = true;
                }
            } else if name.eq_ignore_ascii_case("content") {
                content_val = Some(val.to_string());
            }
        }
        if key_matches {
            if let Some(c) = content_val {
                let decoded = decode_html_entities(&c).trim().to_string();
                if !decoded.is_empty() {
                    return Some(decoded);
                }
            }
        }
    }
    None
}

fn extract_html_title(html: &str) -> Option<String> {
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    let re = TITLE_RE.get_or_init(|| Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap());
    re.captures(html)
        .and_then(|c| c.get(1))
        .map(|m| decode_html_entities(m.as_str()).trim().to_string())
        .filter(|s| !s.is_empty())
}

fn is_spotify_media_word(s: &str) -> bool {
    matches!(
        s.trim().to_ascii_lowercase().as_str(),
        "song"
            | "songs"
            | "track"
            | "album"
            | "single"
            | "ep"
            | "compilation"
            | "artist"
            | "titre"
            | "chanson"
            | "lied"
            | "canción"
            | "cancion"
    )
}

fn is_year_or_count_segment(s: &str) -> bool {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return true;
    }
    if trimmed.len() == 4 && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.ends_with(" songs")
        || lower.ends_with(" song")
        || lower.ends_with(" titres")
        || lower.ends_with(" listeners")
        || lower.ends_with(" monthly listeners")
}

/// Extract artist, title, and cover thumbnail from Spotify's public HTML metadata tags.
/// Handles formats such as:
/// - `<meta property="og:title" content="Treacherous" />`
/// - `<meta property="og:description" content="LAZER DIM 700 · Song · 2024" />`
/// - `<meta property="og:description" content="Listen to Treacherous on Spotify. Song · LAZER DIM 700 · 2024" />`
/// - `<title>Treacherous - song and lyrics by LAZER DIM 700 | Spotify</title>`
pub fn parse_spotify_page_metadata(html: &str, kind: UrlIntentKind) -> SpotifyMetadata {
    let mut meta = SpotifyMetadata::default();

    let og_title = extract_meta_tag_content(html, "og:title");
    let og_desc = extract_meta_tag_content(html, "og:description");
    let og_image = extract_meta_tag_content(html, "og:image");
    let musician_desc = extract_meta_tag_content(html, "music:musician_description")
        .or_else(|| extract_meta_tag_content(html, "twitter:audio:artist_name"));
    let html_title = extract_html_title(html);

    meta.thumbnail_url = og_image;

    // 1. Parse <title> e.g. "Treacherous - song and lyrics by LAZER DIM 700 | Spotify"
    //    or "Sky - Song, Lyrics, and Music Video by Playboi Carti | Spotify"
    static TITLE_BY_RE: OnceLock<Regex> = OnceLock::new();
    let title_by_re = TITLE_BY_RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(.+?)\s*[-–—]\s*(?:song(?:,\s*lyrics,?\s+and\s+music\s+video|\s+and\s+lyrics)?|album|single|ep|compilation|track|titre(?:\s+et\s+paroles)?)\s+(?:by|par|de|von)\s+(.+?)\s*\|\s*Spotify\s*$",
        )
        .unwrap()
    });
    static TITLE_SIMPLE_RE: OnceLock<Regex> = OnceLock::new();
    let title_simple_re =
        TITLE_SIMPLE_RE.get_or_init(|| Regex::new(r"(?i)^(.+?)\s*\|\s*Spotify\s*$").unwrap());

    let mut title_from_tag: Option<String> = None;
    let mut artist_from_title: Option<String> = None;
    if let Some(ref t) = html_title {
        if let Some(caps) = title_by_re.captures(t) {
            let parsed_title = caps.get(1).map(|m| m.as_str().trim().to_string());
            let parsed_artist = caps.get(2).map(|m| m.as_str().trim().to_string());
            if parsed_title.as_deref().map(|s| !s.is_empty()).unwrap_or(false) {
                title_from_tag = parsed_title;
            }
            if parsed_artist.as_deref().map(|s| !s.is_empty()).unwrap_or(false) {
                artist_from_title = parsed_artist;
            }
        } else if let Some(caps) = title_simple_re.captures(t) {
            let parsed_title = caps.get(1).map(|m| m.as_str().trim().to_string());
            if parsed_title
                .as_deref()
                .map(|s| !s.is_empty() && !s.eq_ignore_ascii_case("Spotify"))
                .unwrap_or(false)
            {
                title_from_tag = parsed_title;
            }
        }
    }

    // 2. Parse og:description e.g. "LAZER DIM 700 · Song · 2024" or "Listen to X on Spotify. Song · LAZER DIM 700 · 2024"
    let mut artist_from_desc: Option<String> = None;
    if kind != UrlIntentKind::Artist {
        if let Some(ref desc) = og_desc {
            let cleaned = if let Some(idx) = desc.find(" on Spotify.") {
                desc[idx + " on Spotify.".len()..].trim()
            } else {
                desc.trim()
            };
            let parts: Vec<&str> = cleaned
                .split(['·', '•'])
                .map(|p| p.trim().trim_end_matches('.').trim())
                .filter(|p| !p.is_empty())
                .collect();
            if parts.len() >= 2 {
                if is_spotify_media_word(parts[0]) {
                    // Format: "Song · LAZER DIM 700 · 2024"
                    if let Some(candidate) = parts
                        .iter()
                        .skip(1)
                        .find(|p| !is_spotify_media_word(p) && !is_year_or_count_segment(p))
                    {
                        artist_from_desc = Some((*candidate).to_string());
                    }
                } else if is_spotify_media_word(parts[1])
                    || !is_year_or_count_segment(parts[0])
                {
                    // Format: "LAZER DIM 700 · Song · 2024"
                    if !is_year_or_count_segment(parts[0]) {
                        artist_from_desc = Some(parts[0].to_string());
                    }
                }
            }
        }
    }

    meta.title = og_title
        .filter(|t| !t.eq_ignore_ascii_case("Spotify"))
        .or(title_from_tag);

    meta.artist = if kind == UrlIntentKind::Artist {
        meta.title.clone()
    } else {
        musician_desc
            .or(artist_from_title)
            .or(artist_from_desc)
    };

    meta
}

fn validate_canonical_spotify_url(raw: &str) -> Result<reqwest::Url> {
    let parsed = reqwest::Url::parse(raw)?;
    if parsed.scheme() != "https" {
        anyhow::bail!("Spotify URL must use https");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        anyhow::bail!("Spotify URL must not contain userinfo or custom port");
    }
    let host = parsed
        .host_str()
        .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
        .unwrap_or_default();
    if host != "open.spotify.com" {
        anyhow::bail!("SSRF blocked: non-Spotify host");
    }
    Ok(parsed)
}

/// Fetch metadata for a Spotify URL via Spotify's zero-auth public oEmbed endpoint.
pub async fn fetch_spotify_oembed(
    http: &reqwest::Client,
    canonical_spotify_url: &str,
) -> Result<SpotifyOembedResponse> {
    let _ = validate_canonical_spotify_url(canonical_spotify_url)?;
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

/// Extract structured title + artist from Spotify's `/embed/{kind}/{id}` `__NEXT_DATA__` JSON.
pub fn parse_spotify_embed_metadata(html: &str, kind: UrlIntentKind) -> SpotifyMetadata {
    static NEXT_DATA_RE: OnceLock<Regex> = OnceLock::new();
    let re = NEXT_DATA_RE.get_or_init(|| {
        Regex::new(r#"(?is)<script[^>]*id=["']__NEXT_DATA__["'][^>]*>(.*?)</script>"#).unwrap()
    });
    let Some(json_str) = re.captures(html).and_then(|c| c.get(1)).map(|m| m.as_str()) else {
        return SpotifyMetadata::default();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(json_str) else {
        return SpotifyMetadata::default();
    };
    let entity = &val["props"]["pageProps"]["state"]["data"]["entity"];
    let title = entity["title"]
        .as_str()
        .or_else(|| entity["name"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let artist = if kind == UrlIntentKind::Artist {
        title.clone()
    } else {
        entity["artists"]
            .as_array()
            .and_then(|arr| arr.first())
            .and_then(|a| a["name"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let thumbnail_url = entity["visualIdentity"]["image"]
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|img| img["url"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    SpotifyMetadata {
        title,
        artist,
        thumbnail_url,
    }
}

/// Fetch artist + title metadata for a validated `https://open.spotify.com/...` URL.
/// Extracts artist and title from Spotify's SSR HTML metadata tags (`og:description`, `<title>`,
/// `music:musician_description`), falling back cleanly to `/embed` `__NEXT_DATA__` and `/oembed` JSON.
pub async fn fetch_spotify_metadata(
    http: &reqwest::Client,
    canonical_spotify_url: &str,
    kind: UrlIntentKind,
) -> Result<SpotifyMetadata> {
    let validated = validate_canonical_spotify_url(canonical_spotify_url)?;
    let mut meta = SpotifyMetadata::default();

    // 1. Fetch public SSR metadata using a non-browser User-Agent so Spotify serves full OpenGraph
    //    & music:musician_description tags instead of an empty SPA shell.
    let page_res = tokio::time::timeout(
        Duration::from_secs(4),
        http.get(validated.as_str())
            .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
            .header(reqwest::header::USER_AGENT, "Crate/2.5")
            .send(),
    )
    .await;

    if let Ok(Ok(mut resp)) = page_res {
        // Ensure any redirect stayed strictly on open.spotify.com
        let final_host = resp
            .url()
            .host_str()
            .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
            .unwrap_or_default();
        if resp.status().is_success() && final_host == "open.spotify.com" {
            let mut bytes = Vec::with_capacity(64 * 1024);
            while let Ok(Some(chunk)) = resp.chunk().await {
                let remaining = (256 * 1024usize).saturating_sub(bytes.len());
                if remaining == 0 {
                    break;
                }
                bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
                if bytes.len() >= 256 * 1024 {
                    break;
                }
            }
            let html = String::from_utf8_lossy(&bytes);
            meta = parse_spotify_page_metadata(&html, kind);
        }
    }

    // 2. If artist or title is still missing, try Spotify's `/embed/{kind}/{id}` __NEXT_DATA__ JSON
    if meta.title.is_none() || (kind != UrlIntentKind::Artist && meta.artist.is_none()) {
        if let Some(rest) = validated.as_str().strip_prefix("https://open.spotify.com/") {
            let embed_url = format!("https://open.spotify.com/embed/{}", rest);
            if let Ok(embed_valid) = validate_canonical_spotify_url(&embed_url) {
                if let Ok(Ok(mut resp)) = tokio::time::timeout(
                    Duration::from_secs(4),
                    http.get(embed_valid.as_str())
                        .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
                        .header(reqwest::header::USER_AGENT, "Crate/2.5")
                        .send(),
                )
                .await
                {
                    let final_host = resp
                        .url()
                        .host_str()
                        .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
                        .unwrap_or_default();
                    if resp.status().is_success() && final_host == "open.spotify.com" {
                        let mut bytes = Vec::with_capacity(64 * 1024);
                        while let Ok(Some(chunk)) = resp.chunk().await {
                            let remaining = (256 * 1024usize).saturating_sub(bytes.len());
                            if remaining == 0 {
                                break;
                            }
                            bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
                            if bytes.len() >= 256 * 1024 {
                                break;
                            }
                        }
                        let html = String::from_utf8_lossy(&bytes);
                        let embed_meta = parse_spotify_embed_metadata(&html, kind);
                        if meta.title.is_none() {
                            meta.title = embed_meta.title;
                        }
                        if meta.artist.is_none() {
                            meta.artist = embed_meta.artist;
                        }
                        if meta.thumbnail_url.is_none() {
                            meta.thumbnail_url = embed_meta.thumbnail_url;
                        }
                    }
                }
            }
        }
    }

    // 3. Fall back cleanly to oEmbed for missing title/thumbnail
    if meta.title.is_none() || meta.thumbnail_url.is_none() {
        if let Ok(oembed) = fetch_spotify_oembed(http, canonical_spotify_url).await {
            if meta.title.is_none() {
                meta.title = oembed
                    .title
                    .map(|t| t.trim().to_string())
                    .filter(|t| !t.is_empty());
            }
            if meta.thumbnail_url.is_none() {
                meta.thumbnail_url = oembed
                    .thumbnail_url
                    .map(|u| u.trim().to_string())
                    .filter(|u| !u.is_empty());
            }
        }
    }

    if meta.title.is_none() {
        anyhow::bail!("Could not resolve Spotify metadata");
    }

    Ok(meta)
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

        let sp_intl_track = parse_url_intent(
            "https://open.spotify.com/intl-fr/track/6gBLOYYT9whfLGEJb2lFm1?si=9a8b7c6d5e4f",
        )
        .expect("spotify intl-fr track");
        assert_eq!(sp_intl_track.source, UrlIntentSource::Spotify);
        assert_eq!(sp_intl_track.kind, UrlIntentKind::Track);
        assert_eq!(sp_intl_track.id, "6gBLOYYT9whfLGEJb2lFm1");
        assert_eq!(
            sp_intl_track.canonical_url,
            "https://open.spotify.com/track/6gBLOYYT9whfLGEJb2lFm1"
        );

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

    #[test]
    fn extracts_spotify_artist_and_title_from_page_metadata_tags() {
        // 1. Standard Spotify track page with <title> and og:description
        let html_track = r#"
            <html><head>
                <title>Treacherous - song and lyrics by LAZER DIM 700 | Spotify</title>
                <meta property="og:title" content="Treacherous" />
                <meta property="og:description" content="LAZER DIM 700 &#xb7; Song &#xb7; 2024" />
                <meta property="og:image" content="https://i.scdn.co/image/ab67616d0000b273abc" />
            </head></html>
        "#;
        let meta = parse_spotify_page_metadata(html_track, UrlIntentKind::Track);
        assert_eq!(meta.title.as_deref(), Some("Treacherous"));
        assert_eq!(meta.artist.as_deref(), Some("LAZER DIM 700"));
        assert_eq!(
            meta.thumbnail_url.as_deref(),
            Some("https://i.scdn.co/image/ab67616d0000b273abc")
        );

        // 2. og:description only with "Listen to ... on Spotify. Song · Artist · Year"
        let html_desc_only = r#"
            <html><head>
                <meta content="Treacherous" property="og:title" />
                <meta content="Listen to Treacherous on Spotify. Song · LAZER DIM 700 · 2024." property="og:description" />
            </head></html>
        "#;
        let meta2 = parse_spotify_page_metadata(html_desc_only, UrlIntentKind::Track);
        assert_eq!(meta2.title.as_deref(), Some("Treacherous"));
        assert_eq!(meta2.artist.as_deref(), Some("LAZER DIM 700"));

        // 3. Album page with HTML entities & music:musician_description
        let html_album = r#"
            <html><head>
                <title>IGOR - Album by Tyler, The Creator | Spotify</title>
                <meta property="og:title" content="IGOR" />
                <meta name="music:musician_description" content="Tyler, The Creator" />
                <meta property="og:description" content="Tyler, The Creator &middot; Album &middot; 2019 &middot; 12 songs" />
            </head></html>
        "#;
        let meta3 = parse_spotify_page_metadata(html_album, UrlIntentKind::Album);
        assert_eq!(meta3.title.as_deref(), Some("IGOR"));
        assert_eq!(meta3.artist.as_deref(), Some("Tyler, The Creator"));

        // 4. Spotify "Song, Lyrics, and Music Video by" + 4-part og:description + __NEXT_DATA__ embed fallback
        let html_mv = r#"
            <html><head>
                <title>Sky - Song, Lyrics, and Music Video by Playboi Carti | Spotify</title>
                <meta property="og:title" content="Sky" />
                <meta property="og:description" content="Playboi Carti · Whole Lotta Red · Song · 2020" />
            </head></html>
        "#;
        let meta4 = parse_spotify_page_metadata(html_mv, UrlIntentKind::Track);
        assert_eq!(meta4.title.as_deref(), Some("Sky"));
        assert_eq!(meta4.artist.as_deref(), Some("Playboi Carti"));

        let embed_html = r#"<html><body><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"state":{"data":{"entity":{"title":"Treacherous","artists":[{"name":"LAZER DIM 700"}]}}}}}}</script></body></html>"#;
        let meta5 = parse_spotify_embed_metadata(embed_html, UrlIntentKind::Track);
        assert_eq!(meta5.title.as_deref(), Some("Treacherous"));
        assert_eq!(meta5.artist.as_deref(), Some("LAZER DIM 700"));

        // 5. SSRF validator strictly enforces https://open.spotify.com only
        assert!(validate_canonical_spotify_url("https://open.spotify.com/track/6gBLOYYT9whfLGEJb2lFm1").is_ok());
        assert!(validate_canonical_spotify_url("http://open.spotify.com/track/6gBLOYYT9whfLGEJb2lFm1").is_err());
        assert!(validate_canonical_spotify_url("https://evil.open.spotify.com/track/123").is_err());
        assert!(validate_canonical_spotify_url("https://open.spotify.com:8443/track/123").is_err());
    }
}
