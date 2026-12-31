import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, normalizeArtistMatchName } from '../api/client';
import type { LocalAlbum, LocalAlbumSummary, LocalArtist } from '../api/types';
import { isNativeMobile } from '../state/connection';

const HOVER_PREFETCH_DELAY_MS = 150;
const CATALOG_ARTIST_STALE_MS = 30 * 60 * 1000;
const CATALOG_ALBUM_STALE_MS = 30 * 60 * 1000;
const LOCAL_ARTIST_STALE_MS = 2 * 60 * 1000;
const LOCAL_ALBUM_STALE_MS = 2 * 60 * 1000;

export interface ArtistPrefetchTarget {
  provider?: string | null;
  catalogId?: string | null;
  localArtistId?: number | null;
  artistName?: string | null;
}

export interface AlbumPrefetchTarget {
  provider?: string | null;
  catalogId?: string | null;
  localAlbumId?: number | null;
}

function isDesktopFinePointer(): boolean {
  if (isNativeMobile()) return false;
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(hover: hover) and (pointer: fine)').matches;
}

/**
 * Lightweight 150ms hover-intent prefetch helper for Desktop fine-pointer devices.
 * Cancels cleanly on mouse leave so fast scrolling never triggers requests, and
 * populates the exact `['catalog', 'artist', provider, id]` query key used by
 * `ArtistDetailPage`.
 */
export function useArtistPrefetch() {
  const qc = useQueryClient();
  const timerRef = useRef<number | null>(null);

  const cancelPrefetch = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => cancelPrefetch, [cancelPrefetch]);

  const runArtistPrefetch = useCallback(
    (target: ArtistPrefetchTarget) => {
      const provider = target.provider?.trim() || null;
      const catalogId = target.catalogId?.trim() || null;
      const localArtistId = target.localArtistId ?? null;
      const artistName = target.artistName?.trim() || null;

      if (!provider && !catalogId && !localArtistId) return;

      if (localArtistId) {
        void qc.prefetchQuery({
          queryKey: ['library', 'artist', localArtistId],
          queryFn: () => api.getArtistDetail(localArtistId),
          staleTime: LOCAL_ARTIST_STALE_MS,
        });
      }

      if (provider && catalogId) {
        const normProvider = provider.toLowerCase();
        const normId = catalogId.toLowerCase();
        const queryKey = ['catalog', 'artist', normProvider, normId] as const;
        void qc.prefetchQuery({
          queryKey,
          queryFn: ({ signal }) =>
            api.streamCatalogArtist(
              provider,
              catalogId,
              (chunk) => {
                if (chunk.detail && !signal?.aborted) {
                  qc.setQueryData(queryKey, chunk.detail);
                }
              },
              { signal },
            ),
          staleTime: CATALOG_ARTIST_STALE_MS,
        });
        return;
      }

      if (localArtistId && artistName) {
        void qc
          .fetchQuery({
            queryKey: ['catalog', 'resolve-artist', localArtistId, artistName.toLowerCase()],
            queryFn: () => api.resolveCatalogArtistByName(artistName, localArtistId),
            staleTime: 10 * 60 * 1000,
          })
          .then((match) => {
            if (!match?.provider || !match?.id) return;
            const normProvider = match.provider.trim().toLowerCase();
            const normId = match.id.trim().toLowerCase();
            const queryKey = ['catalog', 'artist', normProvider, normId] as const;
            return qc.prefetchQuery({
              queryKey,
              queryFn: ({ signal }) =>
                api.streamCatalogArtist(
                  match.provider,
                  match.id,
                  (chunk) => {
                    if (chunk.detail && !signal?.aborted) {
                      qc.setQueryData(queryKey, chunk.detail);
                    }
                  },
                  { signal },
                ),
              staleTime: CATALOG_ARTIST_STALE_MS,
            });
          })
          .catch(() => {
            // Silent prefetch: ignore background resolution errors
          });
      }
    },
    [qc],
  );

  const prefetchNow = useCallback(
    (target: ArtistPrefetchTarget) => {
      cancelPrefetch();
      runArtistPrefetch(target);
    },
    [cancelPrefetch, runArtistPrefetch],
  );

  const prefetchAlbumNow = useCallback(
    (target: AlbumPrefetchTarget) => {
      const provider = target.provider?.trim() || null;
      const catalogId = target.catalogId?.trim() || null;
      const localAlbumId = target.localAlbumId ?? null;

      if (localAlbumId) {
        void qc.prefetchQuery({
          queryKey: ['library', 'album', localAlbumId],
          queryFn: () => api.getAlbumDetail(localAlbumId),
          staleTime: LOCAL_ALBUM_STALE_MS,
        });
      }

      if (provider && catalogId) {
        const normProvider = provider.toLowerCase();
        const normId = catalogId.toLowerCase();
        void qc.prefetchQuery({
          queryKey: ['catalog', 'album', normProvider, normId, localAlbumId],
          queryFn: () => api.getCatalogAlbum(provider, catalogId, localAlbumId),
          staleTime: CATALOG_ALBUM_STALE_MS,
        });
      }
    },
    [qc],
  );

  const schedulePrefetch = useCallback(
    (target: ArtistPrefetchTarget) => {
      if (!isDesktopFinePointer()) return;
      cancelPrefetch();

      const provider = target.provider?.trim() || null;
      const catalogId = target.catalogId?.trim() || null;
      const localArtistId = target.localArtistId ?? null;

      if (!provider && !catalogId && !localArtistId) return;

      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        runArtistPrefetch(target);
      }, HOVER_PREFETCH_DELAY_MS);
    },
    [cancelPrefetch, runArtistPrefetch],
  );

  const getHoverHandlers = useCallback(
    (target: ArtistPrefetchTarget) => ({
      onMouseEnter: () => schedulePrefetch(target),
      onMouseLeave: cancelPrefetch,
      onPointerDown: () => prefetchNow(target),
      onTouchStart: () => prefetchNow(target),
    }),
    [schedulePrefetch, cancelPrefetch, prefetchNow],
  );

  const getAlbumPrefetchHandlers = useCallback(
    (target: AlbumPrefetchTarget) => ({
      onPointerDown: () => prefetchAlbumNow(target),
      onTouchStart: () => prefetchAlbumNow(target),
    }),
    [prefetchAlbumNow],
  );

  return {
    schedulePrefetch,
    prefetchNow,
    prefetchAlbumNow,
    cancelPrefetch,
    getHoverHandlers,
    getAlbumPrefetchHandlers,
  };
}

/**
 * Reads any already-cached local library artist metadata & albums from TanStack Query
 * (`['library', 'artists']` and `['library', 'albums']`) so Artist detail pages can
 * render known local releases immediately while the remote discography cold-loads.
 */
export function useCachedLocalArtistData(
  localArtistId?: number | null,
  artistName?: string | null,
): { cachedArtist: LocalArtist | null; cachedAlbums: LocalAlbum[] } {
  const qc = useQueryClient();

  return useMemo(() => {
    const normName = artistName ? normalizeArtistMatchName(artistName) : '';
    let cachedArtist: LocalArtist | null = null;

    if (localArtistId || normName) {
      const artistQueries = qc.getQueriesData<LocalArtist[]>({
        queryKey: ['library', 'artists'],
      });
      for (const [, list] of artistQueries) {
        if (!Array.isArray(list)) continue;
        const found = list.find(
          (a) =>
            (localArtistId != null && a.id === localArtistId) ||
            (normName.length > 0 && normalizeArtistMatchName(a.display_name) === normName),
        );
        if (found) {
          cachedArtist = found;
          break;
        }
      }
    }

    const matchArtistId = localArtistId ?? cachedArtist?.id ?? null;
    const albumsById = new Map<number, LocalAlbum>();

    if (matchArtistId || normName) {
      const albumQueries = qc.getQueriesData<LocalAlbumSummary[]>({
        queryKey: ['library', 'albums'],
      });
      for (const [, list] of albumQueries) {
        if (!Array.isArray(list)) continue;
        for (const alb of list) {
          if (albumsById.has(alb.id)) continue;
          const matchesId = matchArtistId != null && alb.artist_id === matchArtistId;
          const matchesName =
            normName.length > 0 && normalizeArtistMatchName(alb.artist_name) === normName;
          if (!matchesId && !matchesName) continue;
          albumsById.set(alb.id, {
            id: alb.id,
            artist_id: alb.artist_id,
            artist_name: alb.artist_name,
            folder_path: alb.folder_path,
            title: alb.title,
            catalog_provider: alb.catalog_provider,
            catalog_id: alb.catalog_id,
            release_type: alb.release_type,
            release_year: alb.release_year,
            expected_tracks: alb.expected_tracks,
            owned_tracks: alb.owned_tracks,
            cover_path: alb.cover_path,
            cover_url: alb.cover_url,
            auto_fill: alb.auto_fill,
            effective_owned_tracks: alb.effective_owned_tracks,
            paired_album_ids: alb.paired_album_ids,
          });
        }
      }
    }

    return {
      cachedArtist,
      cachedAlbums: Array.from(albumsById.values()),
    };
  }, [qc, localArtistId, artistName]);
}
