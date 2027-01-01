import assert from 'node:assert/strict';
import {
  canonicalTrackTitle,
  highlightMatchParts,
  parseSearchQuery,
  rankAllSearchResults,
  shouldSwapTopResult,
} from './searchRanking.ts';
import type {
  CatalogAlbumResult,
  CatalogArtistResult,
  CatalogTrackResult,
} from '../api/types.ts';

const mkArtist = (overrides: Partial<CatalogArtistResult> & { id: string; name: string }): CatalogArtistResult => ({
  provider: 'deezer',
  image_url: null,
  local_artist_id: null,
  in_library: false,
  track_discography: false,
  ...overrides,
});

const mkAlbum = (
  overrides: Partial<CatalogAlbumResult> & { id: string; title: string; artist_name: string },
): CatalogAlbumResult => ({
  provider: 'deezer',
  artist_id: 'a1',
  cover_url: null,
  release_type: 'album',
  release_date: '2024-01-01',
  track_count: 10,
  explicit: false,
  local_album_id: null,
  owned_tracks: 0,
  ...overrides,
});

const mkTrack = (
  overrides: Partial<CatalogTrackResult> & { id: string; title: string; artist_name: string },
): CatalogTrackResult => ({
  provider: 'deezer',
  album_id: 'alb1',
  album_title: 'Single',
  cover_url: null,
  duration_ms: 148000,
  track_number: 1,
  disc_number: 1,
  isrc: null,
  preview_url: null,
  explicit: false,
  local_track_id: null,
  local_quality_tier: null,
  local_codec: null,
  ...overrides,
});

// 1. Exact artist query -> Artist wins Top Result
{
  const res = rankAllSearchResults({
    query: 'playboi carti',
    artists: [
      mkArtist({ id: '1', name: 'Playboi Carti', nb_fan: 4_200_000 }),
      mkArtist({ id: '2', name: 'Playboi Carti Type Beats', nb_fan: 120 }),
    ],
    albums: [
      mkAlbum({ id: '10', title: 'Whole Lotta Red', artist_name: 'Playboi Carti', track_count: 24, fans: 900_000 }),
      mkAlbum({ id: '11', title: 'Playboi Carti', artist_name: 'Playboi Carti', track_count: 15, fans: 600_000 }),
    ],
    tracks: [
      mkTrack({ id: '100', title: 'Magnolia', artist_name: 'Playboi Carti', album_title: 'Playboi Carti', rank: 850_000 }),
    ],
  });
  assert.equal(res.topResult?.kind, 'artist', 'Exact artist query should pick artist');
  assert.equal(res.topResult?.item && 'name' in res.topResult.item ? res.topResult.item.name : '', 'Playboi Carti');
  assert.equal(res.artists[0]?.item.name, 'Playboi Carti');
}

// 2. Exact album query -> Album wins Top Result (even when owned unrelated item exists)
{
  const res = rankAllSearchResults({
    query: 'in rainbows',
    artists: [
      mkArtist({ id: '1', name: 'Radiohead', in_library: true, local_artist_id: 1, nb_fan: 8_000_000 }),
    ],
    albums: [
      mkAlbum({ id: '20', title: 'In Rainbows', artist_name: 'Radiohead', release_type: 'album', track_count: 10, fans: 1_200_000 }),
      mkAlbum({ id: '21', title: 'In Rainbows Disk 2', artist_name: 'Radiohead', release_type: 'album', track_count: 8, fans: 200_000 }),
    ],
    tracks: [
      mkTrack({ id: '200', title: '15 Step', artist_name: 'Radiohead', album_title: 'In Rainbows', rank: 750_000, local_track_id: 5 }),
      mkTrack({ id: '201', title: 'In Rainbows (Tribute Version)', artist_name: 'Vitamin String Quartet', album_title: 'Tribute', rank: 90_000 }),
    ],
  });
  assert.equal(res.topResult?.kind, 'album', 'Exact album query should pick album');
  assert.equal(res.topResult?.item && 'title' in res.topResult.item ? res.topResult.item.title : '', 'In Rainbows');
}

// 3. Exact song query -> Track wins over 1-track single; spam/nightcore/clone suppressed
{
  const res = rankAllSearchResults({
    query: 'laced max',
    artists: [
      mkArtist({ id: '3', name: 'LAZER DIM 700', nb_fan: 280_000 }),
      mkArtist({ id: '4', name: 'KOU!!!', nb_fan: 400 }),
    ],
    albums: [
      mkAlbum({ id: '30', title: 'Laced max', artist_name: 'LAZER DIM 700', release_type: 'single', track_count: 1, fans: 40_000 }),
    ],
    tracks: [
      mkTrack({ id: '301', title: 'Laced max (slowed + reverb)', artist_name: 'TikTok Sounds', duration_ms: 175000, rank: 200_000 }),
      mkTrack({ id: '302', title: 'LACED MAX', artist_name: 'KOU!!!', duration_ms: 148800, rank: 14_000 }),
      mkTrack({ id: '303', title: 'Laced max (Nightcore)', artist_name: 'Speed Demons', duration_ms: 120000, rank: 180_000 }),
      mkTrack({ id: '304', title: 'Laced max', artist_name: 'LAZER DIM 700', album_title: 'KEEPIN IT CLOUDY', duration_ms: 148000, rank: 690_000, isrc: 'US1234567890' }),
    ],
  });
  assert.equal(res.topResult?.kind, 'track', 'Exact song query should pick track over 1-track single');
  assert.equal(res.tracks[0]?.item.artist_name, 'LAZER DIM 700', 'Canonical track must beat derivatives and clones');
  assert.equal(res.topTracks.length, 1, 'Top songs should exclude derivative spam and DistroKid clones');
  assert.equal(res.topTracks[0]?.item.artist_name, 'LAZER DIM 700');
  const kou = res.tracks.find((t) => t.item.artist_name === 'KOU!!!');
  assert.equal(kou?.isClone, true, 'KOU!!! re-upload within ±2s must be flagged as clone');
  assert.ok(res.tracks.indexOf(kou!) > 0, 'Clone must rank below canonical winner');
  const slowed = res.tracks.find((t) => t.item.title.includes('slowed'));
  assert.equal(slowed?.isDerivative, true, 'Unrequested slowed+reverb must be flagged as derivative');
  const nightcore = res.tracks.find((t) => t.item.title.includes('Nightcore'));
  assert.equal(nightcore?.isDerivative, true, 'Unrequested Nightcore must be flagged as derivative');
}

// 4. Explicit derivative query keeps slowed results visible & unpenalized
{
  const res = rankAllSearchResults({
    query: 'laced max slowed',
    artists: [],
    albums: [],
    tracks: [
      mkTrack({ id: '401', title: 'Laced max', artist_name: 'LAZER DIM 700', rank: 690_000 }),
      mkTrack({ id: '402', title: 'Laced max (slowed + reverb)', artist_name: 'LAZER DIM 700', duration_ms: 175000, rank: 220_000 }),
    ],
  });
  assert.equal(res.tracks[0]?.item.title, 'Laced max (slowed + reverb)', 'Explicit slowed query keeps slowed track first');
  assert.equal(res.tracks[0]?.isDerivative, false, 'Explicitly requested slowed derivative must not be penalized');
}

// 5. Relevance-gated local ownership does NOT rescue unrelated owned items
{
  const res = rankAllSearchResults({
    query: 'playboi carti',
    artists: [
      mkArtist({ id: '501', name: 'Daft Punk', in_library: true, local_artist_id: 99, nb_fan: 9_000_000 }),
      mkArtist({ id: '502', name: 'Playboi Carti', in_library: false, nb_fan: 4_200_000 }),
    ],
    albums: [],
    tracks: [],
  });
  assert.equal(res.artists[0]?.item.name, 'Playboi Carti', 'Exact remote match beats unrelated owned artist');
  assert.equal(res.artists[1]?.ownedBoost, 0, 'Unrelated owned item must receive zero ownership boost');
}

// 6. Typo detection & fuzzy recovery
{
  const res = rankAllSearchResults({
    query: 'playboy carti',
    artists: [mkArtist({ id: '601', name: 'Playboi Carti', nb_fan: 4_200_000 })],
    albums: [],
    tracks: [],
  });
  assert.equal(res.topResult?.kind, 'artist');
  assert.equal(res.typoNotice, 'Playboi Carti');
}

// 7. Inline token parsing (`in:library`, `artist:`, `year:`)
{
  const parsed = parseSearchQuery('in:library artist:"Radiohead" year:2007 in rainbows');
  assert.equal(parsed.inLibraryOnly, true);
  assert.equal(parsed.artistFilter, 'radiohead');
  assert.equal(parsed.yearMin, 2007);
  assert.equal(parsed.yearMax, 2007);
  assert.equal(parsed.cleanQuery, 'in rainbows');
}

// 8. Highlight parts helper (safe array slices)
{
  const parts = highlightMatchParts('LAZER DIM 700 \u2014 Laced max', 'laced max');
  assert.deepEqual(parts, [
    { text: 'LAZER DIM 700 \u2014 ', matched: false },
    { text: 'Laced max', matched: true },
  ]);
}

// 9. Canonical title helper
assert.equal(canonicalTrackTitle('Laced max (slowed + reverb)'), 'laced max');
assert.equal(canonicalTrackTitle('LACED MAX [Explicit]'), 'laced max');

// 10. Top result CLS stabilization
{
  const a = rankAllSearchResults({
    query: 'laced max',
    artists: [],
    albums: [],
    tracks: [mkTrack({ id: '1', title: 'Laced max', artist_name: 'LAZER DIM 700', rank: 690_000 })],
  }).topResult;
  const b = rankAllSearchResults({
    query: 'laced max',
    artists: [],
    albums: [],
    tracks: [mkTrack({ id: '2', title: 'Laced max remix', artist_name: 'Someone Else', rank: 100 })],
  }).topResult;
  assert.equal(shouldSwapTopResult(a, b, false), false, 'Should not swap to lower-tier match');
  assert.equal(shouldSwapTopResult(a, b, true), false, 'Should not swap while user interacts');
}

console.log('searchRanking tests: all 10 suites passed');
