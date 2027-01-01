import type {
  CatalogAlbumResult,
  CatalogArtistResult,
  CatalogTrackResult,
} from '../api/types';

export type SearchEntityKind = 'artist' | 'album' | 'track';

export type MatchTier = 0 | 1 | 2 | 3 | 4 | 5;
// 0 = none, 1 = fuzzy, 2 = substring, 3 = word-boundary/compound, 4 = prefix, 5 = exact

export interface ParsedSearchQuery {
  raw: string;
  cleanQuery: string;
  normalizedQuery: string;
  tokens: string[];
  inLibraryOnly: boolean;
  artistFilter: string | null;
  yearMin: number | null;
  yearMax: number | null;
  requestedDerivatives: string[];
}

export interface HighlightPart {
  text: string;
  matched: boolean;
}

export interface SearchAffinityInput {
  artistScores?: Record<string, number> | null;
  albumScores?: Record<string, number> | null;
}

export interface RankedArtist {
  kind: 'artist';
  item: CatalogArtistResult;
  score: number;
  rrfScore: number;
  matchTier: MatchTier;
  popularityScore: number;
  ownedBoost: number;
  affinityBoost?: number;
  originalIndex: number;
}

export interface RankedAlbum {
  kind: 'album';
  item: CatalogAlbumResult;
  score: number;
  rrfScore: number;
  matchTier: MatchTier;
  popularityScore: number;
  ownedBoost: number;
  affinityBoost?: number;
  isDerivative: boolean;
  originalIndex: number;
}

export interface RankedTrack {
  kind: 'track';
  item: CatalogTrackResult;
  score: number;
  rrfScore: number;
  matchTier: MatchTier;
  popularityScore: number;
  ownedBoost: number;
  affinityBoost?: number;
  isDerivative: boolean;
  isClone: boolean;
  canonicalKey: string;
  originalIndex: number;
}

export type TopResultCandidate = RankedArtist | RankedAlbum | RankedTrack;

export interface RankedSearchResult {
  parsedQuery: ParsedSearchQuery;
  topResult: TopResultCandidate | null;
  artists: RankedArtist[];
  albums: RankedAlbum[];
  tracks: RankedTrack[];
  topTracks: RankedTrack[];
  typoNotice: string | null;
}

const RRF_K = 60;
const CLONE_DURATION_TOLERANCE_MS = 2000;
const MAX_AFFINITY_BOOST = 0.35;

const DERIVATIVE_RULES: ReadonlyArray<{ key: string; queryRe: RegExp; targetRe: RegExp }> = [
  { key: 'slowed', queryRe: /\bslowed\b/i, targetRe: /\bslowed\b/i },
  { key: 'reverb', queryRe: /\breverb\b/i, targetRe: /\breverb\b/i },
  { key: 'nightcore', queryRe: /\bnightcore\b/i, targetRe: /\bnightcore\b/i },
  { key: '8d', queryRe: /\b8\s*d\b/i, targetRe: /\b8\s*d(?:\s*audio)?\b/i },
  { key: 'sped_up', queryRe: /\b(?:sped|speed)\s*up\b/i, targetRe: /\b(?:sped|speed)\s*up\b/i },
  { key: 'karaoke', queryRe: /\bkaraoke\b/i, targetRe: /\bkaraoke\b/i },
  { key: 'tribute', queryRe: /\btribute\b/i, targetRe: /\btribute\b/i },
  { key: 'instrumental', queryRe: /\binstrumental(?:s)?\b/i, targetRe: /\binstrumental(?:s)?\b/i },
  { key: 'remix', queryRe: /\bremix(?:es)?\b/i, targetRe: /\bremix(?:es)?\b/i },
  { key: 'chopped', queryRe: /\bchopped\b/i, targetRe: /\bchopped\b/i },
  { key: 'screwed', queryRe: /\bscrewed\b/i, targetRe: /\bscrewed\b/i },
  { key: 'bass_boosted', queryRe: /\bbass\s*boost(?:ed)?\b/i, targetRe: /\bbass\s*boost(?:ed)?\b/i },
  { key: 'acapella', queryRe: /\ba\s*capella\b/i, targetRe: /\ba\s*capella\b/i },
  { key: 'chipmunk', queryRe: /\bchipmunk\b/i, targetRe: /\bchipmunk\b/i },
  { key: '8bit', queryRe: /\b8[\s-]*bit\b/i, targetRe: /\b8[\s-]*bit\b/i },
];

const CANONICAL_DERIVATIVE_PARENS_RE =
  /\s*[\(\[]\s*(?:slowed(?:\s*(?:\+|&|and|\/)\s*reverb)?|reverb|nightcore|8\s*d(?:\s*audio)?|sped\s*up|speed\s*up|karaoke|tribute(?:\s+version)?|instrumental|remix|chopped(?:\s*(?:\+|&|and)\s*screwed)?|screwed|bass\s*boosted|explicit|clean|bonus(?:\s+tracks?)?|single(?:\s+version)?|album\s+version|radio\s+edit|remaster(?:ed)?|official\s+audio|audio|lyrics?|visualizer|feat\.?[^\)\]]*|ft\.?[^\)\]]*|featuring[^\)\]]*)\s*[\)\]]/gi;

const CANONICAL_DERIVATIVE_TAIL_RE =
  /\s*[-–\u2014]\s*(?:slowed(?:\s*(?:\+|&|and|\/)\s*reverb)?|reverb|nightcore|8\s*d(?:\s*audio)?|sped\s*up|speed\s*up|karaoke|tribute|instrumental|remix|chopped(?:\s*(?:\+|&|and)\s*screwed)?|screwed|bass\s*boosted|explicit|clean|single(?:\s+version)?|radio\s+edit)\s*$/i;

const FEAT_TAIL_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i;

export function normalizeSearchText(raw: string): string {
  return (raw ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normalizeRustAffinityKey(raw: string): string {
  return (raw ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s\-_&]+/g, ' ')
    .replace(/[^a-z0-9 ]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function lookupArtistAffinity(
  artistName: string,
  affinity?: SearchAffinityInput | null,
): number {
  const scores = affinity?.artistScores;
  if (!scores) return 0;
  const k1 = normalizeSearchText(artistName);
  if (k1 && typeof scores[k1] === 'number' && Number.isFinite(scores[k1])) {
    return Math.max(0, Math.min(1, scores[k1]!));
  }
  const k2 = normalizeRustAffinityKey(artistName);
  if (k2 && k2 !== k1 && typeof scores[k2] === 'number' && Number.isFinite(scores[k2])) {
    return Math.max(0, Math.min(1, scores[k2]!));
  }
  return 0;
}

function lookupAlbumAffinity(
  artistName: string,
  albumTitle: string | null | undefined,
  affinity?: SearchAffinityInput | null,
): number {
  const scores = affinity?.albumScores;
  if (!scores || !albumTitle) return 0;
  const a1 = normalizeSearchText(artistName);
  const al1 = normalizeSearchText(albumTitle);
  if (a1 && al1) {
    const v = scores[`${a1}::${al1}`];
    if (typeof v === 'number' && Number.isFinite(v)) {
      return Math.max(0, Math.min(1, v));
    }
  }
  const a2 = normalizeRustAffinityKey(artistName);
  const al2 = normalizeRustAffinityKey(albumTitle);
  if (a2 && al2) {
    const v = scores[`${a2}::${al2}`];
    if (typeof v === 'number' && Number.isFinite(v)) {
      return Math.max(0, Math.min(1, v));
    }
  }
  return 0;
}

function computeBoundedAffinityBoost(
  affinityScore: number,
  matchTier: MatchTier,
  lexicalStrength: number,
  demoted: boolean,
): number {
  // Guardrail: affinity MUST ONLY apply when the candidate passes a genuine lexical match.
  if (demoted || matchTier < 2 || affinityScore <= 0 || lexicalStrength <= 0) {
    return 0;
  }
  const clampedAff = Math.max(0, Math.min(1, affinityScore));
  const clampedLex = Math.max(0, Math.min(1, lexicalStrength));
  return Math.min(MAX_AFFINITY_BOOST, clampedAff * clampedLex * MAX_AFFINITY_BOOST);
}

/**
 * Normalizes a track title into its canonical root for DistroKid clone & derivative grouping.
 * e.g. "Laced max (slowed + reverb)", "LACED MAX", "Laced Max (Explicit)" -> "laced max"
 */
export function canonicalTrackTitle(raw: string): string {
  let cur = (raw ?? '').trim();
  for (let i = 0; i < 4; i += 1) {
    const next = cur
      .replace(CANONICAL_DERIVATIVE_PARENS_RE, ' ')
      .replace(CANONICAL_DERIVATIVE_TAIL_RE, '')
      .replace(FEAT_TAIL_RE, '')
      .trim();
    if (next === cur) break;
    cur = next;
  }
  return normalizeSearchText(cur);
}

/**
 * Recognizes inline search tokens (`in:library`, `artist:`, `year:`) and derivative keywords.
 */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  let working = raw ?? '';
  let inLibraryOnly = false;
  let artistFilter: string | null = null;
  let yearMin: number | null = null;
  let yearMax: number | null = null;

  // in:library / in:lib
  working = working.replace(/\bin:(?:library|lib)\b/gi, () => {
    inLibraryOnly = true;
    return ' ';
  });

  // artist:"some name" or artist:name
  working = working.replace(/\bartist:(?:"([^"]+)"|'([^']+)'|(\S+))/gi, (_m, q1, q2, bare) => {
    const val = (q1 ?? q2 ?? bare ?? '').trim();
    if (val) artistFilter = normalizeSearchText(val);
    return ' ';
  });

  // year:2007 or year:2005-2010
  working = working.replace(/\byear:(\d{4})(?:\s*[-–]\s*(\d{4}))?\b/gi, (_m, y1, y2) => {
    const a = Number.parseInt(y1, 10);
    const b = y2 ? Number.parseInt(y2, 10) : a;
    if (Number.isFinite(a) && Number.isFinite(b)) {
      yearMin = Math.min(a, b);
      yearMax = Math.max(a, b);
    }
    return ' ';
  });

  const cleanQuery = working.replace(/\s+/g, ' ').trim();
  const normalizedQuery = normalizeSearchText(cleanQuery);
  const tokens = normalizedQuery ? normalizedQuery.split(' ').filter(Boolean) : [];

  const requestedDerivatives: string[] = [];
  for (const rule of DERIVATIVE_RULES) {
    if (rule.queryRe.test(cleanQuery)) {
      requestedDerivatives.push(rule.key);
    }
  }
  // Treat "slowed" and "reverb" as paired intent so querying "song slowed" keeps "(slowed + reverb)" unpenalized.
  if (requestedDerivatives.includes('slowed') && !requestedDerivatives.includes('reverb')) {
    requestedDerivatives.push('reverb');
  }
  if (requestedDerivatives.includes('reverb') && !requestedDerivatives.includes('slowed')) {
    requestedDerivatives.push('slowed');
  }

  return {
    raw: raw ?? '',
    cleanQuery,
    normalizedQuery,
    tokens,
    inLibraryOnly,
    artistFilter,
    yearMin,
    yearMax,
    requestedDerivatives,
  };
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function scoreTextMatch(
  queryNorm: string,
  queryTokens: string[],
  targetRaw: string,
): { tier: MatchTier; score: number } {
  if (!queryNorm) return { tier: 0, score: 0 };
  const targetNorm = normalizeSearchText(targetRaw);
  if (!targetNorm) return { tier: 0, score: 0 };

  if (targetNorm === queryNorm) {
    return { tier: 5, score: 1.0 };
  }

  // Guardrail: a shorter candidate that is merely a prefix of the query ("ye" for "yeat")
  // is a reverse-prefix match and never qualifies as a lexical match.
  if (targetNorm.length < queryNorm.length && queryNorm.startsWith(targetNorm)) {
    return { tier: 0, score: 0 };
  }

  if (targetNorm.startsWith(queryNorm)) {
    const nextChar = targetNorm.charAt(queryNorm.length);
    const wordBoundary = nextChar === ' ' || nextChar === '';
    const lenRatio = Math.min(1, queryNorm.length / targetNorm.length);
    return {
      tier: 4,
      score: (wordBoundary ? 0.86 : 0.78) + lenRatio * 0.1,
    };
  }

  const targetTokens = targetNorm.split(' ').filter(Boolean);

  // Word-boundary contiguous phrase match inside target
  const paddedTarget = ` ${targetNorm} `;
  const paddedQuery = ` ${queryNorm} `;
  if (paddedTarget.includes(paddedQuery)) {
    const lenRatio = Math.min(1, queryNorm.length / targetNorm.length);
    return { tier: 3, score: 0.7 + lenRatio * 0.14 };
  }

  // Compound / all query tokens match target word prefixes or exact words
  if (queryTokens.length > 0) {
    let matchedCount = 0;
    let exactTokenCount = 0;
    for (const qt of queryTokens) {
      if (targetTokens.includes(qt)) {
        matchedCount += 1;
        exactTokenCount += 1;
      } else if (targetTokens.some((tt) => tt.startsWith(qt))) {
        matchedCount += 1;
      }
    }
    if (matchedCount === queryTokens.length) {
      const coverage = Math.min(1, queryNorm.length / Math.max(1, targetNorm.length));
      const exactBonus = (exactTokenCount / queryTokens.length) * 0.08;
      return { tier: 3, score: 0.62 + coverage * 0.12 + exactBonus };
    }
  }

  // Plain substring
  if (targetNorm.includes(queryNorm)) {
    const lenRatio = Math.min(1, queryNorm.length / targetNorm.length);
    return { tier: 2, score: 0.44 + lenRatio * 0.12 };
  }

  // Bounded fuzzy match (whole phrase or per-token Levenshtein)
  if (queryNorm.length >= 3) {
    const maxDist = Math.max(1, Math.min(3, Math.floor(Math.max(queryNorm.length, targetNorm.length) * 0.34)));
    const wholeDist = levenshtein(queryNorm, targetNorm);
    if (wholeDist <= maxDist) {
      const sim = 1 - wholeDist / Math.max(queryNorm.length, targetNorm.length);
      return { tier: 1, score: 0.24 + sim * 0.2 };
    }

    if (queryTokens.length > 0 && targetTokens.length > 0) {
      let fuzzyMatched = 0;
      let simSum = 0;
      for (const qt of queryTokens) {
        if (qt.length < 3) {
          if (targetTokens.includes(qt)) {
            fuzzyMatched += 1;
            simSum += 1;
          }
          continue;
        }
        let bestSim = 0;
        for (const tt of targetTokens) {
          const tol = qt.length <= 4 ? 1 : 2;
          if (Math.abs(qt.length - tt.length) > tol) continue;
          const d = levenshtein(qt, tt);
          if (d <= tol) {
            const sim = 1 - d / Math.max(qt.length, tt.length);
            if (sim > bestSim) bestSim = sim;
          }
        }
        if (bestSim > 0) {
          fuzzyMatched += 1;
          simSum += bestSim;
        }
      }
      if (fuzzyMatched === queryTokens.length) {
        const avgSim = simSum / queryTokens.length;
        return { tier: 1, score: 0.2 + avgSim * 0.18 };
      }
      if (queryTokens.length >= 2 && fuzzyMatched / queryTokens.length >= 0.65) {
        return { tier: 1, score: 0.16 + (fuzzyMatched / queryTokens.length) * 0.1 };
      }
    }
  }

  return { tier: 0, score: 0 };
}

function hasUnrequestedDerivative(
  parsed: ParsedSearchQuery,
  title: string,
  extraText?: string,
): boolean {
  const combined = extraText ? `${title} ${extraText}` : title;
  for (const rule of DERIVATIVE_RULES) {
    if (parsed.requestedDerivatives.includes(rule.key)) continue;
    if (rule.targetRe.test(combined)) return true;
  }
  return false;
}

function artistHasSpamPunctuation(name: string): boolean {
  const bangs = (name.match(/[!$*~^]{2,}/g) ?? []).length;
  return bangs > 0;
}

function computePopularityPrior(
  rawMetric: number | null | undefined,
  fallbackIndex: number,
  total: number,
  scaleMax: number,
): number {
  if (typeof rawMetric === 'number' && Number.isFinite(rawMetric) && rawMetric > 0) {
    // Log-compressed 0..1 popularity prior so viral hits beat obscure clones decisively
    const norm = Math.log10(rawMetric + 1) / Math.log10(scaleMax + 1);
    return Math.max(0, Math.min(1, norm));
  }
  // Soft provider-position prior when raw rank/nb_fan is not present
  const denom = Math.max(1, total);
  return Math.max(0, 0.45 * (1 - fallbackIndex / denom));
}

function extractReleaseYear(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const m = dateStr.match(/\b(\d{4})\b/);
  if (!m) return null;
  const y = Number.parseInt(m[1], 10);
  return Number.isFinite(y) ? y : null;
}

function matchesInlineFilters(
  parsed: ParsedSearchQuery,
  opts: { inLibrary: boolean; artistName: string; year?: number | null },
): boolean {
  if (parsed.inLibraryOnly && !opts.inLibrary) return false;
  if (parsed.artistFilter) {
    const normArtist = normalizeSearchText(opts.artistName);
    if (!normArtist.includes(parsed.artistFilter)) return false;
  }
  if (parsed.yearMin !== null || parsed.yearMax !== null) {
    if (opts.year == null) return false;
    if (parsed.yearMin !== null && opts.year < parsed.yearMin) return false;
    if (parsed.yearMax !== null && opts.year > parsed.yearMax) return false;
  }
  return true;
}

function computeRrfFromRankLists<T>(
  items: T[],
  lists: T[][],
): Map<T, number> {
  const scores = new Map<T, number>();
  for (const item of items) scores.set(item, 0);
  for (const list of lists) {
    for (let i = 0; i < list.length; i += 1) {
      const it = list[i]!;
      scores.set(it, (scores.get(it) ?? 0) + 1 / (RRF_K + i + 1));
    }
  }
  return scores;
}

/**
 * Ranks Artists, Albums, and Tracks with relevance-gated RRF (k=60),
 * contextual derivative anti-spam, and DistroKid clone suppression.
 */
export function rankAllSearchResults(input: {
  query: string;
  artists: CatalogArtistResult[];
  albums: CatalogAlbumResult[];
  tracks: CatalogTrackResult[];
  correctedQuery?: string | null;
  affinity?: SearchAffinityInput | null;
}): RankedSearchResult {
  const parsed = parseSearchQuery(input.query);
  const qNorm = parsed.normalizedQuery;
  const qTokens = parsed.tokens;
  const hasTextQuery = qNorm.length > 0;
  const affinity = input.affinity ?? null;

  // --- 1. Artists ---
  const artistCandidates: RankedArtist[] = [];
  input.artists.forEach((item, originalIndex) => {
    const inLib = Boolean(item.in_library || item.local_artist_id);
    if (!matchesInlineFilters(parsed, { inLibrary: inLib, artistName: item.name, year: null })) {
      return;
    }
    const text = hasTextQuery
      ? scoreTextMatch(qNorm, qTokens, item.name)
      : { tier: 3 as MatchTier, score: 0.7 };
    const pop = computePopularityPrior(item.nb_fan, originalIndex, input.artists.length, 20_000_000);
    // Relevance-gated local ownership boost (never rescues unrelated items)
    const ownedBoost = inLib && text.tier >= 2 ? 0.08 : inLib && text.tier === 1 ? 0.04 : 0;
    const artistAff = lookupArtistAffinity(item.name, affinity);
    const affinityBoost = hasTextQuery
      ? computeBoundedAffinityBoost(artistAff, text.tier, text.score, false)
      : Math.min(MAX_AFFINITY_BOOST, artistAff * 0.25);
    const score = text.score + pop * 0.16 + ownedBoost + affinityBoost;
    artistCandidates.push({
      kind: 'artist',
      item,
      score,
      rrfScore: 0,
      matchTier: text.tier,
      popularityScore: pop,
      ownedBoost,
      affinityBoost,
      originalIndex,
    });
  });

  // --- 2. Albums ---
  const albumCandidates: RankedAlbum[] = [];
  input.albums.forEach((item, originalIndex) => {
    const inLib = Boolean(item.local_album_id || item.owned_tracks > 0);
    const year = extractReleaseYear(item.release_date);
    if (!matchesInlineFilters(parsed, { inLibrary: inLib, artistName: item.artist_name, year })) {
      return;
    }
    const titleMatch = hasTextQuery
      ? scoreTextMatch(qNorm, qTokens, item.title)
      : { tier: 3 as MatchTier, score: 0.7 };
    const combinedMatch = hasTextQuery
      ? scoreTextMatch(qNorm, qTokens, `${item.artist_name} ${item.title}`)
      : { tier: 3 as MatchTier, score: 0.7 };
    const artistMatch = hasTextQuery
      ? scoreTextMatch(qNorm, qTokens, item.artist_name)
      : { tier: 0 as MatchTier, score: 0 };

    let tier = titleMatch.tier;
    let baseTextScore = titleMatch.score;
    if (combinedMatch.score > baseTextScore && combinedMatch.tier >= titleMatch.tier) {
      baseTextScore = combinedMatch.score * 0.94;
      tier = Math.min(4, combinedMatch.tier) as MatchTier;
    } else if (titleMatch.tier < 2 && artistMatch.tier >= 2) {
      // Artist-only match caps below exact Artist entity match
      tier = Math.min(3, artistMatch.tier) as MatchTier;
      baseTextScore = artistMatch.score * 0.56;
    }

    const isDerivative = hasTextQuery && hasUnrequestedDerivative(parsed, item.title, item.artist_name);
    const derivativePenalty = isDerivative ? 0.55 : 0;
    const pop = computePopularityPrior(item.fans, originalIndex, input.albums.length, 5_000_000);
    const ownedBoost = inLib && tier >= 2 ? 0.08 : inLib && tier === 1 ? 0.04 : 0;
    // Slight preference for full albums over singles when tied
    const formatBonus = (item.release_type ?? '').toLowerCase() === 'album' ? 0.025 : 0;
    const albumAff = Math.max(
      lookupArtistAffinity(item.artist_name, affinity),
      lookupAlbumAffinity(item.artist_name, item.title, affinity),
    );
    const affinityBoost = hasTextQuery
      ? computeBoundedAffinityBoost(albumAff, tier, baseTextScore, isDerivative)
      : Math.min(MAX_AFFINITY_BOOST, albumAff * 0.25);

    const score =
      baseTextScore + pop * 0.14 + ownedBoost + formatBonus + affinityBoost - derivativePenalty;
    albumCandidates.push({
      kind: 'album',
      item,
      score,
      rrfScore: 0,
      matchTier: tier,
      popularityScore: pop,
      ownedBoost,
      affinityBoost,
      isDerivative,
      originalIndex,
    });
  });

  // --- 3. Tracks ---
  const trackCandidates: RankedTrack[] = [];
  input.tracks.forEach((item, originalIndex) => {
    const inLib = Boolean(item.local_track_id);
    if (!matchesInlineFilters(parsed, { inLibrary: inLib, artistName: item.artist_name, year: null })) {
      return;
    }
    const canonTitle = canonicalTrackTitle(item.title);
    const titleMatchRaw = hasTextQuery
      ? scoreTextMatch(qNorm, qTokens, item.title)
      : { tier: 3 as MatchTier, score: 0.7 };
    const canonMatch = hasTextQuery && canonTitle
      ? scoreTextMatch(qNorm, qTokens, canonTitle)
      : { tier: 0 as MatchTier, score: 0 };
    const titleMatch =
      canonMatch.tier > titleMatchRaw.tier
        ? { tier: canonMatch.tier, score: Math.max(titleMatchRaw.score, canonMatch.score * 0.96) }
        : titleMatchRaw;
    const combinedMatch = hasTextQuery
      ? scoreTextMatch(qNorm, qTokens, `${item.artist_name} ${item.title}`)
      : { tier: 3 as MatchTier, score: 0.7 };
    const artistMatch = hasTextQuery
      ? scoreTextMatch(qNorm, qTokens, item.artist_name)
      : { tier: 0 as MatchTier, score: 0 };
    const albumMatch = hasTextQuery && item.album_title
      ? scoreTextMatch(qNorm, qTokens, item.album_title)
      : { tier: 0 as MatchTier, score: 0 };

    let tier = titleMatch.tier;
    let baseTextScore = titleMatch.score;
    if (combinedMatch.score > baseTextScore && combinedMatch.tier >= titleMatch.tier) {
      baseTextScore = combinedMatch.score * 0.94;
      tier = Math.min(4, combinedMatch.tier) as MatchTier;
    } else if (titleMatch.tier < 2 && (artistMatch.tier >= 2 || albumMatch.tier >= 2)) {
      const bestAux = artistMatch.score >= albumMatch.score ? artistMatch : albumMatch;
      tier = Math.min(3, bestAux.tier) as MatchTier;
      baseTextScore = bestAux.score * 0.54;
    }

    const isDerivative = hasTextQuery && hasUnrequestedDerivative(parsed, item.title, item.artist_name);
    const derivativePenalty = isDerivative ? 0.62 : 0;
    const requestedDerivativeBonus =
      parsed.requestedDerivatives.length > 0 &&
      DERIVATIVE_RULES.some(
        (r) => parsed.requestedDerivatives.includes(r.key) && r.targetRe.test(`${item.title} ${item.artist_name}`),
      )
        ? 0.22
        : 0;
    const pop = computePopularityPrior(item.rank, originalIndex, input.tracks.length, 1_000_000);
    // Keep strong owned local title matches pinned near the top even after Chunk 2 Deezer tracks merge in
    const ownedBoost =
      inLib && !isDerivative
        ? titleMatch.tier >= 4
          ? 0.26
          : titleMatch.tier === 3
            ? 0.22
            : tier >= 2
              ? 0.12
              : tier === 1
                ? 0.05
                : 0
        : 0;
    const isrcBonus = item.isrc ? 0.02 : 0;
    const spamArtistPenalty = artistHasSpamPunctuation(item.artist_name) ? 0.08 : 0;
    const trackAff = Math.max(
      lookupArtistAffinity(item.artist_name, affinity),
      lookupAlbumAffinity(item.artist_name, item.album_title, affinity),
    );
    const affinityBoost = hasTextQuery
      ? computeBoundedAffinityBoost(trackAff, tier, baseTextScore, isDerivative)
      : Math.min(MAX_AFFINITY_BOOST, trackAff * 0.25);

    const score =
      baseTextScore +
      pop * 0.24 +
      ownedBoost +
      affinityBoost +
      isrcBonus +
      requestedDerivativeBonus -
      derivativePenalty -
      spamArtistPenalty;

    trackCandidates.push({
      kind: 'track',
      item,
      score,
      rrfScore: 0,
      matchTier: tier,
      popularityScore: pop,
      ownedBoost,
      affinityBoost,
      isDerivative,
      isClone: false,
      canonicalKey: canonTitle || normalizeSearchText(item.title),
      originalIndex,
    });
  });

  // --- 4. DistroKid Clone Suppression across Tracks ---
  // Group tracks with the same canonical title; when artists differ and duration is within ±2s,
  // elect the canonical winner (non-derivative, higher popularity/score, owned, non-spam artist)
  // and mark lower-ranked re-uploads as clones so they drop strictly below legitimate hits.
  const byCanon = new Map<string, RankedTrack[]>();
  for (const tr of trackCandidates) {
    if (!tr.canonicalKey) continue;
    const bucket = byCanon.get(tr.canonicalKey);
    if (bucket) bucket.push(tr);
    else byCanon.set(tr.canonicalKey, [tr]);
  }

  for (const bucket of byCanon.values()) {
    if (bucket.length < 2) continue;
    // Sort bucket winner-first
    bucket.sort((a, b) => {
      if (a.isDerivative !== b.isDerivative) return a.isDerivative ? 1 : -1;
      // Explicit query mention of an artist always protects them from clone suppression
      const aArtistQuery = qNorm.length >= 2 && normalizeSearchText(a.item.artist_name).includes(qNorm);
      const bArtistQuery = qNorm.length >= 2 && normalizeSearchText(b.item.artist_name).includes(qNorm);
      if (aArtistQuery !== bArtistQuery) return aArtistQuery ? -1 : 1;
      if (Math.abs((a.affinityBoost ?? 0) - (b.affinityBoost ?? 0)) > 0.05) {
        return (b.affinityBoost ?? 0) - (a.affinityBoost ?? 0);
      }
      const aRank = typeof a.item.rank === 'number' ? a.item.rank : 0;
      const bRank = typeof b.item.rank === 'number' ? b.item.rank : 0;
      if (aRank !== bRank) return bRank - aRank;
      const aSpam = artistHasSpamPunctuation(a.item.artist_name);
      const bSpam = artistHasSpamPunctuation(b.item.artist_name);
      if (aSpam !== bSpam) return aSpam ? 1 : -1;
      if (Boolean(a.item.local_track_id) !== Boolean(b.item.local_track_id)) {
        return a.item.local_track_id ? -1 : 1;
      }
      if (b.score !== a.score) return b.score - a.score;
      return a.originalIndex - b.originalIndex;
    });

    const keptCanonicals: RankedTrack[] = [];
    for (const tr of bucket) {
      const dur = tr.item.duration_ms ?? 0;
      const trArtistNorm = normalizeSearchText(tr.item.artist_name);
      const artistExplicitlyQueried =
        qNorm.length >= 2 && trArtistNorm.length > 0 && qNorm.includes(trArtistNorm);
      const hasStrongListeningAffinity = (tr.affinityBoost ?? 0) >= 0.08;

      if (!artistExplicitlyQueried && !hasStrongListeningAffinity && dur > 0) {
        const cloneOf = keptCanonicals.find((winner) => {
          const wArtistNorm = normalizeSearchText(winner.item.artist_name);
          if (wArtistNorm === trArtistNorm) return false;
          const wDur = winner.item.duration_ms ?? 0;
          if (wDur <= 0) return false;
          return Math.abs(wDur - dur) <= CLONE_DURATION_TOLERANCE_MS;
        });
        if (cloneOf) {
          tr.isClone = true;
          tr.score -= 0.48;
          continue;
        }
      }
      if (!tr.isDerivative) {
        keptCanonicals.push(tr);
      }
    }
  }

  // --- 5. Within-type RRF (k=60) ordering ---
  const applyRrfAndSort = <T extends { score: number; rrfScore: number; matchTier: MatchTier; popularityScore: number; ownedBoost: number; originalIndex: number }>(
    list: T[],
    isDemoted: (x: T) => boolean,
  ): T[] => {
    const byText = [...list].sort((a, b) => b.score - a.score || a.originalIndex - b.originalIndex);
    const byPop = [...list].sort(
      (a, b) => b.popularityScore - a.popularityScore || a.originalIndex - b.originalIndex,
    );
    const byOwned = [...list]
      .filter((x) => x.ownedBoost > 0)
      .sort((a, b) => b.ownedBoost - a.ownedBoost || b.score - a.score);
    const rrf = computeRrfFromRankLists(list, [byText, byPop, byOwned]);
    for (const item of list) {
      const base = rrf.get(item) ?? 0;
      // Gate RRF contribution by match tier and penalize demoted derivatives/clones
      const gate = item.matchTier === 0 ? 0.1 : 0.45 + item.matchTier * 0.11;
      item.rrfScore = base * gate * (isDemoted(item) ? 0.25 : 1);
    }
    return list.sort((a, b) => {
      const ad = isDemoted(a);
      const bd = isDemoted(b);
      if (ad !== bd) return ad ? 1 : -1;
      const diff = b.score - a.score;
      if (Math.abs(diff) > 0.015) return diff;
      if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
      return a.originalIndex - b.originalIndex;
    });
  };

  const artists = applyRrfAndSort(artistCandidates, () => false);
  const albums = applyRrfAndSort(albumCandidates, (a) => a.isDerivative);
  const tracks = applyRrfAndSort(trackCandidates, (t) => t.isDerivative || t.isClone);

  // Clean Top Songs for Hero Right Column (prefer non-derivative, non-clone tracks)
  const cleanTracks = tracks.filter((t) => !t.isDerivative && !t.isClone);
  const topTracks = (cleanTracks.length > 0 ? cleanTracks : tracks).slice(0, 4);

  // --- 6. Cross-Entity Top Result Fusion (RRF k=60 + Type-Intent Tie-Breaking) ---
  const pool: TopResultCandidate[] = [];
  if (artists[0]) pool.push(artists[0]);
  if (albums[0]) pool.push(albums[0]);
  if (tracks[0]) pool.push(tracks[0]);

  let topResult: TopResultCandidate | null = null;
  if (pool.length > 0) {
    // Score cross-entity candidates with relevance-gated RRF + exact-type precedence:
    // - Exact Artist query ("playboi carti") -> Artist wins
    // - Exact multi-track Album query ("in rainbows") -> Album wins
    // - Exact Song query ("laced max") -> Track wins (beats 1-track single of same name!)
    const exactArtistQueryNorm =
      artists[0] && artists[0].matchTier === 5 ? normalizeSearchText(artists[0].item.name) : null;

    const scoreCrossEntity = (c: TopResultCandidate): number => {
      let s = c.score + c.rrfScore * 4;
      if (c.kind === 'artist') {
        if (c.matchTier === 5) s += 0.14;
        else if (c.matchTier === 4) s += 0.06;
      } else if (c.kind === 'album') {
        const isSingleStub =
          (c.item.track_count !== null && c.item.track_count <= 1) ||
          (c.item.release_type ?? '').toLowerCase() === 'single';
        if (c.matchTier === 5 && !isSingleStub) s += 0.12;
        else if (c.matchTier === 5 && isSingleStub) s += 0.02;
        if (c.isDerivative) s -= 0.5;
        if (
          exactArtistQueryNorm &&
          normalizeSearchText(c.item.artist_name) !== exactArtistQueryNorm
        ) {
          s -= c.affinityBoost ?? 0;
        }
      } else if (c.kind === 'track') {
        if (c.matchTier === 5 && !c.isDerivative && !c.isClone) s += 0.09;
        if (c.isDerivative || c.isClone) s -= 0.6;
        if (
          exactArtistQueryNorm &&
          normalizeSearchText(c.item.artist_name) !== exactArtistQueryNorm
        ) {
          s -= c.affinityBoost ?? 0;
        }
      }
      return s;
    };

    const isCleanExact = (c: TopResultCandidate): boolean =>
      c.matchTier === 5 &&
      !(c.kind !== 'artist' && (c.isDerivative || (c.kind === 'track' && c.isClone)));
    // Strict lexical tier dominance: a clean exact full-string match always beats non-exact
    // candidates regardless of ownership or listening affinity.
    const sortedPool = [...pool].sort((a, b) => {
      const ae = isCleanExact(a);
      const be = isCleanExact(b);
      if (ae !== be) return ae ? -1 : 1;
      return scoreCrossEntity(b) - scoreCrossEntity(a);
    });
    topResult = sortedPool[0] ?? null;
  }

  // --- 7. Typo Notice Detection ---
  let typoNotice: string | null = null;
  const backendCorrected = (input.correctedQuery ?? '').trim();
  if (
    backendCorrected &&
    normalizeSearchText(backendCorrected) !== normalizeSearchText(parsed.cleanQuery)
  ) {
    typoNotice = backendCorrected;
  } else if (topResult && topResult.matchTier === 1 && parsed.cleanQuery.length >= 4) {
    const candidateLabel =
      topResult.kind === 'artist' ? topResult.item.name : topResult.item.title;
    const candNorm = normalizeSearchText(candidateLabel);
    if (candNorm && candNorm !== qNorm) {
      const dist = levenshtein(qNorm, candNorm);
      const maxTol = Math.max(2, Math.floor(Math.max(qNorm.length, candNorm.length) * 0.4));
      if (dist <= maxTol) {
        typoNotice = candidateLabel;
      }
    }
  }

  return {
    parsedQuery: parsed,
    topResult,
    artists,
    albums,
    tracks,
    topTracks,
    typoNotice,
  };
}

/**
 * Pure React-safe substring highlighter returning `{ text, matched }[]` slices.
 * Never uses dangerouslySetInnerHTML.
 */
export function highlightMatchParts(text: string, query: string): HighlightPart[] {
  const safeText = text ?? '';
  const parsed = parseSearchQuery(query);
  const rawClean = parsed.cleanQuery.trim();
  if (!safeText || rawClean.length < 2) {
    return [{ text: safeText, matched: false }];
  }

  const lowerText = safeText.toLowerCase();
  const intervals: Array<[number, number]> = [];

  // 1. Try exact case-insensitive phrase matches first
  const phrase = rawClean.toLowerCase();
  let start = 0;
  while (start < lowerText.length) {
    const idx = lowerText.indexOf(phrase, start);
    if (idx === -1) break;
    intervals.push([idx, idx + phrase.length]);
    start = idx + phrase.length;
  }

  // 2. Fallback to individual token matches (>= 2 chars) if phrase didn't match directly
  if (intervals.length === 0) {
    const tokens = Array.from(
      new Set(
        rawClean
          .toLowerCase()
          .split(/\s+/)
          .map((t) => t.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, ''))
          .filter((t) => t.length >= 2),
      ),
    ).sort((a, b) => b.length - a.length);

    for (const tok of tokens) {
      let pos = 0;
      while (pos < lowerText.length) {
        const idx = lowerText.indexOf(tok, pos);
        if (idx === -1) break;
        intervals.push([idx, idx + tok.length]);
        pos = idx + tok.length;
      }
    }
  }

  if (intervals.length === 0) {
    return [{ text: safeText, matched: false }];
  }

  // Merge overlapping/adjacent intervals
  intervals.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [intervals[0]!];
  for (let i = 1; i < intervals.length; i += 1) {
    const [s, e] = intervals[i]!;
    const last = merged[merged.length - 1]!;
    if (s <= last[1]) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }

  const parts: HighlightPart[] = [];
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) {
      parts.push({ text: safeText.slice(cursor, s), matched: false });
    }
    parts.push({ text: safeText.slice(s, e), matched: true });
    cursor = e;
  }
  if (cursor < safeText.length) {
    parts.push({ text: safeText.slice(cursor), matched: false });
  }
  return parts;
}

export function topResultEntityKey(c: TopResultCandidate | null): string {
  if (!c) return '';
  if (c.kind === 'artist') {
    return `artist:${normalizeSearchText(c.item.name)}`;
  }
  if (c.kind === 'album') {
    return `album:${normalizeSearchText(c.item.artist_name)}:${normalizeSearchText(c.item.title)}`;
  }
  return `track:${normalizeSearchText(c.item.artist_name)}:${canonicalTrackTitle(c.item.title)}`;
}

/**
 * CLS stabilization guard: prevents jarring Top Result swaps when Chunk 2 (Deezer) merges in.
 * Keeps the existing Top Result if the user is hovering/interacting with it, or if the new
 * candidate is not a strictly better match.
 */
export function shouldSwapTopResult(
  current: TopResultCandidate | null,
  incoming: TopResultCandidate | null,
  isUserInteracting: boolean,
): boolean {
  if (!incoming) return false;
  if (!current) return true;
  if (topResultEntityKey(current) === topResultEntityKey(incoming)) return true;
  if (isUserInteracting) return false;

  const currentDemoted =
    (current.kind === 'album' && current.isDerivative) ||
    (current.kind === 'track' && (current.isDerivative || current.isClone));
  const incomingDemoted =
    (incoming.kind === 'album' && incoming.isDerivative) ||
    (incoming.kind === 'track' && (incoming.isDerivative || incoming.isClone));
  if (currentDemoted && !incomingDemoted) return true;
  if (!currentDemoted && incomingDemoted) return false;

  if (incoming.matchTier > current.matchTier) return true;
  if (incoming.matchTier < current.matchTier) return false;
  return incoming.score > current.score + 0.08;
}
