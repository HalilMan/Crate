import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type {
  CatalogAlbumResult,
  CatalogArtistResult,
  CatalogTrackResult,
  ForensicsReport,
  LocalAlbum,
} from '../api/types';
import { useEffectivePlayback, usePlayerStore, type PlayerTrack } from '../components/MiniPlayerBar';
import { formatAudioSpec } from '../components/QualityBadge';
import { useThemedAmbientArtworkColor } from '../lib/artworkColor';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import { useLiveMedia } from '../lib/liveMedia';
import {
  classifyReleaseBucket,
  resolveArtistPortrait,
  stripEditionBaseTitle,
} from '../lib/releaseNormalize';
import { useArtistPrefetch, useCachedLocalArtistData } from '../lib/useArtistPrefetch';
import { mediaUrl, useConnectionStore } from '../state/connection';
import {
  findJobForTrack,
  trackOptimisticKey,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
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
  RowList,
  Segmented,
  Skeleton,
  copyTextWithToast,
} from '../ui';
import { hapticMedium } from './mobileNative';
import {
  MobileActionSheet,
  MobileFixMatchSheet,
  type MobileActionSheetItem,
  type MobileCertPayload,
} from './MobileSheets';
import { useElasticRail } from './useElasticRail';
import { useLongPress } from './useLongPress';
import {
  fmtMs,
  formatReleaseType,
  normalizeReleaseTitle,
  rgbTripletToHex,
  type MobileHeaderActionConfig,
} from './components/detailShared';
import { MobileLongPressTrackRow } from './components/MobileLongPressTrackRow';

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
      className="-mx-2 flex min-h-[58px] select-none items-center gap-2 rounded-[8px] px-2"
    >
      <button
        type="button"
        disabled={!canPlay}
        onClick={() => {
          if (consumeLongPress()) return;
          if (canPlay && onTap) onTap();
        }}
        className={`flex min-h-[58px] min-w-0 flex-1 items-center gap-2.5 rounded-[8px] py-2 text-left focus:outline-none ${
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
  const ambientRgb = useThemedAmbientArtworkColor(headerArt);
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
        <RowList bare>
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
        </RowList>
      );
    }

    return (
      <div className="grid grid-cols-2 gap-x-3 gap-y-4">
        {items.map((rel) => (
          <div key={rel.key} className="min-w-0">
            <div className="relative aspect-square w-full overflow-hidden rounded-[8px] bg-[var(--pd-surface-2)]">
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
                  radius="sm"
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
                boxShadow: 'var(--pd-shadow-md)',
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

      {/* Tab Content - strictly deduplicated unified releases */}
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
                                      `${t.artist_name || artistName} - ${t.title}`,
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
                <Card padding="none" className="overflow-hidden">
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
            <RowList bare>
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="flex min-h-[54px] items-center gap-3 py-2.5">
                  <Skeleton className="h-4 w-5 shrink-0" radius="sm" />
                  <div className="flex-1 space-y-1.5">
                    <Skeleton className="h-3.5 w-2/3" radius="sm" />
                    <Skeleton className="h-2.5 w-1/3" radius="sm" />
                  </div>
                </div>
              ))}
            </RowList>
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
                              void copyTextWithToast(`${artistName} - ${t.title}`, 'Copied track'),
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
                    <Skeleton className="aspect-square w-full" radius="sm" />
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

