import { mediaUrl } from '../state/connection';

const TRAILING_SUFFIX_RE =
  /\s*[-–\u2014]\s*(?:single|ep|super\s+deluxe|digital\s+deluxe|deluxe(?:\s+edition)?|explicit|clean|bonus(?:\s+tracks?)?|complete(?:\s+edition)?|expanded(?:\s+edition)?|extended(?:\s+edition)?)\s*$/i;

const BRACKET_SUFFIX_RE =
  /\s*[\(\[]\s*(?:single|ep|super\s+deluxe|digital\s+deluxe|deluxe(?:\s+edition)?|explicit|clean|bonus(?:\s+tracks?)?|complete(?:\s+edition)?|expanded(?:\s+edition)?|extended(?:\s+edition)?|anniversary(?:\s+edition)?|special(?:\s+edition)?|collector'?s?(?:\s+edition)?|remaster(?:ed)?|version|edition)\s*[\)\]]/gi;

const FEAT_BRACKET_RE = /\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring)\b[^\)\]]*[\)\]]/gi;
const FEAT_TAIL_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/i;
const EDITION_TAIL_EXTRA_RE =
  /\s*[-–\u2014:]\s*(?:sorry\s+4\s+da\s+wait|flxtra|tour(?:\s+edition)?)\s*$/i;
const SINGLE_SUFFIX_RE = /(?:\s*[-–\u2014]\s*single|\s*[\(\[]\s*single\s*[\)\]])\s*$/i;
const EP_SUFFIX_RE = /(?:\s*[-–\u2014]\s*ep|\s*[\(\[]\s*ep\s*[\)\]])\s*$/i;
const REMIX_INSTRUMENTAL_RE = /\b(?:remix(?:es)?|instrumental(?:s)?)\b/i;

/**
 * Beets-style lexical normalization mirroring Rust `canonical_release_title`:
 * strips trailing ` - Single`, ` - EP`, `(Deluxe)`, `(Deluxe Edition)`, `[Explicit]`,
 * `(Explicit)`, `(Bonus Tracks)`, `[Clean]`, `(Complete)`, and `(feat. ...)` while
 * keeping meaningful variant markers like `[Instrumental]` or `[Remix]`.
 */
export function canonicalReleaseTitle(raw: string): string {
  let cur = (raw ?? '').trim();
  for (let i = 0; i < 4; i += 1) {
    const next = cur
      .replace(TRAILING_SUFFIX_RE, '')
      .replace(BRACKET_SUFFIX_RE, ' ')
      .replace(FEAT_BRACKET_RE, ' ')
      .replace(FEAT_TAIL_RE, ' ')
      .trim();
    if (next === cur) break;
    cur = next;
  }
  return cur
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function stripEditionBaseTitle(raw: string): string {
  const stripped = (raw ?? '').trim().replace(EDITION_TAIL_EXTRA_RE, '').trim();
  return canonicalReleaseTitle(stripped);
}

export function hasSingleTitleSuffix(title?: string | null): boolean {
  return SINGLE_SUFFIX_RE.test((title ?? '').trim());
}

export function hasEpTitleSuffix(title?: string | null): boolean {
  return EP_SUFFIX_RE.test((title ?? '').trim());
}

/**
 * Strict release-type bucketing mirroring Rust `classify_release_type`:
 * - 1-3 tracks OR `- Single` / `(Single)` -> `'single_ep'` (never pollutes `Albums`)
 * - `Remix` / `Instrumental` with <= 5 tracks -> `'single_ep'`
 * - `ep` / `single` -> `'single_ep'`
 */
export function classifyReleaseBucket(
  releaseType?: string | null,
  title?: string | null,
  trackCount?: number | null,
): 'album' | 'single_ep' {
  const t = (title ?? '').trim();
  const rt = (releaseType ?? '').trim().toLowerCase();
  if (hasSingleTitleSuffix(t) || hasEpTitleSuffix(t)) return 'single_ep';
  if (typeof trackCount === 'number' && trackCount > 0 && trackCount <= 3) return 'single_ep';
  if (REMIX_INSTRUMENTAL_RE.test(t) && (trackCount == null || trackCount <= 5)) {
    return 'single_ep';
  }
  if (rt === 'single' || rt === 'ep') return 'single_ep';
  return 'album';
}

export function normalizeReleaseTypeLabel(
  rawType?: string | null,
  title?: string | null,
  trackCount?: number | null,
): string {
  const t = (title ?? '').trim();
  if (hasSingleTitleSuffix(t) || (typeof trackCount === 'number' && trackCount > 0 && trackCount <= 3)) {
    return 'Single';
  }
  if (REMIX_INSTRUMENTAL_RE.test(t) && typeof trackCount === 'number' && trackCount > 0 && trackCount <= 5) {
    return trackCount <= 3 ? 'Single' : 'EP';
  }
  if (hasEpTitleSuffix(t)) return 'EP';
  const clean = (rawType ?? '').trim().toLowerCase();
  if (!clean || clean === 'unknown' || clean === 'release') return '';
  if (clean === 'ep') return 'EP';
  if (clean === 'album') return 'Album';
  if (clean === 'single') return 'Single';
  if (clean === 'compilation') return 'Compilation';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

/**
 * Rejects empty strings and Deezer's default placeholder artist silhouette
 * (`d41d8cd98f00b204e9800998ecf8427e` / `/images/artist//`).
 */
export function isValidArtistPortraitUrl(url?: string | null): boolean {
  const trimmed = (url ?? '').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.includes('d41d8cd98f00b204e9800998ecf8427e') ||
    lower.includes('/images/artist//') ||
    lower.includes('default_artist') ||
    lower.includes('placeholder')
  ) {
    return false;
  }
  return true;
}

/**
 * Resolves the most accurate artist portrait:
 * 1. Explicit local `banner_path` file on disk
 * 2. Verified remote artist portrait (`remoteImageUrl` / `localImageUrl`, rejecting placeholders)
 * 3. Optional `/api/v1/artwork/artist/{id}` fallback (disabled in Search so album covers never
 *    masquerade as artist portraits when a real remote portrait can hydrate).
 */
export function resolveArtistPortrait(opts: {
  localArtistId?: number | null;
  bannerPath?: string | null;
  localImageUrl?: string | null;
  remoteImageUrl?: string | null;
  size?: number;
  allowLocalFallback?: boolean;
}): { primary: string | null; fallback: string | null } {
  const localArt = opts.localArtistId
    ? mediaUrl(
        `/api/v1/artwork/artist/${opts.localArtistId}${opts.size ? `?size=${opts.size}` : ''}`,
      )
    : null;
  const remote = [opts.remoteImageUrl, opts.localImageUrl]
    .map((u) => (u ? mediaUrl(u) : null))
    .find((u) => isValidArtistPortraitUrl(u)) ?? null;

  if (opts.bannerPath && opts.bannerPath.trim().length > 0 && localArt) {
    return { primary: localArt, fallback: remote };
  }
  if (remote) {
    return {
      primary: remote,
      fallback: opts.allowLocalFallback !== false ? localArt : null,
    };
  }
  return {
    primary: opts.allowLocalFallback !== false ? localArt : null,
    fallback: null,
  };
}

export function isDirectSearchUrl(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  if (!s) return false;
  if (s.startsWith('spotify:artist:') || s.startsWith('spotify:album:') || s.startsWith('spotify:track:')) {
    return true;
  }
  return (
    /(?:^https?:\/\/)?(?:www\.)?music\.apple\.com\/.+/i.test(s) ||
    /(?:^https?:\/\/)?(?:www\.)?deezer\.com\/.+/i.test(s) ||
    /(?:^https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?(?:artist|album|track)\//i.test(s)
  );
}
