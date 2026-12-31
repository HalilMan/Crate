import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';

function normalizeKeyPart(raw?: string | null): string {
  return (raw ?? '')
    .toLowerCase()
    .replace(
      /\s*[\(\[]\s*(deluxe|expanded|remaster(?:ed)?|explicit|clean|bonus|anniversary|edition|version)[^\)\]]*[\)\]]/gi,
      '',
    )
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export interface OwnedAlbumLookupItem {
  id?: string | null;
  local_album_id?: number | null;
  artist_name?: string | null;
  title?: string | null;
}

/**
 * Lightweight cached matcher against the user's local library albums so
 * recommendation / explore surfaces can show the subtle green owned checkmark
 * whenever a release is already in the library.
 */
export function useOwnedAlbumMatcher(enabled = true) {
  const { data: albums = [] } = useQuery({
    queryKey: ['library', 'albums', 'recent'],
    queryFn: () => api.getAlbums({ sort: 'recent' }),
    enabled,
    staleTime: 60 * 1000,
    gcTime: 10 * 60 * 1000,
  });

  return useMemo(() => {
    const catalogIds = new Set<string>();
    const artistTitleKeys = new Set<string>();

    for (const alb of albums) {
      if (alb.catalog_id) {
        catalogIds.add(alb.catalog_id.trim().toLowerCase());
      }
      const a = normalizeKeyPart(alb.artist_name);
      const t = normalizeKeyPart(alb.title);
      if (a && t) {
        artistTitleKeys.add(`${a}::${t}`);
      }
    }

    return (item: OwnedAlbumLookupItem): boolean => {
      if (item.local_album_id) return true;
      if (item.id && catalogIds.has(item.id.trim().toLowerCase())) return true;
      const a = normalizeKeyPart(item.artist_name);
      const t = normalizeKeyPart(item.title);
      if (a && t && artistTitleKeys.has(`${a}::${t}`)) return true;
      return false;
    };
  }, [albums]);
}
