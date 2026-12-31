import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type {
  CatalogAlbumResult,
  CatalogArtistResult,
  CatalogTrackResult,
  LocalAlbum,
  LocalTrack,
} from '../api/types';
import { FixMatchModal } from '../components/FixMatchModal';
import { InlineAlbumAction, InlineTrackAction } from '../components/InlineDownloadControl';
import { useCertificateModalStore } from '../components/MasteringCertificateModal';
import {
  isSamePlayerTrack,
  useEffectivePlayback,
  usePlayerStore,
  type PlayerTrack,
} from '../components/MiniPlayerBar';
import { rgbTripletToHex, useAmbientArtworkColor } from '../lib/artworkColor';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import { useLiveMedia } from '../lib/liveMedia';
import {
  canonicalReleaseTitle,
  classifyReleaseBucket,
  normalizeReleaseTypeLabel,
  resolveArtistPortrait,
  stripEditionBaseTitle,
} from '../lib/releaseNormalize';
import { useArtistPrefetch, useCachedLocalArtistData } from '../lib/useArtistPrefetch';
import { isNativeMobile, mediaUrl } from '../state/connection';
import {
  albumOptimisticKey,
  findJobForTrack,
  findJobsForAlbum,
  trackOptimisticKey,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import { gridColsForCardSize, useUiPrefsStore, type CollectionLayout } from '../state/uiPrefs';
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
  MissingCoverBadge,
  OwnedCoverBadge,
  Segmented,
  Skeleton,
  TrackRow,
  copyTextWithToast,
  openCrateContextMenu,
  type ContextMenuEntry,
} from '../ui';

export type ArtistDiscographyTab =
  | 'overview'
  | 'albums'
  | 'singles_eps'
  | 'songs'
  | 'not_in_library';

interface UnifiedRelease {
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

function normalizeReleaseTitle(raw: string): string {
  return canonicalReleaseTitle(raw);
}

function formatReleaseType(raw?: string | null, title?: string | null, trackCount?: number | null): string {
  return normalizeReleaseTypeLabel(raw, title, trackCount);
}

function fmtMs(ms?: number | null): string {
  if (!ms) return '—';
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

function formatTelemetrySpec(t: LocalTrack): string {
  if (t.bit_depth && t.sample_rate) {
    const khz = Number((t.sample_rate / 1000).toFixed(1));
    return `${t.bit_depth}/${khz}`;
  }
  if (t.bitrate_kbps) return `${t.bitrate_kbps}k`;
  return t.codec ? t.codec.toUpperCase() : 'FLAC';
}

function resolveReleaseCovers(
  localAlbum: LocalAlbum | null,
  catalogAlbum: CatalogAlbumResult | null,
): { coverPrimary: string | null; coverFallback: string | null } {
  const localArt = localAlbum
    ? mediaUrl(`/api/v1/artwork/album/${localAlbum.id}?size=320`)
    : null;
  const catalogArt = mediaUrl(catalogAlbum?.cover_url);
  const localFallbackArt = mediaUrl(localAlbum?.cover_url);

  if (localArt) {
    return {
      coverPrimary: localArt,
      coverFallback: catalogArt ?? localFallbackArt ?? null,
    };
  }
  return {
    coverPrimary: catalogArt ?? localFallbackArt ?? null,
    coverFallback:
      catalogArt && localFallbackArt && localFallbackArt !== catalogArt
        ? localFallbackArt
        : null,
  };
}

function coerceTab(raw?: string): ArtistDiscographyTab {
  if (
    raw === 'overview' ||
    raw === 'albums' ||
    raw === 'singles_eps' ||
    raw === 'songs' ||
    raw === 'not_in_library'
  ) {
    return raw;
  }
  if (raw === 'album' || raw === 'extras') return 'albums';
  if (raw === 'ep' || raw === 'single') return 'singles_eps';
  return 'overview';
}

export function ArtistDetailPage({
  mode,
  localArtistId,
  catalogProvider,
  catalogId,
  seed,
  discographyTab: controlledTab,
  onChangeDiscographyTab,
  onOpenLocalAlbum,
  onOpenCatalogAlbum,
  onOpenLocalArtist,
  onOpenCatalogArtist,
}: {
  mode: 'local' | 'catalog';
  localArtistId?: number;
  catalogProvider?: string;
  catalogId?: string;
  seed?: ArtistDetailSeed;
  discographyTab?: ArtistDiscographyTab;
  onChangeDiscographyTab?: (t: ArtistDiscographyTab) => void;
  onOpenLocalAlbum: (albumId: number, seed?: AlbumDetailSeed) => void;
  onOpenCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenLocalArtist?: (artistId: number, seed?: ArtistDetailSeed) => void;
  onOpenCatalogArtist?: (provider: string, id: string, seed?: ArtistDetailSeed) => void;
}) {
  const [localTab, setLocalTab] = useState<ArtistDiscographyTab>(coerceTab(controlledTab));
  const [avatarLightboxOpen, setAvatarLightboxOpen] = useState(false);
  const [fixMatchOpen, setFixMatchOpen] = useState(false);
  const [popularExpanded, setPopularExpanded] = useState(false);
  const [hoveredPopularIdx, setHoveredPopularIdx] = useState<number | null>(null);
  const tab = controlledTab ? coerceTab(controlledTab) : localTab;
  const setTab = (next: ArtistDiscographyTab) => {
    setLocalTab(next);
    onChangeDiscographyTab?.(next);
  };

  useEffect(() => {
    setPopularExpanded(false);
    setHoveredPopularIdx(null);
  }, [localArtistId, catalogProvider, catalogId]);

  const qc = useQueryClient();
  const { getHoverHandlers, getAlbumPrefetchHandlers } = useArtistPrefetch();
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const cardSize = useUiPrefsStore((s) => s.cardSize);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const artistLayout = useUiPrefsStore((s) => s.artistLayout);
  const setArtistLayout = useUiPrefsStore((s) => s.setArtistLayout);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const { current: effectiveTrack, playing: effectivePlaying } = useEffectivePlayback({
    tickProgress: false,
  });
  const openForLocalTrack = useCertificateModalStore((s) => s.openForLocalTrack);
  const { data: jobs = [] } = useLiveDownloadJobs();
  const enqueueMut = useEnqueueDownloads();

  const localDirectQuery = useQuery({
    queryKey: ['library', 'artist', localArtistId],
    queryFn: () => api.getArtistDetail(localArtistId!),
    enabled: !!localArtistId,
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

  const effectiveLocalId = localArtistId ?? catalogQuery.data?.artist.local_artist_id ?? null;

  const localFromCatalogQuery = useQuery({
    queryKey: ['library', 'artist', effectiveLocalId],
    queryFn: () => api.getArtistDetail(effectiveLocalId!),
    enabled: !localArtistId && !!effectiveLocalId,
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
  const isTracked =
    effectiveLocalArtist?.track_discography ??
    catalogQuery.data?.artist.track_discography ??
    false;
  const isLocalOnly = effectiveLocalArtist?.is_local_only ?? false;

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
    enabled: Boolean(effectiveLocalId && artistName && artistName !== 'Artist'),
  });

  const patchLocalMut = useMutation({
    mutationFn: (body: { track_discography?: boolean; is_local_only?: boolean }) =>
      api.patchArtist(localArtistId ?? catalogQuery.data!.artist.local_artist_id!, body),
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

  const handleToggleFollow = () => {
    if (effectiveLocalId) {
      patchLocalMut.mutate({ track_discography: !isTracked });
    } else if (catalogQuery.data?.artist) {
      followCatalogMut.mutate(!isTracked);
    }
  };
  const canFollow = Boolean(effectiveLocalId || catalogQuery.data?.artist);
  const followPending = patchLocalMut.isPending || followCatalogMut.isPending;

  const grabbingAlbumIdRef = useRef<string | null>(null);
  const grabAlbumMissing = async (alb: CatalogAlbumResult) => {
    const lockKey = `${alb.provider}:${alb.id}`;
    if (grabbingAlbumIdRef.current === lockKey) return;
    grabbingAlbumIdRef.current = lockKey;
    try {
      const albKey = albumOptimisticKey({
        catalogAlbumId: alb.id,
        artist: alb.artist_name,
        album: alb.title,
      });
      const detail = await api.getCatalogAlbum(alb.provider, alb.id, alb.local_album_id);
      const missing = detail.tracks.filter((t) => !t.local_track_id);
      if (missing.length === 0) return;
      enqueueMut.mutate({
        items: missing.map((t) => ({
          target_artist: t.artist_name,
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
        albumKey: albKey,
        toastTitle: `Hunting ${missing.length}-track pack`,
        toastSubtitle: `${detail.album.artist_name} · ${detail.album.title}`,
      });
    } catch (err) {
      useDownloadsUiStore.getState().pushToast({
        title: 'Could not load album tracks',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    } finally {
      if (grabbingAlbumIdRef.current === lockKey) {
        grabbingAlbumIdRef.current = null;
      }
    }
  };

  // Merge local + catalog releases into ONE deduplicated list (zero duplicates!)
  const unifiedReleases = useMemo<UnifiedRelease[]>(() => {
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
    const result: UnifiedRelease[] = [];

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

        const { coverPrimary, coverFallback } = resolveReleaseCovers(matchedLocal, cat);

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
          coverPrimary,
          coverFallback,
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

    // Add any local-only releases that did not match a catalog entry
    for (const loc of localAlbums) {
      if (matchedLocalIds.has(loc.id)) continue;
      const owned = loc.effective_owned_tracks ?? loc.owned_tracks;
      const total = loc.expected_tracks ?? owned;
      const missingCount = total > owned ? total - owned : 0;
      const bucket = classifyReleaseBucket(loc.release_type, loc.title, total);

      const { coverPrimary, coverFallback } = resolveReleaseCovers(loc, null);

      result.push({
        key: `local:${loc.id}`,
        title: loc.title,
        artistName: loc.artist_name || artistName,
        bucket,
        releaseTypeLabel: formatReleaseType(loc.release_type, loc.title, total),
        year: loc.release_year ? String(loc.release_year) : null,
        releaseDate: loc.release_year ? `${loc.release_year}-01-01` : null,
        coverPrimary,
        coverFallback,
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

  const latestRelease = useMemo<UnifiedRelease | null>(
    () => unifiedReleases[0] ?? null,
    [unifiedReleases],
  );

  const popularReleases = useMemo<UnifiedRelease[]>(() => {
    const out: UnifiedRelease[] = [];
    const seen = new Set<string>();
    for (const rel of albumReleases) {
      if (seen.has(rel.key)) continue;
      seen.add(rel.key);
      out.push(rel);
      if (out.length >= 5) return out;
    }
    for (const rel of singleEpReleases) {
      if (seen.has(rel.key)) continue;
      seen.add(rel.key);
      out.push(rel);
      if (out.length >= 5) return out;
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
        catalogProvider: t.provider ?? null,
        catalogId: t.album_id ?? null,
        catalogTrackId: t.id,
        localTrackId: t.local_track_id ?? null,
        localArtistId: effectiveLocalId,
      })),
    [topTracks, artistName, effectiveLocalId],
  );

  const relatedArtists = useMemo<CatalogArtistResult[]>(
    () => (catalogQuery.data?.related_artists ?? []).slice(0, 12),
    [catalogQuery.data?.related_artists],
  );

  const grabTopTrack = (t: CatalogTrackResult) => {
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
      toastTitle: `Hunting ${t.title}`,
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

  const localSongs = songsQuery.data ?? [];
  const songsQueue = useMemo<PlayerTrack[]>(
    () =>
      localSongs.map((t) => ({
        title: t.title,
        artist: t.artist_name,
        album: t.album_title,
        coverUrl: mediaUrl(`/api/v1/artwork/album/${t.album_id}?size=320`),
        srcUrl: mediaUrl(`/api/v1/stream/local/${t.id}`) ?? '',
        localAlbumId: t.album_id,
        localArtistId: effectiveLocalId,
      })),
    [localSongs, effectiveLocalId],
  );

  const songsHaveActions = useMemo(
    () =>
      localSongs.some((t) => {
        const isLossy = t.quality_tier === 'lossy_upgradeable' || t.codec?.toLowerCase() === 'mp3';
        const isSuspect = t.quality_tier === 'suspect';
        return isLossy || isSuspect || studioTelemetry;
      }),
    [localSongs, studioTelemetry],
  );

  const { primary: headerArtPrimary, fallback: headerArtFallback } = resolveArtistPortrait({
    localArtistId: effectiveLocalId,
    bannerPath: effectiveLocalArtist?.banner_path,
    localImageUrl: effectiveLocalArtist?.image_url ?? seed?.imageUrl,
    remoteImageUrl: catalogQuery.data?.artist.image_url,
    allowLocalFallback: true,
  });
  const ambientRgb = useAmbientArtworkColor(headerArtPrimary ?? headerArtFallback);
  const artistDetailSettled = !localDirectQuery.isLoading && !catalogQuery.isLoading;
  const artistBanner = useLiveMedia({
    kind: 'artist',
    localArtistId: effectiveLocalId,
    artist: artistName,
    enabled: artistDetailSettled && Boolean(artistName && artistName !== 'Artist'),
  });
  const [bannerFailed, setBannerFailed] = useState(false);

  useEffect(() => {
    setBannerFailed(false);
  }, [artistBanner.url]);

  const showArtistBanner = Boolean(artistBanner.active && artistBanner.url && !bannerFailed);

  // Feed Dynamic Color seed while viewing this artist (falls back to playing track on unmount)
  useEffect(() => {
    const setSeed = useUiPrefsStore.getState().setDynamicColorSeed;
    const hex = rgbTripletToHex(ambientRgb);
    if (hex) setSeed(hex, 'view');
    return () => {
      useUiPrefsStore.getState().setDynamicColorSeed(null, 'view');
    };
  }, [ambientRgb]);

  const gridClass = gridColsForCardSize(cardSize);
  const isInitialLoading =
    (localDirectQuery.isLoading || catalogQuery.isLoading) &&
    !localData &&
    !catalogQuery.data &&
    !hasInstantLocalData;

  const openRelease = (rel: UnifiedRelease) => {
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

  const buildReleaseContextMenu = (rel: UnifiedRelease): ContextMenuEntry[] => [
    {
      label: 'Open Album',
      icon: 'album',
      onSelect: () => openRelease(rel),
    },
    ...(rel.catalogAlbum && !rel.isComplete
      ? [
          {
            label: 'Grab Missing Tracks',
            icon: 'download',
            onSelect: () => void grabAlbumMissing(rel.catalogAlbum!),
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: 'Copy Album Title',
      icon: 'content_copy',
      onSelect: () =>
        void copyTextWithToast(`${rel.artistName} — ${rel.title}`, 'Copied album title'),
    },
    ...(rel.localAlbum?.folder_path
      ? [
          {
            label: 'Copy Folder Path',
            icon: 'content_copy',
            onSelect: () =>
              void copyTextWithToast(rel.localAlbum!.folder_path, 'Copied folder path'),
          },
        ]
      : []),
    ...(rel.localAlbum && !isNativeMobile()
      ? [
          { type: 'separator' as const },
          {
            label: 'Reveal in Explorer',
            icon: 'folder_open',
            onSelect: () => {
              void api.revealInExplorer({ album_id: rel.localAlbum!.id }).catch(() => {});
            },
          },
        ]
      : []),
  ];

  const renderReleaseGrid = (items: UnifiedRelease[]) => (
    <div className={`grid gap-4 ${gridClass}`}>
      {items.map((rel) => {
        const cat = rel.catalogAlbum;
        const albumJobs = cat
          ? findJobsForAlbum(jobs, {
              catalogAlbumId: cat.id,
              artist: cat.artist_name,
              album: cat.title,
            })
          : [];
        const albKey = cat
          ? albumOptimisticKey({
              catalogAlbumId: cat.id,
              artist: cat.artist_name,
              album: cat.title,
            })
          : '';
        const showInlineAction = Boolean(cat && (!rel.isComplete || albumJobs.length > 0));

        return (
          <div
            key={rel.key}
            style={{ borderRadius: 'var(--r-xl)' }}
            className="group flex min-w-0 flex-col overflow-hidden p-2 transition-colors hover:bg-[var(--pd-surface-2)]"
          >
            <button
              type="button"
              {...getAlbumPrefetchHandlers({
                provider: cat?.provider,
                catalogId: cat?.id,
                localAlbumId: rel.localAlbum?.id,
              })}
              onClick={() => openRelease(rel)}
              onContextMenu={(e) =>
                openCrateContextMenu(e, buildReleaseContextMenu(rel), rel.title)
              }
              className="pd-press min-w-0 cursor-pointer text-left"
            >
              <div
                style={{ borderRadius: 'var(--r-md)' }}
                className="relative aspect-square w-full overflow-hidden bg-[var(--pd-surface-2)]"
              >
                <CoverImage
                  src={rel.coverPrimary}
                  fallbackSrc={rel.coverFallback}
                  alt={rel.title}
                  radius="md"
                  className="pd-cover-zoom h-full w-full object-cover"
                />
                {rel.inLibrary && rel.isComplete && <OwnedCoverBadge />}
                {rel.inLibrary && rel.missingCount > 0 && (
                  <MissingCoverBadge count={rel.missingCount} />
                )}
              </div>
            </button>

            <div className="mt-2.5 flex min-w-0 items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => openRelease(rel)}
                onContextMenu={(e) =>
                  openCrateContextMenu(e, buildReleaseContextMenu(rel), rel.title)
                }
                className="min-w-0 flex-1 cursor-pointer text-left"
              >
                <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                  {rel.title}
                </p>
                <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                  {[
                    rel.year,
                    rel.releaseTypeLabel,
                    rel.totalTracks > 0
                      ? rel.inLibrary && rel.missingCount > 0
                        ? `${rel.ownedTracks}/${rel.totalTracks} tracks`
                        : `${rel.totalTracks} ${rel.totalTracks === 1 ? 'track' : 'tracks'}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              </button>

              {showInlineAction && cat && albumJobs.length === 0 && !optimisticKeys[albKey] && (
                <IconButton
                  size="sm"
                  variant="secondary"
                  icon="download"
                  label={`Grab ${rel.title}`}
                  onClick={() => void grabAlbumMissing(cat)}
                  className="shrink-0"
                />
              )}
            </div>

            {showInlineAction && cat && (albumJobs.length > 0 || Boolean(optimisticKeys[albKey])) && (
              <div className="mt-2">
                <InlineAlbumAction
                  complete={rel.isComplete}
                  ownedTracks={rel.ownedTracks}
                  totalTracks={rel.totalTracks}
                  albumJobs={albumJobs}
                  optimisticQueued={!!optimisticKeys[albKey]}
                  variant="card"
                  hideCount
                  onGrabMissing={() => void grabAlbumMissing(cat)}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  const renderReleaseList = (items: UnifiedRelease[]) => (
    <Card radius="xl" padding="none" className="overflow-hidden">
      <div className="divide-y divide-[var(--pd-hairline)]">
        {items.map((rel) => {
          const cat = rel.catalogAlbum;
          const albumJobs = cat
            ? findJobsForAlbum(jobs, {
                catalogAlbumId: cat.id,
                artist: cat.artist_name,
                album: cat.title,
              })
            : [];
          const albKey = cat
            ? albumOptimisticKey({
                catalogAlbumId: cat.id,
                artist: cat.artist_name,
                album: cat.title,
              })
            : '';
          const showInlineAction = Boolean(cat && (!rel.isComplete || albumJobs.length > 0));

          return (
            <div
              key={rel.key}
              onClick={() => openRelease(rel)}
              onContextMenu={(e) =>
                openCrateContextMenu(e, buildReleaseContextMenu(rel), rel.title)
              }
              className="group flex min-h-[58px] cursor-pointer items-center gap-3.5 px-4 py-2 transition-colors hover:bg-[var(--pd-surface-3)]/50"
            >
              <div
                style={{ borderRadius: 'var(--r-sm)' }}
                className="relative h-10 w-10 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
              >
                <CoverImage
                  src={rel.coverPrimary}
                  fallbackSrc={rel.coverFallback}
                  alt={rel.title}
                  radius="sm"
                  loading="eager"
                  className="h-10 w-10 object-cover"
                />
                {rel.inLibrary && rel.isComplete && <OwnedCoverBadge size="sm" />}
              </div>

              <div className="min-w-0 flex-1">
                <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                  {rel.title}
                </p>
                <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                  {rel.releaseTypeLabel}
                  {rel.localAlbum?.paired_album_ids?.length ? ' · Paired' : ''}
                </p>
              </div>

              <span className="pd-caption pd-tabular hidden shrink-0 text-[var(--pd-ink-2)] sm:inline">
                {rel.year ?? '—'}
              </span>

              <span className="pd-caption pd-tabular shrink-0 text-[var(--pd-ink-3)] min-w-[72px] text-right">
                {rel.totalTracks > 0
                  ? rel.inLibrary && rel.missingCount > 0
                    ? `${rel.ownedTracks}/${rel.totalTracks} tracks`
                    : `${rel.totalTracks} ${rel.totalTracks === 1 ? 'track' : 'tracks'}`
                  : '—'}
              </span>

              <div
                className="flex shrink-0 items-center justify-end gap-2"
                onClick={(e) => e.stopPropagation()}
              >
                {showInlineAction && cat ? (
                  <InlineAlbumAction
                    complete={rel.isComplete}
                    ownedTracks={rel.ownedTracks}
                    totalTracks={rel.totalTracks}
                    albumJobs={albumJobs}
                    optimisticQueued={!!optimisticKeys[albKey]}
                    variant="card"
                    hideCount
                    onGrabMissing={() => void grabAlbumMissing(cat)}
                  />
                ) : (
                  <Icon
                    name="chevron_right"
                    size={20}
                    className="shrink-0 text-[var(--pd-ink-3)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--pd-ink-1)]"
                  />
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );

  const renderReleases = (items: UnifiedRelease[], emptyTitle: string, emptyDesc: string) => {
    if (items.length === 0) {
      return (
        <Card radius="xl" padding="lg">
          <EmptyState icon="album" title={emptyTitle} description={emptyDesc} />
        </Card>
      );
    }
    return artistLayout === 'list' ? renderReleaseList(items) : renderReleaseGrid(items);
  };

  const showLayoutToggle =
    tab === 'albums' || tab === 'singles_eps' || tab === 'not_in_library';
  const hasSeedHero = Boolean(seed && (seed.name || seed.imageUrl));

  if (isInitialLoading && !hasSeedHero) {
    return (
      <div>
        <Skeleton className="h-[300px] w-full" radius="none" />
        <div className="mx-auto max-w-[1440px] space-y-6 px-5 pt-6 lg:px-8">
          <div className={`grid gap-4 ${gridClass}`}>
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="aspect-square w-full" radius="md" />
                <Skeleton className="h-3.5 w-3/4" radius="sm" />
                <Skeleton className="h-3 w-1/2" radius="sm" />
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const artistMenuEntries: ContextMenuEntry[] = [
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
    ...(headerArtPrimary || headerArtFallback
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
    ...(artistName && artistName !== 'Artist'
      ? [
          {
            label: 'Fix Match / Apple Music Link',
            icon: 'link',
            onSelect: () => setFixMatchOpen(true),
          },
        ]
      : []),
    { type: 'separator' },
    {
      label: 'Copy Artist Name',
      icon: 'content_copy',
      onSelect: () => void copyTextWithToast(artistName, 'Copied artist name'),
    },
  ];

  return (
    <div>
      {/* Full-Bleed Edge-to-Edge Desktop Artist Hero */}
      <section
        style={{
          backgroundImage: ambientRgb
            ? `radial-gradient(ellipse 75% 110% at 18% 12%, rgba(${ambientRgb}, 0.34), transparent 68%), linear-gradient(180deg, rgba(${ambientRgb}, 0.16) 0%, transparent 72%, var(--pd-surface-1) 100%)`
            : `radial-gradient(ellipse 75% 110% at 18% 12%, var(--pd-accent-soft), transparent 68%), linear-gradient(180deg, transparent 60%, var(--pd-surface-1) 100%)`,
        }}
        className="relative flex min-h-[280px] w-full flex-col justify-end overflow-hidden sm:min-h-[300px] lg:min-h-[320px]"
        onContextMenu={(e) => openCrateContextMenu(e, artistMenuEntries, artistName)}
      >
        {showArtistBanner && artistBanner.url && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
            <LiveMediaSurface
              url={artistBanner.url}
              mediaKind={artistBanner.mediaKind}
              active={showArtistBanner}
              onFallback={() => setBannerFailed(true)}
              className="h-full w-full"
              mediaClassName="pd-live-video h-full w-full object-cover opacity-70"
            />
            <div className="pd-artist-banner-scrim-desktop absolute inset-0" />
          </div>
        )}
        <div className="relative z-10 mx-auto w-full max-w-[1440px] px-5 pt-24 pb-6 lg:px-8 lg:pt-28 lg:pb-7">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-end">
            <button
              type="button"
              disabled={!headerArtPrimary && !headerArtFallback}
              onClick={() => (headerArtPrimary || headerArtFallback) && setAvatarLightboxOpen(true)}
              data-pd-tooltip={headerArtPrimary || headerArtFallback ? 'View full size' : undefined}
              aria-label={`View full size photo of ${artistName}`}
              className="aspect-square h-28 w-28 shrink-0 cursor-zoom-in overflow-hidden rounded-full bg-[var(--pd-surface-3)] shadow-[0_12px_32px_rgba(0,0,0,0.42)] transition-all duration-200 hover:ring-2 hover:ring-[var(--pd-hairline-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-accent)] disabled:cursor-default disabled:hover:ring-0 lg:h-32 lg:w-32"
            >
              <CoverImage
                src={headerArtPrimary}
                fallbackSrc={headerArtFallback}
                alt={artistName}
                radius="pill"
                loading="eager"
                fallbackIconName="person"
                fallbackIconSize={36}
              />
            </button>

            <div className="min-w-0 flex-1 pb-0.5">
              <h1 className="pd-display-lg selectable truncate text-[var(--pd-ink-1)]">
                {artistName}
              </h1>
              <p className="pd-caption pd-tabular mt-1.5 text-[var(--pd-ink-2)]">
                {[
                  effectiveLocalArtist
                    ? `${effectiveLocalArtist.album_count} ${
                        effectiveLocalArtist.album_count === 1 ? 'release' : 'releases'
                      } in library`
                    : null,
                  effectiveLocalArtist ? `${effectiveLocalArtist.track_count} tracks` : null,
                  unifiedReleases.length > 0
                    ? `${unifiedReleases.length} total discography`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
              {(canFollow || effectiveLocalId) && (
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  {canFollow && (
                    <Button
                      size="sm"
                      variant={isTracked ? 'primary' : 'secondary'}
                      icon="favorite"
                      iconFilled={isTracked}
                      loading={followPending}
                      onClick={handleToggleFollow}
                      data-pd-tooltip="Follow this artist for new releases & missing discography tracking"
                    >
                      {isTracked ? 'Following' : 'Follow'}
                    </Button>
                  )}
                  {effectiveLocalId && (
                    <Button
                      size="sm"
                      variant={isLocalOnly ? 'secondary' : 'ghost'}
                      icon="visibility_off"
                      onClick={() => patchLocalMut.mutate({ is_local_only: !isLocalOnly })}
                      data-pd-tooltip="Keep in your library without showing in Wanted"
                    >
                      {isLocalOnly ? 'Hidden from Wanted' : 'Hide from Wanted'}
                    </Button>
                  )}
                  <IconButton
                    size="sm"
                    variant="secondary"
                    icon="more_horiz"
                    label="Artist actions"
                    onClick={(e) => {
                      const rect = e.currentTarget.getBoundingClientRect();
                      openCrateContextMenu(
                        {
                          preventDefault: () => {},
                          stopPropagation: () => {},
                          clientX: rect.left,
                          clientY: rect.bottom + 6,
                        } as unknown as MouseEvent,
                        artistMenuEntries,
                        artistName,
                      );
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-[1440px] space-y-6 px-5 pt-4 lg:px-8">
      {/* Unified Horizontal PD1 Tabs + Grid/List View Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented<ArtistDiscographyTab>
          size="md"
          value={tab}
          onChange={setTab}
          aria-label="Artist sections"
          options={[
            { value: 'overview', label: 'Overview' },
            { value: 'albums', label: 'Albums', badge: albumReleases.length },
            { value: 'singles_eps', label: 'Singles & EPs', badge: singleEpReleases.length },
            { value: 'songs', label: 'Songs', badge: localSongs.length },
            {
              value: 'not_in_library',
              label: 'Not in Library',
              badge:
                isResolvingCatalog && notInLibraryReleases.length === 0
                  ? undefined
                  : notInLibraryReleases.length,
            },
          ]}
        />

        {showLayoutToggle && (
          <Segmented<CollectionLayout>
            size="md"
            value={artistLayout}
            onChange={setArtistLayout}
            aria-label="Release layout"
            options={[
              { value: 'grid', icon: 'grid_view', tooltip: 'Grid view', ariaLabel: 'Grid view' },
              { value: 'list', icon: 'view_list', tooltip: 'List view', ariaLabel: 'List view' },
            ]}
          />
        )}
      </div>

      {/* Active Discography Tab Content */}
      <div key={tab} className="pd-view-enter">
        {isInitialLoading && hasSeedHero ? (
          <div className={`grid gap-4 ${gridClass}`}>
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="aspect-square w-full" radius="md" />
                <Skeleton className="h-3.5 w-3/4" radius="sm" />
                <Skeleton className="h-3 w-1/2" radius="sm" />
              </div>
            ))}
          </div>
        ) : (
        <>
        {/* TAB 1: OVERVIEW (Spotify-Style Artist Overview) */}
        {tab === 'overview' && (
        <div className="space-y-8">
          {/* 1. Popular Tracks (Top 5 -> Expand to Top 15) */}
          {topTracks.length > 0 && (
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Popular</h2>
              </div>

              <Card radius="lg" padding="none" className="overflow-hidden">
                <div className="flex flex-col">
                  {visibleTopTracks.map((t, idx) => {
                    const queueItem = topTracksQueue[idx];
                    const isActiveRow = isSamePlayerTrack(effectiveTrack, queueItem);
                    const isPlayingRow = isActiveRow && effectivePlaying;
                    const prevQueueItem = idx > 0 ? topTracksQueue[idx - 1] : undefined;
                    const isPrevActiveRow = isSamePlayerTrack(effectiveTrack, prevQueueItem);
                    const hideTopSeparator =
                      isActiveRow ||
                      isPrevActiveRow ||
                      hoveredPopularIdx === idx ||
                      hoveredPopularIdx === idx - 1;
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
                    const handlePlay = () => {
                      if (queueItem) playTrack(queueItem, topTracksQueue);
                    };

                    return (
                      <div key={`${t.provider}:${t.id}:${idx}`}>
                        {idx > 0 && (
                          <div
                            aria-hidden="true"
                            style={{
                              backgroundColor: 'var(--pd-hairline)',
                              opacity: hideTopSeparator ? 0 : 1,
                            }}
                            className="mx-4 h-px transition-opacity"
                          />
                        )}
                        <div
                          onMouseEnter={() => setHoveredPopularIdx(idx)}
                          onMouseLeave={() =>
                            setHoveredPopularIdx((cur) => (cur === idx ? null : cur))
                          }
                          onClick={handlePlay}
                          onContextMenu={(e) =>
                            openCrateContextMenu(
                              e,
                              [
                                {
                                  label: isPlayingRow
                                    ? 'Pause Track'
                                    : isOwned
                                      ? 'Play Track'
                                      : 'Play 30s Preview',
                                  icon: isPlayingRow ? 'pause' : 'play_arrow',
                                  onSelect: handlePlay,
                                },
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
                                { type: 'separator' as const },
                                {
                                  label: 'Copy Track Title',
                                  icon: 'content_copy',
                                  onSelect: () =>
                                    void copyTextWithToast(
                                      `${t.artist_name || artistName} - ${t.title}`,
                                      'Copied track',
                                    ),
                                },
                              ],
                              t.title,
                            )
                          }
                          style={{
                            display: 'grid',
                            gridTemplateColumns: '28px 40px minmax(0, 1fr) auto 48px',
                            alignItems: 'center',
                            columnGap: '12px',
                          }}
                          className={`group min-h-[56px] cursor-pointer px-4 py-2 transition-colors ${
                            isActiveRow
                              ? 'bg-[var(--pd-accent-soft)]'
                              : 'hover:bg-[var(--pd-surface-3)]/50'
                          }`}
                        >
                          <div className="relative flex h-7 w-7 items-center justify-center">
                            <span
                              className={`pd-caption pd-tabular text-center whitespace-nowrap ${
                                isActiveRow
                                  ? 'font-semibold text-[var(--pd-accent)]'
                                  : 'text-[var(--pd-ink-3)]'
                              } ${
                                isPlayingRow
                                  ? 'opacity-0'
                                  : 'transition-opacity group-hover:opacity-0'
                              }`}
                            >
                              {idx + 1}
                            </span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handlePlay();
                              }}
                              aria-label={
                                isPlayingRow
                                  ? `Pause ${t.title}`
                                  : isOwned
                                    ? `Play ${t.title}`
                                    : `Play 30s preview of ${t.title}`
                              }
                              data-pd-tooltip={
                                isPlayingRow ? 'Pause' : isOwned ? 'Play' : '30s preview'
                              }
                              className={`pd-press absolute left-1/2 top-1/2 inline-flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full transition-[opacity,background-color] hover:bg-[var(--pd-accent-soft)] ${
                                isPlayingRow
                                  ? 'opacity-100'
                                  : 'opacity-0 group-hover:opacity-100'
                              }`}
                            >
                              <Icon
                                name={isPlayingRow ? 'pause' : 'play_arrow'}
                                size={18}
                                filled
                                style={{ color: 'var(--pd-accent)' }}
                              />
                            </button>
                          </div>

                          <div
                            style={{ borderRadius: 'var(--r-sm)' }}
                            className="h-10 w-10 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
                          >
                            <CoverImage
                              src={mediaUrl(t.cover_url)}
                              alt={t.album_title || t.title}
                              radius="sm"
                              className="h-10 w-10 object-cover"
                            />
                          </div>

                          <div className="min-w-0">
                            <p
                              className={`pd-body-md truncate font-medium ${
                                isActiveRow ? 'text-[var(--pd-accent)]' : 'text-[var(--pd-ink-1)]'
                              }`}
                            >
                              {t.title}
                            </p>
                            <p className="pd-caption mt-0.5 truncate text-[var(--pd-ink-2)]">
                              {t.album_title || artistName}
                            </p>
                          </div>

                          <div
                            className="flex shrink-0 items-center justify-end"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <InlineTrackAction
                              compact
                              owned={isOwned}
                              ownedSlot={
                                <span
                                  data-pd-tooltip="In your library"
                                  aria-label="In your library"
                                  className="inline-flex h-6 w-6 items-center justify-center"
                                >
                                  <Icon
                                    name="check_circle"
                                    size={18}
                                    filled
                                    style={{ color: 'var(--pd-ok)' }}
                                  />
                                </span>
                              }
                              job={tJob}
                              optimisticQueued={Boolean(optimisticKeys[tKey])}
                              onDownload={() => grabTopTrack(t)}
                            />
                          </div>

                          <span className="pd-caption pd-tabular text-right whitespace-nowrap text-[var(--pd-ink-3)]">
                            {fmtMs(t.duration_ms)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Card>

              {topTracks.length > 5 && (
                <div>
                  <Button
                    size="sm"
                    variant="ghost"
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
                <div className="group flex items-center gap-4 p-3 transition-colors hover:bg-[var(--pd-surface-3)]/70">
                  <button
                    type="button"
                    {...getAlbumPrefetchHandlers({
                      provider: latestRelease.catalogAlbum?.provider,
                      catalogId: latestRelease.catalogAlbum?.id,
                      localAlbumId: latestRelease.localAlbum?.id,
                    })}
                    onClick={() => openRelease(latestRelease)}
                    onContextMenu={(e) =>
                      openCrateContextMenu(
                        e,
                        buildReleaseContextMenu(latestRelease),
                        latestRelease.title,
                      )
                    }
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-4 text-left transition-opacity active:opacity-90"
                  >
                    <div
                      style={{ borderRadius: 'var(--r-sm)' }}
                      className="relative isolate h-20 w-20 shrink-0 overflow-hidden rounded-[8px] bg-[var(--pd-surface-3)]"
                    >
                      <CoverImage
                        src={latestRelease.coverPrimary}
                        fallbackSrc={latestRelease.coverFallback}
                        alt={latestRelease.title}
                        radius="sm"
                        className="pd-cover-zoom h-full w-full object-cover"
                      />
                      {latestRelease.inLibrary && latestRelease.isComplete && (
                        <OwnedCoverBadge size="sm" />
                      )}
                      {latestRelease.inLibrary && latestRelease.missingCount > 0 && (
                        <MissingCoverBadge count={latestRelease.missingCount} />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="pd-body-lg truncate font-semibold text-[var(--pd-ink-1)]">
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
                      size="sm"
                      variant="secondary"
                      icon="download"
                      label={`Grab ${latestRelease.title}`}
                      onClick={() => void grabAlbumMissing(latestRelease.catalogAlbum!)}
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
              <div className="flex items-center justify-between gap-3">
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Popular Releases</h2>
                {unifiedReleases.length > popularReleases.length && (
                  <Button
                    size="sm"
                    variant="ghost"
                    iconRight="arrow_forward"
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
              <div className="flex items-center justify-between gap-3">
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">In Your Library</h2>
                {inLibraryReleases.length > 5 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    iconRight="arrow_forward"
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
              {renderReleaseGrid(inLibraryReleases.slice(0, 5))}
            </section>
          )}

          {/* 5. Fans Also Like (strictly circular avatars + hover/pointer prefetch) */}
          {relatedArtists.length > 0 && (
            <section className="space-y-3">
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Fans Also Like</h2>
              <div className="grid grid-cols-3 gap-4 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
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
                    style={{ borderRadius: 'var(--r-lg)' }}
                    className="pd-press group flex min-w-0 cursor-pointer flex-col items-center p-2 text-center transition-colors hover:bg-[var(--pd-surface-2)]"
                  >
                    <div className="relative aspect-square w-full overflow-hidden rounded-full bg-[var(--pd-surface-2)]">
                      <CoverImage
                        src={mediaUrl(rel.image_url)}
                        alt={rel.name}
                        radius="pill"
                        fallbackIconName="person"
                        fallbackIconSize={32}
                        className="pd-cover-zoom aspect-square h-full w-full rounded-full object-cover"
                      />
                    </div>
                    <p className="pd-body-sm mt-2.5 w-full truncate font-medium text-[var(--pd-ink-1)]">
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
            <div className="flex items-center gap-2 py-1 text-[var(--pd-ink-2)]">
              <Icon
                name="progress_activity"
                size={16}
                className="animate-spin text-[var(--pd-accent)]"
              />
              <span className="pd-caption">Syncing full catalog discography…</span>
            </div>
          )}

          {!isResolvingCatalog &&
            topTracks.length === 0 &&
            inLibraryReleases.length === 0 &&
            notInLibraryReleases.length === 0 && (
            <Card radius="xl" padding="lg">
              <EmptyState
                icon="album"
                title="No releases found"
                description="Nothing matched in your local library or the online catalog yet."
              />
            </Card>
          )}
        </div>
      )}

      {/* TAB 2: ALBUMS */}
      {tab === 'albums' &&
        renderReleases(
          albumReleases,
          'No albums found',
          `No full-length albums were found for ${artistName}.`,
        )}

      {/* TAB 3: SINGLES & EPS */}
      {tab === 'singles_eps' &&
        renderReleases(
          singleEpReleases,
          'No singles or EPs',
          `No singles or EPs were found for ${artistName}.`,
        )}

      {/* TAB 4: SONGS */}
      {tab === 'songs' &&
        (songsQuery.isLoading ? (
          <Card radius="xl" padding="md" className="space-y-2.5">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-12 w-full" radius="sm" />
            ))}
          </Card>
        ) : localSongs.length === 0 ? (
          <Card radius="xl" padding="lg">
            <EmptyState
              icon="music_note"
              title="No local songs yet"
              description="Owned tracks by this artist will appear here once imported into your library."
            />
          </Card>
        ) : (
          <Card radius="xl" padding="none" className="overflow-hidden">
            <div className="divide-y divide-[var(--pd-hairline)]">
              {localSongs.map((t, idx) => {
                const isLossy =
                  t.quality_tier === 'lossy_upgradeable' || t.codec?.toLowerCase() === 'mp3';
                const isSuspect = t.quality_tier === 'suspect';
                const trackSrcUrl = mediaUrl(`/api/v1/stream/local/${t.id}`) ?? '';
                const songActive = isSamePlayerTrack(effectiveTrack, {
                  localTrackId: t.id,
                  srcUrl: trackSrcUrl,
                });
                const songPlaying = songActive && effectivePlaying;
                const handlePlay = () => {
                  const target = songsQueue[idx];
                  if (target) playTrack(target, songsQueue);
                };

                return (
                  <TrackRow
                    key={t.id}
                    leading={
                      <div
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="h-10 w-10 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
                      >
                        <CoverImage
                          src={mediaUrl(`/api/v1/artwork/album/${t.album_id}?size=320`)}
                          alt={t.album_title}
                          radius="sm"
                          className="h-full w-full object-cover"
                        />
                      </div>
                    }
                    title={t.title}
                    subtitle={t.album_title}
                    duration={fmtMs(t.duration_ms)}
                    hasActions={songsHaveActions}
                    active={songActive}
                    playing={songPlaying}
                    onPlay={handlePlay}
                    onClick={handlePlay}
                    playLabel={songPlaying ? `Pause ${t.title}` : `Play ${t.title}`}
                    onContextMenu={(e) =>
                      openCrateContextMenu(
                        e,
                        [
                          { label: 'Play Track', icon: 'play_arrow', onSelect: handlePlay },
                          {
                            label: 'Open Album',
                            icon: 'album',
                            onSelect: () => onOpenLocalAlbum(t.album_id),
                          },
                          {
                            label: 'Mastering Details',
                            icon: 'graphic_eq',
                            onSelect: () =>
                              openForLocalTrack({
                                localTrackId: t.id,
                                title: t.title,
                                artist: t.artist_name,
                                album: t.album_title,
                                existingAuditJson: t.audit_json,
                              }),
                          },
                          { type: 'separator' },
                          {
                            label: 'Copy Track Title',
                            icon: 'content_copy',
                            onSelect: () =>
                              void copyTextWithToast(`${t.artist_name} — ${t.title}`, 'Copied track'),
                          },
                          ...(!isNativeMobile()
                            ? [
                                { type: 'separator' as const },
                                {
                                  label: 'Reveal in Explorer',
                                  icon: 'folder_open',
                                  onSelect: () => {
                                    void api.revealInExplorer({ track_id: t.id }).catch(() => {});
                                  },
                                },
                              ]
                            : []),
                        ],
                        t.title,
                      )
                    }
                    actions={
                      isSuspect || isLossy || studioTelemetry ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openForLocalTrack({
                              localTrackId: t.id,
                              title: t.title,
                              artist: t.artist_name,
                              album: t.album_title,
                              existingAuditJson: t.audit_json,
                            });
                          }}
                          className="pd-press cursor-pointer"
                          data-pd-tooltip="Open Mastering Details"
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
                              icon="verified"
                            >
                              {formatTelemetrySpec(t)}
                            </Badge>
                          )}
                        </button>
                      ) : null
                    }
                  />
                );
              })}
            </div>
          </Card>
        ))}

      {/* TAB 5: NOT IN LIBRARY */}
      {tab === 'not_in_library' &&
        (isResolvingCatalog && notInLibraryReleases.length === 0 ? (
          <div className="space-y-4">
            <div className="flex items-center gap-2 px-1">
              <Icon
                name="progress_activity"
                size={18}
                className="animate-spin text-[var(--pd-accent)]"
              />
              <span className="pd-caption text-[var(--pd-ink-2)]">
                Checking catalog discography for {artistName}…
              </span>
            </div>
            {artistLayout === 'list' ? (
              <Card radius="xl" padding="md" className="space-y-2.5">
                {Array.from({ length: 5 }).map((_, i) => (
                  <Skeleton key={i} className="h-12 w-full" radius="sm" />
                ))}
              </Card>
            ) : (
              <div className={`grid gap-4 ${gridClass}`}>
                {Array.from({ length: 5 }).map((_, i) => (
                  <div key={i} className="space-y-2 p-2">
                    <Skeleton className="aspect-square w-full" radius="md" />
                    <Skeleton className="h-3.5 w-3/4" radius="sm" />
                    <Skeleton className="h-3 w-1/2" radius="sm" />
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          renderReleases(
            notInLibraryReleases,
            catalogQuery.data
              ? 'Everything is in your library'
              : 'No additional catalog releases found',
            catalogQuery.data
              ? `All known catalog releases for ${artistName} are already owned.`
              : `No matching online catalog discography was found for ${artistName}.`,
          )
        ))}
        </>
        )}
      </div>

      <FixMatchModal
        open={fixMatchOpen}
        onClose={() => setFixMatchOpen(false)}
        kind="artist"
        artist={artistName}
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
    </div>
  );
}
