import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { buildHighlightCardGradient, useAmbientArtworkColor } from '../lib/artworkColor';
import type {
  ForensicsReport,
  HomeRecommendationItem,
  MissingAlbumGroup,
  RadarRelease,
} from '../api/types';
import { mediaUrl, useConnectionStore } from '../state/connection';
import {
  formatSpeed,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import { useOfflineQueueStore } from '../state/offlineQueue';
import { useUiPrefsStore } from '../state/uiPrefs';
import { useUpdaterStore } from '../state/updater';
import { Badge, Button, Card, CoverImage, Icon, IconButton, Segmented } from '../ui';
import { hapticMedium, hapticTap, notifyMobile } from './mobileNative';
import type { MobileCertPayload } from './MobileSheets';
import { useElasticRail } from './useElasticRail';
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

function rotateArray<T>(items: readonly T[], seed: number): T[] {
  if (items.length <= 1) return [...items];
  const shift = ((seed % items.length) + items.length) % items.length;
  return [...items.slice(shift), ...items.slice(0, shift)];
}

function MobileHighlightCard({
  card,
  isLight,
}: {
  card: {
    key: string;
    eyebrow: string;
    title: string;
    subtitle: string;
    gradient: string;
    accentDot: string;
    coverUrl: string | null;
    coverFallback?: string | null;
    ctaLabel: string;
    ctaIcon: string;
    onAction: () => void;
    onOpen: () => void;
  };
  isLight: boolean;
}) {
  const artworkRgb = useAmbientArtworkColor(card.coverUrl);
  const bgGradient = buildHighlightCardGradient(artworkRgb, isLight, card.accentDot);
  const dotColor = artworkRgb ? `rgb(${artworkRgb})` : card.accentDot;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={card.onOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          card.onOpen();
        }
      }}
      style={{
        borderRadius: 'var(--r-lg)',
        background: bgGradient,
        border: 'none',
      }}
      className={`pd-highlight-card relative flex min-h-[196px] w-[86%] max-w-[320px] shrink-0 snap-start cursor-pointer flex-col justify-between overflow-hidden p-4 text-left ${
        isLight ? 'text-[var(--pd-ink-1)]' : 'text-white'
      }`}
    >
      {/* Full-bleed subtly blurred + cover-tinted editorial backdrop */}
      {card.coverUrl && (
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-0 ${
            isLight ? 'opacity-[0.22]' : 'opacity-[0.34]'
          }`}
        >
          <CoverImage
            src={card.coverUrl}
            fallbackSrc={card.coverFallback}
            alt=""
            radius="none"
            ratio="none"
            className="h-full w-full scale-110 object-cover blur-[22px] saturate-150"
          />
        </div>
      )}
      <div
        aria-hidden="true"
        style={{
          background: isLight
            ? 'linear-gradient(168deg, rgba(244,242,237,0.34) 0%, rgba(244,242,237,0.74) 52%, rgba(244,242,237,0.92) 100%)'
            : 'linear-gradient(168deg, rgba(14,14,20,0.22) 0%, rgba(14,14,20,0.68) 54%, rgba(14,14,20,0.90) 100%)',
        }}
        className="pointer-events-none absolute inset-0 z-[1]"
      />

      <div className="relative z-10 flex items-center gap-1.5">
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: dotColor }}
        />
        <span className={`pd-micro ${isLight ? 'text-[var(--pd-ink-2)]' : 'text-white/85'}`}>
          {card.eyebrow}
        </span>
      </div>

      {/* Editorial body: sharp aligned thumbnail paired cleanly beside bold Cabinet Grotesk title */}
      <div className="relative z-10 mt-auto space-y-3.5 pt-4">
        <div className="flex items-center gap-3">
          {card.coverUrl && (
            <div
              style={{ borderRadius: 'var(--r-md)' }}
              className="h-[68px] w-[68px] shrink-0 overflow-hidden shadow-lg"
            >
              <CoverImage
                src={card.coverUrl}
                fallbackSrc={card.coverFallback}
                alt={card.title}
                radius="md"
                className="h-full w-full object-cover"
              />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <h3
              className={`pd-display-md line-clamp-2 text-[19px] leading-[1.15] ${
                isLight ? 'text-[var(--pd-ink-1)]' : 'text-white'
              }`}
            >
              {card.title}
            </h3>
            <p
              className={`pd-caption mt-1 truncate ${
                isLight ? 'text-[var(--pd-ink-2)]' : 'text-white/80'
              }`}
            >
              {card.subtitle}
            </p>
          </div>
        </div>

        <div>
          <Button
            variant={isLight ? 'secondary' : 'glassOnDark'}
            size="md"
            icon={card.ctaIcon}
            className="min-h-[40px]"
            style={
              isLight
                ? {
                    borderRadius: 'var(--r-pill)',
                    backgroundColor: 'rgba(255, 255, 255, 0.84)',
                    color: 'var(--pd-ink-1)',
                  }
                : { borderRadius: 'var(--r-pill)' }
            }
            onClick={(e) => {
              e.stopPropagation();
              card.onAction();
            }}
          >
            {card.ctaLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function MobileDeskTab({
  scrollRef,
  onSwitchTab,
  onOpenExplore,
  onOpenLocalAlbum,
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
  onOpenLocalAlbum: (id: number) => void;
  onOpenCatalogAlbum: (provider: string, id: string, localAlbumId?: number | null) => void;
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
  const isLight = theme === 'linen';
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

  const qc = useQueryClient();
  const handleRefreshRecs = async () => {
    if (refreshingRecs) return;
    setRefreshingRecs(true);
    try {
      const fresh = await api.getHomeRecommendations(true);
      qc.setQueryData(['catalog', 'recommendations'], fresh);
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

  const { data: stats, refetch: refetchStats } = useQuery({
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
    queryKey: ['library', 'albums', 'recent', 12],
    queryFn: () => api.getAlbums({ sort: 'recent', limit: 12 }),
    enabled: isOnline,
  });

  const { data: missing, refetch: refetchMissing } = useQuery({
    queryKey: ['missing', 'summary'],
    queryFn: api.getMissingSummary,
    enabled: isOnline,
  });

  const { data: radar, refetch: refetchRadar } = useQuery({
    queryKey: ['radar', 'new-drops'],
    queryFn: api.getRadarDrops,
    enabled: isOnline,
  });

  const { data: recommendations, refetch: refetchRecs } = useQuery({
    queryKey: ['catalog', 'recommendations'],
    queryFn: async () => {
      const timeout = new Promise<null>((resolve) => {
        window.setTimeout(() => resolve(null), 10000);
      });
      const res = await Promise.race([api.getHomeRecommendations(false), timeout]);
      return res ?? { generated_at: Date.now(), recommended: [], discography_gaps: [] };
    },
    enabled: isOnline,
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

  const upgradeLossyHighlight = async (albumId?: number | null) => {
    try {
      let targets: Array<{
        id: number;
        artist_name: string;
        album_title: string;
        title: string;
        track_number: number | null;
        disc_number: number | null;
        duration_ms: number | null;
        isrc: string | null;
      }> = [];
      if (albumId) {
        const detail = await api.getAlbumDetail(albumId);
        targets = detail.tracks.filter(
          (t) => t.quality_tier === 'lossy_upgradeable' || t.codec?.toLowerCase() === 'mp3',
        );
      }
      if (targets.length === 0) {
        const audit = await api.getAuditSummary();
        targets = (audit.lossy_tracks ?? audit.mp3_tracks ?? []).slice(0, 20);
      }
      if (targets.length === 0) {
        onSwitchTab('shelf', 'lab');
        return;
      }
      hapticMedium();
      enqueueMut.mutate({
        items: targets.map((t) => ({
          target_artist: t.artist_name,
          target_album: t.album_title,
          target_track: t.title,
          target_track_number: t.track_number,
          target_disc_number: t.disc_number,
          target_duration_ms: t.duration_ms,
          target_isrc: t.isrc,
          replace_local_track_id: t.id,
        })),
        toastTitle: `Upgrading ${targets.length} track${targets.length === 1 ? '' : 's'} to lossless`,
        toastSubtitle: targets[0]?.album_title ?? 'Mastering Upgrade',
      });
    } catch (err) {
      pushToast({
        title: 'Could not queue lossless upgrade',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    }
  };

  const highlights = useMemo(() => {
    const cards: Array<{
      key: string;
      eyebrow: string;
      title: string;
      subtitle: string;
      gradient: string;
      accentDot: string;
      coverUrl: string | null;
      coverFallback?: string | null;
      ctaLabel: string;
      ctaIcon: string;
      onAction: () => void;
      onOpen: () => void;
    }> = [];

    const usedLocalIds = new Set<number>();

    const topDrops = (radar?.releases ?? []).slice(0, 4);
    const leadDrop = topDrops.length > 0 ? topDrops[rotationSeed % topDrops.length] : null;
    if (leadDrop) {
      cards.push({
        key: `drop-${leadDrop.id}`,
        eyebrow: leadDrop.days_ago === 0 ? 'New Drop · Today' : `New Drop · ${leadDrop.days_ago}d ago`,
        title: leadDrop.title,
        subtitle: `${leadDrop.artist_name} · ${leadDrop.release_type}`,
        gradient:
          'linear-gradient(145deg, color-mix(in srgb, var(--pd-accent) 44%, #18181f) 0%, #14141a 100%)',
        accentDot: 'var(--pd-accent)',
        coverUrl: leadDrop.cover_url,
        ctaLabel: 'Grab Release',
        ctaIcon: 'download',
        onAction: () => void grabRadarDrop(leadDrop),
        onOpen: () => onOpenCatalogAlbum(leadDrop.provider, leadDrop.id),
      });
    }

    // Cycle among top Almost Complete candidates (fewest tracks left first)
    const almostCandidates = [...(missing?.groups ?? [])]
      .sort((a, b) => a.tracks.length - b.tracks.length)
      .slice(0, 5);
    const leadMissing =
      almostCandidates.length > 0
        ? almostCandidates[rotationSeed % almostCandidates.length]
        : null;
    if (leadMissing) {
      if (leadMissing.local_album_id) usedLocalIds.add(leadMissing.local_album_id);
      cards.push({
        key: `missing-${leadMissing.catalog_album_id}`,
        eyebrow: 'Almost Complete',
        title: leadMissing.album_title,
        subtitle: `${leadMissing.tracks.length} track${leadMissing.tracks.length === 1 ? '' : 's'} missing · ${leadMissing.artist_name}`,
        gradient:
          'linear-gradient(145deg, color-mix(in srgb, var(--pd-hires) 36%, #18181f) 0%, #14141a 100%)',
        accentDot: 'var(--pd-hires)',
        coverUrl: leadMissing.local_album_id
          ? mediaUrl(`/api/v1/artwork/album/${leadMissing.local_album_id}?size=320`)
          : leadMissing.cover_url,
        coverFallback: leadMissing.cover_url,
        ctaLabel: 'Complete Record',
        ctaIcon: 'download',
        onAction: () => grabMissingGroup(leadMissing),
        onOpen: () =>
          onOpenCatalogAlbum('deezer', leadMissing.catalog_album_id, leadMissing.local_album_id),
      });
    }

    let usedUpgradeAlbumId: number | null = null;
    if ((stats?.mp3_count ?? 0) > 0) {
      const lossyAlbums = recentAlbums.filter((a) => a.mp3_count > 0);
      const upgradePool = lossyAlbums.length > 0 ? lossyAlbums : recentAlbums;
      const sample =
        upgradePool.length > 0 ? upgradePool[rotationSeed % upgradePool.length] : null;
      usedUpgradeAlbumId = sample?.id ?? null;
      if (sample) usedLocalIds.add(sample.id);
      cards.push({
        key: `mastering-upgrades-${sample?.id ?? 'all'}`,
        eyebrow: 'Lossless Upgrade',
        title: sample && sample.mp3_count > 0 ? sample.title : `${stats?.mp3_count ?? 0} Lossy Tracks`,
        subtitle:
          sample && sample.mp3_count > 0
            ? `${sample.artist_name} · ${sample.mp3_count} MP3${sample.mp3_count === 1 ? '' : 's'} to upgrade`
            : 'Upgrade MP3 rips to verified FLAC masters',
        gradient:
          'linear-gradient(145deg, color-mix(in srgb, var(--pd-warn) 34%, #18181f) 0%, #14141a 100%)',
        accentDot: 'var(--pd-warn)',
        coverUrl: sample ? mediaUrl(`/api/v1/artwork/album/${sample.id}?size=320`) : null,
        coverFallback: sample?.cover_url ?? null,
        ctaLabel: 'Upgrade to Lossless',
        ctaIcon: 'upgrade',
        onAction: () => void upgradeLossyHighlight(sample && sample.mp3_count > 0 ? sample.id : null),
        onOpen: () =>
          sample && sample.mp3_count > 0
            ? onOpenLocalAlbum(sample.id)
            : onSwitchTab('shelf', 'lab'),
      });
    }

    // Cycle among Verified Master / lossless vault albums, avoiding duplicating the upgrade card
    const verifiedMasters = recentAlbums.filter(
      (a) =>
        (a.hires_count > 0 || (a.flac_count > 0 && a.mp3_count === 0)) &&
        a.id !== usedUpgradeAlbumId &&
        !usedLocalIds.has(a.id),
    );
    const fallbackVault = recentAlbums.filter(
      (a) => a.id !== usedUpgradeAlbumId && !usedLocalIds.has(a.id),
    );
    const masterPool =
      verifiedMasters.length > 0
        ? verifiedMasters
        : fallbackVault.length > 0
          ? fallbackVault
          : recentAlbums;
    const vaultAlbum =
      masterPool.length > 0 ? masterPool[(rotationSeed + 1) % masterPool.length] : null;
    if (vaultAlbum) {
      usedLocalIds.add(vaultAlbum.id);
      const isHiResMaster = vaultAlbum.hires_count > 0;
      cards.push({
        key: `vault-${vaultAlbum.id}`,
        eyebrow: isHiResMaster ? 'Verified Master' : 'From Your Vault',
        title: vaultAlbum.title,
        subtitle: isHiResMaster
          ? `${vaultAlbum.artist_name} · Hi-Res verified`
          : `${vaultAlbum.artist_name} · ${vaultAlbum.effective_owned_tracks} tracks`,
        gradient:
          'linear-gradient(145deg, color-mix(in srgb, var(--pd-ok) 30%, #18181f) 0%, #14141a 100%)',
        accentDot: 'var(--pd-ok)',
        coverUrl: mediaUrl(`/api/v1/artwork/album/${vaultAlbum.id}?size=320`),
        coverFallback: vaultAlbum.cover_url,
        ctaLabel: 'Open Record',
        ctaIcon: 'album',
        onAction: () => onOpenLocalAlbum(vaultAlbum.id),
        onOpen: () => onOpenLocalAlbum(vaultAlbum.id),
      });
    }

    // 4-card Highlight fallback: fill remaining slots with rotated vault records so the rail stays rich
    if (cards.length < 4 && recentAlbums.length > 0) {
      const remaining = rotateArray(
        recentAlbums.filter((a) => !usedLocalIds.has(a.id)),
        rotationSeed,
      );
      for (const alb of remaining) {
        if (cards.length >= 4) break;
        usedLocalIds.add(alb.id);
        const isHiRes = alb.hires_count > 0;
        cards.push({
          key: `vault-fill-${alb.id}`,
          eyebrow: isHiRes ? 'Hi-Res Spotlight' : 'From Your Vault',
          title: alb.title,
          subtitle: `${alb.artist_name} · ${alb.effective_owned_tracks} tracks`,
          gradient:
            'linear-gradient(145deg, color-mix(in srgb, var(--pd-accent) 26%, #18181f) 0%, #14141a 100%)',
          accentDot: isHiRes ? 'var(--pd-hires)' : 'var(--pd-accent)',
          coverUrl: mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`),
          coverFallback: alb.cover_url,
          ctaLabel: 'Open Record',
          ctaIcon: 'album',
          onAction: () => onOpenLocalAlbum(alb.id),
          onOpen: () => onOpenLocalAlbum(alb.id),
        });
      }
    }

    return cards;
  }, [radar, missing, stats, recentAlbums, rotationSeed]);

  const highlightsSignature = useMemo(
    () => highlights.map((c) => c.key).join('|'),
    [highlights],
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

  const recommendedAlbums = useMemo(() => {
    const raw = recommendations?.recommended ?? [];
    if (raw.length <= 1) return raw;
    return rotateArray(raw, rotationSeed);
  }, [recommendations?.recommended, rotationSeed]);
  const showSoulseekWarning = isOnline && Boolean(slskd?.paused_by_user);

  return (
    <div {...ptr.handlers} className="space-y-6">
      {ptr.pullDist > 16 && (
        <div className="pd-caption flex items-center justify-center gap-1.5 py-1 text-[var(--pd-ink-2)]">
          <Icon
            name="refresh"
            size={18}
            className={ptr.ready ? 'text-[var(--pd-accent)]' : ''}
          />
          <span>{ptr.ready ? 'Release to refresh' : 'Pull to refresh'}</span>
        </div>
      )}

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
          {homeSectionOrder
            .filter((id) => !homeSectionHidden.includes(id))
            .map((sectionId) => {
              if (sectionId === 'highlights') {
                if (highlights.length === 0) return null;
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
                      {highlights.map((card) => (
                        <MobileHighlightCard key={card.key} card={card} isLight={isLight} />
                      ))}
                    </div>
                  </section>
                );
              }

              if (sectionId === 'recent') {
                if (recentAlbums.length === 0) return null;
                const isThreeCol = homeRecentCols !== 'standard';
                const recentLimit = isThreeCol ? 9 : 6;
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
                        Library
                      </Button>
                    </div>
                    <div
                      className={
                        isThreeCol
                          ? 'grid grid-cols-3 gap-x-2.5 gap-y-3.5'
                          : 'grid grid-cols-2 gap-x-3 gap-y-4'
                      }
                    >
                      {recentAlbums.slice(0, recentLimit).map((alb) => {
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
                if (recommendedAlbums.length === 0) return null;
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
                        size="sm"
                        className="-mr-2 min-h-[44px] px-2.5 text-[var(--pd-ink-2)]"
                        onClick={() => onOpenExplore?.()}
                      >
                        See more
                      </Button>
                    </div>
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
                        {recommendedAlbums.slice(0, 10).map((item) => (
                          <div
                            key={`${item.provider}-${item.id}`}
                            className="w-[144px] shrink-0"
                          >
                            <div className="relative">
                              <button
                                type="button"
                                onClick={() => onOpenCatalogAlbum(item.provider, item.id)}
                                className="pd-press block w-full text-left"
                              >
                                <CoverImage
                                  src={item.cover_url}
                                  alt={item.title}
                                  radius="md"
                                  className="aspect-square w-full"
                                />
                              </button>
                              <button
                                type="button"
                                aria-label={`Grab ${item.title}`}
                                disabled={grabbingRecId === item.id}
                                onClick={() => void grabRecommendation(item)}
                                className="pd-press absolute bottom-1 right-1 z-10 flex h-11 w-11 items-end justify-end p-1"
                              >
                                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-black/70 text-white backdrop-blur-xs ring-1 ring-white/15">
                                  <Icon
                                    name={
                                      grabbingRecId === item.id ? 'progress_activity' : 'download'
                                    }
                                    size={19}
                                    className={grabbingRecId === item.id ? 'animate-spin' : ''}
                                  />
                                </span>
                              </button>
                            </div>
                            <button
                              type="button"
                              onClick={() => onOpenCatalogAlbum(item.provider, item.id)}
                              className="mt-2 block w-full text-left"
                            >
                              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {item.title}
                              </p>
                              <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                                {item.artist_name}
                              </p>
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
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
                                className="h-12 w-12 shrink-0"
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
                        {discographyGaps.slice(0, 6).map((item) => (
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
                                className="h-12 w-12 shrink-0"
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
                              icon={grabbingRecId === item.id ? 'progress_activity' : 'download'}
                              iconClassName={grabbingRecId === item.id ? 'animate-spin' : undefined}
                              size="lg"
                              variant="secondary"
                              pill
                              disabled={grabbingRecId === item.id}
                              label={`Grab ${item.title}`}
                              onClick={() => void grabRecommendation(item)}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                );
              }

              if (sectionId === 'drops') {
                if (!radar || radar.releases.length === 0) return null;
                return (
                  <section key="drops" className="space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <Icon name="podcasts" size={20} className="text-[var(--pd-accent)]" />
                        <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                          New Drops ({radar.releases.length})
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
                    <div
                      ref={dropsRail.railRef}
                      {...dropsRail.railHandlers}
                      style={dropsRail.railStyle}
                      className="pd-scrollbar-none -mx-4 flex scroll-pl-4 gap-3 overflow-x-auto px-4 pb-1"
                    >
                      {radar.releases.map((rel) => (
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
                                <span
                                  style={{ borderRadius: 'var(--r-sm)' }}
                                  className="pd-micro pd-tabular absolute bottom-1.5 left-1.5 bg-black/80 px-1.5 py-0.5 text-[var(--pd-accent)]"
                                >
                                  {rel.days_ago === 0 ? 'Today' : `${rel.days_ago}d`}
                                </span>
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
                            className="mt-2 block w-full text-left"
                          >
                            <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                              {rel.title}
                            </p>
                            <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                              {rel.artist_name}
                            </p>
                          </button>
                        </div>
                      ))}
                    </div>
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
  );
}
