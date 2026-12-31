import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type { LiveMediaKind, LiveMediaSource } from '../api/types';
import { isNativeMobile, mediaUrl, useConnectionStore } from '../state/connection';
import { useUiPrefsStore } from '../state/uiPrefs';

interface NetworkInformationLike {
  type?: string;
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
}

function getNetworkConnection(): NetworkInformationLike | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as Navigator & {
    connection?: NetworkInformationLike;
    mozConnection?: NetworkInformationLike;
    webkitConnection?: NetworkInformationLike;
  };
  return nav.connection ?? nav.mozConnection ?? nav.webkitConnection ?? null;
}

function isOnUnmeteredNetwork(): boolean {
  const conn = getNetworkConnection();
  const netType = conn?.type?.toLowerCase();
  if (!netType || netType === 'unknown') return true;
  return netType === 'wifi' || netType === 'ethernet';
}

function useIsUnmeteredNetwork(): boolean {
  const [unmetered, setUnmetered] = useState<boolean>(() => isOnUnmeteredNetwork());

  useEffect(() => {
    const conn = getNetworkConnection();
    if (!conn?.addEventListener) return;
    const onChange = () => setUnmetered(isOnUnmeteredNetwork());
    onChange();
    conn.addEventListener('change', onChange);
    return () => {
      conn.removeEventListener?.('change', onChange);
    };
  }, []);

  return unmetered;
}

export function useEffectiveReduceMotion(): boolean {
  const prefReduceMotion = useUiPrefsStore((s) => s.reduceMotion);
  const [osReduced, setOsReduced] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e: MediaQueryListEvent) => setOsReduced(e.matches);
    setOsReduced(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return prefReduceMotion || osReduced;
}

export interface UseLiveMediaInput {
  kind: 'album' | 'artist';
  localAlbumId?: number | null;
  localArtistId?: number | null;
  artist?: string | null;
  album?: string | null;
  title?: string | null;
  enabled?: boolean;
}

export interface LiveMediaResult {
  url: string | null;
  mediaKind: LiveMediaKind | null;
  source: LiveMediaSource | null;
  active: boolean;
}

export function useLiveMedia(input: UseLiveMediaInput): LiveMediaResult {
  const reduceMotion = useEffectiveReduceMotion();
  const liveCoversInPlayer = useUiPrefsStore((s) => s.liveCoversInPlayer);
  const animatedArtistBanners = useUiPrefsStore((s) => s.animatedArtistBanners);
  const mobileLiveCoversPolicy = useUiPrefsStore((s) => s.mobileLiveCoversPolicy);
  const pcOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const unmetered = useIsUnmeteredNetwork();

  const nativeMobile = isNativeMobile();
  const mobilePolicyAllows =
    !nativeMobile ||
    mobileLiveCoversPolicy === 'always' ||
    (mobileLiveCoversPolicy === 'wifi' && unmetered);

  const masterEnabled =
    (input.kind === 'album' ? liveCoversInPlayer : animatedArtistBanners) && mobilePolicyAllows;
  const hasIdentity = Boolean(
    input.localAlbumId ||
      input.localArtistId ||
      input.artist?.trim() ||
      input.album?.trim() ||
      input.title?.trim(),
  );

  const shouldFetch =
    Boolean(input.enabled ?? true) &&
    masterEnabled &&
    !reduceMotion &&
    pcOnline &&
    hasIdentity;

  const query = useQuery({
    queryKey: [
      'live-media',
      input.kind,
      input.localAlbumId ?? null,
      input.localArtistId ?? null,
      (input.artist ?? '').trim().toLowerCase(),
      (input.album ?? '').trim().toLowerCase(),
      (input.title ?? '').trim().toLowerCase(),
    ],
    queryFn: () =>
      api.resolveLiveMedia({
        kind: input.kind,
        local_album_id: input.localAlbumId ?? undefined,
        local_artist_id: input.localArtistId ?? undefined,
        artist: input.artist?.trim() || undefined,
        album: input.album?.trim() || undefined,
        title: input.title?.trim() || undefined,
      }),
    enabled: shouldFetch,
    staleTime: 10 * 60_000,
    gcTime: 20 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  if (!shouldFetch || !query.data?.available || !query.data.url) {
    return {
      url: null,
      mediaKind: null,
      source: null,
      active: false,
    };
  }

  return {
    url: mediaUrl(query.data.url),
    mediaKind: query.data.media_kind ?? 'video',
    source: query.data.source ?? null,
    active: true,
  };
}

export function formatMediaCacheBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}
