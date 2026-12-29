import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { HomeHeroCard } from '../components/HomeHeroCard';
import { LiveCardCover } from '../components/LiveCardCover';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import {
  computeZeroOrphanCount,
  getAdaptiveHomeSectionOrder,
  mixHeroHighlights,
  type HeroCandidatePools,
  type HeroCardData,
} from '../lib/homeHero';
import { useOwnedAlbumMatcher } from '../lib/ownedAlbums';
import { useArtistPrefetch } from '../lib/useArtistPrefetch';
import { useGridColumns } from '../lib/useGridColumns';
import type {
  ForensicsReport,
  HomeRecommendationItem,
  MissingAlbumGroup,
  RadarRelease,
} from '../api/types';
import { useCertificateModalStore } from '../components/MasteringCertificateModal';
import { isNativeMobile, mediaUrl } from '../state/connection';
import {
  albumOptimisticKey,
  findJobsForAlbum,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import { useUiPrefsStore } from '../state/uiPrefs';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  EmptyState,
  Icon,
  IconButton,
  OwnedCoverBadge,
  Segmented,
  Skeleton,
  copyTextWithToast,
  openCrateContextMenu,
  type ContextMenuEntry,
} from '../ui';

const HOME_ROTATION_KEY = 'crate.home.rotation.v1';

let sessionRotationSeed: number | null = null;

function getSessionRotationSeed(): number {
  if (sessionRotationSeed !== null) return sessionRotationSeed;
  try {
    const prev = Number.parseInt(localStorage.getItem(HOME_ROTATION_KEY) ?? '0', 10);
    const next = Number.isFinite(prev) ? (prev + 1) % 10000 : 1;
    localStorage.setItem(HOME_ROTATION_KEY, String(next));
    sessionRotationSeed = next;
  } catch {
    sessionRotationSeed = Math.floor(Date.now() / 1000) % 10000;
  }
  return sessionRotationSeed;
}

function HorizontalRail({
  children,
  itemCount,
}: {
  children: ReactNode;
  itemCount: number;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScroll = useCallback(() => {
    const el = railRef.current;
    if (!el) {
      setCanScrollLeft(false);
      setCanScrollRight(false);
      return;
    }
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    updateScroll();
    const ro = new ResizeObserver(updateScroll);
    ro.observe(el);
    return () => ro.disconnect();
  }, [itemCount, updateScroll]);

  const scrollByDir = (dir: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    const step = Math.max(240, Math.round(el.clientWidth * 0.8));
    el.scrollBy({ left: dir * step, behavior: 'smooth' });
  };

  return (
    <div className="relative">
      {canScrollLeft && (
        <button
          type="button"
          aria-label="Scroll left"
          data-pd-tooltip="Scroll left"
          onClick={() => scrollByDir(-1)}
          style={{ borderRadius: 'var(--r-pill)' }}
          className="pd-glass pd-press absolute left-2 top-1/2 z-20 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center text-[var(--pd-ink-1)] transition-transform hover:scale-105"
        >
          <Icon name="chevron_left" size={18} />
        </button>
      )}
      {canScrollRight && (
        <button
          type="button"
          aria-label="Scroll right"
          data-pd-tooltip="Scroll right"
          onClick={() => scrollByDir(1)}
          style={{ borderRadius: 'var(--r-pill)' }}
          className="pd-glass pd-press absolute right-2 top-1/2 z-20 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center text-[var(--pd-ink-1)] transition-transform hover:scale-105"
        >
          <Icon name="chevron_right" size={18} />
        </button>
      )}

      <div
        ref={railRef}
        onScroll={updateScroll}
        style={
          canScrollLeft || canScrollRight
            ? (() => {
                const mask =
                  canScrollLeft && canScrollRight
                    ? 'linear-gradient(to right, transparent 0, black 32px, black calc(100% - 32px), transparent 100%)'
                    : canScrollLeft
                      ? 'linear-gradient(to right, transparent 0, black 32px, black 100%)'
                      : 'linear-gradient(to right, black 0, black calc(100% - 32px), transparent 100%)';
                return { maskImage: mask, WebkitMaskImage: mask };
              })()
            : undefined
        }
        className="pd-scrollbar-none flex gap-4 overflow-x-auto pb-1"
      >
        {children}
      </div>
    </div>
  );
}

export function DeskPage({
  onOpenDig,
  onOpenExplore,
  onOpenShelfTab,
  onOpenDownloads,
  onOpenLocalAlbum,
  onOpenLocalArtist,
  onOpenCatalogAlbum,
}: {
  onOpenDig: () => void;
  onOpenExplore?: () => void;
  onOpenShelfTab: (sub: 'collection' | 'wanted' | 'lab') => void;
  onOpenDownloads?: () => void;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenLocalArtist?: (id: number, seed?: ArtistDetailSeed) => void;
  onOpenCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
}) {
  const qc = useQueryClient();
  const { getHoverHandlers: getArtistHoverHandlers } = useArtistPrefetch();
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const setDrawerOpen = useDownloadsUiStore((s) => s.setDrawerOpen);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const theme = useUiPrefsStore((s) => s.theme);
  const homeSectionOrder = useUiPrefsStore((s) => s.homeSectionOrder);
  const homeSectionHidden = useUiPrefsStore((s) => s.homeSectionHidden);
  const homeRecentCols = useUiPrefsStore((s) => s.homeRecentCols);
  const setHomeRecentCols = useUiPrefsStore((s) => s.setHomeRecentCols);
  const adaptiveHomeOrder = useUiPrefsStore((s) => s.adaptiveHomeOrder);
  const isLight = theme === 'linen';
  const { data: jobs = [] } = useLiveDownloadJobs();
  const openFromReport = useCertificateModalStore((s) => s.openFromReport);
  const enqueueMut = useEnqueueDownloads();
  const [finishView, setFinishView] = useState<'incomplete' | 'discographies'>('incomplete');
  const [rotationSeed, setRotationSeed] = useState<number>(() => getSessionRotationSeed());
  const [currentHour, setCurrentHour] = useState<number>(() => new Date().getHours());
  const recentGridRef = useRef<HTMLDivElement | null>(null);
  const measuredRecentCols = useGridColumns(
    recentGridRef,
    homeRecentCols === 'compact' ? 6 : 5,
    homeRecentCols,
  );

  useEffect(() => {
    const syncHour = () => setCurrentHour(new Date().getHours());
    const id = window.setInterval(syncHour, 60_000);
    return () => window.clearInterval(id);
  }, []);

  const bumpRotationSeed = useCallback(() => {
    setRotationSeed((n) => {
      const next = (n + 1) % 10000;
      sessionRotationSeed = next;
      try {
        localStorage.setItem(HOME_ROTATION_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const { isLoading: statsLoading } = useQuery({
    queryKey: ['library', 'stats'],
    queryFn: api.getLibraryStats,
    staleTime: 1000 * 60 * 2,
  });
  const { data: recentAlbums = [], isLoading: albumsLoading } = useQuery({
    queryKey: ['library', 'albums', 'recent', 24],
    queryFn: () => api.getAlbums({ sort: 'recent', limit: 24 }),
    staleTime: 1000 * 60 * 2,
  });
  const { data: missing } = useQuery({
    queryKey: ['missing', 'summary'],
    queryFn: api.getMissingSummary,
    staleTime: 1000 * 60 * 5,
  });
  const { data: radar, isLoading: radarLoading } = useQuery({
    queryKey: ['radar', 'new-drops'],
    queryFn: api.getRadarDrops,
    staleTime: 1000 * 60 * 5,
  });
  const { data: shelvesData } = useQuery({
    queryKey: ['library', 'shelves'],
    queryFn: api.getLibraryShelves,
    staleTime: 1000 * 60 * 5,
  });
  const { data: statsOverview } = useQuery({
    queryKey: ['stats', 'overview', '30d'],
    queryFn: () => api.getStatsOverview('30d'),
    staleTime: 1000 * 60 * 10,
    retry: false,
  });
  const {
    data: recommendations,
    isLoading: recsLoading,
    isError: recsError,
  } = useQuery({
    queryKey: ['catalog', 'recommendations'],
    queryFn: () => api.getHomeRecommendations(false),
    staleTime: 1000 * 60 * 15,
    retry: false,
  });
  const needsExploreBackfill =
    !recsLoading &&
    (recommendations?.recommended?.length ?? 0) + (recommendations?.discography_gaps?.length ?? 0) < 14;
  const { data: exploreBackfill } = useQuery({
    queryKey: ['catalog', 'explore'],
    queryFn: () => api.getCatalogExplore(false),
    enabled: needsExploreBackfill,
    staleTime: 1000 * 60 * 15,
    retry: false,
  });

  const [recRefreshEpoch, setRecRefreshEpoch] = useState(0);
  const lastShownRecKeysRef = useRef<Set<string>>(new Set());

  const refreshRecsMut = useMutation({
    mutationFn: () => api.getHomeRecommendations(true),
    onSuccess: (res) => {
      qc.setQueryData(['catalog', 'recommendations'], res);
      qc.invalidateQueries({ queryKey: ['catalog', 'explore'] });
      setRecRefreshEpoch((n) => n + 1);
      bumpRotationSeed();
      pushToast({ title: 'Refreshed recommendations' });
    },
  });

  const refreshRadarMut = useMutation({
    mutationFn: api.refreshRadarDrops,
    onSuccess: (res) => {
      qc.setQueryData(['radar', 'new-drops'], res);
      pushToast({ title: 'Refreshed New Drops radar' });
    },
  });

  const dismissRadarMut = useMutation({
    mutationFn: api.dismissRadarDrop,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['radar', 'new-drops'] });
    },
  });

  const incompleteGroups = missing?.groups ?? [];
  const radarReleases = radar?.releases ?? [];
  const recommendedAlbums = recommendations?.recommended ?? [];
  const isAlbumOwned = useOwnedAlbumMatcher();
  const discographyGaps = recommendations?.discography_gaps ?? [];
  // Ensure Recommended For You always backfills to 12–16 diverse cards inside a scrollable rail
  const displayRecommended = useMemo(() => {
    const seen = new Set<string>();
    const pool: HomeRecommendationItem[] = [];
    const pushUnique = (item: HomeRecommendationItem) => {
      const k = `${item.provider}:${item.id}`;
      if (!seen.has(k)) {
        seen.add(k);
        pool.push(item);
      }
    };
    for (const item of [...recommendedAlbums, ...discographyGaps]) {
      pushUnique(item);
      if (pool.length >= 16) break;
    }
    if (pool.length < 16 && exploreBackfill) {
      for (const item of [
        ...(exploreBackfill.albums_for_you ?? []),
        ...(exploreBackfill.new_releases ?? []),
        ...(exploreBackfill.heavy_rotation ?? []),
        ...(exploreBackfill.discography_gaps ?? []),
      ]) {
        pushUnique(item);
        if (pool.length >= 16) break;
      }
    }
    if (pool.length < 16 && radarReleases.length > 0) {
      for (const rel of radarReleases) {
        pushUnique({
          provider: rel.provider,
          id: rel.id,
          title: rel.title,
          artist_id: rel.artist_id,
          artist_name: rel.artist_name,
          cover_url: rel.cover_url,
          release_date: rel.release_date,
          release_type: (rel.release_type as HomeRecommendationItem['release_type']) || 'album',
          track_count: rel.track_count,
          explicit: false,
          reason: `New release from ${rel.artist_name}`,
        });
        if (pool.length >= 16) break;
      }
    }
    if (recRefreshEpoch > 0 && pool.length > 5 && lastShownRecKeysRef.current.size > 0) {
      const prev = lastShownRecKeysRef.current;
      const fresh = pool.filter((item) => !prev.has(`${item.provider}:${item.id}`));
      const earlier = pool.filter((item) => prev.has(`${item.provider}:${item.id}`));
      const ordered = [...fresh, ...earlier].slice(0, 16);
      lastShownRecKeysRef.current = new Set(
        ordered.slice(0, 6).map((item) => `${item.provider}:${item.id}`),
      );
      return ordered;
    }
    const ordered = pool.slice(0, 16);
    lastShownRecKeysRef.current = new Set(
      ordered.slice(0, 6).map((item) => `${item.provider}:${item.id}`),
    );
    return ordered;
  }, [recommendedAlbums, discographyGaps, exploreBackfill, radarReleases, recRefreshEpoch]);
  const completedImports = useMemo(
    () => jobs.filter((j) => j.status === 'completed' && j.forensics_json).slice(0, 6),
    [jobs],
  );
  const effectiveFinishView: 'incomplete' | 'discographies' =
    incompleteGroups.length === 0 && discographyGaps.length > 0
      ? 'discographies'
      : discographyGaps.length === 0
        ? 'incomplete'
        : finishView;

  const grabCatalogRecommendation = async (item: HomeRecommendationItem) => {
    const albKey = albumOptimisticKey({
      catalogAlbumId: item.id,
      artist: item.artist_name,
      album: item.title,
    });
    try {
      const detail = await api.getCatalogAlbum(item.provider, item.id);
      const missingTracks = detail.tracks.filter((t) => !t.local_track_id);
      const targets = missingTracks.length > 0 ? missingTracks : detail.tracks;
      if (!targets.length) return;
      enqueueMut.mutate({
        items: targets.map((t) => ({
          target_artist: t.artist_name || item.artist_name,
          target_album: detail.album.title,
          target_track: t.title,
          target_track_number: t.track_number,
          target_disc_number: t.disc_number,
          target_duration_ms: t.duration_ms,
          target_isrc: t.isrc,
          catalog_album_id: detail.album.id,
          catalog_track_id: t.id,
          cover_url: detail.album.cover_url ?? item.cover_url,
        })),
        albumKey: albKey,
        toastTitle: `Grabbing ${targets.length} tracks`,
        toastSubtitle: `${item.artist_name} · ${item.title}`,
      });
    } catch (err) {
      pushToast({
        title: 'Could not load release tracks',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    }
  };

  const grabRadarRelease = async (rel: RadarRelease) => {
    const albKey = albumOptimisticKey({
      catalogAlbumId: rel.id,
      artist: rel.artist_name,
      album: rel.title,
    });
    try {
      const detail = await api.getCatalogAlbum(rel.provider, rel.id);
      const missingTracks = detail.tracks.filter((t) => !t.local_track_id);
      const targets = missingTracks.length > 0 ? missingTracks : detail.tracks;
      if (!targets.length) return;
      enqueueMut.mutate({
        items: targets.map((t) => ({
          target_artist: t.artist_name || rel.artist_name,
          target_album: detail.album.title,
          target_track: t.title,
          target_track_number: t.track_number,
          target_disc_number: t.disc_number,
          target_duration_ms: t.duration_ms,
          target_isrc: t.isrc,
          catalog_album_id: detail.album.id,
          catalog_track_id: t.id,
          cover_url: detail.album.cover_url ?? rel.cover_url,
        })),
        albumKey: albKey,
        toastTitle: `Grabbing ${targets.length} tracks`,
        toastSubtitle: `${rel.artist_name} · ${rel.title}`,
      });
    } catch (err) {
      pushToast({
        title: 'Could not queue release',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    }
  };

  const grabPack = (group: MissingAlbumGroup) => {
    const albKey = albumOptimisticKey({
      catalogAlbumId: group.catalog_album_id,
      artist: group.artist_name,
      album: group.album_title,
    });
    enqueueMut.mutate({
      items: group.tracks.map((t) => ({
        target_artist: t.artist_name,
        target_album: group.album_title,
        target_track: t.title,
        target_track_number: t.track_number,
        target_disc_number: t.disc_number,
        target_duration_ms: t.duration_ms,
        target_isrc: t.isrc,
        catalog_album_id: group.catalog_album_id,
        catalog_track_id: t.catalog_track_id,
        cover_url: group.cover_url,
        replace_local_track_id: t.replace_local_track_id,
      })),
      albumKey: albKey,
      toastTitle: `Hunting ${group.tracks.length}-track pack`,
      toastSubtitle: `${group.artist_name} · ${group.album_title}`,
    });
  };

  // Build the 5-template editorial Highlights rail via the strict mixing & diversity engine
  const heroCards = useMemo<HeroCardData[]>(() => {
    const newDrops: HeroCardData[] = radarReleases.slice(0, 6).map((rel) => ({
      id: `drop-${rel.id}`,
      template: 'new_drop',
      eyebrow:
        rel.days_ago === 0
          ? 'OUT TODAY'
          : `${rel.days_ago} ${rel.days_ago === 1 ? 'day' : 'days'} ago`,
      title: rel.title,
      subtitle: `${rel.artist_name} · ${rel.release_type}`,
      coverUrl: rel.cover_url,
      toneVar: 'var(--pd-accent)',
      newDrop: {
        provider: rel.provider,
        releaseId: rel.id,
        releaseType: rel.release_type,
        daysAgo: rel.days_ago,
      },
    }));

    const actionable: HeroCardData[] = [...incompleteGroups]
      .sort((a, b) => a.tracks.length - b.tracks.length)
      .slice(0, 5)
      .map((group) => ({
        id: `actionable-${group.catalog_album_id}`,
        template: 'actionable',
        eyebrow: `${group.tracks.length} track${group.tracks.length === 1 ? '' : 's'} left`,
        title: group.album_title,
        subtitle: `${group.artist_name} · ${group.owned_count}/${group.total_count} owned`,
        coverUrl: group.local_album_id
          ? mediaUrl(`/api/v1/artwork/album/${group.local_album_id}?size=320`)
          : group.cover_url,
        coverFallback: group.cover_url,
        toneVar: 'var(--pd-ok)',
        actionable: {
          catalogAlbumId: group.catalog_album_id,
          localAlbumId: group.local_album_id,
          ownedCount: group.owned_count,
          totalCount: group.total_count,
          missingCount: group.tracks.length,
        },
      }));

    const anniversary: HeroCardData[] = (shelvesData?.on_this_day ?? []).slice(0, 5).map((otd, i) => {
      const secondaryAlbum = recentAlbums.find((a) => a.id !== otd.album_id) ?? recentAlbums[i];
      return {
        id: `otd-${otd.album_id}`,
        template: 'anniversary',
        eyebrow: `${otd.years_ago} ${otd.years_ago === 1 ? 'year' : 'years'} today`,
        title: otd.title,
        subtitle: `${otd.artist_name} · Released ${otd.release_year}`,
        coverUrl: mediaUrl(`/api/v1/artwork/album/${otd.album_id}?size=320`),
        coverFallback: otd.cover_url,
        toneVar: 'var(--pd-hires)',
        anniversary: {
          albumId: otd.album_id,
          yearsAgo: otd.years_ago,
          releaseYear: otd.release_year,
          secondaryCoverUrl: secondaryAlbum
            ? mediaUrl(`/api/v1/artwork/album/${secondaryAlbum.id}?size=320`)
            : otd.cover_url,
        },
      };
    });

    const rising: HeroCardData[] = (statsOverview?.listening?.rising_obsessions ?? [])
      .filter((obs) => obs.velocity_pct > 0)
      .slice(0, 5)
      .map((obs) => {
        const artistAlbum = recentAlbums.find(
          (a) =>
            (obs.local_artist_id != null && a.artist_id === obs.local_artist_id) ||
            a.artist_name.toLowerCase() === obs.artist_name.toLowerCase(),
        );
        return {
          id: `rising-${obs.artist_key}`,
          template: 'rising_obsession',
          eyebrow: `+${Math.round(obs.velocity_pct)}%`,
          title: obs.artist_name,
          subtitle: `${obs.plays_14d} plays in 14 days`,
          coverUrl:
            obs.local_artist_id != null
              ? mediaUrl(`/api/v1/artwork/artist/${obs.local_artist_id}?size=320`)
              : artistAlbum
                ? mediaUrl(`/api/v1/artwork/album/${artistAlbum.id}?size=320`)
                : null,
          coverFallback: artistAlbum
            ? mediaUrl(`/api/v1/artwork/album/${artistAlbum.id}?size=320`) ?? artistAlbum.cover_url
            : null,
          toneVar: 'var(--pd-accent)',
          rising: {
            artistName: obs.artist_name,
            localArtistId: obs.local_artist_id,
            velocityPct: obs.velocity_pct,
            plays14d: obs.plays_14d,
          },
        };
      });

    const hiresMasters = recentAlbums.filter((a) => a.hires_count > 0 && a.mp3_count === 0);
    const losslessMasters = recentAlbums.filter(
      (a) => a.hires_count === 0 && a.flac_count > 0 && a.mp3_count === 0,
    );
    const vaultSource =
      hiresMasters.length > 0
        ? [...hiresMasters, ...losslessMasters]
        : losslessMasters.length > 0
          ? losslessMasters
          : recentAlbums;
    const libraryAvgDr14 = statsOverview?.collector?.sonic_averages?.avg_dr14 ?? null;
    const libraryAvgLufs = statsOverview?.collector?.sonic_averages?.avg_lufs ?? null;

    const vault: HeroCardData[] = vaultSource.slice(0, 6).map((alb) => {
      const isHiRes = alb.hires_count > 0;
      return {
        id: `vault-${alb.id}`,
        template: 'vault_spotlight',
        eyebrow: isHiRes ? 'Verified Master' : 'Vault Master',
        title: alb.title,
        subtitle: `${alb.artist_name} · ${alb.effective_owned_tracks} tracks`,
        coverUrl: mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`),
        coverFallback: alb.cover_url,
        toneVar: isHiRes ? 'var(--pd-hires)' : 'var(--pd-ok)',
        vault: {
          albumId: alb.id,
          isHiRes,
          avgDr14: alb.avg_dr14 ?? libraryAvgDr14,
          avgLufs: alb.avg_lufs ?? libraryAvgLufs,
          qualitySummary: alb.quality_summary,
          trackCount: alb.effective_owned_tracks,
        },
      };
    });

    const pools: HeroCandidatePools = {
      newDrops,
      actionable,
      anniversary,
      rising,
      vault,
    };

    return mixHeroHighlights(pools, { maxCards: 5, rotationSeed });
  }, [
    radarReleases,
    incompleteGroups,
    shelvesData?.on_this_day,
    statsOverview?.listening?.rising_obsessions,
    statsOverview?.collector?.sonic_averages?.avg_dr14,
    statsOverview?.collector?.sonic_averages?.avg_lufs,
    recentAlbums,
    rotationSeed,
  ]);

  const missingGroupById = useMemo(
    () => new Map(incompleteGroups.map((g) => [g.catalog_album_id, g])),
    [incompleteGroups],
  );
  const radarReleaseById = useMemo(
    () => new Map(radarReleases.map((r) => [r.id, r])),
    [radarReleases],
  );

  const visibleSections = useMemo(
    () =>
      getAdaptiveHomeSectionOrder(
        homeSectionOrder,
        homeSectionHidden,
        adaptiveHomeOrder,
        currentHour,
      ),
    [homeSectionOrder, homeSectionHidden, adaptiveHomeOrder, currentHour],
  );

  if (statsLoading && albumsLoading) {
    return (
      <div className="space-y-8">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-[220px] w-full" radius="xl" />
          ))}
        </div>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="space-y-2">
              <Skeleton className="aspect-square w-full" radius="md" />
              <Skeleton className="h-3.5 w-3/4" radius="sm" />
              <Skeleton className="h-3 w-1/2" radius="sm" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  const recentGridClass =
    homeRecentCols === 'compact'
      ? 'grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-8'
      : 'grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6';

  const recentVisibleCount = computeZeroOrphanCount(
    recentAlbums.length,
    measuredRecentCols,
    homeRecentCols === 'compact' ? 24 : 15,
  );

  const renderSection = (sectionId: string) => {
    if (sectionId === 'highlights') {
      if (heroCards.length === 0) return null;
      return (
        <section key="highlights" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Highlights</h2>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Fresh drops, anniversaries, rising obsessions, and picks from your vault.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <IconButton
                size="sm"
                variant="ghost"
                icon="refresh"
                label="Rotate highlights"
                onClick={bumpRotationSeed}
              />
              <Button variant="ghost" size="sm" icon="search" onClick={onOpenDig}>
                Find music
              </Button>
            </div>
          </div>

          <HorizontalRail itemCount={heroCards.length}>
            {heroCards.map((card) => {
              const actionGroup = card.actionable
                ? missingGroupById.get(card.actionable.catalogAlbumId)
                : undefined;
              const dropRelease = card.newDrop
                ? radarReleaseById.get(card.newDrop.releaseId)
                : undefined;

              const isQueued = actionGroup
                ? (() => {
                    const albumJobs = findJobsForAlbum(jobs, {
                      catalogAlbumId: actionGroup.catalog_album_id,
                      artist: actionGroup.artist_name,
                      album: actionGroup.album_title,
                    });
                    const albKey = albumOptimisticKey({
                      catalogAlbumId: actionGroup.catalog_album_id,
                      artist: actionGroup.artist_name,
                      album: actionGroup.album_title,
                    });
                    return (
                      Boolean(optimisticKeys[albKey]) ||
                      albumJobs.some(
                        (j) =>
                          j.status === 'queued' ||
                          j.status === 'searching' ||
                          j.status === 'downloading' ||
                          j.status === 'verifying' ||
                          j.status === 'importing',
                      )
                    );
                  })()
                : false;

              const handleCardClick = () => {
                if (card.anniversary) {
                  onOpenLocalAlbum(card.anniversary.albumId);
                } else if (card.vault) {
                  onOpenLocalAlbum(card.vault.albumId);
                } else if (card.actionable) {
                  onOpenCatalogAlbum(
                    'deezer',
                    card.actionable.catalogAlbumId,
                    card.actionable.localAlbumId,
                  );
                } else if (card.rising) {
                  if (card.rising.localArtistId != null && onOpenLocalArtist) {
                    onOpenLocalArtist(card.rising.localArtistId, {
                      name: card.rising.artistName,
                    });
                  } else {
                    onOpenDig();
                  }
                } else if (card.newDrop) {
                  onOpenCatalogAlbum(card.newDrop.provider, card.newDrop.releaseId);
                }
              };

              const menuItems: ContextMenuEntry[] = (() => {
                if (card.newDrop && dropRelease) {
                  return [
                    {
                      label: 'Open Release',
                      icon: 'album',
                      onSelect: () => onOpenCatalogAlbum(dropRelease.provider, dropRelease.id),
                    },
                    {
                      label: 'Grab Release',
                      icon: 'download',
                      onSelect: () => void grabRadarRelease(dropRelease),
                    },
                    {
                      label: 'Refresh Radar',
                      icon: 'refresh',
                      onSelect: () => refreshRadarMut.mutate(),
                    },
                    { type: 'separator' },
                    {
                      label: 'Dismiss Drop',
                      icon: 'close',
                      danger: true,
                      onSelect: () => dismissRadarMut.mutate(dropRelease.id),
                    },
                  ];
                }
                if (card.actionable && actionGroup) {
                  return [
                    {
                      label: 'Open Album',
                      icon: 'album',
                      onSelect: () =>
                        onOpenCatalogAlbum(
                          'deezer',
                          actionGroup.catalog_album_id,
                          actionGroup.local_album_id,
                        ),
                    },
                    {
                      label: `Grab ${actionGroup.tracks.length} Missing`,
                      icon: 'download',
                      onSelect: () => grabPack(actionGroup),
                    },
                    {
                      label: 'Open Wanted Queue',
                      icon: 'checklist',
                      onSelect: () => onOpenShelfTab('wanted'),
                    },
                  ];
                }
                if (card.anniversary) {
                  return [
                    {
                      label: 'Open Album',
                      icon: 'album',
                      onSelect: () => onOpenLocalAlbum(card.anniversary!.albumId),
                    },
                    {
                      label: 'Copy Album Title',
                      icon: 'content_copy',
                      onSelect: () => void copyTextWithToast(card.title, 'Copied album title'),
                    },
                  ];
                }
                if (card.vault) {
                  return [
                    {
                      label: 'Open Album',
                      icon: 'album',
                      onSelect: () => onOpenLocalAlbum(card.vault!.albumId),
                    },
                    {
                      label: 'Copy Album Title',
                      icon: 'content_copy',
                      onSelect: () => void copyTextWithToast(card.title, 'Copied album title'),
                    },
                    ...(!isNativeMobile()
                      ? [
                          { type: 'separator' as const },
                          {
                            label: 'Reveal in Explorer',
                            icon: 'folder_open',
                            onSelect: () => {
                              void api
                                .revealInExplorer({ album_id: card.vault!.albumId })
                                .catch((err) =>
                                  pushToast({
                                    title: 'Could not open Explorer',
                                    subtitle: (err as Error).message,
                                    tone: 'error',
                                  }),
                                );
                            },
                          },
                        ]
                      : []),
                  ];
                }
                return [
                  {
                    label: 'Open Artist',
                    icon: 'person',
                    onSelect: handleCardClick,
                  },
                ];
              })();

              return (
                <HomeHeroCard
                  key={card.id}
                  card={card}
                  isLight={isLight}
                  studioTelemetry={studioTelemetry}
                  variant="desktop"
                  isQueued={isQueued}
                  onCardClick={handleCardClick}
                  onGrabMissing={
                    actionGroup
                      ? () => {
                          if (isQueued) {
                            if (onOpenDownloads) onOpenDownloads();
                            else setDrawerOpen(true);
                          } else {
                            grabPack(actionGroup);
                          }
                        }
                      : undefined
                  }
                  menuItems={menuItems}
                />
              );
            })}
          </HorizontalRail>
        </section>
      );
    }

    if (sectionId === 'recent') {
      return (
        <section key="recent" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Recently Added</h2>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Newest records in your library.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Segmented<'standard' | 'compact'>
                size="sm"
                aria-label="Recently Added grid density"
                value={homeRecentCols === 'compact' ? 'compact' : 'standard'}
                onChange={setHomeRecentCols}
                options={[
                  {
                    value: 'standard',
                    icon: 'grid_view',
                    tooltip: 'Standard grid',
                    ariaLabel: 'Standard grid',
                  },
                  {
                    value: 'compact',
                    icon: 'apps',
                    tooltip: 'Compact grid',
                    ariaLabel: 'Compact grid',
                  },
                ]}
              />
              <Button
                variant="ghost"
                size="sm"
                iconRight="arrow_forward"
                onClick={() => onOpenShelfTab('collection')}
              >
                See all
              </Button>
            </div>
          </div>

          {recentAlbums.length === 0 ? (
            <EmptyState
              icon="album"
              title="Your library is empty"
              description="Open Library to scan your music folders or dig for new releases."
              action={
                <Button variant="primary" size="md" icon="search" onClick={onOpenDig}>
                  Search Catalog
                </Button>
              }
            />
          ) : (
            <div ref={recentGridRef} data-recent-grid="true" className={recentGridClass}>
              {recentAlbums.slice(0, recentVisibleCount).map((alb) => {
                const isLossy = alb.mp3_count > 0 && alb.flac_count === 0;
                return (
                  <button
                    key={alb.id}
                    type="button"
                    {...getArtistHoverHandlers({
                      localArtistId: alb.artist_id,
                      artistName: alb.artist_name,
                    })}
                    onClick={() =>
                      onOpenLocalAlbum(alb.id, {
                        title: alb.title,
                        artistName: alb.artist_name,
                        coverUrl: mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`) ?? alb.cover_url,
                        year: alb.release_year ? String(alb.release_year) : null,
                        releaseType: alb.release_type,
                        trackCount: alb.expected_tracks ?? alb.effective_owned_tracks,
                      })
                    }
                    onContextMenu={(e) =>
                      openCrateContextMenu(
                        e,
                        [
                          {
                            label: 'Open Album',
                            icon: 'album',
                            onSelect: () => onOpenLocalAlbum(alb.id),
                          },
                          { type: 'separator' },
                          {
                            label: 'Copy Album Title',
                            icon: 'content_copy',
                            onSelect: () =>
                              void copyTextWithToast(
                                `${alb.artist_name} — ${alb.title}`,
                                'Copied album title',
                              ),
                          },
                          ...(alb.folder_path
                            ? [
                                {
                                  label: 'Copy Folder Path',
                                  icon: 'content_copy',
                                  onSelect: () =>
                                    void copyTextWithToast(alb.folder_path, 'Copied folder path'),
                                },
                              ]
                            : []),
                          ...(!isNativeMobile()
                            ? [
                                { type: 'separator' as const },
                                {
                                  label: 'Reveal in Explorer',
                                  icon: 'folder_open',
                                  onSelect: () => {
                                    void api.revealInExplorer({ album_id: alb.id }).catch((err) =>
                                      pushToast({
                                        title: 'Could not open Explorer',
                                        subtitle: (err as Error).message,
                                        tone: 'error',
                                      }),
                                    );
                                  },
                                },
                              ]
                            : []),
                        ],
                        alb.title,
                      )
                    }
                    style={{ borderRadius: 'var(--r-lg)' }}
                    className="pd-press group flex min-w-0 flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)]"
                  >
                    <div
                      style={{ borderRadius: 'var(--r-sm)' }}
                      className="relative aspect-square w-full overflow-hidden bg-[var(--pd-surface-2)]"
                    >
                      <LiveCardCover
                        localAlbumId={alb.id}
                        artist={alb.artist_name}
                        album={alb.title}
                        src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`)}
                        fallbackSrc={alb.cover_url}
                        alt={alb.title}
                        radius="sm"
                        className="pd-cover-zoom h-full w-full object-cover"
                      />
                      {/* Layer 1: Only actionable states speak; Layer 3: Studio Telemetry */}
                      {isLossy ? (
                        <span className="absolute bottom-2 right-2">
                          <Badge tone="warn">Upgrade</Badge>
                        </span>
                      ) : studioTelemetry && alb.quality_summary ? (
                        <span className="absolute bottom-2 right-2">
                          <Badge tone={alb.hires_count > 0 ? 'hires' : 'ok'}>
                            {alb.quality_summary}
                          </Badge>
                        </span>
                      ) : null}
                    </div>
                    <p className="pd-body-md mt-2.5 w-full truncate font-medium text-[var(--pd-ink-1)]">
                      {alb.title}
                    </p>
                    <p className="pd-caption w-full truncate text-[var(--pd-ink-2)]">
                      {alb.artist_name}
                    </p>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      );
    }

    if (sectionId === 'recommended') {
      if (!(displayRecommended.length > 0 || (recsLoading && !recsError && recentAlbums.length > 0))) {
        return null;
      }
      return (
        <section key="recommended" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Recommended For You</h2>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Personalized discovery from your listening rotation and collection.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <IconButton
                size="sm"
                variant="ghost"
                icon="refresh"
                label="Refresh recommendations"
                disabled={refreshRecsMut.isPending}
                iconClassName={refreshRecsMut.isPending ? 'animate-spin' : undefined}
                onClick={() => refreshRecsMut.mutate()}
              />
              <Button
                variant="ghost"
                size="sm"
                iconRight="arrow_forward"
                onClick={onOpenExplore ?? onOpenDig}
              >
                See more
              </Button>
            </div>
          </div>

          {recsLoading && displayRecommended.length === 0 ? (
            <div className="flex gap-4 overflow-hidden">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="min-w-[184px] flex-1 space-y-2">
                  <Skeleton className="aspect-square w-full" radius="md" />
                  <Skeleton className="h-3.5 w-3/4" radius="sm" />
                  <Skeleton className="h-3 w-1/2" radius="sm" />
                </div>
              ))}
            </div>
          ) : (
            <HorizontalRail itemCount={displayRecommended.length}>
              {displayRecommended.map((item) => {
                const albumJobs = findJobsForAlbum(jobs, {
                  catalogAlbumId: item.id,
                  artist: item.artist_name,
                  album: item.title,
                });
                const albKey = albumOptimisticKey({
                  catalogAlbumId: item.id,
                  artist: item.artist_name,
                  album: item.title,
                });
                const isQueued =
                  Boolean(optimisticKeys[albKey]) ||
                  albumJobs.some(
                    (j) =>
                      j.status === 'queued' ||
                      j.status === 'searching' ||
                      j.status === 'downloading' ||
                      j.status === 'verifying' ||
                      j.status === 'importing',
                  );
                const itemSeed: AlbumDetailSeed = {
                  title: item.title,
                  artistName: item.artist_name,
                  coverUrl: item.cover_url,
                  year: item.release_date ? item.release_date.slice(0, 4) : null,
                  releaseType: item.release_type,
                  trackCount: item.track_count,
                };

                return (
                  <div
                    key={`${item.provider}-${item.id}`}
                    {...getArtistHoverHandlers({
                      provider: item.provider,
                      catalogId: item.artist_id,
                      artistName: item.artist_name,
                    })}
                    style={{ borderRadius: 'var(--r-lg)' }}
                    onContextMenu={(e) =>
                      openCrateContextMenu(
                        e,
                        [
                          {
                            label: 'Open Release',
                            icon: 'album',
                            onSelect: () => onOpenCatalogAlbum(item.provider, item.id, null, itemSeed),
                          },
                          {
                            label: 'Grab Release',
                            icon: 'download',
                            onSelect: () => void grabCatalogRecommendation(item),
                          },
                          { type: 'separator' },
                          {
                            label: 'Copy Album Title',
                            icon: 'content_copy',
                            onSelect: () =>
                              void copyTextWithToast(
                                `${item.artist_name} — ${item.title}`,
                                'Copied album title',
                              ),
                          },
                        ],
                        item.title,
                      )
                    }
                    className="group flex min-w-[184px] flex-1 max-w-[236px] shrink-0 flex-col justify-between gap-2.5 overflow-hidden p-2 transition-colors hover:bg-[var(--pd-surface-2)]"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenCatalogAlbum(item.provider, item.id, null, itemSeed)}
                      className="flex min-w-0 cursor-pointer flex-col text-left"
                    >
                      <div
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="relative aspect-square w-full overflow-hidden bg-[var(--pd-surface-2)]"
                      >
                        <LiveCardCover
                          artist={item.artist_name}
                          album={item.title}
                          src={item.cover_url}
                          alt={item.title}
                          radius="sm"
                          className="pd-cover-zoom h-full w-full object-cover"
                        />
                        {isAlbumOwned(item) && <OwnedCoverBadge />}
                      </div>
                      <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                        {item.title}
                      </p>
                      <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                        {item.artist_name}
                        {item.release_date ? ` · ${item.release_date.slice(0, 4)}` : ''}
                      </p>
                      <p className="pd-micro mt-1 truncate text-[var(--pd-ink-3)]">{item.reason}</p>
                    </button>

                    <Button
                      size="sm"
                      variant="secondary"
                      fullWidth
                      icon={isQueued ? 'downloading' : 'download'}
                      onClick={() => {
                        if (isQueued) {
                          if (onOpenDownloads) onOpenDownloads();
                          else setDrawerOpen(true);
                        } else {
                          void grabCatalogRecommendation(item);
                        }
                      }}
                    >
                      {isQueued ? 'Hunting…' : 'Grab'}
                    </Button>
                  </div>
                );
              })}
            </HorizontalRail>
          )}
        </section>
      );
    }

    if (sectionId === 'finish') {
      return (
        <section key="finish" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                {effectiveFinishView === 'discographies'
                  ? 'Complete Your Discographies'
                  : 'Finish These Records'}
              </h2>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                {effectiveFinishView === 'discographies'
                  ? 'Missing official releases from your top library artists.'
                  : 'Incomplete albums ready for 1-click completion.'}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {incompleteGroups.length > 0 && discographyGaps.length > 0 && (
                <Segmented<'incomplete' | 'discographies'>
                  size="sm"
                  value={effectiveFinishView}
                  onChange={setFinishView}
                  options={[
                    { value: 'incomplete', label: `Incomplete (${incompleteGroups.length})` },
                    { value: 'discographies', label: `Discographies (${discographyGaps.length})` },
                  ]}
                />
              )}
              <Button
                variant="ghost"
                size="sm"
                iconRight="arrow_forward"
                onClick={() => onOpenShelfTab('wanted')}
              >
                See all
              </Button>
            </div>
          </div>

          {incompleteGroups.length === 0 && discographyGaps.length === 0 ? (
            <Card radius="xl" padding="lg" className="flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <Icon name="check_circle" size={22} filled style={{ color: 'var(--pd-ok)' }} />
                <div>
                  <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">
                    All tracked records are complete
                  </p>
                  <p className="pd-caption text-[var(--pd-ink-2)]">
                    Search the catalog to discover and hunt new releases.
                  </p>
                </div>
              </div>
              <Button variant="secondary" size="md" icon="search" onClick={onOpenDig}>
                Search Catalog
              </Button>
            </Card>
          ) : effectiveFinishView === 'discographies' ? (
            <HorizontalRail itemCount={discographyGaps.length}>
              {discographyGaps.map((item) => {
                const albumJobs = findJobsForAlbum(jobs, {
                  catalogAlbumId: item.id,
                  artist: item.artist_name,
                  album: item.title,
                });
                const albKey = albumOptimisticKey({
                  catalogAlbumId: item.id,
                  artist: item.artist_name,
                  album: item.title,
                });
                const isQueued =
                  Boolean(optimisticKeys[albKey]) ||
                  albumJobs.some(
                    (j) =>
                      j.status === 'queued' ||
                      j.status === 'searching' ||
                      j.status === 'downloading' ||
                      j.status === 'verifying' ||
                      j.status === 'importing',
                  );
                const year = item.release_date ? item.release_date.slice(0, 4) : null;

                return (
                  <Card
                    key={`${item.provider}-${item.id}`}
                    radius="lg"
                    padding="md"
                    {...getArtistHoverHandlers({
                      provider: item.provider,
                      catalogId: item.artist_id,
                      artistName: item.artist_name,
                    })}
                    onContextMenu={(e) =>
                      openCrateContextMenu(
                        e,
                        [
                          {
                            label: 'Open Release',
                            icon: 'album',
                            onSelect: () => onOpenCatalogAlbum(item.provider, item.id),
                          },
                          {
                            label: 'Grab Release',
                            icon: 'download',
                            onSelect: () => void grabCatalogRecommendation(item),
                          },
                          { type: 'separator' },
                          {
                            label: 'Copy Album Title',
                            icon: 'content_copy',
                            onSelect: () =>
                              void copyTextWithToast(
                                `${item.artist_name} — ${item.title}`,
                                'Copied album title',
                              ),
                          },
                        ],
                        item.title,
                      )
                    }
                    className="flex w-[300px] shrink-0 flex-col justify-between gap-4"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenCatalogAlbum(item.provider, item.id)}
                      className="flex cursor-pointer items-center gap-3.5 text-left"
                    >
                      <div
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="h-14 w-14 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
                      >
                        <CoverImage
                          src={item.cover_url}
                          alt={item.title}
                          radius="sm"
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                          {item.title}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {item.artist_name}
                        </p>
                        <p className="pd-micro pd-tabular mt-1 text-[var(--pd-accent)]">
                          {[
                            item.release_type === 'ep' ? 'EP' : 'Album',
                            year,
                            item.track_count ? `${item.track_count} tracks` : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </p>
                      </div>
                    </button>

                    <Button
                      size="sm"
                      variant="secondary"
                      fullWidth
                      icon={isQueued ? 'downloading' : 'download'}
                      onClick={() => {
                        if (isQueued) {
                          if (onOpenDownloads) onOpenDownloads();
                          else setDrawerOpen(true);
                        } else {
                          void grabCatalogRecommendation(item);
                        }
                      }}
                    >
                      {isQueued ? 'Hunting…' : 'Grab Release'}
                    </Button>
                  </Card>
                );
              })}
            </HorizontalRail>
          ) : (
            <HorizontalRail itemCount={incompleteGroups.length}>
              {incompleteGroups.slice(0, 10).map((group) => {
                const albumJobs = findJobsForAlbum(jobs, {
                  catalogAlbumId: group.catalog_album_id,
                  artist: group.artist_name,
                  album: group.album_title,
                });
                const albKey = albumOptimisticKey({
                  catalogAlbumId: group.catalog_album_id,
                  artist: group.artist_name,
                  album: group.album_title,
                });
                const isQueued =
                  Boolean(optimisticKeys[albKey]) ||
                  albumJobs.some(
                    (j) =>
                      j.status === 'queued' ||
                      j.status === 'searching' ||
                      j.status === 'downloading' ||
                      j.status === 'verifying' ||
                      j.status === 'importing',
                  );

                return (
                  <Card
                    key={group.catalog_album_id}
                    radius="lg"
                    padding="md"
                    onContextMenu={(e) =>
                      openCrateContextMenu(
                        e,
                        [
                          {
                            label: 'Open Album',
                            icon: 'album',
                            onSelect: () =>
                              onOpenCatalogAlbum(
                                'deezer',
                                group.catalog_album_id,
                                group.local_album_id,
                              ),
                          },
                          {
                            label: `Grab ${group.tracks.length} Missing`,
                            icon: 'download',
                            onSelect: () => grabPack(group),
                          },
                          { type: 'separator' },
                          {
                            label: 'Copy Album Title',
                            icon: 'content_copy',
                            onSelect: () =>
                              void copyTextWithToast(
                                `${group.artist_name} — ${group.album_title}`,
                                'Copied album title',
                              ),
                          },
                        ],
                        group.album_title,
                      )
                    }
                    className="flex w-[300px] shrink-0 flex-col justify-between gap-4"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        onOpenCatalogAlbum('deezer', group.catalog_album_id, group.local_album_id)
                      }
                      className="flex cursor-pointer items-center gap-3.5 text-left"
                    >
                      <div
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="h-14 w-14 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
                      >
                        <CoverImage
                          src={group.cover_url}
                          alt={group.album_title}
                          radius="sm"
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                          {group.album_title}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {group.artist_name}
                        </p>
                        <p className="pd-micro pd-tabular mt-1 text-[var(--pd-accent)]">
                          {group.tracks.length} missing · {group.owned_count}/{group.total_count}{' '}
                          owned
                        </p>
                      </div>
                    </button>

                    <Button
                      size="sm"
                      variant="secondary"
                      fullWidth
                      icon={isQueued ? 'downloading' : 'download'}
                      onClick={() => {
                        if (isQueued) {
                          if (onOpenDownloads) onOpenDownloads();
                          else setDrawerOpen(true);
                        } else {
                          grabPack(group);
                        }
                      }}
                    >
                      {isQueued ? 'Hunting…' : `Grab ${group.tracks.length} Missing`}
                    </Button>
                  </Card>
                );
              })}

              {/* Trailing See all N card */}
              <button
                type="button"
                onClick={() => onOpenShelfTab('wanted')}
                style={{
                  borderRadius: 'var(--r-lg)',
                }}
                className="pd-press flex w-[180px] shrink-0 cursor-pointer flex-col items-center justify-center gap-2 bg-[var(--pd-surface-2)] p-5 text-center transition-colors hover:bg-[var(--pd-surface-3)]"
              >
                <span
                  style={{
                    borderRadius: 'var(--r-pill)',
                    backgroundColor: 'var(--pd-surface-3)',
                  }}
                  className="flex h-10 w-10 items-center justify-center text-[var(--pd-ink-1)]"
                >
                  <Icon name="arrow_forward" size={20} />
                </span>
                <span className="pd-body-sm pd-tabular font-semibold text-[var(--pd-ink-1)]">
                  See all {incompleteGroups.length}
                </span>
                <span className="pd-caption text-[var(--pd-ink-2)]">Open Wanted</span>
              </button>
            </HorizontalRail>
          )}
        </section>
      );
    }

    if (sectionId === 'drops') {
      return (
        <section key="drops" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Icon name="podcasts" size={20} style={{ color: 'var(--pd-accent)' }} />
              <div>
                <h2 className="pd-heading-sm pd-tabular text-[var(--pd-ink-1)]">
                  {radarReleases.length > 0 ? `New Drops (${radarReleases.length})` : 'New Drops'}
                </h2>
                <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                  {(radar?.followed_artists ?? 0) > 0
                    ? 'Recent releases from artists you follow.'
                    : 'Recent releases from artists in your library.'}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <IconButton
                size="sm"
                variant="ghost"
                icon="refresh"
                label="Refresh New Drops"
                disabled={refreshRadarMut.isPending}
                iconClassName={refreshRadarMut.isPending ? 'animate-spin' : undefined}
                onClick={() => refreshRadarMut.mutate()}
              />
            </div>
          </div>

          {radarLoading && radarReleases.length === 0 ? (
            <div className="flex gap-4 overflow-hidden">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="w-[184px] shrink-0 space-y-2">
                  <Skeleton className="aspect-square w-full" radius="md" />
                  <Skeleton className="h-3.5 w-3/4" radius="sm" />
                  <Skeleton className="h-3 w-1/2" radius="sm" />
                </div>
              ))}
            </div>
          ) : radarReleases.length === 0 ? (
            <Card radius="xl" padding="lg" className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <Icon name="podcasts" size={22} style={{ color: 'var(--pd-accent)' }} />
                <div>
                  <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">
                    {(radar?.followed_artists ?? 0) > 0
                      ? 'All caught up on new drops'
                      : 'No recent drops found yet'}
                  </p>
                  <p className="pd-caption text-[var(--pd-ink-2)]">
                    {(radar?.followed_artists ?? 0) > 0
                      ? `Tracking ${radar?.followed_artists} followed artists for releases from the last 90 days.`
                      : 'Follow artists in your library or catalog to catch every new release here.'}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  size="md"
                  icon="refresh"
                  loading={refreshRadarMut.isPending}
                  onClick={() => refreshRadarMut.mutate()}
                >
                  Check Radar
                </Button>
                <Button variant="secondary" size="md" icon="search" onClick={onOpenDig}>
                  Find Artists
                </Button>
              </div>
            </Card>
          ) : (
            <HorizontalRail itemCount={radarReleases.length}>
              {radarReleases.map((rel) => (
                <div
                  key={`${rel.provider}-${rel.id}`}
                  {...getArtistHoverHandlers({
                    provider: rel.provider,
                    catalogId: rel.artist_id,
                    localArtistId: rel.local_artist_id,
                    artistName: rel.artist_name,
                  })}
                  style={{ borderRadius: 'var(--r-lg)' }}
                  onContextMenu={(e) =>
                    openCrateContextMenu(
                      e,
                      [
                        {
                          label: 'Open Release',
                          icon: 'album',
                          onSelect: () => onOpenCatalogAlbum(rel.provider, rel.id),
                        },
                        {
                          label: 'Grab Release',
                          icon: 'download',
                          onSelect: () => void grabRadarRelease(rel),
                        },
                        { type: 'separator' },
                        {
                          label: 'Dismiss Drop',
                          icon: 'close',
                          danger: true,
                          onSelect: () => dismissRadarMut.mutate(rel.id),
                        },
                      ],
                      rel.title,
                    )
                  }
                  className="group relative flex w-[188px] shrink-0 flex-col justify-between gap-2.5 overflow-hidden p-2 transition-colors hover:bg-[var(--pd-surface-2)]"
                >
                  <button
                    type="button"
                    onClick={() => onOpenCatalogAlbum(rel.provider, rel.id)}
                    className="flex min-w-0 cursor-pointer flex-col text-left"
                  >
                    <div
                      style={{ borderRadius: 'var(--r-sm)' }}
                      className="relative aspect-square w-full overflow-hidden bg-[var(--pd-surface-2)]"
                    >
                      <CoverImage
                        src={rel.cover_url}
                        alt={rel.title}
                        radius="sm"
                        className="pd-cover-zoom h-full w-full object-cover"
                      />
                    </div>
                    <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                      {rel.title}
                    </p>
                    <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                      {rel.artist_name} · {rel.days_ago === 0 ? 'Today' : `${rel.days_ago}d ago`}
                    </p>
                  </button>
                  <Button
                    size="sm"
                    variant="secondary"
                    fullWidth
                    icon="download"
                    onClick={() => void grabRadarRelease(rel)}
                  >
                    Grab
                  </Button>
                </div>
              ))}
            </HorizontalRail>
          )}
        </section>
      );
    }

    if (sectionId === 'imports') {
      if (completedImports.length === 0) return null;
      return (
        <section key="imports" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Recent Imports</h2>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Verified tracks recently added to your library.
              </p>
            </div>
            {onOpenDownloads && (
              <div className="flex items-center gap-2">
                <Button variant="ghost" size="sm" iconRight="arrow_forward" onClick={onOpenDownloads}>
                  Downloads
                </Button>
              </div>
            )}
          </div>
          <Card radius="xl" padding="none" className="overflow-hidden">
            <div className="divide-y divide-[var(--pd-hairline)]">
              {completedImports.map((j) => {
                let report: ForensicsReport | null = null;
                try {
                  report = j.forensics_json
                    ? (JSON.parse(j.forensics_json) as ForensicsReport)
                    : null;
                } catch {
                  report = null;
                }
                if (!report) return null;
                const isHiRes =
                  (report.bit_depth ?? 16) >= 24 && (report.sample_rate ?? 44100) > 44100;
                const specText = studioTelemetry
                  ? `${report.codec.toUpperCase()}${report.bit_depth ? ` ${report.bit_depth}` : ''}${
                      report.sample_rate ? `/${(report.sample_rate / 1000).toFixed(1)}` : ''
                    }`
                  : isHiRes
                    ? 'Hi-Res'
                    : 'Lossless';
                return (
                  <button
                    key={j.id}
                    type="button"
                    onClick={() =>
                      openFromReport({
                        title: j.target_track,
                        artist: j.target_artist,
                        album: j.target_album,
                        peerSource: j.chosen_peer,
                        report: report!,
                      })
                    }
                    className="flex min-h-[52px] w-full cursor-pointer items-center justify-between gap-3 px-4 py-2 text-left transition-colors hover:bg-[var(--pd-surface-3)]/50"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <CoverImage
                        src={j.cover_url}
                        alt={j.target_album || j.target_track}
                        radius="sm"
                        className="h-9 w-9 shrink-0"
                      />
                      <div className="min-w-0">
                        <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                          {j.target_track}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {j.target_artist}
                          {j.target_album ? ` · ${j.target_album}` : ''}
                        </p>
                      </div>
                    </div>
                    <Badge tone={isHiRes ? 'hires' : 'ok'} icon="verified">
                      {specText}
                    </Badge>
                  </button>
                );
              })}
            </div>
          </Card>
        </section>
      );
    }

    return null;
  };

  return (
    <div className="space-y-9">
      {visibleSections.map((id) => renderSection(id))}
    </div>
  );
}
