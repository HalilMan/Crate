import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { HomeHeroCard } from '../components/HomeHeroCard';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import {
  computeZeroOrphanCount,
  getAdaptiveHomeSectionOrder,
  mixHeroHighlights,
  type HeroCandidatePools,
  type HeroCardData,
} from '../lib/homeHero';
import { useOwnedAlbumMatcher } from '../lib/ownedAlbums';
import { useGridColumns } from '../lib/useGridColumns';
import type {
  ForensicsReport,
  HomeRecommendationItem,
  MissingAlbumGroup,
  RadarRelease,
} from '../api/types';
import { mediaUrl, useConnectionStore } from '../state/connection';
import {
  albumOptimisticKey,
  findJobsForAlbum,
  formatSpeed,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import { useOfflineQueueStore } from '../state/offlineQueue';
import { useUiPrefsStore } from '../state/uiPrefs';
import { useUpdaterStore } from '../state/updater';
import { Badge, Button, Card, CoverImage, Icon, IconButton, OwnedCoverBadge, Segmented, Skeleton } from '../ui';
import { hapticMedium, hapticTap, notifyMobile } from './mobileNative';
import type { MobileCertPayload } from './MobileSheets';
import { useElasticRail } from './useElasticRail';
import { PullToRefreshIndicator } from './PullToRefreshIndicator';
import { usePullToRefresh } from './usePullToRefresh';

const RADAR_NOTIFIED_KEY = 'crate.radar.notified.v1';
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

export function MobileDeskTab({
  scrollRef,
  onSwitchTab,
  onOpenExplore,
  onOpenLocalAlbum,
  onOpenLocalArtist,
  onOpenCatalogAlbum,
  onOpenCert,
  onOpenSettings,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  onSwitchTab: (
    tab: 'desk' | 'dig' | 'shelf' | 'deck',
    shelfSub?: 'albums' | 'artists' | 'wanted' | 'lab',
  ) => void;
  onOpenExplore?: () => void;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenLocalArtist?: (id: number, seed?: ArtistDetailSeed) => void;
  onOpenCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenCert: (cert: MobileCertPayload) => void;
  onOpenSettings: () => void;
}) {
  const pcStatus = useConnectionStore((s) => s.pcStatus);
  const checkHealth = useConnectionStore((s) => s.checkHealth);
  const isOnline = pcStatus === 'online';
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const theme = useUiPrefsStore((s) => s.theme);
  const homeSectionOrder = useUiPrefsStore((s) => s.homeSectionOrder);
  const homeSectionHidden = useUiPrefsStore((s) => s.homeSectionHidden);
  const homeRecentCols = useUiPrefsStore((s) => s.homeRecentCols);
  const adaptiveHomeOrder = useUiPrefsStore((s) => s.adaptiveHomeOrder);
  const isLight = theme === 'linen';
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);

  const offlineItems = useOfflineQueueStore((s) => s.items);
  const syncing = useOfflineQueueStore((s) => s.syncing);
  const flushToPc = useOfflineQueueStore((s) => s.flushToPc);
  const androidUpdate = useUpdaterStore((s) => s.androidUpdate);

  const [grabbingRadarId, setGrabbingRadarId] = useState<string | null>(null);
  const [grabbingRecId, setGrabbingRecId] = useState<string | null>(null);
  const [refreshingRecs, setRefreshingRecs] = useState(false);
  const [finishMode, setFinishMode] = useState<'incomplete' | 'discographies'>('incomplete');
  const [rotationSeed, setRotationSeed] = useState<number>(() => getSessionRotationSeed());
  const [currentHour, setCurrentHour] = useState<number>(() => new Date().getHours());
  const recentGridRef = useRef<HTMLDivElement | null>(null);
  const isThreeCol = homeRecentCols !== 'standard';
  const measuredRecentCols = useGridColumns(recentGridRef, isThreeCol ? 3 : 2, homeRecentCols);

  useEffect(() => {
    const syncHour = () => setCurrentHour(new Date().getHours());
    const id = window.setInterval(syncHour, 60_000);
    return () => window.clearInterval(id);
  }, []);

  const qc = useQueryClient();
  const handleRefreshRecs = async () => {
    if (refreshingRecs) return;
    setRefreshingRecs(true);
    try {
      const fresh = await api.getHomeRecommendations(true);
      qc.setQueryData(['catalog', 'recommendations'], fresh);
      qc.invalidateQueries({ queryKey: ['catalog', 'recommendations'] });
      qc.invalidateQueries({ queryKey: ['catalog', 'explore'] });
    } catch {
      // ignore transient error
    } finally {
      setRefreshingRecs(false);
    }
  };

  const highlightsRail = useElasticRail();
  const highlightsNodeRef = useRef<HTMLDivElement | null>(null);
  const highlightsUserInteractedRef = useRef(false);
  const setHighlightsRailRef = (el: HTMLDivElement | null) => {
    highlightsNodeRef.current = el;
    highlightsRail.railRef(el);
  };
  const recommendedRail = useElasticRail({
    maxPull: 44,
    thresholdPx: 28,
    onThresholdArm: () => hapticTap(),
    onPullStartThreshold: () => {
      void handleRefreshRecs();
    },
    onPullEndThreshold: () => {
      onOpenExplore?.();
    },
  });
  const dropsRail = useElasticRail();

  const enqueueMut = useEnqueueDownloads();

  const { refetch: refetchStats } = useQuery({
    queryKey: ['library', 'stats'],
    queryFn: api.getLibraryStats,
    enabled: isOnline,
  });

  const { data: slskd, refetch: refetchSlskd } = useQuery({
    queryKey: ['slskd'],
    queryFn: api.getSlskdStatus,
    enabled: isOnline,
    refetchInterval: isOnline ? 8000 : false,
  });

  const { data: recentAlbums = [], refetch: refetchRecent } = useQuery({
    queryKey: ['library', 'albums', 'recent', 18],
    queryFn: () => api.getAlbums({ sort: 'recent', limit: 18 }),
    enabled: isOnline,
  });

  const { data: missing, refetch: refetchMissing } = useQuery({
    queryKey: ['missing', 'summary'],
    queryFn: api.getMissingSummary,
    enabled: isOnline,
  });

  const { data: radar, isLoading: radarLoading, refetch: refetchRadar } = useQuery({
    queryKey: ['radar', 'new-drops'],
    queryFn: api.getRadarDrops,
    enabled: isOnline,
  });

  const { data: shelvesData } = useQuery({
    queryKey: ['library', 'shelves'],
    queryFn: api.getLibraryShelves,
    enabled: isOnline,
    staleTime: 1000 * 60 * 5,
  });

  const { data: statsOverview } = useQuery({
    queryKey: ['stats', 'overview', '30d'],
    queryFn: () => api.getStatsOverview('30d'),
    enabled: isOnline,
    staleTime: 1000 * 60 * 10,
    retry: false,
  });

  const {
    data: recommendations,
    isLoading: recsLoading,
    isError: recsError,
    refetch: refetchRecs,
  } = useQuery({
    queryKey: ['catalog', 'recommendations'],
    queryFn: () => api.getHomeRecommendations(false),
    enabled: isOnline,
    staleTime: 1000 * 60 * 15,
    retry: false,
  });

  const needsExploreBackfill =
    isOnline &&
    !recsLoading &&
    (recommendations?.recommended?.length ?? 0) + (recommendations?.discography_gaps?.length ?? 0) <
      14;
  const { data: exploreBackfill } = useQuery({
    queryKey: ['catalog', 'explore'],
    queryFn: () => api.getCatalogExplore(false),
    enabled: needsExploreBackfill,
    staleTime: 1000 * 60 * 15,
    retry: false,
  });

  const refreshRadarMut = useMutation({
    mutationFn: api.refreshRadarDrops,
    onSuccess: (res) => qc.setQueryData(['radar', 'new-drops'], res),
  });
  const dismissRadarMut = useMutation({
    mutationFn: api.dismissRadarDrop,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['radar', 'new-drops'] }),
  });

  const ptr = usePullToRefresh(scrollRef, async () => {
    setRotationSeed((n) => {
      const next = n + 1;
      sessionRotationSeed = next;
      try {
        localStorage.setItem(HOME_ROTATION_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
    const onlineNow = await checkHealth();
    if (onlineNow) {
      await Promise.allSettled([
        refetchStats(),
        refetchSlskd(),
        refetchRecent(),
        refetchMissing(),
        refetchRadar(),
        refetchRecs(),
      ]);
    }
  });

  useEffect(() => {
    const releases = radar?.releases ?? [];
    if (!isOnline || releases.length === 0) return;
    try {
      const seen = new Set<string>(
        JSON.parse(localStorage.getItem(RADAR_NOTIFIED_KEY) ?? '[]') as string[],
      );
      const fresh = releases.filter((r) => r.days_ago <= 14 && !seen.has(r.id));
      if (fresh.length > 0) {
        const lead = fresh[0];
        void notifyMobile(
          fresh.length === 1
            ? `New Drop: ${lead.artist_name}`
            : `${fresh.length} New Followed Drops`,
          fresh.length === 1
            ? `${lead.title} (${lead.release_type.toUpperCase()})`
            : `${lead.artist_name} — ${lead.title} & more`,
        );
        for (const r of fresh) seen.add(r.id);
        localStorage.setItem(RADAR_NOTIFIED_KEY, JSON.stringify([...seen].slice(-200)));
      }
    } catch {
      // ignore localStorage errors
    }
  }, [isOnline, radar]);

  const { data: jobs = [] } = useLiveDownloadJobs();
  const activeJobs = isOnline
    ? jobs.filter(
        (j) =>
          j.status === 'queued' ||
          j.status === 'awaiting_selection' ||
          j.status === 'searching' ||
          j.status === 'downloading' ||
          j.status === 'verifying' ||
          j.status === 'importing',
      )
    : [];
  const totalSpeed = activeJobs.reduce((acc, j) => acc + (j.speed_bps || 0), 0);
  const completedImports = isOnline
    ? jobs.filter((j) => j.status === 'completed' && j.forensics_json).slice(0, 6)
    : [];

  const grabMissingGroup = (g: MissingAlbumGroup) => {
    hapticMedium();
    enqueueMut.mutate({
      items: g.tracks.map((t) => ({
        target_artist: t.artist_name,
        target_album: t.album_title,
        target_track: t.title,
        target_track_number: t.track_number,
        target_disc_number: t.disc_number,
        target_duration_ms: t.duration_ms,
        target_isrc: t.isrc,
        catalog_album_id: t.catalog_album_id,
        catalog_track_id: t.catalog_track_id,
        cover_url: t.cover_url,
        replace_local_track_id: t.replace_local_track_id,
      })),
      toastTitle: `Grabbing ${g.tracks.length} tracks`,
      toastSubtitle: g.album_title,
    });
  };

  const grabRadarDrop = async (rel: RadarRelease) => {
    if (grabbingRadarId === rel.id) return;
    setGrabbingRadarId(rel.id);
    try {
      const detail = await api.getCatalogAlbum(rel.provider, rel.id);
      const missingTracks = detail.tracks.filter((t) => !t.local_track_id);
      const targets = missingTracks.length > 0 ? missingTracks : detail.tracks;
      if (!targets.length) {
        pushToast({ title: 'No tracks found for this release', tone: 'error' });
        return;
      }
      hapticMedium();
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
        toastTitle: `Grabbing ${targets.length} tracks`,
        toastSubtitle: `${rel.artist_name} · ${rel.title}`,
      });
    } catch (err) {
      pushToast({
        title: 'Could not grab release',
        subtitle: (err as Error).message || 'Network or catalog error',
        tone: 'error',
      });
    } finally {
      setGrabbingRadarId(null);
    }
  };

  const grabRecommendation = async (item: HomeRecommendationItem) => {
    if (grabbingRecId === item.id) return;
    const albKey = albumOptimisticKey({
      catalogAlbumId: item.id,
      artist: item.artist_name,
      album: item.title,
    });
    setGrabbingRecId(item.id);
    try {
      const detail = await api.getCatalogAlbum(item.provider, item.id);
      const missingTracks = detail.tracks.filter((t) => !t.local_track_id);
      const targets = missingTracks.length > 0 ? missingTracks : detail.tracks;
      if (!targets.length) return;
      hapticMedium();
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
        title: 'Could not load release',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    } finally {
      setGrabbingRecId(null);
    }
  };

  const heroCards = useMemo<HeroCardData[]>(() => {
    const newDrops: HeroCardData[] = (radar?.releases ?? []).slice(0, 6).map((rel) => ({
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

    const actionable: HeroCardData[] = [...(missing?.groups ?? [])]
      .filter((group) => group.owned_count >= 1 && group.tracks.length >= 1)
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
    radar?.releases,
    missing?.groups,
    shelvesData?.on_this_day,
    statsOverview?.listening?.rising_obsessions,
    statsOverview?.collector?.sonic_averages?.avg_dr14,
    statsOverview?.collector?.sonic_averages?.avg_lufs,
    recentAlbums,
    rotationSeed,
  ]);

  const missingGroupById = useMemo(
    () => new Map((missing?.groups ?? []).map((g) => [g.catalog_album_id, g])),
    [missing?.groups],
  );

  const highlightsSignature = useMemo(
    () => heroCards.map((c) => c.id).join('|'),
    [heroCards],
  );

  useEffect(() => {
    highlightsUserInteractedRef.current = false;
  }, [rotationSeed]);

  // Keep Card 1 first on initial mount and async card hydration (until the user touches/scrolls)
  useLayoutEffect(() => {
    if (highlightsUserInteractedRef.current) return;
    const el = highlightsNodeRef.current;
    if (!el) return;
    el.scrollLeft = 0;
    const raf = window.requestAnimationFrame(() => {
      if (highlightsUserInteractedRef.current) return;
      const node = highlightsNodeRef.current;
      if (node && node.scrollLeft !== 0) {
        node.scrollLeft = 0;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [highlightsSignature]);

  const recommendedAlbums = recommendations?.recommended ?? [];
  const discographyGapsPool = recommendations?.discography_gaps ?? [];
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
    for (const item of [...recommendedAlbums, ...discographyGapsPool]) {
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
    if (pool.length < 16 && (radar?.releases?.length ?? 0) > 0) {
      for (const rel of radar?.releases ?? []) {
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
    return pool.slice(0, 16);
  }, [recommendedAlbums, discographyGapsPool, exploreBackfill, radar?.releases]);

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

  const recentVisibleCount = computeZeroOrphanCount(
    recentAlbums.length,
    measuredRecentCols,
    isThreeCol ? 9 : 6,
  );

  const isAlbumOwned = useOwnedAlbumMatcher(isOnline);
  const showSoulseekWarning = isOnline && Boolean(slskd?.paused_by_user);

  return (
    <div {...ptr.handlers}>
      <PullToRefreshIndicator state={ptr} />
      <div className="space-y-6">

      {/* Warning-only Soulseek paused banner (never shown when healthy) */}
      {showSoulseekWarning && (
        <Card
          padding="sm"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--pd-warn) 10%, var(--pd-surface-2))',
            border: '1px solid color-mix(in srgb, var(--pd-warn) 32%, transparent)',
          }}
          className="flex min-h-[52px] items-center justify-between gap-3 px-4 py-3"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Icon name="pause_circle" size={20} filled className="shrink-0 text-[var(--pd-warn)]" />
            <div className="min-w-0">
              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                Soulseek is paused on PC
              </p>
              <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                Downloads will wait until resumed
              </p>
            </div>
          </div>
          <Button variant="secondary" size="lg" onClick={onOpenSettings}>
            Controls
          </Button>
        </Card>
      )}

      {/* Android APK Update Available Banner */}
      {androidUpdate && (
        <Card
          padding="sm"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--pd-warn) 10%, var(--pd-surface-2))',
            border: '1px solid color-mix(in srgb, var(--pd-warn) 32%, transparent)',
          }}
          className="flex items-center justify-between gap-3 px-4 py-3"
        >
          <div className="min-w-0">
            <p className="pd-caption pd-tabular font-semibold text-[var(--pd-warn)]">
              Update Available · v{androidUpdate.version}
            </p>
            <p className="pd-body-sm truncate text-[var(--pd-ink-1)]">
              New Crate Android APK ready
            </p>
          </div>
          <a
            href={androidUpdate.apkUrl}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              height: 'var(--pd-h-lg)',
              borderRadius: 'var(--r-pill)',
              backgroundColor: 'var(--pd-accent)',
              color: 'var(--pd-accent-ink)',
            }}
            className="pd-press pd-body-sm inline-flex shrink-0 items-center gap-1.5 px-4 font-medium"
          >
            <Icon name="download" size={18} /> Install
          </a>
        </Card>
      )}

      {/* Pending Offline Queue Banner */}
      {offlineItems.length > 0 && (
        <Card
          padding="sm"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--pd-warn) 10%, var(--pd-surface-2))',
            border: '1px solid color-mix(in srgb, var(--pd-warn) 32%, transparent)',
          }}
          className="flex items-center justify-between gap-3 px-4 py-3"
        >
          <div className="min-w-0">
            <p className="pd-caption pd-tabular font-semibold text-[var(--pd-warn)]">
              {offlineItems.length} Queued Offline
            </p>
            <p className="pd-body-sm truncate text-[var(--pd-ink-1)]">
              {isOnline ? 'PC awake — ready to sync.' : 'Will auto-enqueue when PC wakes.'}
            </p>
          </div>
          {isOnline ? (
            <Button
              variant="primary"
              size="lg"
              loading={syncing}
              onClick={() => void flushToPc()}
            >
              Sync Now
            </Button>
          ) : (
            <Icon name="cloud_off" size={22} className="shrink-0 text-[var(--pd-warn)]" />
          )}
        </Card>
      )}

      {/* Active Transfer Banner */}
      {activeJobs.length > 0 && (
        <Card
          padding="md"
          interactive
          onClick={() => onSwitchTab('deck')}
          style={{
            border: '1px solid color-mix(in srgb, var(--pd-accent) 32%, transparent)',
          }}
          className="space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="pd-caption pd-tabular font-semibold text-[var(--pd-accent)]">
              {activeJobs.length} Active Transfer{activeJobs.length === 1 ? '' : 's'}
            </span>
            <span className="pd-caption pd-tabular text-[var(--pd-ok)]">
              {studioTelemetry && totalSpeed > 0 ? formatSpeed(totalSpeed) : 'Open Downloads'}
            </span>
          </div>
          <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
            {activeJobs[0].target_track} — {activeJobs[0].target_artist}
          </p>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--pd-surface-3)]">
            <div
              className="h-full rounded-full bg-[var(--pd-accent)] transition-[width] duration-200"
              style={{
                width: `${Math.max(8, Math.min(100, Math.round(activeJobs[0].progress || 0)))}%`,
              }}
            />
          </div>
        </Card>
      )}

      {!isOnline ? (
        <Card radius="xl" padding="lg" className="space-y-4 text-center">
          <div className="flex justify-center">
            <Icon name="cloud_off" size={32} className="text-[var(--pd-ink-2)]" />
          </div>
          <div>
            <p className="pd-heading-sm text-[var(--pd-ink-1)]">PC is Offline</p>
            <p className="pd-body-sm mt-1 text-[var(--pd-ink-2)]">
              Search public Deezer &amp; iTunes catalogs on your phone and queue tracks for
              automatic download as soon as your PC wakes up.
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-2 pt-1">
            <Button variant="primary" size="lg" icon="search" onClick={() => onSwitchTab('dig')}>
              Search &amp; Queue Offline
            </Button>
            {offlineItems.length > 0 && (
              <Button variant="secondary" size="lg" onClick={() => onSwitchTab('deck')}>
                Queue ({offlineItems.length})
              </Button>
            )}
          </div>
        </Card>
      ) : (
        <>
          {visibleSections.map((sectionId) => {
              if (sectionId === 'highlights') {
                if (heroCards.length === 0) return null;
                return (
                  <section key="highlights" className="space-y-3">
                    <div
                      ref={setHighlightsRailRef}
                      {...highlightsRail.railHandlers}
                      onTouchStart={(e) => {
                        highlightsUserInteractedRef.current = true;
                        highlightsRail.railHandlers.onTouchStart(e);
                      }}
                      onPointerDown={() => {
                        highlightsUserInteractedRef.current = true;
                      }}
                      onWheel={() => {
                        highlightsUserInteractedRef.current = true;
                      }}
                      style={{ ...highlightsRail.railStyle, overflowAnchor: 'none' }}
                      className="pd-scrollbar-none -mx-4 flex snap-x snap-mandatory scroll-pl-4 scroll-pr-4 gap-3 overflow-x-auto px-4 pb-1"
                    >
                      {heroCards.map((card) => {
                        const actionGroup = card.actionable
                          ? missingGroupById.get(card.actionable.catalogAlbumId)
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

                        return (
                          <HomeHeroCard
                            key={card.id}
                            card={card}
                            isLight={isLight}
                            studioTelemetry={studioTelemetry}
                            variant="mobile"
                            isQueued={isQueued}
                            onCardClick={() => {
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
                                  onSwitchTab('dig');
                                }
                              } else if (card.newDrop) {
                                onOpenCatalogAlbum(card.newDrop.provider, card.newDrop.releaseId);
                              }
                            }}
                            onGrabMissing={
                              actionGroup
                                ? () => {
                                    if (isQueued) {
                                      onSwitchTab('deck');
                                    } else {
                                      grabMissingGroup(actionGroup);
                                    }
                                  }
                                : undefined
                            }
                          />
                        );
                      })}
                    </div>
                  </section>
                );
              }

              if (sectionId === 'recent') {
                if (recentAlbums.length === 0) return null;
                return (
                  <section key="recent" className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Recently Added</h2>
                      <Button
                        variant="ghost"
                        size="md"
                        iconRight="arrow_forward"
                        className="-mr-2 min-h-[44px]"
                        onClick={() => onSwitchTab('shelf', 'albums')}
                      >
                        See all
                      </Button>
                    </div>
                    <div
                      ref={recentGridRef}
                      data-recent-grid="true"
                      className={
                        isThreeCol
                          ? 'grid grid-cols-3 gap-x-2.5 gap-y-3.5'
                          : 'grid grid-cols-2 gap-x-3 gap-y-4'
                      }
                    >
                      {recentAlbums.slice(0, recentVisibleCount).map((alb) => {
                        const hasLossy = (alb.mp3_count ?? 0) > 0;
                        const isHiRes = (alb.hires_count ?? 0) > 0;
                        const specBadge = alb.quality_summary || alb.primary_codec?.toUpperCase();
                        return (
                          <button
                            key={alb.id}
                            type="button"
                            onClick={() => onOpenLocalAlbum(alb.id)}
                            className="pd-press min-w-0 text-left"
                          >
                            <CoverImage
                              src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`)}
                              fallbackSrc={alb.cover_url}
                              alt={alb.title}
                              radius="md"
                              className="aspect-square w-full"
                            />
                            <p
                              className={`mt-2 w-full truncate font-medium text-[var(--pd-ink-1)] ${
                                isThreeCol ? 'text-[12.5px] leading-tight' : 'pd-body-sm'
                              }`}
                            >
                              {alb.title}
                            </p>
                            <p
                              className={`w-full truncate text-[var(--pd-ink-2)] ${
                                isThreeCol ? 'mt-0.5 text-[11px] leading-tight' : 'pd-caption'
                              }`}
                            >
                              {alb.artist_name}
                            </p>
                            {hasLossy ? (
                              <div className="mt-1">
                                <Badge tone="warn">Upgrade</Badge>
                              </div>
                            ) : studioTelemetry && specBadge ? (
                              <div className="mt-1">
                                <Badge tone={isHiRes ? 'hires' : 'ok'}>{specBadge}</Badge>
                              </div>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </section>
                );
              }

              if (sectionId === 'recommended') {
                const showRecsSkeleton =
                  recsLoading && !recsError && displayRecommended.length === 0;
                if (displayRecommended.length === 0 && !showRecsSkeleton) return null;
                const ps = recommendedRail.pullState;
                return (
                  <section key="recommended" className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                          Recommended For You
                        </h2>
                        {refreshingRecs && (
                          <Icon
                            name="progress_activity"
                            size={16}
                            className="animate-spin text-[var(--pd-accent)]"
                          />
                        )}
                      </div>
                      <Button
                        variant="ghost"
                        size="md"
                        iconRight="arrow_forward"
                        className="-mr-2 min-h-[44px]"
                        onClick={() => onOpenExplore?.()}
                      >
                        See more
                      </Button>
                    </div>
                    {showRecsSkeleton ? (
                      <div className="pd-scrollbar-none -mx-4 flex gap-3 overflow-hidden px-4 pb-1">
                        {Array.from({ length: 4 }).map((_, i) => (
                          <div key={i} className="w-[144px] shrink-0 space-y-2">
                            <Skeleton className="aspect-square w-full" radius="md" />
                            <Skeleton className="h-3.5 w-3/4" radius="sm" />
                            <Skeleton className="h-3 w-1/2" radius="sm" />
                          </div>
                        ))}
                      </div>
                    ) : (
                    <div className="relative">
                      {/* Subtle elastic left-pull refresh feedback */}
                      {ps.side === 'left' && ps.progress > 0.15 && (
                        <div
                          style={{
                            opacity: Math.min(1, ps.progress),
                            borderRadius: 'var(--r-pill)',
                            backgroundColor: ps.armed
                              ? 'var(--pd-accent)'
                              : 'var(--pd-surface-2)',
                            color: ps.armed ? 'var(--pd-accent-ink)' : 'var(--pd-ink-1)',
                          }}
                          className="pointer-events-none absolute left-1 top-[56px] z-20 flex h-9 w-9 items-center justify-center shadow-lg transition-colors"
                        >
                          <Icon
                            name="refresh"
                            size={18}
                            className={ps.armed ? 'animate-spin' : ''}
                          />
                        </div>
                      )}
                      {/* Subtle elastic right-pull Explore feedback */}
                      {ps.side === 'right' && ps.progress > 0.15 && (
                        <div
                          style={{
                            opacity: Math.min(1, ps.progress),
                            borderRadius: 'var(--r-pill)',
                            backgroundColor: ps.armed
                              ? 'var(--pd-accent)'
                              : 'var(--pd-surface-2)',
                            color: ps.armed ? 'var(--pd-accent-ink)' : 'var(--pd-ink-1)',
                          }}
                          className="pointer-events-none absolute right-1 top-[56px] z-20 flex h-9 items-center gap-1 px-3 shadow-lg transition-colors"
                        >
                          <span className="pd-micro font-semibold">Explore</span>
                          <Icon name="arrow_forward" size={16} />
                        </div>
                      )}
                      <div
                        ref={recommendedRail.railRef}
                        {...recommendedRail.railHandlers}
                        style={recommendedRail.railStyle}
                        className="pd-scrollbar-none -mx-4 flex scroll-pl-4 gap-3 overflow-x-auto px-4 pb-1"
                      >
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
                          const isBusy = grabbingRecId === item.id;
                          return (
                            <div
                              key={`${item.provider}-${item.id}`}
                              className="relative w-[144px] shrink-0"
                            >
                              <button
                                type="button"
                                onClick={() => onOpenCatalogAlbum(item.provider, item.id)}
                                className="pd-press block w-full text-left"
                              >
                                <div className="relative aspect-square w-full overflow-hidden rounded-[12px]">
                                  <CoverImage
                                    src={item.cover_url}
                                    alt={item.title}
                                    radius="md"
                                    className="h-full w-full"
                                  />
                                  {isAlbumOwned(item) && <OwnedCoverBadge />}
                                </div>
                                <p className="pd-body-sm mt-2 truncate font-medium text-[var(--pd-ink-1)]">
                                  {item.title}
                                </p>
                                <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                                  {item.artist_name}
                                </p>
                                {item.reason && (
                                  <p className="pd-micro mt-0.5 truncate text-[var(--pd-ink-3)]">
                                    {item.reason}
                                  </p>
                                )}
                              </button>
                              <button
                                type="button"
                                aria-label={
                                  isQueued
                                    ? `View active download for ${item.title}`
                                    : `Grab ${item.title}`
                                }
                                disabled={isBusy}
                                onClick={() => {
                                  if (isQueued) {
                                    onSwitchTab('deck');
                                  } else {
                                    void grabRecommendation(item);
                                  }
                                }}
                                className="pd-press absolute right-1 top-[96px] z-10 flex h-11 w-11 items-end justify-end p-1"
                              >
                                <span
                                  className={`flex h-9 w-9 items-center justify-center rounded-full backdrop-blur-xs ring-1 ring-white/15 ${
                                    isQueued
                                      ? 'bg-[var(--pd-accent)] text-[var(--pd-accent-ink)]'
                                      : 'bg-black/70 text-white'
                                  }`}
                                >
                                  <Icon
                                    name={
                                      isBusy
                                        ? 'progress_activity'
                                        : isQueued
                                          ? 'downloading'
                                          : 'download'
                                    }
                                    size={19}
                                    className={isBusy ? 'animate-spin' : ''}
                                  />
                                </span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    )}
                  </section>
                );
              }

              if (sectionId === 'finish') {
                const incompleteGroups = missing?.groups ?? [];
                const discographyGaps = recommendations?.discography_gaps ?? [];
                if (incompleteGroups.length === 0 && discographyGaps.length === 0) return null;
                const activeFinishMode =
                  incompleteGroups.length === 0
                    ? 'discographies'
                    : discographyGaps.length === 0
                      ? 'incomplete'
                      : finishMode;
                return (
                  <section key="finish" className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                        {activeFinishMode === 'discographies'
                          ? 'Complete Your Discographies'
                          : 'Finish These Records'}
                      </h2>
                      {activeFinishMode === 'incomplete' && (
                        <Button
                          variant="ghost"
                          size="md"
                          iconRight="arrow_forward"
                          className="-mr-2 min-h-[44px]"
                          onClick={() => onSwitchTab('shelf', 'wanted')}
                        >
                          All
                        </Button>
                      )}
                    </div>

                    {incompleteGroups.length > 0 && discographyGaps.length > 0 && (
                      <Segmented<'incomplete' | 'discographies'>
                        size="lg"
                        fullWidth
                        value={activeFinishMode}
                        onChange={setFinishMode}
                        options={[
                          { value: 'incomplete', label: `Incomplete (${incompleteGroups.length})` },
                          {
                            value: 'discographies',
                            label: `Discographies (${discographyGaps.length})`,
                          },
                        ]}
                      />
                    )}

                    {activeFinishMode === 'incomplete' ? (
                      <div className="divide-y divide-[var(--pd-hairline)]">
                        {incompleteGroups.slice(0, 4).map((g) => (
                          <div
                            key={g.catalog_album_id}
                            className="flex min-h-[60px] items-center gap-3 py-2.5"
                          >
                            <button
                              type="button"
                              onClick={() =>
                                onOpenCatalogAlbum('deezer', g.catalog_album_id, g.local_album_id)
                              }
                              className="flex min-w-0 flex-1 items-center gap-3 text-left"
                            >
                              <CoverImage
                                src={
                                  g.local_album_id
                                    ? mediaUrl(`/api/v1/artwork/album/${g.local_album_id}?size=160`)
                                    : g.cover_url
                                }
                                fallbackSrc={g.cover_url}
                                alt={g.album_title}
                                radius="sm"
                                className="aspect-square h-12 w-12 shrink-0"
                              />
                              <div className="min-w-0">
                                <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                                  {g.album_title}
                                </p>
                                <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                                  {g.artist_name}
                                </p>
                                <p className="pd-micro pd-tabular text-[var(--pd-accent)]">
                                  {g.owned_count}/{g.total_count} · {g.tracks.length} missing
                                </p>
                              </div>
                            </button>
                            <IconButton
                              icon="download"
                              size="lg"
                              variant="secondary"
                              pill
                              label={`Grab missing tracks for ${g.album_title}`}
                              onClick={() => grabMissingGroup(g)}
                            />
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="divide-y divide-[var(--pd-hairline)]">
                        {discographyGaps.slice(0, 6).map((item) => {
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
                          const isBusy = grabbingRecId === item.id;
                          return (
                            <div
                              key={`${item.provider}-${item.id}`}
                              className="flex min-h-[60px] items-center gap-3 py-2.5"
                            >
                              <button
                                type="button"
                                onClick={() => onOpenCatalogAlbum(item.provider, item.id)}
                                className="flex min-w-0 flex-1 items-center gap-3 text-left"
                              >
                                <CoverImage
                                  src={item.cover_url}
                                  alt={item.title}
                                  radius="sm"
                                  className="aspect-square h-12 w-12 shrink-0"
                                />
                                <div className="min-w-0">
                                  <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                                    {item.title}
                                  </p>
                                  <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                                    {item.artist_name}
                                    {item.release_date ? ` · ${item.release_date.slice(0, 4)}` : ''}
                                  </p>
                                  {item.reason && (
                                    <p className="pd-micro truncate text-[var(--pd-accent)]">
                                      {item.reason}
                                    </p>
                                  )}
                                </div>
                              </button>
                              <IconButton
                                icon={
                                  isBusy
                                    ? 'progress_activity'
                                    : isQueued
                                      ? 'downloading'
                                      : 'download'
                                }
                                iconClassName={isBusy ? 'animate-spin' : undefined}
                                size="lg"
                                variant={isQueued ? 'primary' : 'secondary'}
                                pill
                                disabled={isBusy}
                                label={
                                  isQueued
                                    ? `View active download for ${item.title}`
                                    : `Grab ${item.title}`
                                }
                                onClick={() => {
                                  if (isQueued) {
                                    onSwitchTab('deck');
                                  } else {
                                    void grabRecommendation(item);
                                  }
                                }}
                              />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              }

              if (sectionId === 'drops') {
                if (!isOnline) return null;
                const dropItems = radar?.releases ?? [];
                return (
                  <section key="drops" className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Icon name="podcasts" size={20} className="text-[var(--pd-accent)]" />
                        <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                          {dropItems.length > 0 ? `New Drops (${dropItems.length})` : 'New Drops'}
                        </h2>
                      </div>
                      <Button
                        variant="ghost"
                        size="md"
                        icon="refresh"
                        className="min-h-[44px]"
                        loading={refreshRadarMut.isPending}
                        onClick={() => refreshRadarMut.mutate()}
                      >
                        Refresh
                      </Button>
                    </div>
                    {radarLoading && dropItems.length === 0 ? (
                      <div className="-mx-4 flex gap-3 overflow-hidden px-4 pb-1">
                        {Array.from({ length: 3 }).map((_, i) => (
                          <div key={i} className="w-[144px] shrink-0 space-y-2">
                            <Skeleton className="aspect-square w-full" radius="md" />
                            <Skeleton className="h-3.5 w-3/4" radius="sm" />
                          </div>
                        ))}
                      </div>
                    ) : dropItems.length === 0 ? (
                      <Card radius="xl" padding="md" className="flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="pd-body-sm font-medium text-[var(--pd-ink-1)]">
                            {(radar?.followed_artists ?? 0) > 0
                              ? 'All caught up on new drops'
                              : 'No recent drops found yet'}
                          </p>
                          <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                            Follow artists to catch new releases here.
                          </p>
                        </div>
                        <Button
                          variant="secondary"
                          size="md"
                          icon="refresh"
                          className="min-h-[44px] shrink-0"
                          loading={refreshRadarMut.isPending}
                          onClick={() => refreshRadarMut.mutate()}
                        >
                          Check
                        </Button>
                      </Card>
                    ) : (
                      <div
                        ref={dropsRail.railRef}
                        {...dropsRail.railHandlers}
                        style={dropsRail.railStyle}
                        className="pd-scrollbar-none -mx-4 flex scroll-pl-4 gap-3 overflow-x-auto px-4 pb-1"
                      >
                        {dropItems.map((rel) => (
                          <div
                            key={`${rel.provider}-${rel.id}`}
                            className="relative w-[144px] shrink-0"
                          >
                            <button
                              type="button"
                              onClick={() => dismissRadarMut.mutate(rel.id)}
                              aria-label={`Dismiss ${rel.title}`}
                              className="absolute right-0 top-0 z-10 flex h-11 w-11 items-start justify-end p-1.5"
                            >
                              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-black/75 text-white">
                                <Icon name="close" size={16} />
                              </span>
                            </button>
                            <div className="relative">
                              <button
                                type="button"
                                onClick={() => onOpenCatalogAlbum(rel.provider, rel.id)}
                                className="pd-press block w-full text-left"
                              >
                                <div className="relative aspect-square">
                                  <CoverImage
                                    src={rel.cover_url}
                                    alt={rel.title}
                                    radius="md"
                                    className="h-full w-full"
                                  />
                                </div>
                              </button>
                              <button
                                type="button"
                                aria-label={`Grab ${rel.title}`}
                                disabled={grabbingRadarId === rel.id}
                                onClick={() => void grabRadarDrop(rel)}
                                className="pd-press absolute bottom-1 right-1 z-10 flex h-11 w-11 items-end justify-end p-1"
                              >
                                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-xs ring-1 ring-white/15">
                                  <Icon
                                    name={grabbingRadarId === rel.id ? 'progress_activity' : 'download'}
                                    size={19}
                                    className={grabbingRadarId === rel.id ? 'animate-spin' : ''}
                                  />
                                </span>
                              </button>
                            </div>
                            <button
                              type="button"
                              onClick={() => onOpenCatalogAlbum(rel.provider, rel.id)}
                              className="mt-1 flex min-h-[44px] w-full flex-col justify-center text-left"
                            >
                              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {rel.title}
                              </p>
                              <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                                {rel.artist_name} · {rel.days_ago === 0 ? 'Today' : `${rel.days_ago}d ago`}
                              </p>
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                );
              }

              if (sectionId === 'imports') {
                if (completedImports.length === 0) return null;
                return (
                  <section key="imports" className="space-y-2">
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Recent Imports</h2>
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
                              onOpenCert({
                                title: j.target_track,
                                artist: j.target_artist,
                                album: j.target_album,
                                peerSource: j.chosen_peer,
                                report: report!,
                              })
                            }
                            className="pd-press flex min-h-[54px] w-full items-center justify-between gap-3 py-2.5 text-left"
                          >
                            <div className="min-w-0">
                              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {j.target_track}
                              </p>
                              <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                                {j.target_artist}
                                {studioTelemetry && j.chosen_peer ? ` · ${j.chosen_peer}` : ''}
                              </p>
                            </div>
                            <Badge tone={isHiRes ? 'hires' : 'ok'} icon="verified">
                              {specText}
                            </Badge>
                          </button>
                        );
                      })}
                    </div>
                  </section>
                );
              }

              return null;
            })}
        </>
      )}
      </div>
    </div>
  );
}
