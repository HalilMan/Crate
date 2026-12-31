import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type {
  CatalogAlbumResult,
  CatalogArtistResult,
  CatalogTrackResult,
  DownloadJob,
  ForensicsReport,
  LocalAlbum,
  LocalTrack,
} from '../api/types';
import { useEffectivePlayback, usePlayerStore, type PlayerTrack } from '../components/MiniPlayerBar';
import { formatAudioSpec } from '../components/QualityBadge';
import { useAmbientArtworkColor } from '../lib/artworkColor';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import { findEditionSiblings } from '../lib/editionStacking';
import { useLiveMedia } from '../lib/liveMedia';
import {
  canonicalReleaseTitle,
  classifyReleaseBucket,
  normalizeReleaseTypeLabel,
  resolveArtistPortrait,
  stripEditionBaseTitle,
} from '../lib/releaseNormalize';
import { useArtistPrefetch, useCachedLocalArtistData } from '../lib/useArtistPrefetch';
import {
  albumArtworkUrl,
  bumpAlbumCoverVersion,
  mediaUrl,
  useConnectionStore,
  useCoverVersion,
} from '../state/connection';
import {
  findJobForTrack,
  trackOptimisticKey,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import { getPublicAlbumOffline, useOfflineQueueStore } from '../state/offlineQueue';
import { useUiPrefsStore } from '../state/uiPrefs';
import {
  ArtworkLightbox,
  Badge,
  Button,
  Card,
  CoverImage,
  EmptyState,
  Icon,
  IconButton,
  LiveMediaSurface,
  MarqueeText,
  MissingCoverBadge,
  OwnedCoverBadge,
  Segmented,
  Skeleton,
  copyTextWithToast,
} from '../ui';
import { hapticMedium } from './mobileNative';
import { MobileSheet } from './MobileSheet';
import {
  MobileActionSheet,
  MobileFixMatchSheet,
  type MobileActionSheetItem,
  type MobileCertPayload,
} from './MobileSheets';
import { useElasticRail } from './useElasticRail';
import { useLongPress } from './useLongPress';

export interface MobileHeaderActionConfig {
  label: string;
  onPress: () => void;
}

function rgbTripletToHex(rgb: string | null): string | null {
  if (!rgb) return null;
  const parts = rgb.split(',').map((p) => Number.parseInt(p.trim(), 10));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${toHex(parts[0])}${toHex(parts[1])}${toHex(parts[2])}`.toUpperCase();
}

function fmtMs(ms?: number | null): string {
  if (!ms) return '—';
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

function fmtTotalDuration(totalMs: number): string | null {
  if (!Number.isFinite(totalMs) || totalMs <= 0) return null;
  const totalMinutes = Math.round(totalMs / 60_000);
  if (totalMinutes < 1) return '< 1 min';
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours > 0) return mins > 0 ? `${hours} hr ${mins} min` : `${hours} hr`;
  return `${totalMinutes} min`;
}

function formatReleaseType(raw?: string | null, title?: string | null, trackCount?: number | null): string {
  return normalizeReleaseTypeLabel(raw, title, trackCount);
}

function normalizeReleaseTitle(raw: string): string {
  return canonicalReleaseTitle(raw);
}

function MobileLongPressTrackRow({
  trackNumber,
  title,
  subtitle,
  active,
  playing,
  muted,
  canPlay,
  onTap,
  onLongPress,
  trailing,
}: {
  trackNumber: number | string;
  title: string;
  subtitle: string;
  active?: boolean;
  playing?: boolean;
  muted?: boolean;
  canPlay?: boolean;
  onTap?: () => void;
  onLongPress: () => void;
  trailing?: ReactNode;
}) {
  const { pressing, handlers, consumeLongPress } = useLongPress({
    delayMs: 450,
    onLongPress,
  });

  return (
    <div
      {...handlers}
      style={{
        backgroundColor: pressing
          ? 'var(--pd-surface-2)'
          : active
            ? 'color-mix(in srgb, var(--pd-accent-soft) 45%, transparent)'
            : 'transparent',
        transition: 'background-color 120ms var(--pd-ease-decel)',
        WebkitTouchCallout: 'none',
      }}
      className={`-mx-2 flex min-h-[54px] select-none items-center gap-2 rounded-[12px] px-2 ${
        muted ? 'opacity-70' : ''
      }`}
    >
      <button
        type="button"
        disabled={!canPlay}
        onClick={() => {
          if (consumeLongPress()) return;
          if (canPlay && onTap) onTap();
        }}
        className={`flex min-h-[54px] min-w-0 flex-1 items-center gap-3 rounded-[12px] py-2.5 text-left focus:outline-none ${
          canPlay ? 'cursor-pointer' : 'cursor-default'
        }`}
      >
        <div className="pd-caption pd-tabular flex w-7 shrink-0 items-center justify-center text-[var(--pd-ink-3)]">
          {active ? (
            <span
              className="pd-eq-bars"
              data-playing={playing ? 'true' : 'false'}
              aria-label={playing ? 'Playing' : 'Paused'}
            >
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
            </span>
          ) : (
            <span>{trackNumber}</span>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <MarqueeText
            as="p"
            className={`pd-body-md font-medium ${
              active ? 'text-[var(--pd-accent)]' : 'text-[var(--pd-ink-1)]'
            }`}
          >
            {title}
          </MarqueeText>
          <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">{subtitle}</p>
        </div>
      </button>

      {trailing && (
        <div
          data-longpress-ignore="true"
          className="flex shrink-0 items-center gap-1.5"
        >
          {trailing}
        </div>
      )}
    </div>
  );
}

export function MobileAlbumView({
  mode,
  localAlbumId,
  catalogProvider,
  catalogId,
  seed,
  onOpenLocalAlbum,
  onOpenLocalArtist,
  onOpenCatalogArtist,
  onOpenPicker,
  onOpenCert,
  onRegisterHeaderAction,
}: {
  mode: 'local' | 'catalog' | 'offline';
  localAlbumId?: number;
  catalogProvider?: string;
  catalogId?: string;
  seed?: AlbumDetailSeed;
  onOpenLocalAlbum?: (albumId: number, seed?: AlbumDetailSeed) => void;
  onOpenLocalArtist?: (artistId: number, seed?: ArtistDetailSeed) => void;
  onOpenCatalogArtist?: (provider: string, id: string, seed?: ArtistDetailSeed) => void;
  onOpenPicker: (job: DownloadJob) => void;
  onOpenCert: (cert: MobileCertPayload) => void;
  onRegisterHeaderAction?: (action: MobileHeaderActionConfig | null) => void;
}) {
  const qc = useQueryClient();
  const pcStatus = useConnectionStore((s) => s.pcStatus);
  const isOnline = pcStatus === 'online' && mode !== 'offline';
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const { current: effectiveTrack, playing: isPlayerPlaying } = useEffectivePlayback({
    tickProgress: false,
  });
  const currentTrackUrl = effectiveTrack?.srcUrl ?? null;
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const enqueueMut = useEnqueueDownloads();
  const enqueueOffline = useOfflineQueueStore((s) => s.enqueueOffline);
  const { data: jobs = [] } = useLiveDownloadJobs();

  const [coverLightboxOpen, setCoverLightboxOpen] = useState(false);
  const [mergeSheetOpen, setMergeSheetOpen] = useState(false);
  const [linkedSheetOpen, setLinkedSheetOpen] = useState(false);
  const [fixMatchOpen, setFixMatchOpen] = useState(false);
  const [auditingTrackId, setAuditingTrackId] = useState<number | null>(null);
  const [fallbackCatalog, setFallbackCatalog] = useState<{ provider: string; id: string } | null>(null);
  useEffect(() => {
    setFallbackCatalog(null);
  }, [localAlbumId, catalogProvider, catalogId]);
  const [menuTarget, setMenuTarget] = useState<{
    title: string;
    subtitle?: string;
    coverUrl?: string | null;
    actions: MobileActionSheetItem[];
  } | null>(null);

  const localQuery = useQuery({
    queryKey: ['library', 'album', localAlbumId],
    queryFn: () => api.getAlbumDetail(localAlbumId!),
    enabled: !!localAlbumId && isOnline,
    staleTime: 2 * 60 * 1000,
    retry: 1,
  });

  const { data: allLocalAlbums = [] } = useQuery({
    queryKey: ['library', 'albums', 'recent'],
    queryFn: () => api.getAlbums({ sort: 'recent' }),
    enabled: !!localAlbumId && isOnline,
  });

  const editionSiblings = useMemo(
    () => (localAlbumId ? findEditionSiblings(allLocalAlbums, localAlbumId) : null),
    [allLocalAlbums, localAlbumId],
  );

  const resolvedProvider =
    mode === 'catalog' || mode === 'offline'
      ? catalogProvider
      : (fallbackCatalog?.provider ?? localQuery.data?.album.catalog_provider ?? undefined);
  const resolvedId =
    mode === 'catalog' || mode === 'offline'
      ? catalogId
      : (fallbackCatalog?.id ?? localQuery.data?.album.catalog_id ?? undefined);

  const matchCatalogMut = useMutation({
    mutationFn: async () => {
      const qTitle = (localQuery.data?.album.title ?? '').trim();
      const qArtist = (localQuery.data?.album.artist_name ?? '').trim();
      if (!qTitle) return null;
      const primary = await api.searchCatalog(`${qArtist} ${qTitle}`.trim());
      let candidates = primary.albums ?? [];
      if (candidates.length === 0 && qArtist) {
        const secondary = await api.searchCatalog(qTitle);
        candidates = secondary.albums ?? [];
      }
      if (candidates.length === 0) return null;
      const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const nTitle = norm(qTitle);
      const nArtist = norm(qArtist);
      const best =
        candidates.find((c) => norm(c.title) === nTitle && (!nArtist || norm(c.artist_name) === nArtist)) ??
        candidates.find((c) => norm(c.title).includes(nTitle) || nTitle.includes(norm(c.title))) ??
        candidates[0]!;
      return { provider: best.provider, id: best.id };
    },
    onSuccess: (hit) => {
      if (hit) {
        setFallbackCatalog(hit);
      } else {
        pushToast({
          title: 'No catalog match found',
          subtitle: 'Could not find this release in catalog',
          tone: 'default',
        });
      }
    },
    onError: (err) => {
      pushToast({
        title: 'Catalog lookup failed',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const isOfflineAlbum = mode === 'offline' || pcStatus === 'offline';
  const catalogQuery = useQuery({
    queryKey: isOfflineAlbum
      ? [
          'catalog',
          'album',
          'offline',
          resolvedProvider?.trim().toLowerCase(),
          resolvedId?.trim().toLowerCase(),
          localAlbumId ?? null,
        ]
      : [
          'catalog',
          'album',
          resolvedProvider?.trim().toLowerCase(),
          resolvedId?.trim().toLowerCase(),
          localAlbumId ?? null,
        ],
    queryFn: () =>
      isOfflineAlbum
        ? getPublicAlbumOffline(resolvedProvider!, resolvedId!)
        : api.getCatalogAlbum(resolvedProvider!, resolvedId!, localAlbumId),
    enabled: Boolean(resolvedProvider && resolvedId && (isOnline || isOfflineAlbum)),
    staleTime: 30 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
    retry: 1,
  });

  const fixCoverMut = useMutation({
    mutationFn: () => api.fixAlbumCover(effectiveLocalId!),
    onSuccess: () => {
      if (effectiveLocalId != null) {
        bumpAlbumCoverVersion(effectiveLocalId);
      }
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      pushToast({ title: 'Updated cover art', subtitle: title, tone: 'success' });
    },
    onError: (err) => {
      pushToast({
        title: 'Cover fetch failed',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const trashAndRepickMut = useMutation({
    mutationFn: (jobId: string) => api.trashAndRepickJob(jobId),
    onSuccess: (job) => {
      qc.invalidateQueries({ queryKey: ['downloads'] });
      onOpenPicker(job);
    },
    onError: (err) => {
      pushToast({
        title: 'Trash & Repick failed',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const catAlbum = catalogQuery.data?.album;
  const effectiveLocalId = localAlbumId ?? catAlbum?.local_album_id ?? null;

  const pairsQuery = useQuery({
    queryKey: ['library', 'album-pairs', effectiveLocalId],
    queryFn: () => api.getAlbumPairs(effectiveLocalId!),
    enabled: Boolean(effectiveLocalId && isOnline),
    staleTime: 2 * 60 * 1000,
    retry: 1,
  });

  const addPairMut = useMutation({
    mutationFn: (pairedId: number) => api.addAlbumPair(effectiveLocalId!, pairedId),
    onSuccess: () => {
      setMergeSheetOpen(false);
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      pushToast({ title: 'Editions merged', subtitle: 'Shared track ownership updated' });
    },
    onError: (err) => {
      pushToast({
        title: 'Merge failed',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const removePairMut = useMutation({
    mutationFn: (otherId: number) => api.removeAlbumPair(effectiveLocalId!, otherId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      pushToast({ title: 'Edition unmerged', subtitle: 'Track ownership updated' });
    },
    onError: (err) => {
      pushToast({
        title: 'Unmerge failed',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const pairs = pairsQuery.data?.pairs ?? [];
  const pairCandidates = pairsQuery.data?.candidates ?? [];
  const catTracks = catalogQuery.data?.tracks ?? [];
  const localTracks = localQuery.data?.tracks ?? [];
  const localById = useMemo(() => {
    const map = new Map<number, LocalTrack>();
    for (const tr of localTracks) map.set(tr.id, tr);
    return map;
  }, [localTracks]);

  const missingTracks = catTracks.filter((t) => !t.local_track_id);
  const title = catAlbum?.title ?? localQuery.data?.album.title ?? seed?.title ?? 'Album';
  const artistName =
    catAlbum?.artist_name ?? localQuery.data?.album.artist_name ?? seed?.artistName ?? '';
  const releaseType = formatReleaseType(
    catAlbum?.release_type ?? localQuery.data?.album.release_type ?? seed?.releaseType,
  );
  const releaseYear =
    catAlbum?.release_date?.slice(0, 4) ??
    (localQuery.data?.album.release_year ? String(localQuery.data.album.release_year) : null) ??
    seed?.year ??
    null;
  const localArtistId = localQuery.data?.album.artist_id ?? null;
  const localFolderPath = localQuery.data?.album.folder_path ?? null;

  const coverVersion = useCoverVersion(effectiveLocalId);
  void coverVersion;
  const localArtUrl = effectiveLocalId ? albumArtworkUrl(effectiveLocalId) : null;
  const catalogCoverUrl =
    catAlbum?.cover_url ?? localQuery.data?.album.cover_url ?? seed?.coverUrl ?? null;
  const coverPrimary = effectiveLocalId ? localArtUrl : catalogCoverUrl;
  const coverFallback = effectiveLocalId ? catalogCoverUrl : null;
  const coverSrc = coverPrimary ?? coverFallback;
  const ambientRgb = useAmbientArtworkColor(coverSrc);
  const albumDetailSettled = !localQuery.isLoading && !catalogQuery.isLoading;
  const albumLiveCover = useLiveMedia({
    kind: 'album',
    localAlbumId: effectiveLocalId,
    artist: artistName || null,
    album: title && title !== 'Album' ? title : null,
    enabled: Boolean(isOnline && albumDetailSettled && artistName && title && title !== 'Album'),
  });
  const [liveCoverFailed, setLiveCoverFailed] = useState(false);
  useEffect(() => {
    setLiveCoverFailed(false);
  }, [albumLiveCover.url]);
  const handleLiveCoverFallback = useCallback(() => setLiveCoverFailed(true), []);
  const showLiveAlbumCover = Boolean(albumLiveCover.active && albumLiveCover.url && !liveCoverFailed);

  useEffect(() => {
    const setSeed = useUiPrefsStore.getState().setDynamicColorSeed;
    const hex = rgbTripletToHex(ambientRgb);
    if (hex) setSeed(hex, 'view');
    return () => {
      useUiPrefsStore.getState().setDynamicColorSeed(null, 'view');
    };
  }, [ambientRgb]);

  const totalCount =
    (catAlbum?.track_count ??
      (catTracks.length > 0 ? catTracks.length : localTracks.length)) ||
    (seed?.trackCount ?? 0);
  const totalDurationMs = useMemo(() => {
    const srcList = catTracks.length > 0 ? catTracks : localTracks;
    return srcList.reduce((acc, t) => acc + (t.duration_ms ?? 0), 0);
  }, [catTracks, localTracks]);
  const totalDurationLabel = fmtTotalDuration(totalDurationMs);

  const playableQueue = useMemo<PlayerTrack[]>(() => {
    const albumMeta = {
      localAlbumId: effectiveLocalId,
      catalogProvider: resolvedProvider ?? null,
      catalogId: resolvedId ?? null,
      localArtistId,
      catalogArtistProvider: catAlbum?.provider ?? null,
      catalogArtistId: catAlbum?.artist_id ?? null,
    };
    if (catTracks.length > 0) {
      return catTracks
        .filter((t) => isOnline || Boolean(t.preview_url))
        .map((t) => ({
          title: t.title,
          artist: t.artist_name || artistName,
          album: title,
          coverUrl: coverSrc,
          srcUrl:
            t.local_track_id && isOnline
              ? (mediaUrl(`/api/v1/stream/local/${t.local_track_id}`) ?? '')
              : (t.preview_url?.trim() || `preview://${t.provider}/${t.id}`),
          isPreview: !(t.local_track_id && isOnline),
          localTrackId: t.local_track_id ?? null,
          catalogTrackId: t.id,
          ...albumMeta,
        }));
    }
    if (!isOnline) return [];
    return localTracks.map((t) => ({
      title: t.title,
      artist: t.artist_name || artistName,
      album: title,
      coverUrl: coverSrc,
      srcUrl: mediaUrl(`/api/v1/stream/local/${t.id}`) ?? '',
      localTrackId: t.id,
      ...albumMeta,
    }));
  }, [
    catTracks,
    localTracks,
    isOnline,
    artistName,
    title,
    coverSrc,
    effectiveLocalId,
    resolvedProvider,
    resolvedId,
    localArtistId,
    catAlbum?.provider,
    catAlbum?.artist_id,
  ]);

  const hasLocalPlayable = playableQueue.some((t) => !t.isPreview);

  const inspectTrackCertificate = useCallback(
    async (opts: {
      localTrackId: number;
      trackTitle: string;
      trackArtist: string;
      existingAuditJson?: string | null;
    }) => {
      if (opts.existingAuditJson) {
        try {
          const parsed = JSON.parse(opts.existingAuditJson) as ForensicsReport;
          onOpenCert({
            title: opts.trackTitle,
            artist: opts.trackArtist,
            album: title,
            report: parsed,
          });
          return;
        } catch {
          // fall through to live audit
        }
      }
      if (auditingTrackId !== null) return;
      setAuditingTrackId(opts.localTrackId);
      try {
        const res = await api.auditLocalTrack(opts.localTrackId);
        onOpenCert({
          title: opts.trackTitle,
          artist: opts.trackArtist,
          album: title,
          report: res.report,
        });
      } catch (err) {
        pushToast({
          title: 'Mastering audit failed',
          subtitle: (err as Error).message || 'Could not inspect audio file',
          tone: 'error',
        });
      } finally {
        setAuditingTrackId(null);
      }
    },
    [auditingTrackId, onOpenCert, pushToast, title],
  );

  const handleGrabMissing = useCallback(async () => {
    const targets = missingTracks.length ? missingTracks : catTracks;
    if (!targets.length) return;
    const inputs = targets.map((t) => ({
      target_artist: t.artist_name || artistName,
      target_album: title,
      target_track: t.title,
      target_track_number: t.track_number,
      target_disc_number: t.disc_number,
      target_duration_ms: t.duration_ms,
      target_isrc: t.isrc,
      catalog_album_id: catAlbum?.id,
      catalog_track_id: t.id,
      cover_url: catAlbum?.cover_url,
    }));
    if (!isOnline) {
      hapticMedium();
      const added = await enqueueOffline(inputs);
      pushToast({
        title: `Queued ${added} track${added === 1 ? '' : 's'} offline`,
        subtitle: title,
      });
      return;
    }
    hapticMedium();
    enqueueMut.mutate({
      items: inputs,
      toastTitle: `Grabbing ${inputs.length} missing tracks`,
      toastSubtitle: title,
    });
  }, [missingTracks, catTracks, artistName, title, catAlbum, isOnline, enqueueOffline, pushToast, enqueueMut]);

  const handlePlayAlbum = useCallback(() => {
    if (playableQueue.length === 0) return;
    playTrack(playableQueue[0]!, playableQueue);
  }, [playableQueue, playTrack]);

  const openAlbumOverflow = useCallback(() => {
    const actions: MobileActionSheetItem[] = [];
    if (playableQueue.length > 0) {
      actions.push({
        label: hasLocalPlayable ? 'Play Album' : 'Preview Album',
        icon: 'play_arrow',
        onSelect: handlePlayAlbum,
      });
    }
    if (missingTracks.length > 0 || (!isOnline && catTracks.length > 0)) {
      actions.push({
        label: isOnline
          ? `Grab Missing (${missingTracks.length})`
          : `Queue Album Offline (${catTracks.length})`,
        icon: isOnline ? 'download' : 'cloud_off',
        onSelect: () => void handleGrabMissing(),
      });
    }
    if (coverSrc) {
      actions.push({
        label: 'View Cover Full Size',
        icon: 'zoom_in',
        onSelect: () => setCoverLightboxOpen(true),
      });
    }
    if (effectiveLocalId && isOnline) {
      if (pairCandidates.length > 0) {
        actions.push({
          label: 'Merge with another edition',
          icon: 'link',
          onSelect: () => setMergeSheetOpen(true),
        });
      }
      actions.push({
        label: 'Fix Cover Art',
        icon: 'image',
        onSelect: () => fixCoverMut.mutate(),
      });
    }
    if (isOnline && artistName && title && title !== 'Album') {
      actions.push({
        label: 'Fix Match / Apple Music Link',
        icon: 'link',
        onSelect: () => setFixMatchOpen(true),
      });
    }
    actions.push({
      label: 'Copy Album Title',
      icon: 'content_copy',
      onSelect: () =>
        void copyTextWithToast(artistName ? `${artistName} — ${title}` : title, 'Copied album title'),
    });
    if (localFolderPath) {
      actions.push({
        label: 'Copy Folder Path',
        icon: 'folder_copy',
        onSelect: () => void copyTextWithToast(localFolderPath, 'Copied folder path'),
      });
    }
    setMenuTarget({
      title,
      subtitle: artistName || releaseType,
      coverUrl: coverSrc,
      actions,
    });
  }, [
    playableQueue.length,
    hasLocalPlayable,
    handlePlayAlbum,
    missingTracks.length,
    isOnline,
    catTracks.length,
    handleGrabMissing,
    coverSrc,
    effectiveLocalId,
    pairCandidates.length,
    fixCoverMut,
    artistName,
    title,
    localFolderPath,
    releaseType,
  ]);

  // Register SINGLE top app bar overflow ⋮ button via stable ref (zero effect loops, zero duplicate ⋮ buttons)
  const albumOverflowRef = useRef(openAlbumOverflow);
  albumOverflowRef.current = openAlbumOverflow;
  useEffect(() => {
    if (!onRegisterHeaderAction) return;
    onRegisterHeaderAction({
      label: `More options for ${title}`,
      onPress: () => albumOverflowRef.current(),
    });
    return () => onRegisterHeaderAction(null);
  }, [onRegisterHeaderAction, title]);

  const canOpenArtist = Boolean(
    (localArtistId && onOpenLocalArtist) ||
      (catAlbum?.provider && catAlbum?.artist_id && onOpenCatalogArtist),
  );
  const handleArtistClick = () => {
    if (localArtistId && onOpenLocalArtist) {
      onOpenLocalArtist(localArtistId, { name: artistName });
    } else if (catAlbum?.provider && catAlbum?.artist_id && onOpenCatalogArtist) {
      onOpenCatalogArtist(catAlbum.provider, catAlbum.artist_id, { name: artistName });
    }
  };

  const metaParts: string[] = [];
  if (releaseYear) metaParts.push(releaseYear);
  if (releaseType && releaseType.toLowerCase() !== 'release') metaParts.push(releaseType);
  if (totalCount > 0) metaParts.push(`${totalCount} ${totalCount === 1 ? 'track' : 'tracks'}`);
  if (totalDurationLabel) metaParts.push(totalDurationLabel);

  const showPrimaryPlay =
    hasLocalPlayable || (playableQueue.length > 0 && missingTracks.length === 0);
  const isInitialLoading =
    localTracks.length === 0 &&
    catTracks.length === 0 &&
    (localQuery.isLoading || catalogQuery.isLoading);

  const openTrackMenu = (opts: {
    trackTitle: string;
    trackArtist: string;
    trackNumber?: number | null;
    discNumber?: number | null;
    durationMs?: number | null;
    isrc?: string | null;
    catalogTrackId?: string | null;
    localTrackId?: number | null;
    localQualityTier?: string | null;
    localCodec?: string | null;
    existingAuditJson?: string | null;
    canPlay: boolean;
    isPreview: boolean;
    onPlay: () => void;
    job?: DownloadJob;
  }) => {
    const actions: MobileActionSheetItem[] = [];
    const isLossy =
      opts.localQualityTier === 'lossy_upgradeable' || opts.localCodec?.toLowerCase() === 'mp3';
    const isSuspect = opts.localQualityTier === 'suspect';

    if (opts.canPlay) {
      actions.push({
        label: opts.isPreview ? 'Play 30s Preview' : 'Play',
        icon: 'play_arrow',
        onSelect: opts.onPlay,
      });
    }

    if (isOnline) {
      if (opts.job) {
        actions.push({
          label: 'Pick Source',
          icon: 'tune',
          onSelect: () => onOpenPicker(opts.job!),
        });
      } else {
        actions.push({
          label: 'Pick Source',
          icon: 'tune',
          onSelect: () => {
            enqueueMut.mutate({
              items: [
                {
                  target_artist: opts.trackArtist,
                  target_album: title,
                  target_track: opts.trackTitle,
                  target_track_number: opts.trackNumber ?? null,
                  target_disc_number: opts.discNumber ?? null,
                  target_duration_ms: opts.durationMs ?? null,
                  target_isrc: opts.isrc ?? null,
                  catalog_album_id: catAlbum?.id ?? null,
                  catalog_track_id: opts.catalogTrackId ?? null,
                  cover_url: catAlbum?.cover_url ?? coverSrc ?? null,
                  replace_local_track_id: opts.localTrackId ?? null,
                  require_selection: true,
                },
              ],
              openPickerIfManual: true,
            });
          },
        });
      }
    }

    if (opts.localTrackId && isOnline) {
      actions.push({
        label: 'Mastering Certificate',
        icon: 'graphic_eq',
        onSelect: () =>
          void inspectTrackCertificate({
            localTrackId: opts.localTrackId!,
            trackTitle: opts.trackTitle,
            trackArtist: opts.trackArtist,
            existingAuditJson: opts.existingAuditJson,
          }),
      });

      if (isLossy || isSuspect || !opts.job) {
        actions.push({
          label: isLossy ? 'Upgrade to Lossless' : 'Upgrade',
          icon: 'upgrade',
          onSelect: () => {
            hapticMedium();
            enqueueMut.mutate({
              items: [
                {
                  target_artist: opts.trackArtist,
                  target_album: title,
                  target_track: opts.trackTitle,
                  target_track_number: opts.trackNumber ?? null,
                  target_disc_number: opts.discNumber ?? null,
                  target_duration_ms: opts.durationMs ?? null,
                  target_isrc: opts.isrc ?? null,
                  catalog_album_id: catAlbum?.id ?? null,
                  catalog_track_id: opts.catalogTrackId ?? null,
                  cover_url: catAlbum?.cover_url ?? coverSrc ?? null,
                  replace_local_track_id: opts.localTrackId!,
                },
              ],
              toastTitle: `Upgrading ${opts.trackTitle}`,
              toastSubtitle: title,
            });
          },
        });
      }
    } else if (!opts.localTrackId) {
      actions.push({
        label: isOnline ? 'Grab Track' : 'Queue Offline',
        icon: isOnline ? 'download' : 'cloud_off',
        onSelect: async () => {
          const item = {
            target_artist: opts.trackArtist,
            target_album: title,
            target_track: opts.trackTitle,
            target_track_number: opts.trackNumber ?? null,
            target_disc_number: opts.discNumber ?? null,
            target_duration_ms: opts.durationMs ?? null,
            target_isrc: opts.isrc ?? null,
            catalog_album_id: catAlbum?.id ?? null,
            catalog_track_id: opts.catalogTrackId ?? null,
            cover_url: catAlbum?.cover_url ?? coverSrc ?? null,
          };
          if (!isOnline) {
            hapticMedium();
            await enqueueOffline([item]);
            pushToast({ title: `Queued offline: ${opts.trackTitle}`, subtitle: opts.trackArtist });
          } else {
            hapticMedium();
            enqueueMut.mutate({ items: [item] });
          }
        },
      });
    }

    actions.push({
      label: 'Copy Track Title',
      icon: 'content_copy',
      onSelect: () =>
        void copyTextWithToast(`${opts.trackArtist} — ${opts.trackTitle}`, 'Copied track'),
    });

    if (isOnline && (opts.job || opts.localTrackId)) {
      actions.push({
        label: 'Trash & Repick',
        icon: 'delete_sweep',
        destructive: true,
        onSelect: () => {
          if (opts.job) {
            trashAndRepickMut.mutate(opts.job.id);
          } else if (opts.localTrackId) {
            enqueueMut.mutate({
              items: [
                {
                  target_artist: opts.trackArtist,
                  target_album: title,
                  target_track: opts.trackTitle,
                  target_track_number: opts.trackNumber ?? null,
                  target_disc_number: opts.discNumber ?? null,
                  target_duration_ms: opts.durationMs ?? null,
                  target_isrc: opts.isrc ?? null,
                  catalog_album_id: catAlbum?.id ?? null,
                  catalog_track_id: opts.catalogTrackId ?? null,
                  cover_url: catAlbum?.cover_url ?? coverSrc ?? null,
                  replace_local_track_id: opts.localTrackId,
                  require_selection: true,
                },
              ],
              openPickerIfManual: true,
              toastTitle: `Repicking ${opts.trackTitle}`,
              toastSubtitle: 'Choose a fresh lossless source',
            });
          }
        },
      });
    }

    setMenuTarget({
      title: opts.trackTitle,
      subtitle: `${opts.trackArtist} · ${title}`,
      coverUrl: coverSrc,
      actions,
    });
  };

  const hasGrabAction = missingTracks.length > 0 || (!isOnline && catTracks.length > 0);
  const hasPlayAction = playableQueue.length > 0;
  const dualHeroActions = hasGrabAction && hasPlayAction;

  return (
    <div className="space-y-2">
      {/* Container-Free P1A Album Hero flowing seamlessly behind the transparent top bar */}
      <section
        style={{
          paddingTop: 'calc(var(--p1a-safe-top, env(safe-area-inset-top, 0px)) + var(--p1a-topbar-h, 56px) + 8px)',
          backgroundImage: ambientRgb
            ? `radial-gradient(ellipse 115% 100% at 50% 0%, rgba(${ambientRgb}, 0.34), transparent 76%)`
            : `radial-gradient(ellipse 115% 100% at 50% 0%, var(--pd-accent-soft), transparent 76%)`,
        }}
        className="-mx-4 px-4 pb-2"
      >
        <div className="flex items-start gap-4">
          <button
            type="button"
            disabled={!coverSrc}
            onClick={() => coverSrc && setCoverLightboxOpen(true)}
            aria-label={`View full size cover for ${title}`}
            style={{
              borderRadius: 'var(--r-md)',
              boxShadow: '0 10px 28px rgba(0, 0, 0, 0.34)',
            }}
            className="h-28 w-28 shrink-0 cursor-zoom-in overflow-hidden bg-[var(--pd-surface-2)] disabled:cursor-default"
          >
            <LiveMediaSurface
              url={albumLiveCover.url}
              mediaKind={albumLiveCover.mediaKind}
              active={showLiveAlbumCover}
              poster={coverSrc}
              alt={title}
              onFallback={handleLiveCoverFallback}
              className="h-full w-full"
              mediaClassName="pd-live-video h-full w-full object-cover"
              fallback={
                <CoverImage
                  src={coverPrimary}
                  fallbackSrc={coverFallback}
                  alt={title}
                  radius="md"
                  loading="eager"
                  className="h-full w-full object-cover"
                />
              }
            />
          </button>

          <div className="min-w-0 flex-1 pt-0.5">
            <div className="flex items-start gap-1">
              <MarqueeText
                as="h1"
                className="pd-display-md selectable min-w-0 flex-1 text-[var(--pd-ink-1)]"
              >
                {title}
              </MarqueeText>
              {effectiveLocalId && isOnline && pairs.length > 0 && (
                <button
                  type="button"
                  onClick={() => setLinkedSheetOpen(true)}
                  aria-label={`Linked editions (${pairs.length})`}
                  className="pd-press -mr-2 -mt-1.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full"
                >
                  <span
                    style={{
                      borderRadius: 'var(--r-pill)',
                      backgroundColor: 'var(--pd-accent-soft)',
                      color: 'var(--pd-accent)',
                    }}
                    className="inline-flex h-7 w-7 items-center justify-center"
                  >
                    <Icon name="link" size={16} />
                  </span>
                </button>
              )}
            </div>
            <button
              type="button"
              disabled={!canOpenArtist}
              onClick={handleArtistClick}
              className={`pd-body-sm -my-2 inline-flex min-h-[44px] max-w-full items-center text-left font-medium ${
                canOpenArtist
                  ? 'cursor-pointer text-[var(--pd-ink-1)] hover:underline'
                  : 'text-[var(--pd-ink-2)]'
              }`}
            >
              <MarqueeText as="span" className="max-w-full">
                {artistName}
              </MarqueeText>
            </button>
            <p className="pd-caption pd-tabular mt-1 text-[var(--pd-ink-2)]">
              {metaParts.join(' · ')}
            </p>
            {effectiveLocalId && missingTracks.length > 0 && isOnline && (
              <p className="pd-micro pd-tabular mt-1 text-[var(--pd-accent)]">
                {missingTracks.length} {missingTracks.length === 1 ? 'track' : 'tracks'} missing
              </p>
            )}
          </div>
        </div>

        {/* Compact single-row 44px Hero Actions sitting snugly beneath cover */}
        {(hasPlayAction || hasGrabAction) && (
          <div className="mt-2.5 flex items-center gap-2">
            {showPrimaryPlay && hasPlayAction && (
              <Button
                variant="primary"
                size={dualHeroActions ? 'md' : 'lg'}
                icon="play_arrow"
                iconFilled
                onClick={handlePlayAlbum}
                style={
                  dualHeroActions
                    ? { height: 'var(--pd-h-lg)', paddingLeft: '16px', paddingRight: '16px', gap: '6px' }
                    : undefined
                }
                className={dualHeroActions ? 'shrink-0' : 'flex-1'}
              >
                {hasLocalPlayable ? 'Play' : 'Preview'}
              </Button>
            )}

            {hasGrabAction && (
              <Button
                variant={showPrimaryPlay ? 'secondary' : 'primary'}
                size={dualHeroActions ? 'md' : 'lg'}
                icon={isOnline ? 'download' : 'cloud_off'}
                onClick={() => void handleGrabMissing()}
                style={
                  dualHeroActions
                    ? { height: 'var(--pd-h-lg)', paddingLeft: '14px', paddingRight: '14px', gap: '6px' }
                    : undefined
                }
                className="min-w-0 flex-1"
              >
                {isOnline
                  ? `Grab Missing (${missingTracks.length})`
                  : `Queue Offline (${catTracks.length})`}
              </Button>
            )}

            {!showPrimaryPlay && hasPlayAction && (
              <Button
                variant="secondary"
                size="md"
                icon="play_arrow"
                iconFilled
                onClick={handlePlayAlbum}
                style={{
                  height: 'var(--pd-h-lg)',
                  paddingLeft: '14px',
                  paddingRight: '14px',
                  gap: '6px',
                  borderRadius: 'var(--r-pill)',
                }}
                className="shrink-0"
              >
                Preview
              </Button>
            )}
          </div>
        )}
      </section>

      {/* Only show skeletons when NEITHER local nor catalog tracks are loaded (prevents loading jump) */}
      {isInitialLoading ? (
        <div className="divide-y divide-[var(--pd-hairline)]">
          {Array.from({ length: 7 }).map((_, i) => (
            <div key={i} className="flex min-h-[54px] items-center gap-3 py-2.5">
              <Skeleton className="h-4 w-5 shrink-0" radius="sm" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-2/3" radius="sm" />
                <Skeleton className="h-2.5 w-1/3" radius="sm" />
              </div>
            </div>
          ))}
        </div>
      ) : catTracks.length === 0 &&
        localTracks.length === 0 &&
        (localQuery.isError || catalogQuery.isError) ? (
        <EmptyState
          icon="cloud_off"
          title="Could not load album"
          description={
            ((localQuery.error ?? catalogQuery.error) as Error | null)?.message ||
            'Check your connection and try again.'
          }
          action={
            <Button
              variant="secondary"
              size="lg"
              icon="refresh"
              onClick={() => {
                if (localAlbumId && isOnline) void localQuery.refetch();
                if (resolvedProvider && resolvedId) void catalogQuery.refetch();
              }}
            >
              Retry
            </Button>
          }
        />
      ) : (
        <section className="space-y-3">
          {editionSiblings && onOpenLocalAlbum && (
            <div
              className="flex flex-wrap items-center gap-2"
              data-testid="mobile-album-edition-switcher"
            >
              {editionSiblings.editions.map((ed) => {
                const active = ed.id === localAlbumId;
                const label = editionSiblings.editionLabels[ed.id] ?? 'Standard';
                return (
                  <button
                    key={ed.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      if (active) return;
                      onOpenLocalAlbum(ed.id, {
                        title: ed.title,
                        artistName: ed.artist_name,
                        coverUrl:
                          mediaUrl(`/api/v1/artwork/album/${ed.id}?size=320`) ?? ed.cover_url,
                        year: ed.release_year ? String(ed.release_year) : null,
                        releaseType: ed.release_type,
                        trackCount: ed.expected_tracks ?? ed.effective_owned_tracks,
                      });
                    }}
                    style={{
                      borderRadius: 'var(--r-pill)',
                      backgroundColor: active ? 'var(--pd-accent-soft)' : 'var(--pd-surface-1)',
                      border: active
                        ? '1px solid color-mix(in srgb, var(--pd-accent) 45%, transparent)'
                        : '1px solid var(--pd-hairline)',
                      color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                    }}
                    className="pd-press pd-body-sm pd-tabular inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 whitespace-nowrap px-3.5 font-medium transition-colors"
                  >
                    <Icon name="layers" size={16} filled={active} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          )}
          {catTracks.length === 0 &&
            !catalogQuery.isLoading &&
            isOnline &&
            ((localQuery.data?.album.expected_tracks ?? 0) > localTracks.length ||
              (Boolean(resolvedProvider && resolvedId) && catalogQuery.isError)) && (
              <Card radius="xl" padding="md" surface="surface-1" className="space-y-3">
                <div className="flex items-start gap-2.5">
                  <Icon
                    name={catalogQuery.isError ? 'cloud_off' : 'manage_search'}
                    size={20}
                    style={{ color: 'var(--pd-warn)' }}
                    className="mt-0.5 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                      {catalogQuery.isError
                        ? 'Catalog tracklist could not be loaded'
                        : `Showing ${localTracks.length} of ${localQuery.data?.album.expected_tracks} expected tracks`}
                    </p>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      {catalogQuery.isError
                        ? ((catalogQuery.error as Error | null)?.message ?? 'Tap Retry to load missing tracks.')
                        : 'Match against the catalog to see and grab missing tracks.'}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {Boolean(resolvedProvider && resolvedId) && catalogQuery.isError && (
                    <Button
                      size="lg"
                      variant="secondary"
                      icon="refresh"
                      loading={catalogQuery.isFetching}
                      onClick={() => void catalogQuery.refetch()}
                    >
                      Retry
                    </Button>
                  )}
                  <Button
                    size="lg"
                    variant="secondary"
                    icon="manage_search"
                    loading={matchCatalogMut.isPending}
                    onClick={() => matchCatalogMut.mutate()}
                  >
                    Match Catalog
                  </Button>
                </div>
              </Card>
            )}
          {catTracks.length > 0 ? (
            <div className="flex flex-col">
              {catTracks.map((t, idx) => {
                const trackArtist = t.artist_name || artistName;
                const matchedLocal = t.local_track_id ? localById.get(t.local_track_id) : undefined;
                const job = isOnline
                  ? findJobForTrack(jobs, {
                      catalogTrackId: t.id,
                      artist: trackArtist,
                      track: t.title,
                    })
                  : undefined;
                const activeJob =
                  job &&
                  [
                    'queued',
                    'awaiting_selection',
                    'searching',
                    'downloading',
                    'verifying',
                    'importing',
                  ].includes(job.status);

                const trackSrcUrl =
                  t.local_track_id && isOnline
                    ? (mediaUrl(`/api/v1/stream/local/${t.local_track_id}`) ?? '')
                    : isOnline
                      ? (t.preview_url?.trim() || `preview://${t.provider}/${t.id}`)
                      : (t.preview_url ?? '');
                const canPlay = Boolean(trackSrcUrl);
                const isPlayingRow = Boolean(trackSrcUrl && currentTrackUrl === trackSrcUrl);
                const prevTrack = idx > 0 ? catTracks[idx - 1] : null;
                const prevSrcUrl = prevTrack
                  ? prevTrack.local_track_id && isOnline
                    ? (mediaUrl(`/api/v1/stream/local/${prevTrack.local_track_id}`) ?? '')
                    : isOnline
                      ? (prevTrack.preview_url?.trim() || `preview://${prevTrack.provider}/${prevTrack.id}`)
                      : (prevTrack.preview_url ?? '')
                  : '';
                const isPrevPlayingRow = Boolean(prevSrcUrl && currentTrackUrl === prevSrcUrl);
                const hideTopSeparator = isPlayingRow || isPrevPlayingRow;

                const isLossy =
                  t.local_quality_tier === 'lossy_upgradeable' ||
                  t.local_codec?.toLowerCase() === 'mp3';
                const isSuspect = t.local_quality_tier === 'suspect';
                const isAuditing = Boolean(t.local_track_id && auditingTrackId === t.local_track_id);

                const handlePlay = () => {
                  if (!canPlay) return;
                  playTrack(
                    {
                      title: t.title,
                      artist: trackArtist,
                      album: title,
                      coverUrl: coverSrc,
                      srcUrl: trackSrcUrl,
                      isPreview: !(t.local_track_id && isOnline),
                      localTrackId: t.local_track_id ?? null,
                      localAlbumId: effectiveLocalId,
                      catalogProvider: resolvedProvider ?? t.provider ?? null,
                      catalogId: resolvedId ?? null,
                      catalogTrackId: t.id,
                      localArtistId,
                      catalogArtistProvider: catAlbum?.provider ?? null,
                      catalogArtistId: catAlbum?.artist_id ?? null,
                    },
                    playableQueue,
                  );
                };

                const subtitleParts = [fmtMs(t.duration_ms)];
                if (trackArtist) subtitleParts.push(trackArtist);
                if (t.shared_from_album_title) subtitleParts.push('Shared');

                let trailing: ReactNode = null;
                if (t.local_track_id && isOnline) {
                  if (isAuditing) {
                    trailing = (
                      <Icon
                        name="progress_activity"
                        size={18}
                        className="animate-spin text-[var(--pd-accent)]"
                      />
                    );
                  } else if (isSuspect || isLossy || studioTelemetry) {
                    const specLabel = formatAudioSpec(
                      matchedLocal?.codec ?? t.local_codec,
                      matchedLocal?.bit_depth,
                      matchedLocal?.sample_rate,
                      matchedLocal?.bitrate_kbps,
                    );
                    trailing = (
                      <button
                        type="button"
                        onClick={() =>
                          void inspectTrackCertificate({
                            localTrackId: t.local_track_id!,
                            trackTitle: t.title,
                            trackArtist,
                            existingAuditJson: matchedLocal?.audit_json,
                          })
                        }
                        className="pd-press inline-flex min-h-[44px] items-center"
                        aria-label={`Inspect mastering details for ${t.title}`}
                      >
                        {isSuspect ? (
                          <Badge tone="warn" icon="warning">
                            Suspect
                          </Badge>
                        ) : isLossy ? (
                          <Badge tone="warn" icon="upgrade">
                            Upgrade
                          </Badge>
                        ) : (
                          <Badge
                            tone={t.local_quality_tier === 'hires_verified' ? 'hires' : 'ok'}
                            icon="graphic_eq"
                          >
                            {specLabel}
                          </Badge>
                        )}
                      </button>
                    );
                  }
                } else if (activeJob && job) {
                  trailing = (
                    <Button
                      variant="secondary"
                      size="sm"
                      style={{ minHeight: '44px' }}
                      onClick={() => onOpenPicker(job)}
                    >
                      {job.status === 'downloading'
                        ? `${Math.max(0, Math.min(100, Math.round(job.progress || 0)))}%`
                        : job.status === 'awaiting_selection'
                          ? 'Pick'
                          : 'Active'}
                    </Button>
                  );
                } else if (!t.local_track_id) {
                  trailing = (
                    <IconButton
                      icon={isOnline ? 'download' : 'cloud_off'}
                      size="lg"
                      variant="secondary"
                      pill
                      label={isOnline ? `Grab ${t.title}` : `Queue ${t.title}`}
                      onClick={async () => {
                        const item = {
                          target_artist: trackArtist,
                          target_album: title,
                          target_track: t.title,
                          target_track_number: t.track_number,
                          target_disc_number: t.disc_number,
                          target_duration_ms: t.duration_ms,
                          target_isrc: t.isrc,
                          catalog_album_id: catAlbum?.id,
                          catalog_track_id: t.id,
                          cover_url: catAlbum?.cover_url,
                        };
                        if (!isOnline) {
                          hapticMedium();
                          await enqueueOffline([item]);
                          pushToast({ title: `Queued offline: ${t.title}`, subtitle: trackArtist });
                        } else {
                          hapticMedium();
                          enqueueMut.mutate({ items: [item] });
                        }
                      }}
                    />
                  );
                }

                return (
                  <div key={t.id}>
                    {idx > 0 && (
                      <div
                        aria-hidden="true"
                        style={{
                          backgroundColor: 'var(--pd-hairline)',
                          opacity: hideTopSeparator ? 0 : 1,
                        }}
                        className="h-px transition-opacity"
                      />
                    )}
                    <MobileLongPressTrackRow
                      trackNumber={t.track_number}
                      title={t.title}
                      subtitle={subtitleParts.join(' · ')}
                      active={isPlayingRow}
                      playing={isPlayingRow && isPlayerPlaying}
                      muted={!t.local_track_id && !activeJob}
                      canPlay={canPlay}
                      onTap={handlePlay}
                      onLongPress={() =>
                        openTrackMenu({
                          trackTitle: t.title,
                          trackArtist,
                          trackNumber: t.track_number,
                          discNumber: t.disc_number,
                          durationMs: t.duration_ms,
                          isrc: t.isrc,
                          catalogTrackId: t.id,
                          localTrackId: t.local_track_id,
                          localQualityTier: t.local_quality_tier,
                          localCodec: t.local_codec,
                          existingAuditJson: matchedLocal?.audit_json,
                          canPlay,
                          isPreview: !(t.local_track_id && isOnline),
                          onPlay: handlePlay,
                          job,
                        })
                      }
                      trailing={trailing}
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col">
              {localTracks.map((t, idx) => {
                const trackArtist = t.artist_name || artistName;
                const trackSrcUrl = isOnline ? (mediaUrl(`/api/v1/stream/local/${t.id}`) ?? '') : '';
                const canPlay = Boolean(trackSrcUrl);
                const isPlayingRow = Boolean(trackSrcUrl && currentTrackUrl === trackSrcUrl);
                const prevTrack = idx > 0 ? localTracks[idx - 1] : null;
                const prevSrcUrl =
                  prevTrack && isOnline
                    ? (mediaUrl(`/api/v1/stream/local/${prevTrack.id}`) ?? '')
                    : '';
                const isPrevPlayingRow = Boolean(prevSrcUrl && currentTrackUrl === prevSrcUrl);
                const hideTopSeparator = isPlayingRow || isPrevPlayingRow;
                const isLossy =
                  t.quality_tier === 'lossy_upgradeable' || t.codec?.toLowerCase() === 'mp3';
                const isSuspect = t.quality_tier === 'suspect';
                const isAuditing = auditingTrackId === t.id;

                const handlePlay = () => {
                  if (!canPlay) return;
                  playTrack(
                    {
                      title: t.title,
                      artist: trackArtist,
                      album: title,
                      coverUrl: coverSrc,
                      srcUrl: trackSrcUrl,
                      localTrackId: t.id,
                      localAlbumId: effectiveLocalId,
                      catalogProvider: resolvedProvider ?? null,
                      catalogId: resolvedId ?? null,
                      localArtistId,
                    },
                    playableQueue,
                  );
                };

                const subtitleParts = [fmtMs(t.duration_ms)];
                if (trackArtist) subtitleParts.push(trackArtist);

                const specLabel = formatAudioSpec(
                  t.codec,
                  t.bit_depth,
                  t.sample_rate,
                  t.bitrate_kbps,
                );

                let trailing: ReactNode = null;
                if (isAuditing) {
                  trailing = (
                    <Icon
                      name="progress_activity"
                      size={18}
                      className="animate-spin text-[var(--pd-accent)]"
                    />
                  );
                } else if (isSuspect || isLossy || studioTelemetry) {
                  trailing = (
                    <button
                      type="button"
                      onClick={() =>
                        void inspectTrackCertificate({
                          localTrackId: t.id,
                          trackTitle: t.title,
                          trackArtist,
                          existingAuditJson: t.audit_json,
                        })
                      }
                      className="pd-press inline-flex min-h-[44px] items-center"
                      aria-label={`Inspect mastering details for ${t.title}`}
                    >
                      {isSuspect ? (
                        <Badge tone="warn" icon="warning">
                          Suspect
                        </Badge>
                      ) : isLossy ? (
                        <Badge tone="warn" icon="upgrade">
                          Upgrade
                        </Badge>
                      ) : (
                        <Badge
                          tone={t.quality_tier === 'hires_verified' ? 'hires' : 'ok'}
                          icon="graphic_eq"
                        >
                          {specLabel}
                        </Badge>
                      )}
                    </button>
                  );
                }

                return (
                  <div key={t.id}>
                    {idx > 0 && (
                      <div
                        aria-hidden="true"
                        style={{
                          backgroundColor: 'var(--pd-hairline)',
                          opacity: hideTopSeparator ? 0 : 1,
                        }}
                        className="h-px transition-opacity"
                      />
                    )}
                    <MobileLongPressTrackRow
                      trackNumber={t.track_number ?? '—'}
                      title={t.title}
                      subtitle={subtitleParts.join(' · ')}
                      active={isPlayingRow}
                      playing={isPlayingRow && isPlayerPlaying}
                      canPlay={canPlay}
                      onTap={handlePlay}
                      onLongPress={() =>
                        openTrackMenu({
                          trackTitle: t.title,
                          trackArtist,
                          trackNumber: t.track_number,
                          discNumber: t.disc_number,
                          durationMs: t.duration_ms,
                          isrc: t.isrc,
                          localTrackId: t.id,
                          localQualityTier: t.quality_tier,
                          localCodec: t.codec,
                          existingAuditJson: t.audit_json,
                          canPlay,
                          isPreview: false,
                          onPlay: handlePlay,
                        })
                      }
                      trailing={trailing}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      <MobileActionSheet
        open={Boolean(menuTarget)}
        onClose={() => setMenuTarget(null)}
        title={menuTarget?.title ?? ''}
        subtitle={menuTarget?.subtitle}
        coverUrl={menuTarget?.coverUrl}
        actions={menuTarget?.actions ?? []}
      />

      <MobileSheet
        open={linkedSheetOpen}
        onClose={() => setLinkedSheetOpen(false)}
        title="Linked Editions"
        subtitle={`Shared track ownership with "${title}"`}
      >
        <div className="space-y-4">
          <p className="pd-body-sm text-[var(--pd-ink-2)]">
            Owned tracks from linked editions count toward this release so you never re-download
            duplicates across standard and deluxe versions.
          </p>
          <div className="divide-y divide-[var(--pd-hairline)]">
            {pairs.map((p) => (
              <div
                key={p.album_id}
                className="flex min-h-[56px] items-center justify-between gap-2 py-2"
              >
                <button
                  type="button"
                  disabled={!onOpenLocalAlbum}
                  onClick={() => {
                    setLinkedSheetOpen(false);
                    onOpenLocalAlbum?.(p.album_id, {
                      title: p.title,
                      artistName,
                      coverUrl: mediaUrl(`/api/v1/artwork/album/${p.album_id}?size=320`),
                    });
                  }}
                  className="pd-press flex min-h-[48px] min-w-0 flex-1 items-center gap-3 text-left disabled:cursor-default"
                >
                  <div className="h-11 w-11 shrink-0 overflow-hidden rounded-[8px] bg-[var(--pd-surface-3)]">
                    <CoverImage
                      src={mediaUrl(`/api/v1/artwork/album/${p.album_id}?size=320`)}
                      alt={p.title}
                      radius="sm"
                      className="h-full w-full object-cover"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                      {p.title}
                    </p>
                    <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                      {p.is_auto ? 'Auto-linked edition' : 'Manually linked edition'}
                    </p>
                  </div>
                  {onOpenLocalAlbum && (
                    <Icon name="chevron_right" size={18} className="shrink-0 text-[var(--pd-ink-3)]" />
                  )}
                </button>
                {!p.is_auto && (
                  <IconButton
                    size="lg"
                    variant="ghost"
                    pill
                    icon="link_off"
                    label={`Unmerge ${p.title}`}
                    disabled={removePairMut.isPending}
                    onClick={() => {
                      hapticMedium();
                      removePairMut.mutate(p.album_id);
                    }}
                  />
                )}
              </div>
            ))}
          </div>
          {pairCandidates.length > 0 && (
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              icon="link"
              onClick={() => {
                setLinkedSheetOpen(false);
                setMergeSheetOpen(true);
              }}
            >
              Merge another edition
            </Button>
          )}
        </div>
      </MobileSheet>

      <MobileSheet
        open={mergeSheetOpen}
        onClose={() => setMergeSheetOpen(false)}
        title="Merge with another edition"
        subtitle={`Share owned tracks with "${title}"`}
      >
        {pairCandidates.length === 0 ? (
          <p className="pd-body-sm text-[var(--pd-ink-2)]">
            No other local editions by {artistName || 'this artist'} were found.
          </p>
        ) : (
          <div className="divide-y divide-[var(--pd-hairline)]">
            {pairCandidates.map((cand) => (
              <button
                key={cand.id}
                type="button"
                disabled={addPairMut.isPending}
                onClick={() => {
                  hapticMedium();
                  addPairMut.mutate(cand.id);
                }}
                className="pd-press flex min-h-[52px] w-full items-center justify-between gap-3 py-2.5 text-left disabled:opacity-50"
              >
                <span className="pd-body-md min-w-0 flex-1 truncate font-medium text-[var(--pd-ink-1)]">
                  {cand.title}
                </span>
                <span className="pd-caption pd-tabular shrink-0 text-[var(--pd-ink-3)]">
                  {cand.owned_tracks} {cand.owned_tracks === 1 ? 'track' : 'tracks'}
                </span>
              </button>
            ))}
          </div>
        )}
      </MobileSheet>

      <MobileFixMatchSheet
        open={fixMatchOpen}
        onClose={() => setFixMatchOpen(false)}
        kind="album"
        artist={artistName}
        album={title}
        initialUrl={catAlbum?.apple_music_url ?? null}
      />

      <ArtworkLightbox
        open={coverLightboxOpen}
        onClose={() => setCoverLightboxOpen(false)}
        src={coverPrimary}
        previewSrc={coverPrimary}
        fallbackSrc={coverFallback}
        alt={title}
        title={title}
        subtitle={artistName || undefined}
        shape="square"
        liveMediaUrl={albumLiveCover.url}
        liveMediaKind={albumLiveCover.mediaKind}
        liveMediaActive={showLiveAlbumCover}
      />
    </div>
  );
}

type MobileArtistTab = 'overview' | 'albums' | 'singles_eps' | 'songs' | 'not_in_library';

function MobilePopularTrackRow({
  rank,
  coverUrl,
  title,
  subtitle,
  active,
  playing,
  canPlay,
  onTap,
  onLongPress,
  trailing,
}: {
  rank: number;
  coverUrl: string | null;
  title: string;
  subtitle: string;
  active?: boolean;
  playing?: boolean;
  canPlay?: boolean;
  onTap?: () => void;
  onLongPress: () => void;
  trailing?: ReactNode;
}) {
  const { pressing, handlers, consumeLongPress } = useLongPress({
    delayMs: 450,
    onLongPress,
  });

  return (
    <div
      {...handlers}
      style={{
        backgroundColor: pressing
          ? 'var(--pd-surface-2)'
          : active
            ? 'color-mix(in srgb, var(--pd-accent-soft) 45%, transparent)'
            : 'transparent',
        transition: 'background-color 120ms var(--pd-ease-decel)',
        WebkitTouchCallout: 'none',
      }}
      className="-mx-2 flex min-h-[58px] select-none items-center gap-2 rounded-[12px] px-2"
    >
      <button
        type="button"
        disabled={!canPlay}
        onClick={() => {
          if (consumeLongPress()) return;
          if (canPlay && onTap) onTap();
        }}
        className={`flex min-h-[58px] min-w-0 flex-1 items-center gap-2.5 rounded-[12px] py-2 text-left focus:outline-none ${
          canPlay ? 'cursor-pointer' : 'cursor-default'
        }`}
      >
        <div className="pd-caption pd-tabular flex w-6 shrink-0 items-center justify-center text-[var(--pd-ink-3)]">
          {active ? (
            <span
              className="pd-eq-bars"
              data-playing={playing ? 'true' : 'false'}
              aria-label={playing ? 'Playing' : 'Paused'}
            >
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
            </span>
          ) : (
            <span>{rank}</span>
          )}
        </div>

        <div
          style={{ borderRadius: 'var(--r-sm)' }}
          className="h-10 w-10 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
        >
          <CoverImage
            src={coverUrl}
            alt={title}
            radius="sm"
            className="h-10 w-10 object-cover"
          />
        </div>

        <div className="min-w-0 flex-1">
          <MarqueeText
            as="p"
            className={`pd-body-md font-medium ${
              active ? 'text-[var(--pd-accent)]' : 'text-[var(--pd-ink-1)]'
            }`}
          >
            {title}
          </MarqueeText>
          <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">{subtitle}</p>
        </div>
      </button>

      {trailing && (
        <div
          data-longpress-ignore="true"
          className="flex shrink-0 items-center justify-end"
        >
          {trailing}
        </div>
      )}
    </div>
  );
}

interface UnifiedArtistRelease {
  key: string;
  title: string;
  artistName: string;
  bucket: 'album' | 'single_ep';
  releaseTypeLabel: string;
  year: string | null;
  releaseDate: string | null;
  coverPrimary: string | null;
  coverFallback: string | null;
  localAlbum: LocalAlbum | null;
  catalogAlbum: CatalogAlbumResult | null;
  inLibrary: boolean;
  ownedTracks: number;
  totalTracks: number;
  missingCount: number;
  isComplete: boolean;
}

export function MobileArtistView({
  mode,
  localArtistId,
  catalogProvider,
  catalogId,
  seed,
  onOpenLocalAlbum,
  onOpenCatalogAlbum,
  onOpenLocalArtist,
  onOpenCatalogArtist,
  onOpenCert,
  onRegisterHeaderAction,
}: {
  mode: 'local' | 'catalog';
  localArtistId?: number;
  catalogProvider?: string;
  catalogId?: string;
  seed?: ArtistDetailSeed;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenLocalArtist?: (id: number, seed?: ArtistDetailSeed) => void;
  onOpenCatalogArtist?: (provider: string, id: string, seed?: ArtistDetailSeed) => void;
  onOpenCert?: (cert: MobileCertPayload) => void;
  onRegisterHeaderAction?: (action: MobileHeaderActionConfig | null) => void;
}) {
  const qc = useQueryClient();
  const { getHoverHandlers, getAlbumPrefetchHandlers } = useArtistPrefetch();
  const enqueueMut = useEnqueueDownloads();
  const { data: jobs = [] } = useLiveDownloadJobs();
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const [auditingSongId, setAuditingSongId] = useState<number | null>(null);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const artistLayout = useUiPrefsStore((s) => s.artistLayout);
  const setArtistLayout = useUiPrefsStore((s) => s.setArtistLayout);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const { current: effectiveTrack, playing: isPlayerPlaying } = useEffectivePlayback({
    tickProgress: false,
  });
  const currentTrackUrl = effectiveTrack?.srcUrl ?? null;
  const [tab, setTab] = useState<MobileArtistTab>('overview');
  const [popularExpanded, setPopularExpanded] = useState(false);
  const [avatarLightboxOpen, setAvatarLightboxOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [fixMatchOpen, setFixMatchOpen] = useState(false);
  const [songMenuTarget, setSongMenuTarget] = useState<{
    title: string;
    subtitle?: string;
    coverUrl?: string | null;
    actions: MobileActionSheetItem[];
  } | null>(null);
  const filterPillsRail = useElasticRail({ fadePx: 18 });
  const relatedRail = useElasticRail({ fadePx: 18 });

  useEffect(() => {
    setPopularExpanded(false);
    setTab('overview');
  }, [localArtistId, catalogProvider, catalogId]);

  const pcOnline = useConnectionStore((s) => s.pcStatus === 'online');

  const localDirectQuery = useQuery({
    queryKey: ['library', 'artist', localArtistId],
    queryFn: () => api.getArtistDetail(localArtistId!),
    enabled: Boolean(localArtistId && pcOnline),
    staleTime: 2 * 60 * 1000,
    retry: 1,
  });

  const directProvider =
    mode === 'catalog'
      ? catalogProvider
      : localDirectQuery.data?.artist.deezer_id
        ? 'deezer'
        : localDirectQuery.data?.artist.itunes_id
          ? 'itunes'
          : undefined;
  const directCatalogId =
    mode === 'catalog'
      ? catalogId
      : (localDirectQuery.data?.artist.deezer_id ??
        localDirectQuery.data?.artist.itunes_id ??
        undefined);

  const localArtistDisplayName = localDirectQuery.data?.artist.display_name?.trim() ?? '';
  const needsCatalogResolve = Boolean(
    localArtistId && !directCatalogId && localArtistDisplayName,
  );

  const resolvedCatalogMatchQuery = useQuery({
    queryKey: ['catalog', 'resolve-artist', localArtistId, localArtistDisplayName.toLowerCase()],
    queryFn: () => api.resolveCatalogArtistByName(localArtistDisplayName, localArtistId),
    enabled: needsCatalogResolve,
    staleTime: 10 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
    retry: false,
  });

  const resolvedProvider = directProvider ?? resolvedCatalogMatchQuery.data?.provider;
  const resolvedCatalogId = directCatalogId ?? resolvedCatalogMatchQuery.data?.id;

  const artistQueryKey = [
    'catalog',
    'artist',
    resolvedProvider?.trim().toLowerCase(),
    resolvedCatalogId?.trim().toLowerCase(),
  ] as const;

  const catalogQuery = useQuery({
    queryKey: artistQueryKey,
    queryFn: ({ signal }) =>
      api.streamCatalogArtist(
        resolvedProvider!,
        resolvedCatalogId!,
        (chunk) => {
          if (chunk.detail && !signal?.aborted) {
            qc.setQueryData(artistQueryKey, chunk.detail);
          }
        },
        { signal },
      ),
    enabled: !!resolvedProvider && !!resolvedCatalogId,
    staleTime: 30 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
    retry: 1,
  });

  const isResolvingCatalog =
    (needsCatalogResolve && resolvedCatalogMatchQuery.isLoading) ||
    (Boolean(resolvedProvider && resolvedCatalogId) && catalogQuery.isLoading);

  const effectiveLocalId = localArtistId ?? catalogQuery.data?.artist.local_artist_id ?? undefined;

  const localFromCatalogQuery = useQuery({
    queryKey: ['library', 'artist', effectiveLocalId],
    queryFn: () => api.getArtistDetail(effectiveLocalId!),
    enabled: !localArtistId && Boolean(effectiveLocalId && pcOnline),
    staleTime: 2 * 60 * 1000,
    retry: 1,
  });

  const localData = localDirectQuery.data ?? localFromCatalogQuery.data;

  const { cachedArtist, cachedAlbums } = useCachedLocalArtistData(
    effectiveLocalId,
    localData?.artist.display_name ?? catalogQuery.data?.artist.name ?? seed?.name ?? null,
  );
  const effectiveLocalArtist = localData?.artist ?? cachedArtist;
  const effectiveLocalAlbums = localData?.albums ?? cachedAlbums;
  const hasInstantLocalData = Boolean(effectiveLocalArtist || effectiveLocalAlbums.length > 0);

  const artistName =
    effectiveLocalArtist?.display_name ?? catalogQuery.data?.artist.name ?? seed?.name ?? 'Artist';

  const songsQuery = useQuery({
    queryKey: ['library', 'artist-tracks', effectiveLocalId, artistName],
    queryFn: async () => {
      const tracks = await api.searchLocalTracks(artistName);
      const norm = artistName.trim().toLowerCase();
      return tracks
        .filter((t) =>
          effectiveLocalId
            ? t.artist_id === effectiveLocalId
            : t.artist_name.trim().toLowerCase() === norm,
        )
        .sort((a, b) => {
          const albCmp = a.album_title.localeCompare(b.album_title, undefined, {
            sensitivity: 'base',
          });
          if (albCmp !== 0) return albCmp;
          return (a.track_number ?? 999) - (b.track_number ?? 999);
        });
    },
    enabled: Boolean(effectiveLocalId && pcOnline && artistName && artistName !== 'Artist'),
    staleTime: 2 * 60 * 1000,
    retry: 1,
  });

  const localSongs = songsQuery.data ?? [];
  const songsQueue = useMemo<PlayerTrack[]>(
    () =>
      localSongs.map((t) => ({
        title: t.title,
        artist: t.artist_name || artistName,
        album: t.album_title,
        coverUrl: mediaUrl(`/api/v1/artwork/album/${t.album_id}?size=320`),
        srcUrl: mediaUrl(`/api/v1/stream/local/${t.id}`) ?? '',
        localTrackId: t.id,
        localAlbumId: t.album_id,
        localArtistId: effectiveLocalId ?? null,
      })),
    [localSongs, artistName, effectiveLocalId],
  );

  const patchLocalMut = useMutation({
    mutationFn: (body: { track_discography?: boolean; is_local_only?: boolean }) =>
      api.patchArtist(effectiveLocalId!, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
    },
  });

  const followCatalogMut = useMutation({
    mutationFn: (nextFollow: boolean) =>
      api.followCatalogArtist({
        provider: resolvedProvider ?? 'deezer',
        catalog_id: resolvedCatalogId ?? '',
        name: artistName,
        image_url: catalogQuery.data?.artist.image_url ?? null,
        track_discography: nextFollow,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
    },
  });

  const isTracked =
    effectiveLocalArtist?.track_discography ??
    catalogQuery.data?.artist.track_discography ??
    false;
  const isLocalOnly = effectiveLocalArtist?.is_local_only ?? false;
  const canFollow = Boolean(effectiveLocalId || catalogQuery.data?.artist);
  const followPending = patchLocalMut.isPending || followCatalogMut.isPending;

  const handleToggleFollow = useCallback(() => {
    if (effectiveLocalId) {
      patchLocalMut.mutate({ track_discography: !isTracked });
    } else if (catalogQuery.data?.artist) {
      followCatalogMut.mutate(!isTracked);
    }
  }, [effectiveLocalId, patchLocalMut, isTracked, catalogQuery.data?.artist, followCatalogMut]);

  const { primary: headerArtPrimary, fallback: headerArtFallback } = resolveArtistPortrait({
    localArtistId: effectiveLocalId,
    bannerPath: effectiveLocalArtist?.banner_path,
    localImageUrl: effectiveLocalArtist?.image_url ?? seed?.imageUrl,
    remoteImageUrl: catalogQuery.data?.artist.image_url,
    allowLocalFallback: true,
  });
  const headerArt = headerArtPrimary ?? headerArtFallback;
  const ambientRgb = useAmbientArtworkColor(headerArt);
  const artistDetailSettled =
    !localDirectQuery.isLoading && !catalogQuery.isLoading && !localFromCatalogQuery.isLoading;
  const artistBanner = useLiveMedia({
    kind: 'artist',
    localArtistId: effectiveLocalId,
    artist: artistName,
    enabled: Boolean(pcOnline && artistDetailSettled && artistName && artistName !== 'Artist'),
  });
  const [bannerFailed, setBannerFailed] = useState(false);

  useEffect(() => {
    setBannerFailed(false);
  }, [artistBanner.url]);

  const showArtistBanner = Boolean(artistBanner.active && artistBanner.url && !bannerFailed);

  useEffect(() => {
    const setSeed = useUiPrefsStore.getState().setDynamicColorSeed;
    const hex = rgbTripletToHex(ambientRgb);
    if (hex) setSeed(hex, 'view');
    return () => {
      useUiPrefsStore.getState().setDynamicColorSeed(null, 'view');
    };
  }, [ambientRgb]);

  // Unified v2.4 deduplicated releases list (canonical matching & strict bucketing)
  const unifiedReleases = useMemo<UnifiedArtistRelease[]>(() => {
    const localAlbums = effectiveLocalAlbums;
    const localById = new Map<number, LocalAlbum>();
    const localByCatalogId = new Map<string, LocalAlbum>();
    const localByNormTitle = new Map<string, LocalAlbum>();
    const localByBaseTitle = new Map<string, LocalAlbum>();

    for (const loc of localAlbums) {
      localById.set(loc.id, loc);
      if (loc.catalog_id) localByCatalogId.set(loc.catalog_id, loc);
      const norm = normalizeReleaseTitle(loc.title);
      if (norm && !localByNormTitle.has(norm)) {
        localByNormTitle.set(norm, loc);
      }
      const base = stripEditionBaseTitle(loc.title);
      if (base && !localByBaseTitle.has(base)) {
        localByBaseTitle.set(base, loc);
      }
    }

    const matchedLocalIds = new Set<number>();
    const seenCatalogIds = new Set<string>();
    const seenCanonTitles = new Set<string>();
    const result: UnifiedArtistRelease[] = [];

    const catalogBuckets: Array<{ items: CatalogAlbumResult[]; defaultBucket: 'album' | 'single_ep' }> =
      catalogQuery.data
        ? [
            { items: catalogQuery.data.albums, defaultBucket: 'album' },
            { items: catalogQuery.data.eps, defaultBucket: 'single_ep' },
            { items: catalogQuery.data.singles, defaultBucket: 'single_ep' },
            { items: catalogQuery.data.extras, defaultBucket: 'album' },
          ]
        : [];

    for (const { items, defaultBucket } of catalogBuckets) {
      for (const cat of items) {
        if (seenCatalogIds.has(cat.id)) continue;
        const normTitle = normalizeReleaseTitle(cat.title);
        const baseTitle = stripEditionBaseTitle(cat.title);
        if (normTitle && seenCanonTitles.has(normTitle)) continue;

        seenCatalogIds.add(cat.id);
        if (normTitle) seenCanonTitles.add(normTitle);

        const matchedLocal =
          (cat.local_album_id ? localById.get(cat.local_album_id) : undefined) ??
          localByCatalogId.get(cat.id) ??
          (cat.itunes_collection_id ? localByCatalogId.get(cat.itunes_collection_id) : undefined) ??
          (cat.deezer_id ? localByCatalogId.get(cat.deezer_id) : undefined) ??
          (normTitle ? localByNormTitle.get(normTitle) : undefined) ??
          (baseTitle ? localByBaseTitle.get(baseTitle) : undefined) ??
          null;

        if (matchedLocal) {
          matchedLocalIds.add(matchedLocal.id);
          for (const pid of matchedLocal.paired_album_ids ?? []) {
            matchedLocalIds.add(pid);
          }
        }

        const localOwned = matchedLocal
          ? (matchedLocal.effective_owned_tracks ?? matchedLocal.owned_tracks)
          : 0;
        const ownedTracks = Math.max(cat.owned_tracks, localOwned);
        const totalTracks = cat.track_count ?? matchedLocal?.expected_tracks ?? ownedTracks;
        const missingCount = totalTracks > ownedTracks ? totalTracks - ownedTracks : 0;
        const inLibrary = Boolean(matchedLocal) || ownedTracks > 0;
        const isComplete =
          (totalTracks > 0 && ownedTracks >= totalTracks) ||
          (Boolean(matchedLocal) && missingCount === 0);

        const bucket =
          defaultBucket === 'single_ep'
            ? 'single_ep'
            : classifyReleaseBucket(cat.release_type, cat.title, cat.track_count ?? totalTracks);

        result.push({
          key: `cat:${cat.provider}:${cat.id}`,
          title: matchedLocal?.title ?? cat.title,
          artistName: cat.artist_name || artistName,
          bucket,
          releaseTypeLabel: formatReleaseType(
            cat.release_type ?? matchedLocal?.release_type,
            cat.title,
            cat.track_count ?? totalTracks,
          ),
          year:
            cat.release_date?.slice(0, 4) ??
            (matchedLocal?.release_year ? String(matchedLocal.release_year) : null),
          releaseDate:
            cat.release_date ??
            (matchedLocal?.release_year ? `${matchedLocal.release_year}-01-01` : null),
          coverPrimary: matchedLocal
            ? mediaUrl(`/api/v1/artwork/album/${matchedLocal.id}?size=320`)
            : mediaUrl(cat.cover_url),
          coverFallback: matchedLocal
            ? (mediaUrl(cat.cover_url) ?? mediaUrl(matchedLocal.cover_url) ?? null)
            : null,
          localAlbum: matchedLocal,
          catalogAlbum: cat,
          inLibrary,
          ownedTracks,
          totalTracks,
          missingCount,
          isComplete,
        });
      }
    }

    for (const loc of localAlbums) {
      if (matchedLocalIds.has(loc.id)) continue;
      const owned = loc.effective_owned_tracks ?? loc.owned_tracks;
      const total = loc.expected_tracks ?? owned;
      const missingCount = total > owned ? total - owned : 0;
      const bucket = classifyReleaseBucket(loc.release_type, loc.title, total);

      result.push({
        key: `local:${loc.id}`,
        title: loc.title,
        artistName: loc.artist_name || artistName,
        bucket,
        releaseTypeLabel: formatReleaseType(loc.release_type, loc.title, total),
        year: loc.release_year ? String(loc.release_year) : null,
        releaseDate: loc.release_year ? `${loc.release_year}-01-01` : null,
        coverPrimary: mediaUrl(`/api/v1/artwork/album/${loc.id}?size=320`),
        coverFallback: mediaUrl(loc.cover_url),
        localAlbum: loc,
        catalogAlbum: null,
        inLibrary: true,
        ownedTracks: owned,
        totalTracks: total,
        missingCount,
        isComplete: missingCount === 0,
      });
    }

    return result.sort((a, b) => {
      const da = a.releaseDate ?? (a.year ? `${a.year}-01-01` : '');
      const db = b.releaseDate ?? (b.year ? `${b.year}-01-01` : '');
      if (db !== da) return db.localeCompare(da);
      if (a.inLibrary !== b.inLibrary) return a.inLibrary ? -1 : 1;
      return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
    });
  }, [effectiveLocalAlbums, catalogQuery.data, artistName]);

  const albumReleases = useMemo(
    () => unifiedReleases.filter((r) => r.bucket === 'album'),
    [unifiedReleases],
  );
  const singleEpReleases = useMemo(
    () => unifiedReleases.filter((r) => r.bucket === 'single_ep'),
    [unifiedReleases],
  );
  const inLibraryReleases = useMemo(
    () => unifiedReleases.filter((r) => r.inLibrary),
    [unifiedReleases],
  );
  const notInLibraryReleases = useMemo(
    () => unifiedReleases.filter((r) => !r.inLibrary && Boolean(r.catalogAlbum)),
    [unifiedReleases],
  );

  const latestRelease = useMemo<UnifiedArtistRelease | null>(
    () => unifiedReleases[0] ?? null,
    [unifiedReleases],
  );

  const popularReleases = useMemo<UnifiedArtistRelease[]>(() => {
    const out: UnifiedArtistRelease[] = [];
    const seen = new Set<string>();
    for (const rel of albumReleases) {
      if (seen.has(rel.key)) continue;
      seen.add(rel.key);
      out.push(rel);
      if (out.length >= 6) return out;
    }
    for (const rel of singleEpReleases) {
      if (seen.has(rel.key)) continue;
      seen.add(rel.key);
      out.push(rel);
      if (out.length >= 6) return out;
    }
    return out;
  }, [albumReleases, singleEpReleases]);

  const topTracks = useMemo<CatalogTrackResult[]>(
    () => (catalogQuery.data?.top_tracks ?? []).slice(0, 15),
    [catalogQuery.data?.top_tracks],
  );
  const visibleTopTracks = useMemo(
    () => (popularExpanded ? topTracks.slice(0, 15) : topTracks.slice(0, 5)),
    [topTracks, popularExpanded],
  );
  const topTracksQueue = useMemo<PlayerTrack[]>(
    () =>
      topTracks.map((t) => ({
        title: t.title,
        artist: t.artist_name || artistName,
        album: t.album_title || artistName,
        coverUrl: mediaUrl(t.cover_url),
        srcUrl: t.local_track_id
          ? (mediaUrl(`/api/v1/stream/local/${t.local_track_id}`) ?? '')
          : (t.preview_url?.trim() || `preview://${t.provider}/${t.id}`),
        isPreview: !t.local_track_id,
        previewProvider: !t.local_track_id ? t.provider : null,
        previewTrackId: !t.local_track_id ? t.id : null,
        localTrackId: t.local_track_id ?? null,
        localArtistId: effectiveLocalId ?? null,
      })),
    [topTracks, artistName, effectiveLocalId],
  );

  const relatedArtists = useMemo<CatalogArtistResult[]>(
    () => (catalogQuery.data?.related_artists ?? []).slice(0, 12),
    [catalogQuery.data?.related_artists],
  );

  const grabTopTrack = (t: CatalogTrackResult) => {
    hapticMedium();
    enqueueMut.mutate({
      items: [
        {
          target_artist: t.artist_name || artistName,
          target_album: t.album_title || artistName,
          target_track: t.title,
          target_track_number: t.track_number,
          target_disc_number: t.disc_number,
          target_duration_ms: t.duration_ms,
          target_isrc: t.isrc,
          catalog_album_id: t.album_id || null,
          catalog_track_id: t.id,
          cover_url: t.cover_url,
        },
      ],
      toastTitle: `Grabbing ${t.title}`,
      toastSubtitle: `${t.artist_name || artistName}${t.album_title ? ` · ${t.album_title}` : ''}`,
    });
  };

  const openRelatedArtist = (rel: CatalogArtistResult) => {
    const nextSeed: ArtistDetailSeed = {
      name: rel.name,
      imageUrl: rel.image_url,
    };
    if (rel.local_artist_id && onOpenLocalArtist) {
      onOpenLocalArtist(rel.local_artist_id, nextSeed);
    } else if (onOpenCatalogArtist) {
      onOpenCatalogArtist(rel.provider, rel.id, nextSeed);
    }
  };

  // Register SINGLE top app bar overflow ⋮ button
  useEffect(() => {
    if (!onRegisterHeaderAction) return;
    onRegisterHeaderAction({
      label: `More options for ${artistName}`,
      onPress: () => setMenuOpen(true),
    });
    return () => onRegisterHeaderAction(null);
  }, [onRegisterHeaderAction, artistName]);

  const openRelease = (rel: UnifiedArtistRelease) => {
    const relSeed: AlbumDetailSeed = {
      title: rel.title,
      artistName: rel.artistName,
      coverUrl: rel.coverPrimary ?? rel.coverFallback,
      year: rel.year,
      releaseType: rel.releaseTypeLabel,
      trackCount: rel.totalTracks || null,
    };
    if (rel.catalogAlbum) {
      onOpenCatalogAlbum(
        rel.catalogAlbum.provider,
        rel.catalogAlbum.id,
        rel.localAlbum?.id ?? rel.catalogAlbum.local_album_id,
        relSeed,
      );
    } else if (rel.localAlbum) {
      onOpenLocalAlbum(rel.localAlbum.id, relSeed);
    }
  };

  const grabReleaseMissing = async (cat: CatalogAlbumResult) => {
    const detail = await api.getCatalogAlbum(cat.provider, cat.id, cat.local_album_id);
    const missing = detail.tracks.filter((t) => !t.local_track_id);
    if (!missing.length) return;
    hapticMedium();
    enqueueMut.mutate({
      items: missing.map((t) => ({
        target_artist: t.artist_name || artistName,
        target_album: detail.album.title,
        target_track: t.title,
        target_track_number: t.track_number,
        target_disc_number: t.disc_number,
        target_duration_ms: t.duration_ms,
        target_isrc: t.isrc,
        catalog_album_id: detail.album.id,
        catalog_track_id: t.id,
        cover_url: detail.album.cover_url,
      })),
      toastTitle: `Grabbing ${missing.length} missing tracks`,
      toastSubtitle: detail.album.title,
    });
  };

  const renderReleaseGrid = (items: UnifiedArtistRelease[]) => {
    if (artistLayout === 'list') {
      return (
        <div className="divide-y divide-[var(--pd-hairline)]">
          {items.map((rel) => (
            <div key={rel.key} className="flex min-h-[60px] items-center gap-3 py-2.5">
              <button
                type="button"
                onClick={() => openRelease(rel)}
                className="pd-press flex min-h-[48px] min-w-0 flex-1 items-center gap-3 text-left"
              >
                <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-[8px]">
                  <CoverImage
                    src={rel.coverPrimary}
                    fallbackSrc={rel.coverFallback}
                    alt={rel.title}
                    radius="sm"
                    className="h-full w-full"
                  />
                  {rel.inLibrary && rel.isComplete && <OwnedCoverBadge size="sm" />}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="pd-body-md min-w-0 truncate font-medium text-[var(--pd-ink-1)]">
                    {rel.title}
                  </p>
                  <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                    {[
                      rel.year,
                      rel.releaseTypeLabel,
                      rel.totalTracks > 0
                        ? rel.inLibrary && rel.missingCount > 0
                          ? `${rel.ownedTracks}/${rel.totalTracks}`
                          : `${rel.totalTracks} ${rel.totalTracks === 1 ? 'track' : 'tracks'}`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
              </button>
              <div className="flex shrink-0 items-center gap-1.5">
                {rel.inLibrary && rel.missingCount > 0 && (
                  <Badge tone="accent">{rel.missingCount} missing</Badge>
                )}
                {!rel.isComplete && rel.catalogAlbum ? (
                  <IconButton
                    icon="download"
                    size="lg"
                    variant="secondary"
                    pill
                    label={`Grab missing tracks for ${rel.title}`}
                    onClick={() => void grabReleaseMissing(rel.catalogAlbum!)}
                  />
                ) : (
                  <Icon name="chevron_right" size={18} className="shrink-0 text-[var(--pd-ink-3)]" />
                )}
              </div>
            </div>
          ))}
        </div>
      );
    }

    return (
      <div className="grid grid-cols-2 gap-x-3 gap-y-4">
        {items.map((rel) => (
          <div key={rel.key} className="min-w-0">
            <div className="relative aspect-square w-full overflow-hidden rounded-[12px] bg-[var(--pd-surface-2)]">
              <button
                type="button"
                {...getAlbumPrefetchHandlers({
                  provider: rel.catalogAlbum?.provider,
                  catalogId: rel.catalogAlbum?.id,
                  localAlbumId: rel.localAlbum?.id,
                })}
                onClick={() => openRelease(rel)}
                className="pd-press block h-full w-full text-left"
              >
                <CoverImage
                  src={rel.coverPrimary}
                  fallbackSrc={rel.coverFallback}
                  alt={rel.title}
                  radius="md"
                  className="h-full w-full object-cover"
                />
                {rel.inLibrary && rel.isComplete && <OwnedCoverBadge />}
                {rel.inLibrary && rel.missingCount > 0 && (
                  <MissingCoverBadge count={rel.missingCount} />
                )}
              </button>
              {!rel.isComplete && rel.catalogAlbum && (
                <button
                  type="button"
                  onClick={() => void grabReleaseMissing(rel.catalogAlbum!)}
                  aria-label={`Grab missing tracks for ${rel.title}`}
                  className="pd-press absolute bottom-1 right-1 z-10 flex h-11 w-11 items-end justify-end p-1"
                >
                  <span
                    style={{
                      borderRadius: 'var(--r-pill)',
                      backgroundColor: 'color-mix(in srgb, var(--pd-surface-1) 86%, transparent)',
                      border: '1px solid var(--pd-hairline-strong)',
                    }}
                    className="flex h-9 w-9 items-center justify-center text-[var(--pd-ink-1)] backdrop-blur-md"
                  >
                    <Icon name="download" size={18} />
                  </span>
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => openRelease(rel)}
              className="mt-2 block w-full min-w-0 text-left"
            >
              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                {rel.title}
              </p>
              <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                {[
                  rel.year,
                  rel.releaseTypeLabel,
                  rel.totalTracks > 0
                    ? rel.inLibrary && rel.missingCount > 0
                      ? `${rel.ownedTracks}/${rel.totalTracks}`
                      : `${rel.totalTracks} ${rel.totalTracks === 1 ? 'track' : 'tracks'}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </button>
          </div>
        ))}
      </div>
    );
  };

  const isInitialLoading =
    (localDirectQuery.isLoading || catalogQuery.isLoading) &&
    !localData &&
    !catalogQuery.data &&
    !hasInstantLocalData;

  const artistOverflowActions: MobileActionSheetItem[] = [
    ...(canFollow
      ? [
          {
            label: isTracked ? 'Unfollow Artist' : 'Follow Artist',
            icon: 'favorite',
            onSelect: handleToggleFollow,
          },
        ]
      : []),
    ...(effectiveLocalId
      ? [
          {
            label: isLocalOnly ? 'Show in Wanted' : 'Hide from Wanted',
            icon: 'visibility_off',
            onSelect: () => patchLocalMut.mutate({ is_local_only: !isLocalOnly }),
          },
        ]
      : []),
    ...(headerArt
      ? [
          {
            label: 'View Artist Photo',
            icon: 'zoom_in',
            onSelect: () => setAvatarLightboxOpen(true),
          },
        ]
      : []),
    ...(resolvedProvider && resolvedCatalogId
      ? [
          {
            label: 'Refresh Discography',
            icon: 'refresh',
            onSelect: () => {
              void catalogQuery.refetch();
            },
          },
        ]
      : []),
    ...(pcOnline && artistName && artistName !== 'Artist'
      ? [
          {
            label: 'Fix Match / Apple Music Link',
            icon: 'link',
            onSelect: () => setFixMatchOpen(true),
          },
        ]
      : []),
    {
      label: 'Copy Artist Name',
      icon: 'content_copy',
      onSelect: () => void copyTextWithToast(artistName, 'Copied artist name'),
    },
  ];

  return (
    <div className="space-y-4">
      {/* Container-Free P1A Artist Hero flowing seamlessly behind the transparent top bar */}
      {isInitialLoading ? (
        <div
          style={{
            paddingTop: 'calc(var(--p1a-safe-top, env(safe-area-inset-top, 0px)) + var(--p1a-topbar-h, 56px) + 8px)',
          }}
          className="flex items-center gap-4 pb-2"
        >
          <Skeleton className="aspect-square h-[88px] w-[88px] shrink-0 rounded-full" radius="pill" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-6 w-44" radius="sm" />
            <Skeleton className="h-3.5 w-32" radius="sm" />
          </div>
        </div>
      ) : (
        <section
          style={{
            paddingTop: 'calc(var(--p1a-safe-top, env(safe-area-inset-top, 0px)) + var(--p1a-topbar-h, 56px) + 8px)',
            backgroundImage: !showArtistBanner
              ? ambientRgb
                ? `radial-gradient(ellipse 115% 100% at 50% 0%, rgba(${ambientRgb}, 0.34), transparent 76%)`
                : `radial-gradient(ellipse 115% 100% at 50% 0%, var(--pd-accent-soft), transparent 76%)`
              : undefined,
          }}
          className="relative -mx-4 overflow-hidden px-4 pb-3"
        >
          {showArtistBanner && artistBanner.url && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
              <LiveMediaSurface
                url={artistBanner.url}
                mediaKind={artistBanner.mediaKind}
                active={showArtistBanner}
                onFallback={() => setBannerFailed(true)}
                className="h-full w-full"
                mediaClassName="pd-live-video h-full w-full object-cover opacity-55"
              />
              <div className="pd-artist-banner-scrim-mobile absolute inset-0" />
            </div>
          )}
          <div className="relative z-10 flex items-center gap-4">
            <button
              type="button"
              disabled={!headerArt}
              onClick={() => headerArt && setAvatarLightboxOpen(true)}
              aria-label={`View full size photo of ${artistName}`}
              style={{
                boxShadow: '0 10px 26px rgba(0, 0, 0, 0.3)',
              }}
              className="h-[88px] w-[88px] shrink-0 cursor-zoom-in overflow-hidden rounded-full bg-[var(--pd-surface-2)] disabled:cursor-default"
            >
              <CoverImage
                src={headerArtPrimary}
                fallbackSrc={headerArtFallback}
                alt={artistName}
                radius="pill"
                loading="eager"
                fallbackIconName="person"
                fallbackIconSize={34}
                className="aspect-square h-full w-full rounded-full overflow-hidden object-cover"
              />
            </button>

            <div className="min-w-0 flex-1">
              <MarqueeText as="h1" className="pd-display-md selectable text-[var(--pd-ink-1)]">
                {artistName}
              </MarqueeText>
              <p className="pd-caption pd-tabular mt-1 text-[var(--pd-ink-2)]">
                {[
                  effectiveLocalArtist
                    ? `${effectiveLocalArtist.album_count} in library · ${effectiveLocalArtist.track_count} ${effectiveLocalArtist.track_count === 1 ? 'track' : 'tracks'}`
                    : null,
                  unifiedReleases.length > 0
                    ? `${unifiedReleases.length} ${unifiedReleases.length === 1 ? 'release' : 'releases'}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
          </div>

          {canFollow && (
            <div className="relative z-10 mt-3.5 flex items-center gap-2">
              <Button
                variant={isTracked ? 'primary' : 'secondary'}
                size="lg"
                icon="favorite"
                iconFilled={isTracked}
                loading={followPending}
                style={{ borderRadius: 'var(--r-pill)' }}
                onClick={handleToggleFollow}
              >
                {isTracked ? 'Following' : 'Follow'}
              </Button>
            </div>
          )}
        </section>
      )}

      {/* Clean horizontally-scrollable sliding Segmented Pill Tabs + Grid/List layout toggle */}
      <div className="flex items-center gap-2">
        <div
          ref={filterPillsRail.railRef}
          {...filterPillsRail.railHandlers}
          style={filterPillsRail.railStyle}
          className="pd-scrollbar-none -ml-4 flex min-w-0 flex-1 scroll-pl-4 scroll-pr-2 items-center overflow-x-auto pl-4 pr-2"
        >
          <Segmented<MobileArtistTab>
            size="lg"
            value={tab}
            onChange={setTab}
            aria-label="Artist discography tabs"
            options={[
              { value: 'overview', label: 'Overview' },
              { value: 'albums', label: 'Albums', badge: albumReleases.length > 0 ? albumReleases.length : undefined },
              { value: 'singles_eps', label: 'Singles & EPs', badge: singleEpReleases.length > 0 ? singleEpReleases.length : undefined },
              ...(effectiveLocalId
                ? [{ value: 'songs' as const, label: 'Songs', badge: localSongs.length > 0 ? localSongs.length : undefined }]
                : []),
              { value: 'not_in_library', label: 'Not in Library', badge: notInLibraryReleases.length > 0 ? notInLibraryReleases.length : undefined },
            ]}
          />
        </div>
        {tab !== 'songs' && (
          <IconButton
            icon={artistLayout === 'grid' ? 'view_list' : 'grid_view'}
            size="lg"
            variant="secondary"
            pill
            label={artistLayout === 'grid' ? 'Switch to list view' : 'Switch to grid view'}
            onClick={() => setArtistLayout(artistLayout === 'grid' ? 'list' : 'grid')}
            className="shrink-0"
          />
        )}
      </div>

      {/* Inline error/retry state when artist data could not load */}
      {!isInitialLoading &&
        !localData &&
        !catalogQuery.data &&
        (localDirectQuery.isError || catalogQuery.isError) && (
          <EmptyState
            icon="cloud_off"
            title="Could not load artist"
            description={
              ((localDirectQuery.error ?? catalogQuery.error) as Error | null)?.message ||
              'Check your connection and try again.'
            }
            action={
              <Button
                variant="secondary"
                size="lg"
                icon="refresh"
                onClick={() => {
                  if (localArtistId) void localDirectQuery.refetch();
                  if (resolvedProvider && resolvedCatalogId) void catalogQuery.refetch();
                }}
              >
                Retry
              </Button>
            }
          />
        )}

      {/* Tab Content — strictly deduplicated unified releases */}
      <div key={tab} className="pd-view-enter">
        {tab === 'overview' && (
          <div className="space-y-6">
            {/* 1. Popular Tracks (Top 5 -> Expand to Top 15) */}
            {topTracks.length > 0 && (
              <section className="space-y-2">
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Popular</h2>
                <div className="flex flex-col">
                  {visibleTopTracks.map((t, idx) => {
                    const target = topTracksQueue[idx];
                    const isPlayingRow = Boolean(
                      target?.srcUrl && currentTrackUrl === target.srcUrl,
                    );
                    const prevTarget = idx > 0 ? topTracksQueue[idx - 1] : undefined;
                    const isPrevPlayingRow = Boolean(
                      prevTarget?.srcUrl && currentTrackUrl === prevTarget.srcUrl,
                    );
                    const hideTopSeparator = isPlayingRow || isPrevPlayingRow;
                    const isOwned = Boolean(t.local_track_id);
                    const tJob = !isOwned
                      ? findJobForTrack(jobs, {
                          catalogTrackId: t.id,
                          artist: t.artist_name || artistName,
                          track: t.title,
                        })
                      : undefined;
                    const tKey = trackOptimisticKey({
                      catalogTrackId: t.id,
                      artist: t.artist_name || artistName,
                      track: t.title,
                    });
                    const isQueued = Boolean(
                      optimisticKeys[tKey] ||
                        (tJob && tJob.status !== 'completed' && tJob.status !== 'failed'),
                    );

                    return (
                      <div key={`${t.provider}:${t.id}:${idx}`}>
                        {idx > 0 && (
                          <div
                            aria-hidden="true"
                            style={{
                              backgroundColor: 'var(--pd-hairline)',
                              opacity: hideTopSeparator ? 0 : 1,
                            }}
                            className="h-px transition-opacity"
                          />
                        )}
                        <MobilePopularTrackRow
                          rank={idx + 1}
                          coverUrl={mediaUrl(t.cover_url)}
                          title={t.title}
                          subtitle={[fmtMs(t.duration_ms), t.album_title || artistName]
                            .filter(Boolean)
                            .join(' · ')}
                          active={isPlayingRow}
                          playing={isPlayingRow && isPlayerPlaying}
                          canPlay={Boolean(target?.srcUrl)}
                          onTap={() => {
                            if (target) playTrack(target, topTracksQueue);
                          }}
                          onLongPress={() => {
                            setSongMenuTarget({
                              title: t.title,
                              subtitle: `${t.artist_name || artistName}${
                                t.album_title ? ` · ${t.album_title}` : ''
                              }`,
                              coverUrl: mediaUrl(t.cover_url),
                              actions: [
                                ...(target?.srcUrl
                                  ? [
                                      {
                                        label: isOwned ? 'Play' : 'Play 30s Preview',
                                        icon: 'play_arrow',
                                        onSelect: () => playTrack(target, topTracksQueue),
                                      },
                                    ]
                                  : []),
                                ...(!isOwned
                                  ? [
                                      {
                                        label: 'Grab Track',
                                        icon: 'download',
                                        onSelect: () => grabTopTrack(t),
                                      },
                                    ]
                                  : []),
                                ...(t.album_id
                                  ? [
                                      {
                                        label: 'Open Album',
                                        icon: 'album',
                                        onSelect: () =>
                                          onOpenCatalogAlbum(t.provider, t.album_id, null, {
                                            title: t.album_title,
                                            artistName: t.artist_name || artistName,
                                            coverUrl: t.cover_url,
                                          }),
                                      },
                                    ]
                                  : []),
                                {
                                  label: 'Copy Track Title',
                                  icon: 'content_copy',
                                  onSelect: () =>
                                    void copyTextWithToast(
                                      `${t.artist_name || artistName} — ${t.title}`,
                                      'Copied track',
                                    ),
                                },
                              ],
                            });
                          }}
                          trailing={
                            isOwned ? (
                              <span
                                aria-label="In your library"
                                className="inline-flex h-11 w-11 items-center justify-center"
                              >
                                <Icon
                                  name="check_circle"
                                  size={20}
                                  filled
                                  style={{ color: 'var(--pd-ok)' }}
                                />
                              </span>
                            ) : isQueued ? (
                              <span
                                aria-label="Queued for download"
                                className="inline-flex h-11 w-11 items-center justify-center text-[var(--pd-accent)]"
                              >
                                <Icon
                                  name="progress_activity"
                                  size={20}
                                  className="animate-spin"
                                />
                              </span>
                            ) : (
                              <IconButton
                                icon="download"
                                size="lg"
                                variant="secondary"
                                pill
                                label={`Grab ${t.title}`}
                                onClick={() => grabTopTrack(t)}
                              />
                            )
                          }
                        />
                      </div>
                    );
                  })}
                </div>

                {topTracks.length > 5 && (
                  <div className="pt-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="-ml-2 min-h-[44px]"
                      onClick={() => setPopularExpanded((prev) => !prev)}
                    >
                      {popularExpanded ? 'Show less' : 'Show more'}
                    </Button>
                  </div>
                )}
              </section>
            )}

            {/* 2. Latest Release */}
            {latestRelease && (
              <section className="space-y-3">
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Latest Release</h2>
                <Card radius="lg" padding="none" className="overflow-hidden">
                  <div className="flex items-center gap-3 p-2.5">
                    <button
                      type="button"
                      {...getAlbumPrefetchHandlers({
                        provider: latestRelease.catalogAlbum?.provider,
                        catalogId: latestRelease.catalogAlbum?.id,
                        localAlbumId: latestRelease.localAlbum?.id,
                      })}
                      onClick={() => openRelease(latestRelease)}
                      className="pd-press flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <div
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="relative h-[72px] w-[72px] shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
                      >
                        <CoverImage
                          src={latestRelease.coverPrimary}
                          fallbackSrc={latestRelease.coverFallback}
                          alt={latestRelease.title}
                          radius="sm"
                          className="h-full w-full object-cover"
                        />
                        {latestRelease.inLibrary && latestRelease.isComplete && (
                          <OwnedCoverBadge size="sm" />
                        )}
                        {latestRelease.inLibrary && latestRelease.missingCount > 0 && (
                          <MissingCoverBadge count={latestRelease.missingCount} />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="pd-body-md truncate font-semibold text-[var(--pd-ink-1)]">
                          {latestRelease.title}
                        </p>
                        <p className="pd-caption pd-tabular mt-1 truncate text-[var(--pd-ink-2)]">
                          {[
                            latestRelease.year,
                            latestRelease.releaseTypeLabel,
                            latestRelease.totalTracks > 0
                              ? `${latestRelease.totalTracks} ${
                                  latestRelease.totalTracks === 1 ? 'track' : 'tracks'
                                }`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </div>
                    </button>
                    {latestRelease.catalogAlbum && !latestRelease.isComplete && (
                      <IconButton
                        icon="download"
                        size="lg"
                        variant="secondary"
                        pill
                        label={`Grab ${latestRelease.title}`}
                        onClick={() => void grabReleaseMissing(latestRelease.catalogAlbum!)}
                        className="shrink-0"
                      />
                    )}
                  </div>
                </Card>
              </section>
            )}

            {/* 3. Popular Releases */}
            {popularReleases.length > 0 && (
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Popular Releases</h2>
                  {unifiedReleases.length > popularReleases.length && (
                    <Button
                      size="sm"
                      variant="ghost"
                      iconRight="arrow_forward"
                      className="-mr-2 min-h-[44px]"
                      onClick={() =>
                        setTab(albumReleases.length > 0 ? 'albums' : 'singles_eps')
                      }
                    >
                      See all
                    </Button>
                  )}
                </div>
                {renderReleaseGrid(popularReleases)}
              </section>
            )}

            {/* 4. In Your Library (omitted cleanly if 0 owned) */}
            {inLibraryReleases.length > 0 && (
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">In Your Library</h2>
                  {inLibraryReleases.length > 4 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      iconRight="arrow_forward"
                      className="-mr-2 min-h-[44px]"
                      onClick={() =>
                        setTab(
                          inLibraryReleases.some((r) => r.bucket === 'album')
                            ? 'albums'
                            : 'singles_eps',
                        )
                      }
                    >
                      See all
                    </Button>
                  )}
                </div>
                {renderReleaseGrid(inLibraryReleases.slice(0, 6))}
              </section>
            )}

            {/* 5. Fans Also Like (strictly circular avatars + touch/pointer prefetch) */}
            {relatedArtists.length > 0 && (
              <section className="space-y-3">
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Fans Also Like</h2>
                <div
                  ref={relatedRail.railRef}
                  {...relatedRail.railHandlers}
                  style={relatedRail.railStyle}
                  className="pd-scrollbar-none -mx-4 flex gap-3 overflow-x-auto px-4 pb-1"
                >
                  {relatedArtists.map((rel) => (
                    <button
                      key={`${rel.provider}:${rel.id}`}
                      type="button"
                      {...getHoverHandlers({
                        provider: rel.provider,
                        catalogId: rel.id,
                        localArtistId: rel.local_artist_id,
                        artistName: rel.name,
                      })}
                      onClick={() => openRelatedArtist(rel)}
                      className="pd-press flex w-[104px] shrink-0 flex-col items-center text-center"
                    >
                      <div className="relative aspect-square w-[104px] overflow-hidden rounded-full bg-[var(--pd-surface-2)]">
                        <CoverImage
                          src={mediaUrl(rel.image_url)}
                          alt={rel.name}
                          radius="pill"
                          fallbackIconName="person"
                          fallbackIconSize={30}
                          className="aspect-square h-full w-full rounded-full object-cover"
                        />
                      </div>
                      <p className="pd-body-sm mt-2 w-full truncate font-medium text-[var(--pd-ink-1)]">
                        {rel.name}
                      </p>
                      <p className="pd-caption mt-0.5 w-full truncate text-[var(--pd-ink-2)]">
                        {rel.in_library ? 'In library' : 'Artist'}
                      </p>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {isResolvingCatalog && !catalogQuery.data && (
              <div className="flex items-center gap-2 py-2 text-[var(--pd-ink-2)]">
                <Icon
                  name="progress_activity"
                  size={18}
                  className="animate-spin text-[var(--pd-accent)]"
                />
                <span className="pd-caption">Loading full catalog discography…</span>
              </div>
            )}

            {!isInitialLoading &&
              !isResolvingCatalog &&
              topTracks.length === 0 &&
              inLibraryReleases.length === 0 &&
              notInLibraryReleases.length === 0 && (
                <EmptyState
                  icon="album"
                  title="No releases found"
                  description="Nothing matched in your library or the online catalog yet."
                />
              )}
          </div>
        )}

        {tab === 'albums' &&
          (albumReleases.length > 0 ? (
            renderReleaseGrid(albumReleases)
          ) : (
            <EmptyState
              icon="album"
              title="No albums found"
              description={`No full-length albums were found for ${artistName}.`}
            />
          ))}

        {tab === 'singles_eps' &&
          (singleEpReleases.length > 0 ? (
            renderReleaseGrid(singleEpReleases)
          ) : (
            <EmptyState
              icon="album"
              title="No singles or EPs"
              description={`No singles or EPs were found for ${artistName}.`}
            />
          ))}

        {tab === 'songs' &&
          (songsQuery.isLoading ? (
            <div className="divide-y divide-[var(--pd-hairline)]">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="flex min-h-[54px] items-center gap-3 py-2.5">
                  <Skeleton className="h-4 w-5 shrink-0" radius="sm" />
                  <div className="flex-1 space-y-1.5">
                    <Skeleton className="h-3.5 w-2/3" radius="sm" />
                    <Skeleton className="h-2.5 w-1/3" radius="sm" />
                  </div>
                </div>
              ))}
            </div>
          ) : localSongs.length === 0 ? (
            <EmptyState
              icon="music_note"
              title="No local songs yet"
              description={`Tracks you own by ${artistName} will appear here.`}
            />
          ) : (
            <div className="flex flex-col">
              {localSongs.map((t, idx) => {
                const target = songsQueue[idx];
                const isPlayingRow = Boolean(target?.srcUrl && currentTrackUrl === target.srcUrl);
                const prevTarget = idx > 0 ? songsQueue[idx - 1] : undefined;
                const isPrevPlayingRow = Boolean(
                  prevTarget?.srcUrl && currentTrackUrl === prevTarget.srcUrl,
                );
                const hideTopSeparator = isPlayingRow || isPrevPlayingRow;
                const isLossy =
                  t.quality_tier === 'lossy_upgradeable' || t.codec?.toLowerCase() === 'mp3';
                const isSuspect = t.quality_tier === 'suspect';
                const specLabel = formatAudioSpec(
                  t.codec,
                  t.bit_depth,
                  t.sample_rate,
                  t.bitrate_kbps,
                );
                const openSongCert = async () => {
                  if (!onOpenCert || auditingSongId === t.id) return;
                  if (t.audit_json) {
                    try {
                      const report = JSON.parse(t.audit_json) as ForensicsReport;
                      onOpenCert({
                        title: t.title,
                        artist: t.artist_name || artistName,
                        album: t.album_title,
                        report,
                      });
                      return;
                    } catch {
                      // fall through to live audit
                    }
                  }
                  setAuditingSongId(t.id);
                  try {
                    const res = await api.auditLocalTrack(t.id);
                    onOpenCert({
                      title: t.title,
                      artist: t.artist_name || artistName,
                      album: t.album_title,
                      report: res.report,
                    });
                  } catch (err) {
                    pushToast({
                      title: 'Mastering audit failed',
                      subtitle: (err as Error).message,
                      tone: 'error',
                    });
                  } finally {
                    setAuditingSongId(null);
                  }
                };

                const upgradeSong = () => {
                  hapticMedium();
                  enqueueMut.mutate({
                    items: [
                      {
                        target_artist: t.artist_name || artistName,
                        target_album: t.album_title,
                        target_track: t.title,
                        target_track_number: t.track_number,
                        target_disc_number: t.disc_number,
                        target_duration_ms: t.duration_ms,
                        target_isrc: t.isrc,
                        replace_local_track_id: t.id,
                      },
                    ],
                    toastTitle: `Upgrading ${t.title}`,
                    toastSubtitle: `${t.artist_name || artistName} · Lossless hunt`,
                  });
                };

                return (
                  <div key={t.id}>
                    {idx > 0 && (
                      <div
                        aria-hidden="true"
                        style={{
                          backgroundColor: 'var(--pd-hairline)',
                          opacity: hideTopSeparator ? 0 : 1,
                        }}
                        className="h-px transition-opacity"
                      />
                    )}
                    <MobileLongPressTrackRow
                      trackNumber={idx + 1}
                    title={t.title}
                    subtitle={[fmtMs(t.duration_ms), t.album_title].filter(Boolean).join(' · ')}
                    active={isPlayingRow}
                    playing={isPlayingRow && isPlayerPlaying}
                    canPlay={Boolean(target?.srcUrl)}
                    onTap={() => {
                      if (target) playTrack(target, songsQueue);
                    }}
                    onLongPress={() => {
                      setSongMenuTarget({
                        title: t.title,
                        subtitle: `${artistName} · ${t.album_title}`,
                        coverUrl: mediaUrl(`/api/v1/artwork/album/${t.album_id}?size=160`),
                        actions: [
                          ...(target?.srcUrl
                            ? [
                                {
                                  label: 'Play',
                                  icon: 'play_arrow',
                                  onSelect: () => playTrack(target, songsQueue),
                                },
                              ]
                            : []),
                          ...(onOpenCert
                            ? [
                                {
                                  label: 'Mastering Certificate',
                                  icon: 'graphic_eq',
                                  onSelect: () => void openSongCert(),
                                },
                              ]
                            : []),
                          ...(isLossy || isSuspect
                            ? [
                                {
                                  label: isSuspect ? 'Replace with Verified Master' : 'Upgrade to Lossless',
                                  icon: isSuspect ? 'swap_horiz' : 'upgrade',
                                  onSelect: upgradeSong,
                                },
                              ]
                            : []),
                          {
                            label: 'Open Album',
                            icon: 'album',
                            onSelect: () => onOpenLocalAlbum(t.album_id),
                          },
                          {
                            label: 'Copy Track Title',
                            icon: 'content_copy',
                            onSelect: () =>
                              void copyTextWithToast(`${artistName} — ${t.title}`, 'Copied track'),
                          },
                        ],
                      });
                    }}
                    trailing={
                      isSuspect ? (
                        <button
                          type="button"
                          onClick={() => void openSongCert()}
                          aria-label={`Inspect mastering details for ${t.title}`}
                          className="pd-press inline-flex min-h-[44px] min-w-[44px] items-center justify-end"
                        >
                          <Badge tone="warn" icon={auditingSongId === t.id ? 'progress_activity' : 'warning'}>
                            Suspect
                          </Badge>
                        </button>
                      ) : isLossy ? (
                        <button
                          type="button"
                          onClick={() => void openSongCert()}
                          aria-label={`Inspect mastering details for ${t.title}`}
                          className="pd-press inline-flex min-h-[44px] min-w-[44px] items-center justify-end"
                        >
                          <Badge tone="warn" icon={auditingSongId === t.id ? 'progress_activity' : 'upgrade'}>
                            Upgrade
                          </Badge>
                        </button>
                      ) : studioTelemetry ? (
                        <button
                          type="button"
                          onClick={() => void openSongCert()}
                          aria-label={`Inspect mastering details for ${t.title}`}
                          className="pd-press inline-flex min-h-[44px] min-w-[44px] items-center justify-end"
                        >
                          <Badge
                            tone={t.quality_tier === 'hires_verified' ? 'hires' : 'ok'}
                            icon={auditingSongId === t.id ? 'progress_activity' : 'graphic_eq'}
                          >
                            {specLabel}
                          </Badge>
                        </button>
                      ) : null
                    }
                  />
                  </div>
                );
              })}
            </div>
          ))}

        {tab === 'not_in_library' &&
          (isResolvingCatalog && notInLibraryReleases.length === 0 ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-[var(--pd-ink-2)]">
                <Icon
                  name="progress_activity"
                  size={18}
                  className="animate-spin text-[var(--pd-accent)]"
                />
                <span className="pd-caption">Checking catalog discography…</span>
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-4">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="space-y-2">
                    <Skeleton className="aspect-square w-full" radius="md" />
                    <Skeleton className="h-3.5 w-3/4" radius="sm" />
                    <Skeleton className="h-3 w-1/2" radius="sm" />
                  </div>
                ))}
              </div>
            </div>
          ) : notInLibraryReleases.length > 0 ? (
            renderReleaseGrid(notInLibraryReleases)
          ) : (
            <EmptyState
              icon="check_circle"
              title={
                catalogQuery.data
                  ? 'Everything is in your library'
                  : 'No additional releases found'
              }
              description={
                catalogQuery.data
                  ? `All known catalog releases for ${artistName} are already owned.`
                  : `No matching online catalog discography was found for ${artistName}.`
              }
            />
          ))}
      </div>

      <MobileActionSheet
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        title={artistName}
        subtitle="Artist"
        coverUrl={headerArt}
        actions={artistOverflowActions}
      />

      <MobileFixMatchSheet
        open={fixMatchOpen}
        onClose={() => setFixMatchOpen(false)}
        kind="artist"
        artist={artistName}
      />

      <MobileActionSheet
        open={Boolean(songMenuTarget)}
        onClose={() => setSongMenuTarget(null)}
        title={songMenuTarget?.title ?? ''}
        subtitle={songMenuTarget?.subtitle}
        coverUrl={songMenuTarget?.coverUrl}
        actions={songMenuTarget?.actions ?? []}
      />

      <ArtworkLightbox
        open={avatarLightboxOpen}
        onClose={() => setAvatarLightboxOpen(false)}
        src={headerArtPrimary}
        previewSrc={headerArtPrimary}
        fallbackSrc={headerArtFallback}
        alt={artistName}
        title={artistName}
        subtitle="Artist"
        shape="square"
      />
    </div>
  );
}
