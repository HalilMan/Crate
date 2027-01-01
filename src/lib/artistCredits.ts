/**
 * Parse and normalize multi-artist / featuring credits from track metadata.
 * Combines explicit `artists` arrays (e.g. Deezer `contributors`), delimited
 * `artist` credit strings (`feat.`, `ft.`, `featuring`, `, `, `; `, ` x `),
 * and parenthetical/bracketed featuring clauses inside track titles
 * (`(feat. OsamaSon)`, `[ft. Artist A & Artist B]`, `(with Artist)`).
 */
export interface ParsedArtistCredits {
  primary: string;
  all: string[];
  hasMultiple: boolean;
}

const PROTECTED_ARTIST_NAMES = new Set([
  'tyler, the creator',
  'earth, wind & fire',
  'crosby, stills & nash',
  'crosby, stills, nash & young',
  'peter, paul and mary',
  'emerson, lake & palmer',
  'blood, sweat & tears',
  'black country, new road',
  'simon & garfunkel',
  'hall & oates',
  'daryl hall & john oates',
  'mumford & sons',
  'of monsters and men',
  'above & beyond',
  'coheed and cambria',
  'tears for fears',
  'belle and sebastian',
  'run the jewels',
  'florence + the machine',
  'nick cave & the bad seeds',
  'tom petty & the heartbreakers',
  'echo & the bunnymen',
  'kool & the gang',
  'hootie & the blowfish',
  'brooks & dunn',
  'angus & julia stone',
  'chase & status',
  'sly & the family stone',
  'bob marley & the wailers',
  'tegan and sara',
]);

function cleanCreditName(raw: string): string {
  return raw
    .replace(/^[\s(\[,;&+\-–\u2014]+|[\s)\],;&+\-–\u2014]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitCreditChunk(raw: string, allowAndKeyword = false): string[] {
  const trimmed = cleanCreditName(raw);
  if (!trimmed) return [];

  const lower = trimmed.toLowerCase();
  if (PROTECTED_ARTIST_NAMES.has(lower)) {
    return [trimmed];
  }

  // First split explicit featuring/collab keywords
  const byFeat = trimmed.split(/\s+(?:feat\.?|ft\.?|featuring|with)\s+/i);
  const out: string[] = [];

  for (let i = 0; i < byFeat.length; i++) {
    const part = cleanCreditName(byFeat[i] ?? '');
    if (!part) continue;
    const partLower = part.toLowerCase();
    if (PROTECTED_ARTIST_NAMES.has(partLower)) {
      out.push(part);
      continue;
    }

    // Split primary & collab delimiters (`,` excluding `, the`, `;`, ` x `, and ` & `);
    // inside featuring clauses (i > 0) or when explicitly enabled, also split on `/` and ` and `.
    const subParts =
      i > 0 || allowAndKeyword
        ? part.split(/\s*(?:,|;|\/|\s+&\s+|\s+x\s+|\s+and\s+)\s*/i)
        : part.split(/\s*(?:,(?!\s*the\b)|;|\s+&\s+|\s+x\s+)\s*/i);

    for (const sp of subParts) {
      const cleaned = cleanCreditName(sp);
      if (cleaned) out.push(cleaned);
    }
  }

  return out;
}

function extractTitleFeatures(title?: string | null): string[] {
  if (!title) return [];
  const results: string[] = [];
  const regex = /[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^\)\]]+)[\)\]]/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(title)) !== null) {
    const clause = match[1];
    if (clause) {
      results.push(...splitCreditChunk(clause, true));
    }
  }
  return results;
}

export function parseTrackArtistCredits(input: {
  artist?: string | null;
  title?: string | null;
  artists?: string[] | null;
}): ParsedArtistCredits {
  const seen = new Set<string>();
  const all: string[] = [];

  const pushUnique = (name: string) => {
    const cleaned = cleanCreditName(name);
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    all.push(cleaned);
  };

  if (Array.isArray(input.artists) && input.artists.length > 0) {
    for (const a of input.artists) {
      for (const piece of splitCreditChunk(a, false)) {
        pushUnique(piece);
      }
    }
  }

  if (input.artist) {
    for (const piece of splitCreditChunk(input.artist, false)) {
      pushUnique(piece);
    }
  }

  for (const feat of extractTitleFeatures(input.title)) {
    pushUnique(feat);
  }

  const primary = all[0] ?? cleanCreditName(input.artist ?? '');
  return {
    primary,
    all: all.length > 0 ? all : primary ? [primary] : [],
    hasMultiple: all.length > 1,
  };
}
