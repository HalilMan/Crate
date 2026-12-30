import assert from 'node:assert/strict';
import {
  computeZeroOrphanCount,
  getAdaptiveHomeSectionOrder,
  getTimeOfDayBucket,
  isEligibleActionableHero,
  mixHeroHighlights,
  type HeroCandidatePools,
  type HeroCardData,
  type HeroTemplateId,
} from '../src/lib/homeHero.ts';
import type { HomeSectionId } from '../src/state/uiPrefs.ts';

function mkCard(template: HeroTemplateId, idx: number): HeroCardData {
  return {
    id: `${template}-${idx}`,
    template,
    eyebrow: `Eyebrow ${idx}`,
    title: `Title ${template} ${idx}`,
    subtitle: `Subtitle ${idx}`,
    coverUrl: `https://example.com/${template}-${idx}.jpg`,
    toneVar: 'var(--pd-accent)',
    ...(template === 'actionable'
      ? {
          actionable: {
            catalogAlbumId: `cat-${idx}`,
            localAlbumId: idx,
            ownedCount: 4,
            totalCount: 10,
            missingCount: 6,
          },
        }
      : {}),
  };
}

function assertInvariants(cards: HeroCardData[], context: string) {
  const actionableCount = cards.filter((c) => c.template === 'actionable').length;
  assert.ok(
    actionableCount <= 1,
    `${context}: actionable count ${actionableCount} exceeded cap of 1`,
  );
  const ids = new Set<string>();
  for (let i = 0; i < cards.length; i += 1) {
    assert.ok(cards[i].title.trim().length > 0, `${context}: empty title at ${i}`);
    assert.ok(!ids.has(cards[i].id), `${context}: duplicate id ${cards[i].id}`);
    ids.add(cards[i].id);
    if (i > 0) {
      assert.notEqual(
        cards[i].template,
        cards[i - 1].template,
        `${context}: adjacent duplicate template "${cards[i].template}" at index ${i - 1} and ${i}`,
      );
    }
  }
}

// 1. Rich library with all 5 templates: produces 5 diverse cards across seeds 0..19
const richPools: HeroCandidatePools = {
  newDrops: [mkCard('new_drop', 1), mkCard('new_drop', 2), mkCard('new_drop', 3)],
  actionable: [mkCard('actionable', 1), mkCard('actionable', 2), mkCard('actionable', 3)],
  anniversary: [mkCard('anniversary', 1), mkCard('anniversary', 2)],
  rising: [mkCard('rising_obsession', 1), mkCard('rising_obsession', 2)],
  vault: [mkCard('vault_spotlight', 1), mkCard('vault_spotlight', 2), mkCard('vault_spotlight', 3)],
};

for (let seed = 0; seed < 20; seed += 1) {
  const mixed = mixHeroHighlights(richPools, { maxCards: 5, rotationSeed: seed });
  assert.equal(mixed.length, 5, `seed ${seed}: expected 5 cards`);
  assertInvariants(mixed, `rich seed=${seed}`);
  const uniqueTemplates = new Set(mixed.map((c) => c.template));
  assert.equal(uniqueTemplates.size, 5, `seed ${seed}: expected all 5 distinct templates`);
}

// 2. Heavy actionable pool + only 1 non-actionable template: strictly caps actionable at 1 & avoids adjacency
const heavyActionablePools: HeroCandidatePools = {
  newDrops: [],
  actionable: [
    mkCard('actionable', 1),
    mkCard('actionable', 2),
    mkCard('actionable', 3),
    mkCard('actionable', 4),
  ],
  anniversary: [],
  rising: [],
  vault: [mkCard('vault_spotlight', 1), mkCard('vault_spotlight', 2), mkCard('vault_spotlight', 3)],
};

for (let seed = 0; seed < 10; seed += 1) {
  const mixed = mixHeroHighlights(heavyActionablePools, { maxCards: 5, rotationSeed: seed });
  assertInvariants(mixed, `heavyActionable seed=${seed}`);
  assert.equal(
    mixed.filter((c) => c.template === 'actionable').length,
    1,
    `seed ${seed}: expected exactly 1 actionable card`,
  );
  // Can alternate vault -> actionable -> vault (max 3) without adjacent duplicates
  assert.ok(mixed.length >= 2 && mixed.length <= 3, `seed ${seed}: got ${mixed.length}`);
}

// 3. Multiple appearances of non-actionable templates interleaved cleanly
const twoNonActionablePools: HeroCandidatePools = {
  newDrops: [mkCard('new_drop', 1), mkCard('new_drop', 2), mkCard('new_drop', 3)],
  actionable: [],
  anniversary: [],
  rising: [],
  vault: [mkCard('vault_spotlight', 1), mkCard('vault_spotlight', 2), mkCard('vault_spotlight', 3)],
};

const interleaved = mixHeroHighlights(twoNonActionablePools, { maxCards: 5, rotationSeed: 0 });
assert.equal(interleaved.length, 5);
assertInvariants(interleaved, 'twoNonActionable');

// 4. Graceful degradation on fresh/empty and single-template libraries
// 4a. Actionable hero strictly requires ownedCount >= 1 && missingCount >= 1 (never 0/1 unowned singles)
assert.equal(
  isEligibleActionableHero({
    catalogAlbumId: 'single-0',
    localAlbumId: null,
    ownedCount: 0,
    totalCount: 1,
    missingCount: 1,
  }),
  false,
  '0/1 unowned single must NEVER qualify as Finish This Record',
);
assert.equal(
  isEligibleActionableHero({
    catalogAlbumId: 'complete-10',
    localAlbumId: 5,
    ownedCount: 10,
    totalCount: 10,
    missingCount: 0,
  }),
  false,
  'complete album with 0 missing must not qualify as Finish This Record',
);
assert.equal(
  isEligibleActionableHero({
    catalogAlbumId: 'partial-12',
    localAlbumId: 7,
    ownedCount: 9,
    totalCount: 12,
    missingCount: 3,
  }),
  true,
  'partial album with owned >= 1 && missing >= 1 must qualify',
);

const unownedActionableOnly = mixHeroHighlights(
  {
    newDrops: [],
    actionable: [
      {
        ...mkCard('actionable', 99),
        actionable: {
          catalogAlbumId: 'unowned-single',
          localAlbumId: null,
          ownedCount: 0,
          totalCount: 1,
          missingCount: 1,
        },
      },
    ],
    anniversary: [],
    rising: [],
    vault: [mkCard('vault_spotlight', 1)],
  },
  { maxCards: 5 },
);
assert.equal(
  unownedActionableOnly.some((c) => c.template === 'actionable'),
  false,
  'mixHeroHighlights must filter out 0/1 unowned actionable candidates',
);

const emptyMixed = mixHeroHighlights(
  { newDrops: [], actionable: [], anniversary: [], rising: [], vault: [] },
  { maxCards: 5 },
);
assert.equal(emptyMixed.length, 0, 'empty library must return 0 cards');

const singleTemplateMixed = mixHeroHighlights(
  {
    newDrops: [],
    actionable: [],
    anniversary: [],
    rising: [],
    vault: [mkCard('vault_spotlight', 1), mkCard('vault_spotlight', 2)],
  },
  { maxCards: 5 },
);
assert.equal(
  singleTemplateMixed.length,
  1,
  'single template pool must not emit adjacent identical templates',
);
assertInvariants(singleTemplateMixed, 'singleTemplate');

// 5. Zero-Orphan grid slice math
assert.equal(computeZeroOrphanCount(0, 5, 16), 0);
assert.equal(computeZeroOrphanCount(24, 5, 16), 15, '5 cols with budget 16 -> 15 (3 full rows)');
assert.equal(computeZeroOrphanCount(24, 6, 24), 24, '6 cols with budget 24 -> 24 (4 full rows)');
assert.equal(computeZeroOrphanCount(24, 5, 24), 20, '5 cols with budget 24 -> 20 (4 full rows)');
assert.equal(computeZeroOrphanCount(24, 4, 15), 12, '4 cols with budget 15 -> 12 (3 full rows)');
assert.equal(computeZeroOrphanCount(24, 3, 15), 15, '3 cols with budget 15 -> 15 (5 full rows)');
assert.equal(computeZeroOrphanCount(24, 8, 24), 24, '8 cols with budget 24 -> 24 (3 full rows)');
assert.equal(computeZeroOrphanCount(3, 5, 15), 3, 'items < cols falls back to items.length');
assert.equal(computeZeroOrphanCount(7, 3, 9), 6, '7 items in 3-col grid -> 6 (2 full rows)');
assert.equal(computeZeroOrphanCount(5, 2, 6), 4, '5 items in 2-col grid -> 4 (2 full rows)');

// 6. Adaptive Time-of-Day ordering
assert.equal(getTimeOfDayBucket(5), 'morning');
assert.equal(getTimeOfDayBucket(11), 'morning');
assert.equal(getTimeOfDayBucket(12), 'afternoon');
assert.equal(getTimeOfDayBucket(17), 'afternoon');
assert.equal(getTimeOfDayBucket(18), 'late_night');
assert.equal(getTimeOfDayBucket(0), 'late_night');
assert.equal(getTimeOfDayBucket(4), 'late_night');

const customManual: HomeSectionId[] = [
  'imports',
  'finish',
  'highlights',
  'recent',
  'drops',
  'recommended',
];
const hidden: HomeSectionId[] = ['imports'];

// Adaptive OFF -> restores exact saved manual order (minus hidden)
assert.deepEqual(
  getAdaptiveHomeSectionOrder(customManual, hidden, false, 9),
  ['finish', 'highlights', 'recent', 'drops', 'recommended'],
);

// Morning (08:00): Highlights -> New Drops / Recommended -> Recently Added
assert.deepEqual(
  getAdaptiveHomeSectionOrder(customManual, hidden, true, 8),
  ['highlights', 'drops', 'recommended', 'recent', 'finish'],
);

// Afternoon (14:00): Highlights -> Recently Added -> Recommended -> New Drops
assert.deepEqual(
  getAdaptiveHomeSectionOrder(customManual, hidden, true, 14),
  ['highlights', 'recent', 'recommended', 'drops', 'finish'],
);

// Late Night (22:00): Highlights -> Recommended / Vault & Deep Cuts -> Recently Added
assert.deepEqual(
  getAdaptiveHomeSectionOrder(customManual, hidden, true, 22),
  ['highlights', 'recommended', 'finish', 'recent', 'drops'],
);

console.log('[test-home-hero] PASS — all hero mixer, zero-orphan, and adaptive order assertions passed.');
