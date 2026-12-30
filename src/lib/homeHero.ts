import type { HomeSectionId } from '../state/uiPrefs.ts';

export type HeroTemplateId =
  | 'anniversary'
  | 'vault_spotlight'
  | 'actionable'
  | 'rising_obsession'
  | 'new_drop';

export interface HeroAnniversaryMeta {
  albumId: number;
  yearsAgo: number;
  releaseYear: number;
  secondaryCoverUrl?: string | null;
}

export interface HeroVaultMeta {
  albumId: number;
  isHiRes: boolean;
  avgDr14: number | null;
  avgLufs: number | null;
  qualitySummary?: string | null;
  trackCount: number;
}

export interface HeroActionableMeta {
  catalogAlbumId: string;
  localAlbumId: number | null;
  ownedCount: number;
  totalCount: number;
  missingCount: number;
}

export interface HeroRisingMeta {
  artistName: string;
  localArtistId: number | null;
  velocityPct: number;
  plays14d: number;
}

export interface HeroNewDropMeta {
  provider: string;
  releaseId: string;
  releaseType: string;
  daysAgo: number;
}

export interface HeroCardData {
  id: string;
  template: HeroTemplateId;
  eyebrow: string;
  title: string;
  subtitle: string;
  coverUrl: string | null;
  coverFallback?: string | null;
  toneVar: string;
  anniversary?: HeroAnniversaryMeta;
  vault?: HeroVaultMeta;
  actionable?: HeroActionableMeta;
  rising?: HeroRisingMeta;
  newDrop?: HeroNewDropMeta;
}

export interface HeroCandidatePools {
  newDrops: HeroCardData[];
  actionable: HeroCardData[];
  anniversary: HeroCardData[];
  rising: HeroCardData[];
  vault: HeroCardData[];
}

export interface MixHeroOptions {
  /** Target number of cards in the rail (default 5). */
  maxCards?: number;
  /** Session or manual refresh seed used to rotate candidate pools. */
  rotationSeed?: number;
}

export function isEligibleActionableHero(meta?: HeroActionableMeta | null): boolean {
  if (!meta) return false;
  return meta.ownedCount >= 1 && meta.missingCount >= 1;
}

const POOL_ROTATION_ORDER: readonly HeroTemplateId[] = [
  'new_drop',
  'actionable',
  'anniversary',
  'rising_obsession',
  'vault_spotlight',
];

function rotateList<T>(items: readonly T[], seed: number): T[] {
  if (items.length <= 1) return [...items];
  const shift = ((seed % items.length) + items.length) % items.length;
  return [...items.slice(shift), ...items.slice(0, shift)];
}

/**
 * Pure 5-template mixing & diversity engine for Home Highlights.
 *
 * Invariants:
 * 1. Actionable Collector (`actionable`) is strictly capped at max 1 card per rail.
 * 2. Never places two identical templates side-by-side (`cards[i].template !== cards[i - 1].template`).
 * 3. Multiple appearances of non-actionable templates are allowed when backed by real items.
 * 4. Gracefully degrades on small/fresh libraries (never emits empty or placeholder templates).
 */
export function mixHeroHighlights(
  pools: HeroCandidatePools,
  opts: MixHeroOptions = {},
): HeroCardData[] {
  const maxCards = Math.max(1, opts.maxCards ?? 5);
  const seed = Math.max(0, Math.floor(opts.rotationSeed ?? 0));

  const queues: Record<HeroTemplateId, HeroCardData[]> = {
    new_drop: rotateList(pools.newDrops, seed),
    actionable: rotateList(
      pools.actionable.filter((item) => isEligibleActionableHero(item.actionable)),
      seed,
    ),
    anniversary: rotateList(pools.anniversary, seed),
    rising_obsession: rotateList(pools.rising, seed),
    vault_spotlight: rotateList(pools.vault, seed),
  };

  // Deduplicate by card id across queues while preserving priority order
  const seenIds = new Set<string>();
  for (const tmpl of POOL_ROTATION_ORDER) {
    queues[tmpl] = queues[tmpl].filter((item) => {
      if (!item.id || !item.title.trim()) return false;
      if (seenIds.has(item.id)) return false;
      seenIds.add(item.id);
      return true;
    });
  }

  const result: HeroCardData[] = [];
  let actionableUsed = 0;

  // Rotate starting template order subtly on refresh so the lead card stays fresh,
  // while keeping New Drop or Anniversary prominent when available.
  const order = rotateList(POOL_ROTATION_ORDER, seed % POOL_ROTATION_ORDER.length);

  // Pass 1: Take at most 1 card from each distinct non-empty template (maximum variety first)
  for (const tmpl of order) {
    if (result.length >= maxCards) break;
    if (tmpl === 'actionable' && actionableUsed >= 1) continue;
    const prevTemplate = result.length > 0 ? result[result.length - 1].template : null;
    if (prevTemplate === tmpl) continue;
    const next = queues[tmpl].shift();
    if (!next) continue;
    result.push(next);
    if (tmpl === 'actionable') actionableUsed += 1;
  }

  // Pass 2: Backfill remaining slots with non-actionable templates, strictly avoiding adjacency
  // Pick from the non-actionable pool with the largest remaining backlog that differs from prevTemplate
  const nonActionableTemplates: HeroTemplateId[] = [
    'vault_spotlight',
    'new_drop',
    'anniversary',
    'rising_obsession',
  ];

  while (result.length < maxCards) {
    const prevTemplate = result.length > 0 ? result[result.length - 1].template : null;
    const candidates = nonActionableTemplates
      .filter((t) => t !== prevTemplate && queues[t].length > 0)
      .sort((a, b) => queues[b].length - queues[a].length);

    if (candidates.length === 0) {
      // No non-adjacent non-actionable card left. Check if an actionable card wasn't used yet
      // and is non-adjacent (e.g. skipped in Pass 1).
      if (actionableUsed === 0 && prevTemplate !== 'actionable' && queues.actionable.length > 0) {
        const next = queues.actionable.shift()!;
        result.push(next);
        actionableUsed += 1;
        continue;
      }
      break;
    }

    const chosen = candidates[0];
    const next = queues[chosen].shift();
    if (!next) break;
    result.push(next);
  }

  return result;
}

/**
 * Zero-Orphan grid slice math for Recently Added.
 * Returns the largest complete-row multiple <= min(totalItems, maxBudget),
 * falling back to `totalItems` only when `totalItems < cols`.
 */
export function computeZeroOrphanCount(
  totalItems: number,
  cols: number,
  maxBudget: number,
): number {
  if (totalItems <= 0) return 0;
  const safeCols = Math.max(1, Math.floor(cols));
  const safeBudget = Math.max(1, Math.floor(maxBudget));
  const capped = Math.min(totalItems, safeBudget);
  if (capped < safeCols) return capped;
  return Math.floor(capped / safeCols) * safeCols;
}

export type TimeOfDayBucket = 'morning' | 'afternoon' | 'late_night';

/**
 * Local time-of-day bucket:
 * - Morning:    05:00 - 11:59
 * - Afternoon:  12:00 - 17:59
 * - Late Night: 18:00 - 04:59
 */
export function getTimeOfDayBucket(hour: number): TimeOfDayBucket {
  const normalized = ((Math.floor(hour) % 24) + 24) % 24;
  if (normalized >= 5 && normalized < 12) return 'morning';
  if (normalized >= 12 && normalized < 18) return 'afternoon';
  return 'late_night';
}

export const ADAPTIVE_HOME_ORDERS: Record<TimeOfDayBucket, readonly HomeSectionId[]> = {
  // Morning (05:00-11:59): Discovery-forward
  morning: ['highlights', 'drops', 'recommended', 'recent', 'finish', 'imports'],
  // Afternoon (12:00-17:59): Active rotation
  afternoon: ['highlights', 'recent', 'recommended', 'drops', 'finish', 'imports'],
  // Late Night (18:00-04:59): Laid-back digging
  late_night: ['highlights', 'recommended', 'finish', 'recent', 'drops', 'imports'],
};

export function getTimeOfDayLabel(hour: number): string {
  const bucket = getTimeOfDayBucket(hour);
  if (bucket === 'morning') return 'Morning · Discovery-forward';
  if (bucket === 'afternoon') return 'Afternoon · Active rotation';
  return 'Late Night · Laid-back digging';
}

/**
 * Resolves visible Home sections respecting hidden shelves and optional
 * Adaptive Time-of-Day Order. Restores exact manual order when adaptive is OFF.
 */
export function getAdaptiveHomeSectionOrder(
  manualOrder: readonly HomeSectionId[],
  hiddenIds: readonly HomeSectionId[],
  adaptiveEnabled: boolean,
  hour: number,
): HomeSectionId[] {
  const hiddenSet = new Set<HomeSectionId>(hiddenIds);
  if (!adaptiveEnabled) {
    return manualOrder.filter((id) => !hiddenSet.has(id));
  }

  const bucket = getTimeOfDayBucket(hour);
  const priority = ADAPTIVE_HOME_ORDERS[bucket];
  const out: HomeSectionId[] = [];
  const seen = new Set<HomeSectionId>();

  for (const id of priority) {
    if (!hiddenSet.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  // Preserve any extra visible section IDs that exist in manualOrder
  for (const id of manualOrder) {
    if (!hiddenSet.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}
