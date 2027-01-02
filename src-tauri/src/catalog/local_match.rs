use crate::catalog::explore::canonical_album_key;
use crate::catalog::normalize::canonical_release_title;
use crate::catalog::types::CatalogAlbumResult;
use crate::catalog::CatalogService;
use crate::library::pairs::{load_all_album_pairs, strip_edition_suffix};
use crate::missing::diff::{
    fuzzy_similarity, has_mismatched_sequel_number, is_likely_same_title, normalize_title,
    strip_album_scoped_variants,
};
use anyhow::Result;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};

impl CatalogService {
    pub async fn load_local_lookup(&self) -> Result<Arc<LocalLookupBundle>> {
        if let Some(ref cached) = *self.local_lookup_cache.read() {
            return Ok(Arc::clone(cached));
        }

        // Phase 1 (<5ms): Pull raw SQLite rows on the dedicated WAL reader connection and release
        // the DB lock immediately before any Rust string normalization or index building.
        type RawArtistRow = (i64, String, String, bool, Option<String>);
        type RawAlbumRow = (i64, i64, String, String, i64, Option<String>, Option<String>);
        type RawTrackRow = (
            i64,
            i64,
            i64,
            Option<i64>,
            String,
            Option<String>,
            Option<i64>,
            String,
            String,
        );

        let (raw_artists, raw_albums, pair_map, raw_tracks) = self
            .db
            .run_read(|conn| {
                let mut raw_artists: Vec<RawArtistRow> = Vec::new();
                {
                    let mut st = conn.prepare(
                        "SELECT id, display_name, folder_name, track_discography, banner_path FROM local_artists",
                    )?;
                    let rows = st.query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)? != 0,
                            r.get::<_, Option<String>>(4)?,
                        ))
                    })?;
                    for row in rows.flatten() {
                        raw_artists.push(row);
                    }
                }

                let mut raw_albums: Vec<RawAlbumRow> = Vec::new();
                {
                    let mut st = conn.prepare(
                        "SELECT al.id, ar.id, ar.display_name, al.title, al.owned_tracks, al.catalog_id, al.album_artist
                         FROM local_albums al JOIN local_artists ar ON ar.id = al.artist_id",
                    )?;
                    let rows = st.query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, String>(3)?,
                            r.get::<_, i64>(4)?,
                            r.get::<_, Option<String>>(5)?,
                            r.get::<_, Option<String>>(6)?,
                        ))
                    })?;
                    for row in rows.flatten() {
                        raw_albums.push(row);
                    }
                }

                let (pair_map, _) = load_all_album_pairs(conn).unwrap_or_default();

                let mut raw_tracks: Vec<RawTrackRow> = Vec::new();
                {
                    let mut st = conn.prepare(
                        "SELECT id, album_id, artist_id, track_number, title, isrc, duration_ms, quality_tier, codec
                         FROM local_tracks",
                    )?;
                    let rows = st.query_map([], |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, Option<i64>>(3)?,
                            r.get::<_, String>(4)?,
                            r.get::<_, Option<String>>(5)?,
                            r.get::<_, Option<i64>>(6)?,
                            r.get::<_, String>(7)?,
                            r.get::<_, String>(8)?,
                        ))
                    })?;
                    for row in rows.flatten() {
                        raw_tracks.push(row);
                    }
                }

                Ok((raw_artists, raw_albums, pair_map, raw_tracks))
            })
            .await?;

        // Phase 2: Normalize each unique artist/album ONCE (51 artists + 391 albums instead of
        // re-normalizing across 3,202 tracks) and build O(1) lookup indexes off the DB lock.
        let bundle = tokio::task::spawn_blocking(move || {
            let mut artists = HashMap::with_capacity(raw_artists.len() * 2);
            let mut artists_with_banner = HashSet::new();
            let mut norm_artist_by_id: HashMap<i64, String> =
                HashMap::with_capacity(raw_artists.len());
            for (id, disp, fold, td, banner_path) in raw_artists {
                let norm_disp = normalize_title(&disp);
                norm_artist_by_id.insert(id, norm_disp.clone());
                artists.insert(norm_disp, (id, td));
                artists.insert(normalize_title(&fold), (id, td));
                if banner_path
                    .as_deref()
                    .map(|p| !p.trim().is_empty())
                    .unwrap_or(false)
                {
                    artists_with_banner.insert(id);
                }
            }

            let mut album_owned_by_id: HashMap<i64, i64> = HashMap::with_capacity(raw_albums.len());
            for row in &raw_albums {
                album_owned_by_id.insert(row.0, row.4);
            }

            let effective_owned = |alb_id: i64, base_owned: i64| -> i64 {
                let mut sum = base_owned;
                if let Some(peers) = pair_map.get(&alb_id) {
                    for &(pid, _) in peers {
                        if let Some(&p_owned) = album_owned_by_id.get(&pid) {
                            sum += p_owned;
                        }
                    }
                }
                sum
            };

            let mut albums = HashMap::with_capacity(raw_albums.len());
            let mut albums_by_canonical: HashMap<String, (i64, i64)> =
                HashMap::with_capacity(raw_albums.len());
            let mut albums_by_base_edition: HashMap<String, (i64, i64)> =
                HashMap::with_capacity(raw_albums.len());
            let mut albums_by_artist_id: HashMap<i64, Vec<(i64, String, i64)>> = HashMap::new();
            let mut owned_base_keys = HashSet::with_capacity(raw_albums.len() * 3);
            let mut album_by_catalog_id = HashMap::new();
            let mut album_meta = HashMap::with_capacity(raw_albums.len());
            let mut album_title_norm_by_id: HashMap<i64, (String, String)> =
                HashMap::with_capacity(raw_albums.len());
            let mut album_artist_names: HashMap<i64, Vec<String>> =
                HashMap::with_capacity(raw_albums.len());

            for (id, art_id, ar, al, owned, cid, album_artist) in raw_albums {
                let eff_owned = effective_owned(id, owned);
                let norm_ar = norm_artist_by_id
                    .get(&art_id)
                    .cloned()
                    .unwrap_or_else(|| normalize_title(&ar));
                let norm_al = normalize_title(&al);
                album_title_norm_by_id.insert(id, (al.clone(), norm_al.clone()));
                let canon_al = canonical_release_title(&al);
                let stripped_al = strip_edition_suffix(&al);
                let exact = format!("{}::{}", norm_ar, norm_al);
                let canon_key = format!("{}::{}", norm_ar, canon_al);
                let base_key = format!("{}::{}", norm_ar, stripped_al);

                albums.insert(exact.clone(), (id, eff_owned));
                if !canon_al.is_empty() {
                    albums_by_canonical
                        .entry(canon_key)
                        .and_modify(|e| {
                            if eff_owned > e.1 {
                                *e = (id, eff_owned);
                            }
                        })
                        .or_insert((id, eff_owned));
                }
                albums_by_base_edition
                    .entry(base_key.clone())
                    .and_modify(|e| {
                        if eff_owned > e.1 {
                            *e = (id, eff_owned);
                        }
                    })
                    .or_insert((id, eff_owned));

                owned_base_keys.insert(exact);
                owned_base_keys.insert(base_key);
                if !canon_al.is_empty() {
                    owned_base_keys.insert(format!("{}::{}", norm_ar, canon_al));
                }

                let mut names = vec![ar];
                if let Some(aa) = album_artist
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    let norm_aa = normalize_title(&aa);
                    owned_base_keys.insert(format!("{}::{}", norm_aa, norm_al));
                    let aa_base = format!("{}::{}", norm_aa, stripped_al);
                    owned_base_keys.insert(aa_base.clone());
                    if !canon_al.is_empty() {
                        albums_by_canonical
                            .entry(format!("{}::{}", norm_aa, canon_al))
                            .or_insert((id, eff_owned));
                    }
                    albums_by_base_edition
                        .entry(aa_base)
                        .or_insert((id, eff_owned));
                    names.push(aa);
                }
                album_artist_names.insert(id, names);
                albums_by_artist_id
                    .entry(art_id)
                    .or_default()
                    .push((id, al.clone(), eff_owned));
                album_meta.insert(id, (art_id, al));
                if let Some(c) = cid.filter(|s| !s.is_empty()) {
                    album_by_catalog_id.insert(c, id);
                }
            }

            let mut tracks = Vec::with_capacity(raw_tracks.len());
            let mut tracks_by_album: HashMap<i64, Vec<usize>> = HashMap::new();
            let mut tracks_by_isrc: HashMap<String, usize> = HashMap::new();
            let mut tracks_by_artist: HashMap<String, Vec<usize>> =
                HashMap::with_capacity(norm_artist_by_id.len());

            for (id, album_id, artist_id, track_number, raw_title, isrc, duration_ms, quality_tier, codec) in
                raw_tracks
            {
                let norm_artist = norm_artist_by_id
                    .get(&artist_id)
                    .cloned()
                    .unwrap_or_default();
                let (album_title, norm_album) = album_title_norm_by_id
                    .get(&album_id)
                    .cloned()
                    .unwrap_or_default();
                let norm_title = normalize_title(&raw_title);
                let idx = tracks.len();
                tracks_by_album.entry(album_id).or_default().push(idx);
                if let Some(ref code) = isrc {
                    let trimmed = code.trim();
                    if !trimmed.is_empty() {
                        tracks_by_isrc
                            .entry(trimmed.to_ascii_lowercase())
                            .or_insert(idx);
                    }
                }
                if !norm_artist.is_empty() {
                    tracks_by_artist
                        .entry(norm_artist.clone())
                        .or_default()
                        .push(idx);
                }
                tracks.push(LocalTrackLookup {
                    id,
                    album_id,
                    artist_id,
                    norm_artist,
                    norm_album,
                    album_title,
                    track_number,
                    norm_title,
                    raw_title,
                    isrc,
                    duration_ms,
                    quality_tier,
                    codec,
                });
            }

            // Propagate canonical ownership keys across paired album editions
            for (&alb_id, peers) in &pair_map {
                let Some(names_a) = album_artist_names.get(&alb_id) else {
                    continue;
                };
                for &(peer_id, _) in peers {
                    if let Some((_, peer_title)) = album_meta.get(&peer_id) {
                        for ar_a in names_a {
                            owned_base_keys.insert(canonical_album_key(ar_a, peer_title));
                        }
                    }
                }
            }

            LocalLookupBundle {
                artists,
                artists_with_banner,
                albums,
                albums_by_canonical,
                albums_by_base_edition,
                albums_by_artist_id,
                owned_base_keys,
                album_by_catalog_id,
                album_meta,
                pair_map,
                tracks,
                tracks_by_album,
                tracks_by_isrc,
                tracks_by_artist,
            }
        })
        .await?;

        let arc = Arc::new(bundle);
        *self.local_lookup_cache.write() = Some(Arc::clone(&arc));
        Ok(arc)
    }
}

#[derive(Debug, Clone)]
pub struct LocalLookupBundle {
    pub artists: HashMap<String, (i64, bool)>,
    pub artists_with_banner: HashSet<i64>,
    pub albums: HashMap<String, (i64, i64)>,
    pub albums_by_canonical: HashMap<String, (i64, i64)>,
    pub albums_by_base_edition: HashMap<String, (i64, i64)>,
    pub albums_by_artist_id: HashMap<i64, Vec<(i64, String, i64)>>,
    pub owned_base_keys: HashSet<String>,
    pub album_by_catalog_id: HashMap<String, i64>,
    pub album_meta: HashMap<i64, (i64, String)>,
    pub pair_map: HashMap<i64, Vec<(i64, bool)>>,
    pub tracks: Vec<LocalTrackLookup>,
    pub tracks_by_album: HashMap<i64, Vec<usize>>,
    pub tracks_by_isrc: HashMap<String, usize>,
    pub tracks_by_artist: HashMap<String, Vec<usize>>,
}

/// Match a catalog album against the user's local library using catalog IDs, exact normalized
/// title, Beets-style canonical title (stripping `- Single`, `- EP`, `(Deluxe)`, `[Explicit]`,
/// `(feat. ...)`, etc.), edition-stripped base title (`MUSIC - SORRY 4 DA WAIT` <-> `MUSIC`),
/// and artist-scoped title matching so an owned release NEVER splits into Not in Library.
pub fn find_local_album_match(
    bundle: &LocalLookupBundle,
    alb: &CatalogAlbumResult,
    scoped_local_artist_id: Option<i64>,
) -> Option<(i64, i64)> {
    // 1. Direct catalog ID match (primary ID, iTunes collection ID, or Deezer ID)
    let id_candidates = [
        Some(alb.id.as_str()),
        alb.itunes_collection_id.as_deref(),
        alb.deezer_id.as_deref(),
    ];
    for cid in id_candidates.into_iter().flatten() {
        if let Some(&lid) = bundle.album_by_catalog_id.get(cid) {
            if let Some(hit) = bundle.albums.values().find(|(aid, _)| *aid == lid).copied() {
                return Some(hit);
            }
        }
    }

    let norm_art = normalize_title(&alb.artist_name);
    let norm_title = normalize_title(&alb.title);
    let canon_title = canonical_release_title(&alb.title);

    // 2. Exact `(artist, normalized_title)`
    let exact_key = format!("{}::{}", norm_art, norm_title);
    if let Some(&hit) = bundle.albums.get(&exact_key) {
        return Some(hit);
    }

    // 3. Canonical `(artist, canonical_release_title)` (fixes `ALL RED` <-> `ALL RED - Single`,
    //    `Smaxk Or Die (feat. Playboi Carti)` <-> `Smaxk Or Die (feat. Playboi Carti) - Single`)
    if !canon_title.is_empty() {
        let canon_key = format!("{}::{}", norm_art, canon_title);
        if let Some(&hit) = bundle.albums_by_canonical.get(&canon_key) {
            return Some(hit);
        }
    }

    // 4. Edition-stripped base key (fixes `MUSIC - SORRY 4 DA WAIT` <-> `MUSIC`)
    let base_key = canonical_album_key(&alb.artist_name, &alb.title);
    if let Some(&hit) = bundle.albums_by_base_edition.get(&base_key) {
        return Some(hit);
    }

    // 5. Artist-scoped local album sweep (handles featured credits & alias mismatches on the artist's page)
    if let Some(local_art_id) = scoped_local_artist_id {
        if let Some(list) = bundle.albums_by_artist_id.get(&local_art_id) {
            let alb_base = strip_edition_suffix(&alb.title);
            for (lid, loc_title, owned) in list {
                let loc_canon = canonical_release_title(loc_title);
                let loc_base = strip_edition_suffix(loc_title);
                if (!canon_title.is_empty() && !loc_canon.is_empty() && loc_canon == canon_title)
                    || (!alb_base.is_empty() && !loc_base.is_empty() && loc_base == alb_base)
                {
                    return Some((*lid, *owned));
                }
            }
        }
    }

    None
}

#[derive(Debug, Clone)]
pub struct LocalTrackLookup {
    pub id: i64,
    pub album_id: i64,
    #[allow(dead_code)]
    pub artist_id: i64,
    pub norm_artist: String,
    pub album_title: String,
    pub norm_album: String,
    pub track_number: Option<i64>,
    pub raw_title: String,
    pub norm_title: String,
    pub isrc: Option<String>,
    pub duration_ms: Option<i64>,
    pub quality_tier: String,
    pub codec: String,
}

#[derive(Debug, Clone)]
pub struct LocalTrackMatch {
    pub id: i64,
    pub album_id: i64,
    pub album_title: String,
    pub quality_tier: String,
    pub codec: String,
    pub is_shared: bool,
}

fn artists_match(local_norm_artist: &str, target_norm_artist: &str) -> bool {
    if local_norm_artist.is_empty() || target_norm_artist.is_empty() {
        return false;
    }
    if local_norm_artist == target_norm_artist
        || target_norm_artist.contains(local_norm_artist)
        || local_norm_artist.contains(target_norm_artist)
    {
        return true;
    }
    let lc = local_norm_artist.replace(' ', "");
    let tc = target_norm_artist.replace(' ', "");
    if !lc.is_empty() && lc == tc {
        return true;
    }
    // Both inputs are already normalized via normalize_title(); run cheap fuzzy check BEFORE
    // regex sequel extraction so non-matching artists skip regexes completely.
    fuzzy_similarity(local_norm_artist, target_norm_artist) >= 0.84
        && !has_mismatched_sequel_number(local_norm_artist, target_norm_artist)
}

fn variant_keyword_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b(remix(es)?|instrumental(s)?|acapella|a cappella|sped up|slowed|live|acoustic|demo)\b").unwrap()
    })
}

fn match_within_album_tracks(
    album_tracks: &[&LocalTrackLookup],
    track_number: Option<i64>,
    title: &str,
    n_title: &str,
    b_title: &str,
    isrc: Option<&str>,
    duration_ms: i64,
    is_shared: bool,
) -> Option<LocalTrackMatch> {
    let to_match = |l: &LocalTrackLookup| LocalTrackMatch {
        id: l.id,
        album_id: l.album_id,
        album_title: l.album_title.clone(),
        quality_tier: l.quality_tier.clone(),
        codec: l.codec.clone(),
        is_shared,
    };

    // 1. Exact ISRC
    if let Some(code) = isrc.filter(|s| !s.is_empty()) {
        if let Some(hit) = album_tracks
            .iter()
            .find(|l| l.isrc.as_deref().map(|s| s.eq_ignore_ascii_case(code)).unwrap_or(false))
        {
            return Some(to_match(hit));
        }
    }

    // 2. Exact normalized title match — NO duration rejection (handles CD/vinyl vs streaming drift!)
    if !n_title.is_empty() {
        if let Some(hit) = album_tracks.iter().find(|l| l.norm_title == n_title) {
            return Some(to_match(hit));
        }
    }

    // 3. Exact raw trimmed case-insensitive match when normalized title is empty (e.g. "?????" or "?") — NO duration rejection
    if n_title.is_empty() && !title.trim().is_empty() {
        let trimmed = title.trim();
        if let Some(hit) = album_tracks
            .iter()
            .find(|l| l.raw_title.trim().eq_ignore_ascii_case(trimmed))
        {
            return Some(to_match(hit));
        }
    }

    // 4. Relaxed stripped base-title match (ignores (Live ...), (Remix), + Artist, feat.) without duration gate if exact base title + same track_number
    if !b_title.is_empty() {
        if let Some(tn) = track_number.filter(|&n| n > 0) {
            if let Some(hit) = album_tracks.iter().find(|l| {
                l.track_number == Some(tn) && strip_album_scoped_variants(&l.raw_title) == b_title
            }) {
                return Some(to_match(hit));
            }
        }
        // Stripped base title exact match within ±6s (when duration available)
        if let Some(hit) = album_tracks.iter().find(|l| {
            let b_local = strip_album_scoped_variants(&l.raw_title);
            if b_local != b_title {
                return false;
            }
            match (l.duration_ms.filter(|&d| d > 0), duration_ms > 0) {
                (Some(ldur), true) => (ldur - duration_ms).abs() <= 6000,
                _ => true,
            }
        }) {
            return Some(to_match(hit));
        }
    }

    // 5. Same track_number + duration within ±5s (fixes symbol-only tracks like ????? vs _____, censored tracks, localized titles)
    if let Some(tn) = track_number.filter(|&n| n > 0) {
        if duration_ms > 0 {
            if let Some(hit) = album_tracks.iter().find(|l| {
                l.track_number == Some(tn)
                    && l.duration_ms
                        .map(|ldur| ldur > 0 && (ldur - duration_ms).abs() <= 5000)
                        .unwrap_or(false)
            }) {
                return Some(to_match(hit));
            }
        }
    }

    // 6. Prefix match + duration within ±2s
    if duration_ms > 0 && !b_title.is_empty() && b_title.len() >= 3 {
        if let Some(hit) = album_tracks.iter().find(|l| {
            let b_local = strip_album_scoped_variants(&l.raw_title);
            if b_local.len() < 3 {
                return false;
            }
            let prefix_ok = b_local.starts_with(b_title) || b_title.starts_with(&b_local);
            prefix_ok
                && l.duration_ms
                    .map(|ldur| ldur > 0 && (ldur - duration_ms).abs() <= 2000)
                    .unwrap_or(false)
        }) {
            return Some(to_match(hit));
        }
    }

    // 7. Fuzzy normalized / stripped title + duration within ±6s
    if !b_title.is_empty() {
        if let Some(hit) = album_tracks.iter().find(|l| {
            let b_local = strip_album_scoped_variants(&l.raw_title);
            let title_ok = is_likely_same_title(&l.norm_title, n_title)
                || (!b_local.is_empty() && fuzzy_similarity(&b_local, b_title) >= 0.84);
            if !title_ok {
                return false;
            }
            match (l.duration_ms.filter(|&d| d > 0), duration_ms > 0) {
                (Some(ldur), true) => (ldur - duration_ms).abs() <= 6000,
                _ => true,
            }
        }) {
            return Some(to_match(hit));
        }
    }

    None
}

/// Shared Phase 3(b)/(c)/(d) cross-release track matching over a pre-filtered artist-scoped slice.
fn match_artist_scoped_tracks(
    candidates: &[&LocalTrackLookup],
    album_title: Option<&str>,
    track_number: Option<i64>,
    title: &str,
    n_title: &str,
    duration_ms: i64,
) -> Option<LocalTrackMatch> {
    if candidates.is_empty() {
        return None;
    }
    let n_alb = album_title.map(normalize_title).unwrap_or_default();
    let target_is_variant = variant_keyword_regex().is_match(n_title);
    let target_alb_is_variant = variant_keyword_regex().is_match(&n_alb);

    // (b) Same artist + same normalized album + exact track_number + duration within ±5s
    if let Some(tn) = track_number.filter(|&n| n > 0) {
        if !n_alb.is_empty() && duration_ms > 0 {
            for &l in candidates {
                if l.track_number != Some(tn) {
                    continue;
                }
                if l.norm_album.is_empty()
                    || !is_likely_same_title(&l.norm_album, &n_alb)
                    || variant_keyword_regex().is_match(&l.norm_album) != target_alb_is_variant
                {
                    continue;
                }
                if !n_title.is_empty()
                    && !l.norm_title.is_empty()
                    && variant_keyword_regex().is_match(&l.norm_title) != target_is_variant
                {
                    continue;
                }
                if let Some(ldur) = l.duration_ms.filter(|&d| d > 0) {
                    if (ldur - duration_ms).abs() <= 5000 {
                        return Some(LocalTrackMatch {
                            id: l.id,
                            album_id: l.album_id,
                            album_title: l.album_title.clone(),
                            quality_tier: l.quality_tier.clone(),
                            codec: l.codec.clone(),
                            is_shared: false,
                        });
                    }
                }
            }
        }
    }

    // (c) Raw trimmed case-insensitive match when normalize_title is empty
    if n_title.is_empty() && !title.trim().is_empty() {
        let trimmed_target = title.trim();
        for &l in candidates {
            if !n_alb.is_empty()
                && !l.norm_album.is_empty()
                && variant_keyword_regex().is_match(&l.norm_album) != target_alb_is_variant
            {
                continue;
            }
            if l.raw_title.trim().eq_ignore_ascii_case(trimmed_target) {
                if let Some(ldur) = l.duration_ms.filter(|&d| d > 0) {
                    if duration_ms > 0 && (ldur - duration_ms).abs() > 6000 {
                        continue;
                    }
                }
                return Some(LocalTrackMatch {
                    id: l.id,
                    album_id: l.album_id,
                    album_title: l.album_title.clone(),
                    quality_tier: l.quality_tier.clone(),
                    codec: l.codec.clone(),
                    is_shared: false,
                });
            }
        }
    }

    // (d) Normalized / fuzzy title + duration within ±6s
    if n_title.is_empty() {
        return None;
    }
    for &l in candidates {
        if variant_keyword_regex().is_match(&l.norm_title) != target_is_variant {
            continue;
        }
        if is_likely_same_title(&l.norm_title, n_title) {
            if let Some(ldur) = l.duration_ms {
                if duration_ms > 0 && (ldur - duration_ms).abs() > 6000 {
                    continue;
                }
            }
            return Some(LocalTrackMatch {
                id: l.id,
                album_id: l.album_id,
                album_title: l.album_title.clone(),
                quality_tier: l.quality_tier.clone(),
                codec: l.codec.clone(),
                is_shared: false,
            });
        }
    }
    None
}

/// O(1)-indexed version of `match_local_track` backed by `LocalLookupBundle`'s album, ISRC, and
/// artist hash indexes. Eliminates O(search_tracks × total_library_tracks) full-library scans
/// (10,200ms -> <1ms on a 3,200-track library).
#[allow(clippy::too_many_arguments)]
pub fn match_local_track_in_bundle(
    bundle: &LocalLookupBundle,
    scoped_local_album_id: Option<i64>,
    paired_album_ids: &[i64],
    artist: &str,
    album_artist: Option<&str>,
    album_title: Option<&str>,
    track_number: Option<i64>,
    title: &str,
    isrc: Option<&str>,
    duration_ms: i64,
) -> Option<LocalTrackMatch> {
    let n_title = normalize_title(title);
    let b_title = strip_album_scoped_variants(title);

    // Phase 1: Album-scoped match via O(1) album index
    if let Some(aid) = scoped_local_album_id {
        if let Some(idxs) = bundle.tracks_by_album.get(&aid) {
            let scoped: Vec<&LocalTrackLookup> = idxs.iter().map(|&i| &bundle.tracks[i]).collect();
            if let Some(hit) = match_within_album_tracks(
                &scoped,
                track_number,
                title,
                &n_title,
                &b_title,
                isrc,
                duration_ms,
                false,
            ) {
                return Some(hit);
            }
        }
    }

    // Phase 2: Noctis Paired-Album Shared Ownership via O(1) album index
    if !paired_album_ids.is_empty() {
        let mut paired: Vec<&LocalTrackLookup> = Vec::new();
        for &pid in paired_album_ids {
            if let Some(idxs) = bundle.tracks_by_album.get(&pid) {
                paired.extend(idxs.iter().map(|&i| &bundle.tracks[i]));
            }
        }
        if !paired.is_empty() {
            if let Some(hit) = match_within_album_tracks(
                &paired,
                track_number,
                title,
                &n_title,
                &b_title,
                isrc,
                duration_ms,
                true,
            ) {
                return Some(hit);
            }
        }
    }

    // Phase 3(a): O(1) Exact ISRC lookup
    if let Some(code) = isrc.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(&idx) = bundle.tracks_by_isrc.get(&code.to_ascii_lowercase()) {
            let hit = &bundle.tracks[idx];
            return Some(LocalTrackMatch {
                id: hit.id,
                album_id: hit.album_id,
                album_title: hit.album_title.clone(),
                quality_tier: hit.quality_tier.clone(),
                codec: hit.codec.clone(),
                is_shared: false,
            });
        }
    }

    // Phase 3(b)/(c)/(d): Match artist ONCE per unique library artist key (~50 keys) instead of
    // per library track (3,200+ tracks).
    let n_art = normalize_title(artist);
    let n_alb_art = album_artist.map(normalize_title).unwrap_or_default();
    if n_art.is_empty() && n_alb_art.is_empty() {
        return None;
    }

    let mut candidates: Vec<&LocalTrackLookup> = Vec::new();
    for (local_art_key, idxs) in &bundle.tracks_by_artist {
        let ok = (!n_art.is_empty() && artists_match(local_art_key, &n_art))
            || (!n_alb_art.is_empty() && artists_match(local_art_key, &n_alb_art));
        if ok {
            candidates.extend(idxs.iter().map(|&i| &bundle.tracks[i]));
        }
    }

    match_artist_scoped_tracks(
        &candidates,
        album_title,
        track_number,
        title,
        &n_title,
        duration_ms,
    )
}

pub fn match_local_track(
    locals: &[LocalTrackLookup],
    scoped_local_album_id: Option<i64>,
    paired_album_ids: &[i64],
    artist: &str,
    album_artist: Option<&str>,
    album_title: Option<&str>,
    track_number: Option<i64>,
    title: &str,
    isrc: Option<&str>,
    duration_ms: i64,
) -> Option<LocalTrackMatch> {
    let n_title = normalize_title(title);
    let b_title = strip_album_scoped_variants(title);

    // Phase 1: Album-scoped match (NO artist name equality required — fixes collab/alias/soundtrack folders!)
    if let Some(aid) = scoped_local_album_id {
        let scoped: Vec<&LocalTrackLookup> =
            locals.iter().filter(|l| l.album_id == aid).collect();
        if let Some(hit) = match_within_album_tracks(
            &scoped,
            track_number,
            title,
            &n_title,
            &b_title,
            isrc,
            duration_ms,
            false,
        ) {
            return Some(hit);
        }
    }

    // Phase 2: Noctis Paired-Album Shared Ownership (NO artist name equality required!)
    if !paired_album_ids.is_empty() {
        let paired: Vec<&LocalTrackLookup> = locals
            .iter()
            .filter(|l| paired_album_ids.contains(&l.album_id))
            .collect();
        if let Some(hit) = match_within_album_tracks(
            &paired,
            track_number,
            title,
            &n_title,
            &b_title,
            isrc,
            duration_ms,
            true,
        ) {
            return Some(hit);
        }
    }

    // Phase 3: Global artist-scoped cross-release fallback (e.g. Fancy That inside Fancy Some More)
    // (a) Exact ISRC
    if let Some(code) = isrc.filter(|s| !s.is_empty()) {
        if let Some(hit) = locals
            .iter()
            .find(|l| l.isrc.as_deref().map(|s| s.eq_ignore_ascii_case(code)).unwrap_or(false))
        {
            return Some(LocalTrackMatch {
                id: hit.id,
                album_id: hit.album_id,
                album_title: hit.album_title.clone(),
                quality_tier: hit.quality_tier.clone(),
                codec: hit.codec.clone(),
                is_shared: false,
            });
        }
    }

    let n_art = normalize_title(artist);
    let n_alb_art = album_artist.map(normalize_title).unwrap_or_default();
    let mut artist_cache: HashMap<&str, bool> = HashMap::new();
    let candidates: Vec<&LocalTrackLookup> = locals
        .iter()
        .filter(|l| {
            *artist_cache.entry(l.norm_artist.as_str()).or_insert_with(|| {
                artists_match(&l.norm_artist, &n_art)
                    || (!n_alb_art.is_empty() && artists_match(&l.norm_artist, &n_alb_art))
            })
        })
        .collect();

    match_artist_scoped_tracks(
        &candidates,
        album_title,
        track_number,
        title,
        &n_title,
        duration_ms,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::types::{CatalogArtistDetail, CatalogArtistResult};
    use crate::db::Database;
    use chrono::Utc;
    use rusqlite::params;
    use std::time::{Duration, Instant};
    #[test]
    fn matches_fancy_that_tracks_from_fancy_some_more_without_matching_remixes() {
        let locals = vec![
            LocalTrackLookup {
                id: 1,
                album_id: 10,
                artist_id: 1,
                norm_artist: "pinkpantheress".to_string(),
                album_title: "Fancy Some More".to_string(),
                norm_album: "fancy some more".to_string(),
                track_number: Some(2),
                raw_title: "Illegal".to_string(),
                norm_title: "illegal".to_string(),
                isrc: None,
                duration_ms: Some(150_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            LocalTrackLookup {
                id: 2,
                album_id: 10,
                artist_id: 1,
                norm_artist: "pinkpantheress".to_string(),
                album_title: "Fancy Some More".to_string(),
                norm_album: "fancy some more".to_string(),
                track_number: Some(12),
                raw_title: "Illegal (Nia Archives Remix)".to_string(),
                norm_title: "illegal nia archives remix".to_string(),
                isrc: None,
                duration_ms: Some(180_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
        ];

        assert!(match_local_track(
            &locals,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("Fancy That"),
            Some(2),
            "Illegal",
            None,
            150_000
        )
        .is_some());
        assert!(match_local_track(
            &locals,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("Fancy Some More"),
            Some(12),
            "Illegal (Nia Archives Remix)",
            None,
            180_000
        )
        .is_some());
        assert!(match_local_track(
            &locals,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("Fancy Some More"),
            Some(9),
            "Girl Like Me (Remix)",
            None,
            160_000
        )
        .is_none());
        // Original track not in locals must NOT match a remix
        let remix_only = vec![locals[1].clone()];
        assert!(match_local_track(
            &remix_only,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("Fancy That"),
            Some(2),
            "Illegal",
            None,
            180_000
        )
        .is_none());
    }

    #[test]
    fn matches_symbol_and_censored_tracks_via_album_track_number_and_raw_fallback() {
        let locals = vec![
            LocalTrackLookup {
                id: 42,
                album_id: 7,
                artist_id: 2,
                norm_artist: "che".to_string(),
                album_title: "closed captions".to_string(),
                norm_album: "closed captions".to_string(),
                track_number: Some(4),
                raw_title: "_____".to_string(),
                norm_title: "".to_string(),
                isrc: None,
                duration_ms: Some(142_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            LocalTrackLookup {
                id: 43,
                album_id: 8,
                artist_id: 2,
                norm_artist: "che".to_string(),
                album_title: "Sayso Says".to_string(),
                norm_album: "sayso says".to_string(),
                track_number: Some(6),
                raw_title: "i <3 seals".to_string(),
                norm_title: "i 3 seals".to_string(),
                isrc: None,
                duration_ms: Some(128_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            LocalTrackLookup {
                id: 44,
                album_id: 9,
                artist_id: 2,
                norm_artist: "che".to_string(),
                album_title: "single q".to_string(),
                norm_album: "single q".to_string(),
                track_number: Some(1),
                raw_title: "?????".to_string(),
                norm_title: "".to_string(),
                isrc: None,
                duration_ms: Some(115_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
        ];

        // (b) Catalog "?????" matches local "_____" via same album + track_number + ±5s duration
        let hit = match_local_track(
            &locals,
            Some(7),
            &[],
            "Che",
            Some("Che"),
            Some("closed captions"),
            Some(4),
            "?????",
            None,
            144_500,
        );
        assert_eq!(hit.as_ref().map(|m| m.id), Some(42));

        // Censored title / symbol title on same album+track matches when within ±5s
        let hit2 = match_local_track(
            &locals,
            Some(8),
            &[],
            "Che",
            Some("Che"),
            Some("Sayso Says"),
            Some(6),
            "i love seals",
            None,
            130_000,
        );
        assert_eq!(hit2.as_ref().map(|m| m.id), Some(43));

        // Different track_number or >5s duration mismatch must NOT match via rule (b)
        assert!(match_local_track(
            &locals,
            None,
            &[],
            "Che",
            Some("Che"),
            Some("closed captions"),
            Some(5),
            "?????",
            None,
            142_000
        )
        .is_none());
        assert!(match_local_track(
            &locals,
            Some(7),
            &[],
            "Che",
            Some("Che"),
            Some("closed captions"),
            Some(4),
            "?????",
            None,
            150_000
        )
        .is_none());

        // (c) Raw trimmed case-insensitive match when normalize_title is empty ("?????" == "?????")
        let hit3 = match_local_track(&locals, None, &[], "Che", None, None, None, " ????? ", None, 116_000);
        assert_eq!(hit3.as_ref().map(|m| m.id), Some(44));

        // Remix album must NOT match original album via rule (b)
        let remix_locals = vec![LocalTrackLookup {
            id: 99,
            album_id: 20,
            artist_id: 1,
            norm_artist: "pinkpantheress".to_string(),
            album_title: "to hell with it (Remixes)".to_string(),
            norm_album: "to hell with it remixes".to_string(),
            track_number: Some(4),
            raw_title: "?????".to_string(),
            norm_title: "".to_string(),
            isrc: None,
            duration_ms: Some(142_000),
            quality_tier: "cd_verified".to_string(),
            codec: "flac".to_string(),
        }];
        assert!(match_local_track(
            &remix_locals,
            None,
            &[],
            "PinkPantheress",
            Some("PinkPantheress"),
            Some("to hell with it"),
            Some(4),
            "?????",
            None,
            142_000
        )
        .is_none());
    }

    #[test]
    fn album_scoped_collab_duration_drift_live_variants_and_paired_ownership_work() {
        let mut locals = vec![
            // Collab/alias track under MFDOOM folder for Madvillain
            LocalTrackLookup {
                id: 100,
                album_id: 50,
                artist_id: 10,
                norm_artist: "mfdoom".to_string(),
                album_title: "Madvillainy".to_string(),
                norm_album: "madvillainy".to_string(),
                track_number: Some(3),
                raw_title: "Accordion".to_string(),
                norm_title: "accordion".to_string(),
                isrc: None,
                duration_ms: Some(118_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            // Exact title inside same album with 35s vinyl/CD vs streaming duration drift (MBDTF/WLR)
            LocalTrackLookup {
                id: 101,
                album_id: 51,
                artist_id: 11,
                norm_artist: "kanye west".to_string(),
                album_title: "My Beautiful Dark Twisted Fantasy".to_string(),
                norm_album: "my beautiful dark twisted fantasy".to_string(),
                track_number: Some(9),
                raw_title: "Runaway".to_string(),
                norm_title: "runaway".to_string(),
                isrc: None,
                duration_ms: Some(547_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
            // Same-album (Live ...) + feat. variant difference
            LocalTrackLookup {
                id: 102,
                album_id: 52,
                artist_id: 11,
                norm_artist: "kanye west".to_string(),
                album_title: "Late Orchestration".to_string(),
                norm_album: "late orchestration".to_string(),
                track_number: Some(1),
                raw_title: "Diamonds from Sierra Leone".to_string(),
                norm_title: "diamonds from sierra leone".to_string(),
                isrc: None,
                duration_ms: Some(248_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            },
        ];
        // Paired Jump Out (1-18) + Jump Out (Bonus Tracks) (19-20)
        for tn in 1..=18 {
            locals.push(LocalTrackLookup {
                id: 200 + tn,
                album_id: 60,
                artist_id: 12,
                norm_artist: "osamason".to_string(),
                album_title: "Jump Out".to_string(),
                norm_album: "jump out".to_string(),
                track_number: Some(tn),
                raw_title: format!("Track {}", tn),
                norm_title: format!("track {}", tn),
                isrc: None,
                duration_ms: Some(140_000),
                quality_tier: "cd_verified".to_string(),
                codec: "flac".to_string(),
            });
        }
        locals.push(LocalTrackLookup {
            id: 219,
            album_id: 61,
            artist_id: 12,
            norm_artist: "osamason".to_string(),
            album_title: "Jump Out (Bonus Tracks)".to_string(),
            norm_album: "jump out".to_string(),
            track_number: Some(19),
            raw_title: "Logo".to_string(),
            norm_title: "logo".to_string(),
            isrc: None,
            duration_ms: Some(145_000),
            quality_tier: "cd_verified".to_string(),
            codec: "flac".to_string(),
        });

        // 1. Collab/alias inside scoped album matches even when catalog artist differs ("Madvillain" vs "MFDOOM")
        let m1 = match_local_track(
            &locals,
            Some(50),
            &[],
            "Madvillain",
            Some("Madlib"),
            Some("Madvillainy"),
            Some(3),
            "Accordion",
            None,
            118_000,
        );
        assert_eq!(m1.as_ref().map(|m| m.id), Some(100));

        // 2. Exact title inside scoped album ignores >30s duration difference
        let m2 = match_local_track(
            &locals,
            Some(51),
            &[],
            "Kanye West",
            Some("Kanye West"),
            Some("My Beautiful Dark Twisted Fantasy"),
            Some(9),
            "Runaway",
            None,
            512_000, // 35s drift
        );
        assert_eq!(m2.as_ref().map(|m| m.id), Some(101));

        // 3. Relaxed same-album (Live ...) variant matches
        let m3 = match_local_track(
            &locals,
            Some(52),
            &[],
            "Kanye West",
            Some("Kanye West"),
            Some("Late Orchestration"),
            Some(1),
            "Diamonds from Sierra Leone (Live at Abbey Road Studios)",
            None,
            248_000,
        );
        assert_eq!(m3.as_ref().map(|m| m.id), Some(102));

        // 4. Noctis paired-album shared ownership: catalog Jump Out (Bonus Tracks) track 5 matches Jump Out track 5 with is_shared = true
        let m4 = match_local_track(
            &locals,
            Some(61),
            &[60],
            "OsamaSon",
            Some("OsamaSon"),
            Some("Jump Out (Bonus Tracks)"),
            Some(5),
            "Track 5",
            None,
            140_000,
        )
        .unwrap();
        assert_eq!(m4.id, 205);
        assert!(m4.is_shared);
        assert_eq!(m4.album_title, "Jump Out");
    }

    #[tokio::test]
    async fn canonical_local_matching_links_smaxk_or_die_and_sorry_4_da_wait() {
        let db = Database::open_in_memory().expect("in-memory db");
        let svc = CatalogService::new(db.clone());
        db.run(|conn| {
            conn.execute(
                "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (1, 'Playboi Carti', 'Playboi Carti', 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at)
                 VALUES (10, 1, 'C:/M/Playboi Carti/Smaxk Or Die', 'Smaxk Or Die', 1, 1),
                        (11, 1, 'C:/M/Playboi Carti/MUSIC', 'MUSIC', 30, 1),
                        (12, 1, 'C:/M/Playboi Carti/MUSIC - SORRY 4 DA WAIT', 'MUSIC - SORRY 4 DA WAIT', 4, 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, title, track_number, quality_tier, updated_at)
                 VALUES (1, 10, 1, 'C:/M/PC/S/01.flac', '01.flac', 1, 100, 'flac', 'Smaxk Or Die', 1, 'cd_verified', 1),
                        (2, 11, 1, 'C:/M/PC/M/01.flac', '01.flac', 1, 100, 'flac', 'POP OUT', 1, 'cd_verified', 1),
                        (3, 12, 1, 'C:/M/PC/MS/31.flac', '31.flac', 1, 100, 'flac', 'DIFFERENT DAY', 31, 'cd_verified', 1)",
                [],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let bundle = svc.load_local_lookup().await.unwrap();
        let mut detail = CatalogArtistDetail {
            artist: CatalogArtistResult {
                provider: "itunes".to_string(),
                id: "982372505".to_string(),
                name: "Playboi Carti".to_string(),
                image_url: None,
                local_artist_id: None,
                in_library: false,
                track_discography: false,
                nb_fan: None,
            },
            albums: vec![CatalogAlbumResult {
                provider: "itunes".to_string(),
                id: "1802162000".to_string(),
                title: "MUSIC - SORRY 4 DA WAIT".to_string(),
                artist_id: "982372505".to_string(),
                artist_name: "Playboi Carti".to_string(),
                cover_url: None,
                release_type: "album".to_string(),
                release_date: Some("2025-03-25".to_string()),
                track_count: Some(34),
                explicit: true,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: Some("1802162000".to_string()),
                apple_music_url: None,
                deezer_id: None,
                fans: None,
            }],
            eps: Vec::new(),
            singles: vec![CatalogAlbumResult {
                provider: "itunes".to_string(),
                id: "1800000001".to_string(),
                title: "Smaxk Or Die (feat. Playboi Carti) - Single".to_string(),
                artist_id: "982372505".to_string(),
                artist_name: "Playboi Carti".to_string(),
                cover_url: None,
                release_type: "single".to_string(),
                release_date: Some("2024-01-01".to_string()),
                track_count: Some(1),
                explicit: true,
                local_album_id: None,
                owned_tracks: 0,
                itunes_collection_id: Some("1800000001".to_string()),
                apple_music_url: None,
                deezer_id: None,
                fans: None,
            }],
            extras: Vec::new(),
            top_tracks: Vec::new(),
            related_artists: Vec::new(),
        };

        svc.overlay_local_on_artist_detail_with_bundle(&mut detail, &bundle)
            .await
            .unwrap();

        let smaxk = &detail.singles[0];
        assert_eq!(smaxk.local_album_id, Some(10), "Smaxk Or Die - Single must match local owned album");
        assert_eq!(smaxk.owned_tracks, 1);

        let music = &detail.albums[0];
        assert!(music.local_album_id.is_some(), "MUSIC - SORRY 4 DA WAIT must match local owned album");
        assert_eq!(music.owned_tracks, 34, "paired MUSIC + SORRY 4 DA WAIT must aggregate effective owned tracks");
    }

    #[tokio::test]
    async fn local_lookup_cache_hits_ram_and_invalidates_on_library_change() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Artist One', 'Artist One', ?1)",
                params![now],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let svc = CatalogService::new(db.clone());
        let first = svc.load_local_lookup().await.unwrap();
        assert!(first.artists.contains_key(&normalize_title("Artist One")));

        // Insert a second artist directly into SQLite without invalidating RAM cache
        db.run(move |conn| {
            conn.execute(
                "INSERT INTO local_artists (folder_name, display_name, updated_at) VALUES ('Artist Two', 'Artist Two', ?1)",
                params![now],
            )?;
            Ok(())
        })
        .await
        .unwrap();

        let second = svc.load_local_lookup().await.unwrap();
        assert!(
            Arc::ptr_eq(&first, &second),
            "expected in-memory LocalLookup cache hit returning the same Arc"
        );
        assert!(!second.artists.contains_key(&normalize_title("Artist Two")));

        // Invalidate cache (as scanner/watcher/importer/routes do on library mutation)
        svc.invalidate_local_lookup();
        let third = svc.load_local_lookup().await.unwrap();
        assert!(!Arc::ptr_eq(&first, &third));
        assert!(third.artists.contains_key(&normalize_title("Artist Two")));
    }

    #[tokio::test]
    async fn match_local_track_in_bundle_matches_owned_and_skips_unowned_fast() {
        let db = Database::open_in_memory().unwrap();
        let now = Utc::now().timestamp();
        db.run(move |conn| {
            for a in 1..=30i64 {
                conn.execute(
                    "INSERT INTO local_artists (id, folder_name, display_name, updated_at) VALUES (?1, ?2, ?2, ?3)",
                    params![a, format!("Artist {}", a), now],
                )?;
                conn.execute(
                    "INSERT INTO local_albums (id, artist_id, folder_path, title, owned_tracks, updated_at) VALUES (?1, ?1, ?2, ?3, 15, ?4)",
                    params![a, format!("C:/M/A{}/Alb{}", a, a), format!("Album {}", a), now],
                )?;
                for t in 1..=15i64 {
                    let tid = a * 100 + t;
                    conn.execute(
                        "INSERT INTO local_tracks (id, album_id, artist_id, file_path, filename, mtime, file_size, codec, duration_ms, title, track_number, disc_number, isrc, quality_tier, updated_at)
                         VALUES (?1, ?2, ?3, ?4, '01.flac', ?5, 1000, 'flac', 200000, ?6, ?7, 1, ?8, 'lossless', ?5)",
                        params![
                            tid,
                            a,
                            a,
                            format!("C:/M/A{}/Alb{}/{}.flac", a, a, t),
                            now,
                            format!("Track {} Song", t),
                            t,
                            format!("USRC{:08}", tid),
                        ],
                    )?;
                }
            }
            Ok(())
        })
        .await
        .unwrap();

        let svc = CatalogService::new(db);
        let bundle = svc.load_local_lookup().await.unwrap();
        assert_eq!(bundle.tracks.len(), 450);

        // Owned ISRC match (O(1))
        let isrc_hit = match_local_track_in_bundle(
            &bundle,
            None,
            &[],
            "Completely Different Artist",
            None,
            None,
            None,
            "Unrelated Title",
            Some("usrc00000505"),
            200000,
        );
        assert_eq!(isrc_hit.map(|m| m.id), Some(505));

        // Owned artist + title match
        let art_hit = match_local_track_in_bundle(
            &bundle,
            None,
            &[],
            "Artist 12",
            None,
            Some("Album 12"),
            Some(3),
            "Track 3 Song",
            None,
            200000,
        );
        assert_eq!(art_hit.map(|m| m.id), Some(1203));

        // 15 unowned tracks for an artist NOT in library must resolve in milliseconds (not seconds!)
        let t0 = Instant::now();
        for i in 1..=15 {
            let miss = match_local_track_in_bundle(
                &bundle,
                None,
                &[],
                "Lazer Dim 700",
                None,
                Some("Injoy"),
                Some(i),
                &format!("Asian Rock {}", i),
                None,
                160000,
            );
            assert!(miss.is_none());
        }
        assert!(
            t0.elapsed() < Duration::from_millis(250),
            "15 unowned track overlays took {:?} — regression to O(N*M) scan!",
            t0.elapsed()
        );
    }
}
