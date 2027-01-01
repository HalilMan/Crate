import assert from 'node:assert/strict';
import {
  rankAllSearchResults,
  type SearchAffinityInput,
} from '../src/lib/searchRanking.ts';
import type {
  CatalogAlbumResult,
  CatalogArtistResult,
  CatalogTrackResult,
} from '../src/api/types.ts';

function mkArtist(
  id: string,
  name: string,
  nb_fan: number,
  extra?: Partial<CatalogArtistResult>,
): CatalogArtistResult {
  return {
    provider: 'deezer',
    id,
    name,
    image_url: null,
    local_artist_id: null,
    in_library: false,
    track_discography: false,
    nb_fan,
    ...extra,
  };
}

function mkAlbum(
  id: string,
  title: string,
  artist_name: string,
  fans: number,
  extra?: Partial<CatalogAlbumResult>,
): CatalogAlbumResult {
  return {
    provider: 'deezer',
    id,
    title,
    artist_id: `ar-${id}`,
    artist_name,
    cover_url: null,
    release_type: 'album',
    release_date: '2024-01-01',
    track_count: 12,
    explicit: false,
    local_album_id: null,
    owned_tracks: 0,
    fans,
    ...extra,
  };
}

function mkTrack(
  id: string,
  title: string,
  artist_name: string,
  rank: number,
  extra?: Partial<CatalogTrackResult>,
): CatalogTrackResult {
  return {
    provider: 'deezer',
    id,
    title,
    artist_name,
    album_id: `al-${id}`,
    album_title: 'Album',
    duration_ms: 180_000,
    track_number: 1,
    disc_number: 1,
    isrc: null,
    preview_url: null,
    explicit: false,
    cover_url: null,
    rank,
    local_track_id: null,
    local_quality_tier: null,
    local_codec: null,
    ...extra,
  };
}

const noctisAffinity: SearchAffinityInput = {
  artistScores: {
    'lazer dim 700': 1.0,
    'playboi carti': 0.92,
  },
  albumScores: {
    'lazer dim 700::keepin it cloudy': 0.95,
  },
};

// 1. Ambiguous query "Treacherous" ranks LAZER DIM 700 (high affinity) above globally-popular Taylor Swift
{
  const res = rankAllSearchResults({
    query: 'Treacherous',
    artists: [],
    albums: [
      mkAlbum('al-ts', 'Treacherous (Single)', 'Taylor Swift', 1_200_000, {
        release_type: 'single',
        track_count: 1,
      }),
    ],
    tracks: [
      mkTrack('tr-ts', 'Treacherous', 'Taylor Swift', 950_000, {
        album_title: 'Red',
        duration_ms: 242_000,
      }),
      mkTrack('tr-ld', 'Treacherous', 'LAZER DIM 700', 120_000, {
        album_title: 'KEEPIN IT CLOUDY',
        duration_ms: 145_000,
      }),
    ],
    affinity: noctisAffinity,
  });

  assert.equal(
    res.tracks[0]?.item.artist_name,
    'LAZER DIM 700',
    'Expected LAZER DIM 700 - Treacherous to rank #1 in tracks',
  );
  assert.equal(
    res.topResult?.kind,
    'track',
    'Expected topResult for "Treacherous" to be a track',
  );
  assert.equal(
    res.topResult?.kind === 'track' ? res.topResult.item.artist_name : null,
    'LAZER DIM 700',
    'Expected LAZER DIM 700 - Treacherous to be #1 Top Result',
  );
  assert.ok(
    res.tracks[0]!.affinityBoost > 0 && res.tracks[0]!.affinityBoost <= 0.35,
    `Expected bounded affinityBoost in (0, 0.35], got ${res.tracks[0]!.affinityBoost}`,
  );
}

// 2. Explicit exact query "Taylor Swift" STILL ranks Taylor Swift #1 even when LAZER DIM 700 has 1.0 max affinity
{
  const res = rankAllSearchResults({
    query: 'Taylor Swift',
    artists: [
      mkArtist('ar-ld', 'LAZER DIM 700', 250_000),
      mkArtist('ar-ts', 'Taylor Swift', 15_000_000),
    ],
    albums: [
      mkAlbum('al-ts-self', 'Taylor Swift', 'Taylor Swift', 3_000_000),
      mkAlbum('al-ld-other', 'KEEPIN IT CLOUDY', 'LAZER DIM 700', 80_000),
    ],
    tracks: [
      mkTrack('tr-ld-ref', 'Taylor Swift', 'LAZER DIM 700', 100_000, {
        album_title: 'Freestyle Pack',
      }),
      mkTrack('tr-ts-hit', 'Cruel Summer', 'Taylor Swift', 990_000, {
        album_title: 'Lover',
      }),
    ],
    affinity: noctisAffinity,
  });

  assert.equal(
    res.artists[0]?.item.name,
    'Taylor Swift',
    'Expected Taylor Swift to rank #1 in artists for explicit query "Taylor Swift"',
  );
  assert.equal(
    res.topResult?.kind,
    'artist',
    'Expected topResult for explicit artist query "Taylor Swift" to be Artist',
  );
  assert.equal(
    res.topResult?.kind === 'artist' ? res.topResult.item.name : null,
    'Taylor Swift',
    'Expected Taylor Swift to remain #1 Top Result despite LAZER DIM 700 max affinity',
  );
  const lazerArtist = res.artists.find((a) => a.item.name === 'LAZER DIM 700');
  assert.equal(
    lazerArtist?.affinityBoost,
    0,
    'Expected unrelated high-affinity artist LAZER DIM 700 to receive 0 affinityBoost for "Taylor Swift"',
  );
}

// 3. Ambiguous query "Flex" promotes user's Noctis-listened artist (Playboi Carti) over higher-rank generic track
{
  const res = rankAllSearchResults({
    query: 'Flex',
    artists: [],
    albums: [],
    tracks: [
      mkTrack('tr-pop', 'Flex', 'Rich Homie Quan', 900_000, { duration_ms: 180_000 }),
      mkTrack('tr-pc', 'Flex', 'Playboi Carti', 420_000, { duration_ms: 181_000 }),
    ],
    affinity: noctisAffinity,
  });

  assert.equal(
    res.tracks[0]?.item.artist_name,
    'Playboi Carti',
    'Expected Playboi Carti - Flex to rank #1 and not be suppressed as a clone',
  );
  assert.equal(
    res.tracks[0]?.isClone,
    false,
    'Expected high-affinity artist track not to be marked as a clone',
  );
  assert.equal(
    res.topResult?.kind === 'track' ? res.topResult.item.artist_name : null,
    'Playboi Carti',
    'Expected Playboi Carti - Flex to be #1 Top Result',
  );
}

// 4. "yeat" ALWAYS ranks Artist Yeat #1 over owned album "ye" (Kanye West, affinity 1.0)
{
  const res = rankAllSearchResults({
    query: 'yeat',
    artists: [
      mkArtist('ar-kw', 'Kanye West', 12_000_000, { in_library: true, local_artist_id: 7 }),
      mkArtist('ar-yeat', 'Yeat', 3_000_000),
    ],
    albums: [
      mkAlbum('al-ye', 'ye', 'Kanye West', 2_000_000, { local_album_id: 3, owned_tracks: 7 }),
      mkAlbum('al-2alive', '2 Alive', 'Yeat', 400_000),
    ],
    tracks: [
      mkTrack('tr-ye', 'Yikes', 'Kanye West', 800_000, { local_track_id: 9, album_title: 'ye' }),
    ],
    affinity: {
      artistScores: { 'kanye west': 1.0 },
      albumScores: { 'kanye west::ye': 1.0 },
    },
  });
  assert.equal(res.topResult?.kind, 'artist', 'Expected "yeat" Top Result to be an Artist');
  assert.equal(
    res.topResult?.kind === 'artist' ? res.topResult.item.name : null,
    'Yeat',
    'Expected Artist Yeat to be #1 Top Result, never Kanye West "ye"',
  );
  assert.equal(res.artists[0]?.item.name, 'Yeat');
  const yeAlbum = res.albums.find((a) => a.item.title === 'ye');
  assert.equal(yeAlbum?.matchTier, 0, 'Reverse-prefix "ye" must not qualify as a lexical match');
  assert.equal(yeAlbum?.affinityBoost, 0, 'Reverse-prefix "ye" must receive 0 affinity boost');
}

console.log('test-search-affinity: all assertions passed');
