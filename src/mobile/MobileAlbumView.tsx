import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type {
  DownloadJob,
  ForensicsReport,
  LocalTrack,
} from '../api/types';
import { useEffectivePlayback, usePlayerStore, type PlayerTrack } from '../components/MiniPlayerBar';
import { formatAudioSpec } from '../components/QualityBadge';
import { useThemedAmbientArtworkColor } from '../lib/artworkColor';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import { findEditionSiblings } from '../lib/editionStacking';
import { useLiveMedia } from '../lib/liveMedia';
import {
  albumArtworkUrl,
  bumpAlbumCoverVersion,
  mediaUrl,
  useConnectionStore,
  useCoverVersion,
} from '../state/connection';
import {
  findJobForTrack,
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
  RowList,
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
import {
  fmtMs,
  fmtTotalDuration,
  formatReleaseType,
  rgbTripletToHex,
  type MobileHeaderActionConfig,
} from './components/detailShared';
import { MobileLongPressTrackRow } from './components/MobileLongPressTrackRow';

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
  const ambientRgb = useThemedAmbientArtworkColor(coverSrc);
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
        void copyTextWithToast(artistName ? `${artistName} - ${title}` : title, 'Copied album title'),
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
        void copyTextWithToast(`${opts.trackArtist} - ${opts.trackTitle}`, 'Copied track'),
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
              borderRadius: 'var(--r-sm)',
              boxShadow: 'var(--pd-shadow-md)',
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
                  radius="sm"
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
        <RowList bare>
          {Array.from({ length: 7 }).map((_, i) => (
            <div key={i} className="flex min-h-[54px] items-center gap-3 py-2.5">
              <Skeleton className="h-4 w-5 shrink-0" radius="sm" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-2/3" radius="sm" />
                <Skeleton className="h-2.5 w-1/3" radius="sm" />
              </div>
            </div>
          ))}
        </RowList>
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
              <Card padding="md" surface="surface-1" className="space-y-3">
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
                      trackNumber={t.track_number ?? '-'}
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
          <RowList bare>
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
          </RowList>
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
          <RowList bare>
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
          </RowList>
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
