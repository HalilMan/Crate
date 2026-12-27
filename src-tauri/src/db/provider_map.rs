use crate::library::pairs::strip_edition_suffix;
use crate::missing::diff::normalize_title;
use anyhow::Result;
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ArtistProviderMapping {
    pub artist_key: String,
    pub itunes_artist_id: Option<String>,
    pub deezer_artist_id: Option<String>,
    pub apple_music_url: Option<String>,
    pub mbid: Option<String>,
    pub manual_override: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct AlbumMatchOverride {
    pub match_key: String,
    pub apple_music_url: Option<String>,
    pub itunes_collection_id: Option<String>,
    pub deezer_album_id: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAppleMusicUrl {
    pub url: String,
    pub kind: AppleMusicEntityKind,
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppleMusicEntityKind {
    Artist,
    Album,
}

pub fn normalize_artist_key(artist: &str) -> String {
    normalize_title(artist)
}

pub fn normalize_album_key(artist: &str, album: &str) -> String {
    let base = strip_edition_suffix(album);
    let alb = if base.trim().is_empty() {
        normalize_title(album)
    } else {
        base
    };
    format!("{}::{}", normalize_title(artist), alb)
}

/// Strict SSRF-safe validator for user-supplied Apple Music URLs.
/// Accepts only `https://music.apple.com/.../artist/.../{id}` or `.../album/.../{id}`
/// with no credentials and no custom port.
pub fn validate_and_parse_apple_music_url(raw: &str) -> Option<ParsedAppleMusicUrl> {
    let parsed = reqwest::Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    if parsed.port().is_some() {
        return None;
    }
    let host = parsed.host_str()?;
    if !host.eq_ignore_ascii_case("music.apple.com") {
        return None;
    }

    let segs: Vec<&str> = parsed
        .path()
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    // Supported forms:
    //   /us/album/{slug}/{id}
    //   /us/artist/{slug}/{id}
    //   /album/{slug}/{id}
    //   /artist/{slug}/{id}
    //   /us/album/{id}
    //   /album/{id}
    let (kind_idx, kind) = if segs.len() >= 2 && segs[0].len() == 2 && segs[0].bytes().all(|b| b.is_ascii_alphabetic()) {
        let k = if segs[1].eq_ignore_ascii_case("artist") {
            AppleMusicEntityKind::Artist
        } else if segs[1].eq_ignore_ascii_case("album") {
            AppleMusicEntityKind::Album
        } else {
            return None;
        };
        (1usize, k)
    } else if !segs.is_empty() {
        let k = if segs[0].eq_ignore_ascii_case("artist") {
            AppleMusicEntityKind::Artist
        } else if segs[0].eq_ignore_ascii_case("album") {
            AppleMusicEntityKind::Album
        } else {
            return None;
        };
        (0usize, k)
    } else {
        return None;
    };

    // Numeric ID is either the last path segment (or extracted from ?i= only for album tracks;
    // collectionId / artistId itself is always the numeric path segment).
    let id_seg = segs.get(kind_idx + 2).or_else(|| segs.get(kind_idx + 1))?;
    if id_seg.is_empty() || !id_seg.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }

    Some(ParsedAppleMusicUrl {
        url: parsed.to_string(),
        kind,
        id: (*id_seg).to_string(),
    })
}

pub fn get_artist_provider_mapping(
    conn: &Connection,
    artist_name: &str,
) -> Result<Option<ArtistProviderMapping>> {
    let key = normalize_artist_key(artist_name);
    if key.is_empty() {
        return Ok(None);
    }
    let row = conn
        .query_row(
            "SELECT artist_key, itunes_artist_id, deezer_artist_id, apple_music_url, mbid, manual_override, updated_at
             FROM artist_provider_map
             WHERE artist_key = ?1",
            params![key],
            |r| {
                Ok(ArtistProviderMapping {
                    artist_key: r.get(0)?,
                    itunes_artist_id: r.get(1)?,
                    deezer_artist_id: r.get(2)?,
                    apple_music_url: r.get(3)?,
                    mbid: r.get(4)?,
                    manual_override: r.get::<_, i64>(5)? != 0,
                    updated_at: r.get(6)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub fn find_artist_mapping_by_deezer_id(
    conn: &Connection,
    deezer_id: &str,
) -> Result<Option<ArtistProviderMapping>> {
    let did = deezer_id.trim();
    if did.is_empty() {
        return Ok(None);
    }
    let row = conn
        .query_row(
            "SELECT artist_key, itunes_artist_id, deezer_artist_id, apple_music_url, mbid, manual_override, updated_at
             FROM artist_provider_map
             WHERE deezer_artist_id = ?1
             ORDER BY manual_override DESC, updated_at DESC
             LIMIT 1",
            params![did],
            |r| {
                Ok(ArtistProviderMapping {
                    artist_key: r.get(0)?,
                    itunes_artist_id: r.get(1)?,
                    deezer_artist_id: r.get(2)?,
                    apple_music_url: r.get(3)?,
                    mbid: r.get(4)?,
                    manual_override: r.get::<_, i64>(5)? != 0,
                    updated_at: r.get(6)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub fn find_artist_mapping_by_itunes_id(
    conn: &Connection,
    itunes_id: &str,
) -> Result<Option<ArtistProviderMapping>> {
    let iid = itunes_id.trim();
    if iid.is_empty() {
        return Ok(None);
    }
    let row = conn
        .query_row(
            "SELECT artist_key, itunes_artist_id, deezer_artist_id, apple_music_url, mbid, manual_override, updated_at
             FROM artist_provider_map
             WHERE itunes_artist_id = ?1
             ORDER BY manual_override DESC, updated_at DESC
             LIMIT 1",
            params![iid],
            |r| {
                Ok(ArtistProviderMapping {
                    artist_key: r.get(0)?,
                    itunes_artist_id: r.get(1)?,
                    deezer_artist_id: r.get(2)?,
                    apple_music_url: r.get(3)?,
                    mbid: r.get(4)?,
                    manual_override: r.get::<_, i64>(5)? != 0,
                    updated_at: r.get(6)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// Upsert an artist provider mapping.
/// When `manual_override` is false (automatic resolution), existing `manual_override = 1`
/// rows are preserved and never overwritten for fields that are already set.
pub fn upsert_artist_provider_mapping(
    conn: &Connection,
    mapping: &ArtistProviderMapping,
) -> Result<()> {
    let key = normalize_artist_key(&mapping.artist_key);
    if key.is_empty() {
        return Ok(());
    }
    let now = Utc::now().timestamp();
    let existing = get_artist_provider_mapping(conn, &key)?;

    let (itunes_id, deezer_id, apple_url, mbid, is_manual) = if let Some(prev) = existing {
        if prev.manual_override && !mapping.manual_override {
            (
                prev.itunes_artist_id.or_else(|| mapping.itunes_artist_id.clone()),
                prev.deezer_artist_id.or_else(|| mapping.deezer_artist_id.clone()),
                prev.apple_music_url.or_else(|| mapping.apple_music_url.clone()),
                prev.mbid.or_else(|| mapping.mbid.clone()),
                true,
            )
        } else {
            (
                mapping.itunes_artist_id.clone().or(prev.itunes_artist_id),
                mapping.deezer_artist_id.clone().or(prev.deezer_artist_id),
                mapping.apple_music_url.clone().or(prev.apple_music_url),
                mapping.mbid.clone().or(prev.mbid),
                mapping.manual_override || prev.manual_override,
            )
        }
    } else {
        (
            mapping.itunes_artist_id.clone(),
            mapping.deezer_artist_id.clone(),
            mapping.apple_music_url.clone(),
            mapping.mbid.clone(),
            mapping.manual_override,
        )
    };

    conn.execute(
        "INSERT INTO artist_provider_map (artist_key, itunes_artist_id, deezer_artist_id, apple_music_url, mbid, manual_override, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(artist_key) DO UPDATE SET
           itunes_artist_id = excluded.itunes_artist_id,
           deezer_artist_id = excluded.deezer_artist_id,
           apple_music_url = excluded.apple_music_url,
           mbid = excluded.mbid,
           manual_override = excluded.manual_override,
           updated_at = excluded.updated_at",
        params![
            key,
            itunes_id,
            deezer_id,
            apple_url,
            mbid,
            if is_manual { 1i64 } else { 0i64 },
            now
        ],
    )?;
    Ok(())
}

pub fn delete_artist_provider_override(conn: &Connection, artist_name: &str) -> Result<bool> {
    let key = normalize_artist_key(artist_name);
    if key.is_empty() {
        return Ok(false);
    }
    let changed = conn.execute(
        "DELETE FROM artist_provider_map WHERE artist_key = ?1",
        params![key],
    )?;
    Ok(changed > 0)
}

pub fn get_album_match_override(
    conn: &Connection,
    artist_name: &str,
    album_title: &str,
) -> Result<Option<AlbumMatchOverride>> {
    let exact_key = format!("{}::{}", normalize_title(artist_name), normalize_title(album_title));
    let base_key = normalize_album_key(artist_name, album_title);
    if exact_key == "::" && base_key == "::" {
        return Ok(None);
    }
    let row = conn
        .query_row(
            "SELECT match_key, apple_music_url, itunes_collection_id, deezer_album_id, updated_at
             FROM album_match_overrides
             WHERE match_key = ?1 OR match_key = ?2
             ORDER BY CASE WHEN match_key = ?1 THEN 0 ELSE 1 END
             LIMIT 1",
            params![exact_key, base_key],
            |r| {
                Ok(AlbumMatchOverride {
                    match_key: r.get(0)?,
                    apple_music_url: r.get(1)?,
                    itunes_collection_id: r.get(2)?,
                    deezer_album_id: r.get(3)?,
                    updated_at: r.get(4)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub fn upsert_album_match_override(
    conn: &Connection,
    artist_name: &str,
    album_title: &str,
    apple_music_url: Option<String>,
    itunes_collection_id: Option<String>,
    deezer_album_id: Option<String>,
) -> Result<AlbumMatchOverride> {
    let match_key = normalize_album_key(artist_name, album_title);
    let now = Utc::now().timestamp();
    let existing = get_album_match_override(conn, artist_name, album_title)?;
    let (a_url, it_id, dz_id) = if let Some(prev) = existing {
        (
            apple_music_url.or(prev.apple_music_url),
            itunes_collection_id.or(prev.itunes_collection_id),
            deezer_album_id.or(prev.deezer_album_id),
        )
    } else {
        (apple_music_url, itunes_collection_id, deezer_album_id)
    };
    conn.execute(
        "INSERT INTO album_match_overrides (match_key, apple_music_url, itunes_collection_id, deezer_album_id, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(match_key) DO UPDATE SET
           apple_music_url = excluded.apple_music_url,
           itunes_collection_id = excluded.itunes_collection_id,
           deezer_album_id = excluded.deezer_album_id,
           updated_at = excluded.updated_at",
        params![match_key, a_url, it_id, dz_id, now],
    )?;
    Ok(AlbumMatchOverride {
        match_key,
        apple_music_url: a_url,
        itunes_collection_id: it_id,
        deezer_album_id: dz_id,
        updated_at: now,
    })
}

pub fn delete_album_match_override(
    conn: &Connection,
    artist_name: &str,
    album_title: &str,
) -> Result<bool> {
    let exact_key = format!("{}::{}", normalize_title(artist_name), normalize_title(album_title));
    let base_key = normalize_album_key(artist_name, album_title);
    let changed = conn.execute(
        "DELETE FROM album_match_overrides WHERE match_key = ?1 OR match_key = ?2",
        params![exact_key, base_key],
    )?;
    Ok(changed > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    #[test]
    fn artist_and_album_provider_maps_roundtrip_and_protect_manual_overrides() {
        let db = Database::open_in_memory().expect("open in-memory db");
        db.with_conn(|conn| {
            // Auto insert
            upsert_artist_provider_mapping(
                conn,
                &ArtistProviderMapping {
                    artist_key: "  Frank  Ocean ".to_string(),
                    itunes_artist_id: Some("442122051".to_string()),
                    deezer_artist_id: Some("4495513".to_string()),
                    apple_music_url: None,
                    mbid: None,
                    manual_override: false,
                    updated_at: 0,
                },
            )?;
            let got = get_artist_provider_mapping(conn, "frank ocean")?
                .expect("should find artist mapping");
            assert_eq!(got.itunes_artist_id.as_deref(), Some("442122051"));
            assert_eq!(got.deezer_artist_id.as_deref(), Some("4495513"));
            assert!(!got.manual_override);

            // Manual override replaces auto values
            upsert_artist_provider_mapping(
                conn,
                &ArtistProviderMapping {
                    artist_key: "Frank Ocean".to_string(),
                    itunes_artist_id: Some("999000".to_string()),
                    deezer_artist_id: None,
                    apple_music_url: Some("https://music.apple.com/us/artist/frank-ocean/999000".to_string()),
                    mbid: None,
                    manual_override: true,
                    updated_at: 0,
                },
            )?;

            // Subsequent automatic update must NOT overwrite manual_override fields
            upsert_artist_provider_mapping(
                conn,
                &ArtistProviderMapping {
                    artist_key: "Frank Ocean".to_string(),
                    itunes_artist_id: Some("111111".to_string()),
                    deezer_artist_id: Some("4495513".to_string()),
                    apple_music_url: None,
                    mbid: Some("mb-123".to_string()),
                    manual_override: false,
                    updated_at: 0,
                },
            )?;
            let after = get_artist_provider_mapping(conn, "Frank Ocean")?.unwrap();
            assert!(after.manual_override);
            assert_eq!(after.itunes_artist_id.as_deref(), Some("999000"));
            assert_eq!(after.mbid.as_deref(), Some("mb-123"));

            // Album override round-trip (edition-insensitive)
            let saved = upsert_album_match_override(
                conn,
                "Travis Scott",
                "Rodeo (Expanded Edition)",
                Some("https://music.apple.com/us/album/rodeo/1456176981".to_string()),
                Some("1456176981".to_string()),
                Some("111222".to_string()),
            )?;
            assert_eq!(saved.itunes_collection_id.as_deref(), Some("1456176981"));

            let fetched = get_album_match_override(conn, "travis scott", "Rodeo")?
                .expect("should match edition-stripped key");
            assert_eq!(fetched.deezer_album_id.as_deref(), Some("111222"));

            assert!(delete_album_match_override(conn, "Travis Scott", "Rodeo")?);
            assert!(get_album_match_override(conn, "Travis Scott", "Rodeo")?.is_none());
            assert!(delete_artist_provider_override(conn, "Frank Ocean")?);
            assert!(get_artist_provider_mapping(conn, "Frank Ocean")?.is_none());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn apple_music_url_parser_extracts_ids_and_rejects_ssrf() {
        let alb = validate_and_parse_apple_music_url(
            "https://music.apple.com/us/album/blonde/1146195596",
        )
        .expect("valid album url");
        assert_eq!(alb.kind, AppleMusicEntityKind::Album);
        assert_eq!(alb.id, "1146195596");

        let art = validate_and_parse_apple_music_url(
            "https://music.apple.com/gb/artist/frank-ocean/442122051",
        )
        .expect("valid artist url");
        assert_eq!(art.kind, AppleMusicEntityKind::Artist);
        assert_eq!(art.id, "442122051");

        let short_alb = validate_and_parse_apple_music_url(
            "https://music.apple.com/album/1146195596",
        )
        .expect("valid short album url");
        assert_eq!(short_alb.kind, AppleMusicEntityKind::Album);
        assert_eq!(short_alb.id, "1146195596");

        for bad in [
            "http://music.apple.com/us/album/blonde/1146195596",
            "https://evil.example.com/us/album/blonde/1146195596",
            "https://music.apple.com.evil.com/us/album/blonde/1146195596",
            "https://127.0.0.1/us/album/blonde/1146195596",
            "https://user:pass@music.apple.com/us/album/blonde/1146195596",
            "https://music.apple.com:8443/us/album/blonde/1146195596",
            "https://music.apple.com/us/playlist/foo/pl.12345",
            "https://music.apple.com/us/album/not-a-number/abc",
        ] {
            assert!(
                validate_and_parse_apple_music_url(bad).is_none(),
                "expected URL to be rejected: {}",
                bad
            );
        }
    }
}
