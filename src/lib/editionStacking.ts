import type { LocalAlbumSummary } from '../api/types';

/**
 * Normalizes an artist name for edition-stacking grouping so casing, diacritics,
 * and punctuation differences never split editions of the same album.
 */
function normalizeArtistKey(raw?: string | null): string {
  return (raw ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Releases that are genuinely distinct derivative works (remixes, instrumentals,
 * live albums, karaoke, acoustic, sped-up/slowed) should NOT be stacked onto the
 * main studio album card.
 */
const NON_STACKABLE_VARIANT_RE =
  /(?:[\(\[]\s*(?:remix(?:es)?|instrumental(?:s)?|acapella|a\s+cappella|live(?:\s+at\b[^\)\]]*|\s+from\b[^\)\]]*|\s+in\b[^\)\]]*)?|karaoke|chopped|slowed|sped\s+up)\s*[\)\]]|\s*[-–\u2014:]\s*(?:remix(?:es)?|instrumental(?:s)?|live(?:\s+at\b.*|\s+from\b.*)?|chopped\b.*|slowed\b.*)\s*$)/i;

/**
 * Bracketed edition qualifiers: `(Phase 2)`, `(P2)`, `(FLXTRA)`, `(DIGITAL DELUXE)`,
 * `(Expanded Edition)`, `(10th Anniversary Edition)`, `(Super Deluxe)`, `(Bonus Tracks)`, etc.
 */
const EDITION_BRACKET_RE =
  /\s*[\(\[]\s*((?:super\s+|digital\s+|complete\s+|ultimate\s+|platinum\s+|special\s+|collector'?s?\s+|expanded\s+|extended\s+|tour\s+|target\s+|apple\s+music\s+|spotify\s+|international\s+|japan(?:ese)?\s+|uk\s+|us\s+)?deluxe(?:\s+edition|\s+version)?|expanded(?:\s+edition|\s+version)?|extended(?:\s+edition|\s+version)?|complete(?:\s+edition|\s+version)?|special(?:\s+edition|\s+version)?|collector'?s?(?:\s+edition|\s+version)?|tour(?:\s+edition|\s+version)?|bonus(?:\s+tracks?(?:\s+edition|\s+version)?)?|(?:\d+(?:st|nd|rd|th)\s+)?anniversary(?:\s+edition|\s+deluxe(?:\s+edition)?)?|phase\s*\d+|p[2-9]|flxtra|sorry\s+4\s+da\s+wait|director'?s?\s+cut|vault(?:\s+edition)?|(?:\d{4}\s+)?remaster(?:ed)?(?:\s+edition|\s+version)?|explicit|clean)\s*[\)\]]/gi;

/**
 * Trailing delimiter edition qualifiers: `- Digital Deluxe`, `- SORRY 4 DA WAIT`,
 * `- Expanded Edition`, `: Phase 2`, `- FLXTRA`, etc.
 */
const EDITION_DELIMITER_TAIL_RE =
  /\s*[-–\u2014:]\s*((?:super\s+|digital\s+|complete\s+|ultimate\s+|platinum\s+|special\s+|collector'?s?\s+|expanded\s+|extended\s+|tour\s+)?deluxe(?:\s+edition|\s+version)?|expanded(?:\s+edition|\s+version)?|extended(?:\s+edition|\s+version)?|complete(?:\s+edition|\s+version)?|special(?:\s+edition|\s+version)?|collector'?s?(?:\s+edition|\s+version)?|tour(?:\s+edition|\s+version)?|bonus(?:\s+tracks?(?:\s+edition|\s+version)?)?|(?:\d+(?:st|nd|rd|th)\s+)?anniversary(?:\s+edition|\s+deluxe(?:\s+edition)?)?|phase\s*\d+|flxtra|sorry\s+4\s+da\s+wait|director'?s?\s+cut|(?:\d{4}\s+)?remaster(?:ed)?(?:\s+edition)?)\s*$/i;

/**
 * Unbracketed trailing edition qualifiers (strictly multi-word or unmistakable edition tokens
 * so sequels like `JACKBOYS 2` or `Tha Carter IV` are NEVER stripped!).
 */
const EDITION_BARE_TAIL_RE =
  /\s+((?:super\s+|digital\s+)deluxe(?:\s+edition)?|deluxe\s+edition|expanded\s+edition|extended\s+edition|complete\s+edition|special\s+edition|collector'?s?\s+edition|anniversary\s+edition|bonus\s+tracks|flxtra)\s*$/i;

function normalizeTitleKey(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export interface ParsedEditionTitle {
  /** Human-readable base album title with edition qualifiers stripped */
  baseTitle: string;
  /** Canonical lowercase ASCII key used for grouping */
  baseKey: string;
  /** Extracted edition badge/label (e.g. `"Phase 2"`, `"FLXTRA"`, `"Digital Deluxe"`), or `"Standard"` */
  editionLabel: string;
  /** True when the title represents a non-stackable derivative (Remix, Instrumental, Live) */
  isDerivative: boolean;
}

function titleCaseQualifier(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned) return 'Standard';
  // Preserve intentional all-caps stylized edition names like FLXTRA, P2
  if (/^(?:FLXTRA|P\d+|LP|EP|OST)$/i.test(cleaned)) {
    return cleaned.toUpperCase();
  }
  // If raw is ALL CAPS multi-word like "DIGITAL DELUXE", turn into clean Title Case
  if (cleaned === cleaned.toUpperCase() && cleaned.length > 4) {
    return cleaned
      .toLowerCase()
      .replace(/\b([a-z])/g, (_, ch: string) => ch.toUpperCase());
  }
  return cleaned;
}

/**
 * Parses an album title into its base title + edition label without touching unrelated
 * numbered sequels (e.g. `JACKBOYS` vs `JACKBOYS 2` stay distinct).
 */
export function parseAlbumEditionTitle(rawTitle: string): ParsedEditionTitle {
  const original = (rawTitle ?? '').trim();
  if (!original) {
    return { baseTitle: '', baseKey: '', editionLabel: 'Standard', isDerivative: false };
  }

  if (NON_STACKABLE_VARIANT_RE.test(original)) {
    return {
      baseTitle: original,
      baseKey: normalizeTitleKey(original),
      editionLabel: 'Standard',
      isDerivative: true,
    };
  }

  let cur = original;
  const capturedLabels: string[] = [];

  for (let pass = 0; pass < 4; pass += 1) {
    const before = cur;

    cur = cur.replace(EDITION_BRACKET_RE, (_full, inner: string) => {
      if (inner && inner.trim()) capturedLabels.push(inner.trim());
      return ' ';
    });

    cur = cur.replace(EDITION_DELIMITER_TAIL_RE, (_full, inner: string) => {
      if (inner && inner.trim()) capturedLabels.push(inner.trim());
      return '';
    });

    cur = cur.replace(EDITION_BARE_TAIL_RE, (_full, inner: string) => {
      if (inner && inner.trim()) capturedLabels.push(inner.trim());
      return '';
    });

    cur = cur.replace(/\s+/g, ' ').trim();
    if (cur === before) break;
  }

  // Safety guard: never collapse an entire title into empty string (e.g. an album literally named "Deluxe")
  const baseTitle = cur.length > 0 ? cur : original;
  const baseKey = normalizeTitleKey(baseTitle);
  const meaningfulLabels = capturedLabels
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^(?:explicit|clean)$/i.test(l));
  const editionLabel =
    cur.length > 0 && meaningfulLabels.length > 0
      ? meaningfulLabels.map(titleCaseQualifier).join(' · ')
      : 'Standard';

  return {
    baseTitle,
    baseKey,
    editionLabel,
    isDerivative: false,
  };
}

export interface StackedAlbumEntry {
  /** Stable key for React lists */
  key: string;
  /** Representative front-of-stack album */
  primary: LocalAlbumSummary;
  /** All editions in this stack (length >= 1; > 1 means visually stacked) */
  editions: LocalAlbumSummary[];
  /** Clean display title for the stack */
  displayTitle: string;
  /** Map of album.id -> clean edition label ("Standard", "Phase 2", "FLXTRA", etc.) */
  editionLabels: Record<number, string>;
  /** True if any edition in the stack has missing local cover artwork */
  anyMissingCover: boolean;
  /** True if any edition has upgradeable MP3/lossy tracks */
  anyUpgradeable: boolean;
  /** Sum of missing expected tracks across the primary edition */
  primaryMissingCount: number;
}

/**
 * Groups owned local albums sharing the same canonical artist + stripped base title
 * into stacked entries while preserving the input's sort order (anchor position = first
 * appearance of any edition in the incoming sorted array).
 *
 * Zero files on disk are touched; disabling stacking returns 1:1 flat entries.
 */
export function buildStackedAlbums(
  albums: LocalAlbumSummary[],
  enabled: boolean,
): StackedAlbumEntry[] {
  if (!enabled) {
    return albums.map((alb) => {
      const total = alb.expected_tracks ?? 0;
      const missing =
        !alb.artist_is_local_only && total > alb.effective_owned_tracks
          ? total - alb.effective_owned_tracks
          : 0;
      return {
        key: `flat:${alb.id}`,
        primary: alb,
        editions: [alb],
        displayTitle: alb.title,
        editionLabels: { [alb.id]: 'Standard' },
        anyMissingCover: !alb.cover_path?.trim(),
        anyUpgradeable: alb.mp3_count > 0 && alb.flac_count === 0,
        primaryMissingCount: missing,
      };
    });
  }

  interface Bucket {
    key: string;
    baseTitle: string;
    items: Array<{ alb: LocalAlbumSummary; parsed: ParsedEditionTitle }>;
  }

  const buckets: Bucket[] = [];
  const bucketByKey = new Map<string, Bucket>();

  for (const alb of albums) {
    const parsed = parseAlbumEditionTitle(alb.title);
    const artistKey = normalizeArtistKey(alb.album_artist || alb.artist_name);
    // Keep derivatives or empty keys unstacked on their own album ID
    const groupKey =
      parsed.isDerivative || !parsed.baseKey || !artistKey
        ? `solo:${alb.id}`
        : `stack:${artistKey}::${parsed.baseKey}`;

    const existing = bucketByKey.get(groupKey);
    if (existing) {
      existing.items.push({ alb, parsed });
    } else {
      const created: Bucket = {
        key: groupKey,
        baseTitle: parsed.baseTitle || alb.title,
        items: [{ alb, parsed }],
      };
      bucketByKey.set(groupKey, created);
      buckets.push(created);
    }
  }

  return buckets.map((bucket) => {
    // Sort editions inside a stack: Standard edition first, then by owned tracks desc, then title asc
    const sortedItems = [...bucket.items].sort((a, b) => {
      const aStd = a.parsed.editionLabel === 'Standard' ? 0 : 1;
      const bStd = b.parsed.editionLabel === 'Standard' ? 0 : 1;
      if (aStd !== bStd) return aStd - bStd;
      const aLen = a.alb.title.length;
      const bLen = b.alb.title.length;
      if (aLen !== bLen) return aLen - bLen;
      return a.alb.title.localeCompare(b.alb.title, undefined, { sensitivity: 'base' });
    });

    // Prefer a front cover album that actually has artwork if the standard edition lacks one
    const primaryItem =
      sortedItems.find((it) => Boolean(it.alb.cover_path?.trim() || it.alb.cover_url?.trim())) ??
      sortedItems[0]!;
    const primary = primaryItem.alb;

    const editionLabels: Record<number, string> = {};
    const labelSeen = new Map<string, number>();
    for (const { alb, parsed } of sortedItems) {
      const rawLabel = parsed.editionLabel;
      const count = (labelSeen.get(rawLabel) ?? 0) + 1;
      labelSeen.set(rawLabel, count);
      editionLabels[alb.id] =
        count > 1 ? `${rawLabel} (${alb.owned_tracks} tracks)` : rawLabel;
    }

    const editions = sortedItems.map((it) => it.alb);
    const total = primary.expected_tracks ?? 0;
    const primaryMissingCount =
      !primary.artist_is_local_only && total > primary.effective_owned_tracks
        ? total - primary.effective_owned_tracks
        : 0;

    return {
      key: bucket.key,
      primary,
      editions,
      displayTitle: editions.length > 1 ? bucket.baseTitle : primary.title,
      editionLabels,
      anyMissingCover: editions.some((e) => !e.cover_path?.trim()),
      anyUpgradeable: editions.some((e) => e.mp3_count > 0 && e.flac_count === 0),
      primaryMissingCount,
    };
  });
}

/**
 * Finds all sibling editions for a given local album ID (for the inline edition switcher
 * inside Album Detail views). Returns empty array if the album has no stacked siblings.
 */
export function findEditionSiblings(
  allAlbums: LocalAlbumSummary[],
  currentAlbumId: number,
): { editions: LocalAlbumSummary[]; editionLabels: Record<number, string> } | null {
  const stacks = buildStackedAlbums(allAlbums, true);
  const found = stacks.find(
    (st) => st.editions.length > 1 && st.editions.some((e) => e.id === currentAlbumId),
  );
  if (!found) return null;
  return { editions: found.editions, editionLabels: found.editionLabels };
}
