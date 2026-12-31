import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import type { CatalogSearchResponse } from '../api/types';
import { searchPublicCatalogOffline } from '../state/offlineQueue';
import { isDirectSearchUrl } from './releaseNormalize';

interface CachedSearchEntry {
  data: CatalogSearchResponse;
  cachedAt: number;
}

const STREAM_CACHE_TTL_MS = 5 * 60 * 1000;
const STREAM_CACHE_MAX = 40;
const streamSearchCache = new Map<string, CachedSearchEntry>();

export function clearStreamSearchCache(): void {
  streamSearchCache.clear();
}

function readCached(key: string): CatalogSearchResponse | null {
  const hit = streamSearchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.cachedAt > STREAM_CACHE_TTL_MS) {
    streamSearchCache.delete(key);
    return null;
  }
  return hit.data;
}

function writeCached(key: string, data: CatalogSearchResponse) {
  if (streamSearchCache.size >= STREAM_CACHE_MAX) {
    const oldestKey = streamSearchCache.keys().next().value;
    if (oldestKey) streamSearchCache.delete(oldestKey);
  }
  streamSearchCache.set(key, { data, cachedAt: Date.now() });
}

export interface StreamingCatalogSearchState {
  data: CatalogSearchResponse | null;
  stage: string | null;
  isStreaming: boolean;
  elapsedMs: number | null;
  error: Error | null;
}

export function useStreamingCatalogSearch({
  query,
  enabled,
  isOffline = false,
  debounceMs = 120,
  localDebounceMs = 40,
  submitNonce = 0,
}: {
  query: string;
  enabled: boolean;
  isOffline?: boolean;
  debounceMs?: number;
  localDebounceMs?: number;
  submitNonce?: number;
}): StreamingCatalogSearchState {
  const [data, setData] = useState<CatalogSearchResponse | null>(null);
  const [stage, setStage] = useState<string | null>(null);
  const [isStreaming, setIsStreaming] = useState(false);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);
  const [error, setError] = useState<Error | null>(null);

  const localAbortRef = useRef<AbortController | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastSubmitNonceRef = useRef<number>(submitNonce);

  useEffect(() => {
    const trimmed = query.trim();
    const isExplicitSubmit = submitNonce !== lastSubmitNonceRef.current;
    lastSubmitNonceRef.current = submitNonce;

    if (!enabled || trimmed.length < 2) {
      localAbortRef.current?.abort();
      localAbortRef.current = null;
      abortRef.current?.abort();
      abortRef.current = null;
      setData(null);
      setStage(null);
      setIsStreaming(false);
      setElapsedMs(null);
      setError(null);
      return;
    }

    const cacheKey = `${isOffline ? 'offline:' : 'online:'}${trimmed.toLowerCase()}`;
    const cached = !isExplicitSubmit ? readCached(cacheKey) : null;
    if (cached) {
      setData(cached);
      setStage('cache');
      setError(null);
    }

    const effectiveDelay = isExplicitSubmit || isDirectSearchUrl(trimmed) ? 0 : debounceMs;

    let cancelled = false;
    let remoteArrived = false;

    // Split debounce: 40ms local SQLite FTS5 preview + 120ms remote catalog stream
    let localTimer: number | null = null;
    if (!isOffline && effectiveDelay > 0 && !cached) {
      localTimer = window.setTimeout(() => {
        if (cancelled || remoteArrived) return;
        localAbortRef.current?.abort();
        const localCtrl = new AbortController();
        localAbortRef.current = localCtrl;
        void api
          .streamCatalogSearch(
            trimmed,
            (chunk) => {
              if (cancelled || localCtrl.signal.aborted || remoteArrived) return;
              const snap: CatalogSearchResponse = {
                query: chunk.query ?? trimmed,
                corrected_query: chunk.corrected_query ?? null,
                artists: Array.isArray(chunk.artists) ? chunk.artists : [],
                albums: Array.isArray(chunk.albums) ? chunk.albums : [],
                tracks: Array.isArray(chunk.tracks) ? chunk.tracks : [],
                url_intent: chunk.url_intent ?? null,
              };
              if (
                snap.artists.length > 0 ||
                snap.albums.length > 0 ||
                snap.tracks.length > 0
              ) {
                setData(snap);
                setStage('local');
                setElapsedMs(typeof chunk.elapsed_ms === 'number' ? chunk.elapsed_ms : null);
              }
            },
            { signal: localCtrl.signal, localOnly: true },
          )
          .catch(() => {
            // Silent local-preview errors; remote stream handles surfacing errors
          });
      }, Math.min(localDebounceMs, effectiveDelay));
    }

    const timer = window.setTimeout(() => {
      if (cancelled) return;
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      setIsStreaming(true);
      setError(null);

      if (isOffline) {
        void searchPublicCatalogOffline(trimmed)
          .then((res) => {
            if (cancelled || ctrl.signal.aborted) return;
            remoteArrived = true;
            setData(res);
            setStage('offline');
            writeCached(cacheKey, res);
          })
          .catch((err) => {
            if (cancelled || ctrl.signal.aborted) return;
            setError(err instanceof Error ? err : new Error(String(err)));
          })
          .finally(() => {
            if (cancelled || ctrl.signal.aborted) return;
            setIsStreaming(false);
          });
        return;
      }

      void api
        .streamCatalogSearch(
          trimmed,
          (chunk) => {
            if (cancelled || ctrl.signal.aborted) return;
            remoteArrived = true;
            localAbortRef.current?.abort();
            const snap: CatalogSearchResponse = {
              query: chunk.query ?? trimmed,
              corrected_query: chunk.corrected_query ?? null,
              artists: Array.isArray(chunk.artists) ? chunk.artists : [],
              albums: Array.isArray(chunk.albums) ? chunk.albums : [],
              tracks: Array.isArray(chunk.tracks) ? chunk.tracks : [],
              url_intent: chunk.url_intent ?? null,
            };
            setData(snap);
            setStage(chunk.stage);
            setElapsedMs(typeof chunk.elapsed_ms === 'number' ? chunk.elapsed_ms : null);
            if (chunk.done) {
              setIsStreaming(false);
              if (
                snap.artists.length > 0 ||
                snap.albums.length > 0 ||
                snap.tracks.length > 0 ||
                snap.url_intent
              ) {
                writeCached(cacheKey, snap);
              }
            }
          },
          { signal: ctrl.signal },
        )
        .catch((err) => {
          if (cancelled || ctrl.signal.aborted) return;
          if ((err as { name?: string })?.name === 'AbortError') return;
          setError(err instanceof Error ? err : new Error(String(err)));
        })
        .finally(() => {
          if (cancelled || ctrl.signal.aborted) return;
          setIsStreaming(false);
        });
    }, effectiveDelay);

    return () => {
      cancelled = true;
      if (localTimer !== null) window.clearTimeout(localTimer);
      window.clearTimeout(timer);
      localAbortRef.current?.abort();
      abortRef.current?.abort();
    };
  }, [query, enabled, isOffline, debounceMs, localDebounceMs, submitNonce]);

  return { data, stage, isStreaming, elapsedMs, error };
}
