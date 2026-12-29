import assert from 'node:assert/strict';
import type { LocalAlbumSummary } from '../src/api/types.ts';
import {
  buildStackedAlbums,
  findEditionSiblings,
  parseAlbumEditionTitle,
} from '../src/lib/editionStacking.ts';

function mkAlbum(partial: Partial<LocalAlbumSummary> & { id: number; title: string; artist_name: string }): LocalAlbumSummary {
  return {
    artist_id: 1,
    folder_path: `/Music/${partial.artist_name}/${partial.title}`,
    catalog_provider: null,
    catalog_id: null,
    release_type: 'album',
    release_year: 2024,
    release_date: null,
    expected_tracks: null,
    owned_tracks: 14,
    effective_owned_tracks: 14,
    paired_album_ids: [],
    cover_path: `/Music/${partial.artist_name}/${partial.title}/cover.jpg`,
    cover_url: null,
    auto_fill: false,
    artist_is_local_only: false,
    artist_track_discography: false,
    latest_mtime: 1000,
    flac_count: 14,
    wav_count: 0,
    mp3_count: 0,
    hires_count: 0,
    max_bit_depth: 16,
    max_sample_rate: 44100,
    primary_codec: 'flac',
    quality_summary: 'FLAC',
    ...partial,
  };
}

// 1. Core positive stacking cases from spec
const albums: LocalAlbumSummary[] = [
  mkAlbum({ id: 1, artist_id: 10, artist_name: 'Yeat', title: '2093', owned_tracks: 22 }),
  mkAlbum({ id: 2, artist_id: 10, artist_name: 'Yeat', title: '2093 (Phase 2)', owned_tracks: 24 }),
  mkAlbum({ id: 3, artist_id: 20, artist_name: 'Osamason', title: 'Flex Musix', owned_tracks: 17 }),
  mkAlbum({ id: 4, artist_id: 20, artist_name: 'Osamason', title: 'Flex Musix (FLXTRA)', owned_tracks: 23 }),
  mkAlbum({ id: 5, artist_id: 30, artist_name: 'Travis Scott', title: 'Days Before Rodeo', owned_tracks: 12 }),
  mkAlbum({ id: 6, artist_id: 30, artist_name: 'Travis Scott', title: 'DAYS BEFORE RODEO (DIGITAL DELUXE)', owned_tracks: 17 }),
  mkAlbum({ id: 7, artist_id: 30, artist_name: 'Travis Scott', title: 'Rodeo', owned_tracks: 14 }),
  mkAlbum({ id: 8, artist_id: 30, artist_name: 'Travis Scott', title: 'Rodeo (Expanded Edition)', owned_tracks: 16 }),
  // Negative cases: MUST NOT falsely merge!
  mkAlbum({ id: 9, artist_id: 40, artist_name: 'JACKBOYS', title: 'JACKBOYS', owned_tracks: 7 }),
  mkAlbum({ id: 10, artist_id: 40, artist_name: 'JACKBOYS', title: 'JACKBOYS 2', owned_tracks: 14 }),
  mkAlbum({ id: 11, artist_id: 50, artist_name: 'PinkPantheress', title: 'to hell with it', owned_tracks: 10 }),
  mkAlbum({ id: 12, artist_id: 50, artist_name: 'PinkPantheress', title: 'to hell with it (Remixes)', owned_tracks: 15 }),
  mkAlbum({ id: 13, artist_id: 60, artist_name: 'Queen', title: 'Greatest Hits', owned_tracks: 17 }),
  mkAlbum({ id: 14, artist_id: 61, artist_name: 'ABBA', title: 'Greatest Hits', owned_tracks: 15 }),
];

const stacked = buildStackedAlbums(albums, true);

// Expect 4 stacked pairs + 6 standalone albums = 10 entries total
assert.equal(stacked.length, 10, `expected 10 entries, got ${stacked.length}`);

const s2093 = stacked.find((s) => s.editions.some((e) => e.id === 1));
assert.ok(s2093, '2093 stack present');
assert.deepEqual(s2093.editions.map((e) => e.id), [1, 2]);
assert.equal(s2093.displayTitle, '2093');
assert.equal(s2093.editionLabels[1], 'Standard');
assert.equal(s2093.editionLabels[2], 'Phase 2');

const sFlex = stacked.find((s) => s.editions.some((e) => e.id === 3));
assert.ok(sFlex, 'Flex Musix stack present');
assert.deepEqual(sFlex.editions.map((e) => e.id), [3, 4]);
assert.equal(sFlex.editionLabels[4], 'FLXTRA');

const sDbr = stacked.find((s) => s.editions.some((e) => e.id === 5));
assert.ok(sDbr, 'Days Before Rodeo stack present');
assert.deepEqual(sDbr.editions.map((e) => e.id), [5, 6]);
assert.equal(sDbr.editionLabels[6], 'Digital Deluxe');

const sRodeo = stacked.find((s) => s.editions.some((e) => e.id === 7));
assert.ok(sRodeo, 'Rodeo stack present');
assert.deepEqual(sRodeo.editions.map((e) => e.id), [7, 8]);
assert.equal(sRodeo.editionLabels[8], 'Expanded Edition');

// Negative assertions: JACKBOYS vs JACKBOYS 2 stay separate
const jb1 = stacked.find((s) => s.primary.id === 9);
const jb2 = stacked.find((s) => s.primary.id === 10);
assert.ok(jb1 && jb2, 'JACKBOYS and JACKBOYS 2 must remain separate cards');
assert.equal(jb1.editions.length, 1);
assert.equal(jb2.editions.length, 1);

// Remix album stays separate
const thwi = stacked.find((s) => s.primary.id === 11);
const thwiRemix = stacked.find((s) => s.primary.id === 12);
assert.ok(thwi && thwiRemix, 'Remixes must not merge into base album');
assert.equal(thwi.editions.length, 1);
assert.equal(thwiRemix.editions.length, 1);

// Different artists with identical title stay separate
const ghQueen = stacked.find((s) => s.primary.id === 13);
const ghAbba = stacked.find((s) => s.primary.id === 14);
assert.ok(ghQueen && ghAbba, 'Different artists with same album title must stay separate');
assert.equal(ghQueen.editions.length, 1);
assert.equal(ghAbba.editions.length, 1);

// Disabled toggle returns flat 1:1 list
const flat = buildStackedAlbums(albums, false);
assert.equal(flat.length, albums.length);
assert.ok(flat.every((e) => e.editions.length === 1));

// findEditionSiblings helper
const siblings = findEditionSiblings(albums, 2);
assert.ok(siblings);
assert.deepEqual(siblings.editions.map((e) => e.id), [1, 2]);
assert.equal(findEditionSiblings(albums, 9), null);

// parseAlbumEditionTitle direct sanity check
assert.equal(parseAlbumEditionTitle('JACKBOYS 2').baseTitle, 'JACKBOYS 2');
assert.equal(parseAlbumEditionTitle('2093 (Phase 2)').baseTitle, '2093');

console.log('editionStacking tests passed (all assertions OK)');
