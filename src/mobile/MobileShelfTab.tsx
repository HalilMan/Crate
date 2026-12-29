import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import { buildStackedAlbums, type StackedAlbumEntry } from '../lib/editionStacking';
import { resolveArtistPortrait } from '../lib/releaseNormalize';
import { useArtistPrefetch } from '../lib/useArtistPrefetch';
import type {
  LibraryTrackSort,
  LocalAlbumSummary,
  LocalArtist,
  LocalTrack,
  SortDirection,
} from '../api/types';
import { mediaUrl, useConnectionStore } from '../state/connection';
import { useDownloadsUiStore, useEnqueueDownloads } from '../state/downloadsUi';
import {
  buildMasteringIssues,
  formatCorruptedLabel,
  useMasteringUiStore,
  type MasteringFilter,
  type MasteringIssueItem,
} from '../state/masteringUi';
import {
  loadOfflineShelfSnapshot,
  saveOfflineShelfSnapshot,
  type OfflineShelfSnapshot,
} from '../state/offlineShelfCache';
import { useUiPrefsStore } from '../state/uiPrefs';
import { DuplicatesModal } from '../components/DuplicatesModal';
import { EditionPickerOverlay } from '../components/EditionPickerOverlay';
import { LibraryDynamicShelves } from '../components/LibraryDynamicShelves';
import { MasteringHealthStrip } from '../components/MasteringHealthStrip';
import { IntegritySweepProgressBar, useIntegritySweep } from '../components/IntegritySweepBar';
import {
  UnifiedAlbumGroup,
  type UnifiedAlbumGroupRowItem,
} from '../components/UnifiedAlbumGroup';
import { VirtualizedLibrarySongs } from '../components/VirtualizedLibrarySongs';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  EmptyState,
  Icon,
  IconButton,
  SearchInput,
  Segmented,
  Skeleton,
} from '../ui';
import {
  FastScrollRail,
  buildLetterBuckets,
  buildYearBuckets,
  yearBucketForItem,
  type FastScrollBucket,
} from './FastScrollRail';
import { hapticMedium } from './mobileNative';
import { MobileSheet } from './MobileSheet';
import { MobileActionSheet, type MobileActionSheetItem, type MobileCertPayload } from './MobileSheets';
import { PullToRefreshIndicator } from './PullToRefreshIndicator';
import { usePullToRefresh } from './usePullToRefresh';

export type MobileShelfSub = 'albums' | 'artists' | 'songs' | 'wanted' | 'lab';

type AlbumFilter = 'all' | 'incomplete' | 'complete' | 'lossy' | 'hires';
type ArtistFilter = 'all' | 'following' | 'unfollowed';

const EMPTY_ALBUMS: LocalAlbumSummary[] = [];
const EMPTY_ARTISTS: LocalArtist[] = [];

function ProgressiveSentinel({
  hasMore,
  remaining,
  onLoadMore,
}: {
  hasMore: boolean;
  remaining: number;
  onLoadMore: () => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!hasMore) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadMore();
      },
      { rootMargin: '240px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, onLoadMore]);

  if (!hasMore) return null;
  return (
    <div ref={ref} className="flex justify-center pt-2">
      <Button variant="ghost" size="lg" onClick={onLoadMore}>
        Show more ({remaining} left)
      </Button>
    </div>
  );
}

function FilterChip({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      style={{
        borderRadius: 'var(--r-pill)',
        backgroundColor: active ? 'var(--pd-accent-soft)' : 'var(--pd-surface-1)',
        border: active
          ? '1px solid color-mix(in srgb, var(--pd-accent) 40%, transparent)'
          : '1px solid var(--pd-hairline)',
        color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
      }}
      className={`pd-press pd-body-sm inline-flex min-h-[44px] items-center whitespace-nowrap px-3.5 cursor-pointer transition-colors ${
        active ? 'font-semibold' : 'font-medium hover:text-[var(--pd-ink-1)]'
      }`}
    >
      {label}
    </button>
  );
}

export function MobileShelfTab({
  scrollRef,
  sub,
  decadeFilter = null,
  onClearDecadeFilter,
  onChangeSub,
  onOpenLocalAlbum,
  onOpenCatalogAlbum,
  onOpenLocalArtist,
  onOpenCert,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  sub: MobileShelfSub;
  decadeFilter?: number | null;
  onClearDecadeFilter?: () => void;
  onChangeSub: (sub: MobileShelfSub) => void;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenCatalogAlbum?: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenLocalArtist: (id: number, seed?: ArtistDetailSeed) => void;
  onOpenCert: (cert: MobileCertPayload) => void;
}) {
  const qc = useQueryClient();
  const { getHoverHandlers: getArtistPrefetchHandlers, getAlbumPrefetchHandlers } =
    useArtistPrefetch();
  const isOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const libraryLayout = useUiPrefsStore((s) => s.libraryLayout);
  const setLibraryLayout = useUiPrefsStore((s) => s.setLibraryLayout);
  const albumSort = useUiPrefsStore((s) => s.mobileAlbumSort);
  const setAlbumSort = useUiPrefsStore((s) => s.setMobileAlbumSort);
  const stackEditions = useUiPrefsStore((s) => s.stackEditions);
  const setStackEditions = useUiPrefsStore((s) => s.setStackEditions);
  const artistSort = useUiPrefsStore((s) => s.libraryArtistSort);
  const setArtistSort = useUiPrefsStore((s) => s.setLibraryArtistSort);
  const wantedSort = useUiPrefsStore((s) => s.wantedSort);
  const setWantedSort = useUiPrefsStore((s) => s.setWantedSort);
  const wantedCompactGrouped = useUiPrefsStore((s) => s.wantedCompactGrouped);
  const setWantedCompactGrouped = useUiPrefsStore((s) => s.setWantedCompactGrouped);
  const wantedCollapsedGroups = useUiPrefsStore((s) => s.wantedCollapsedGroups);
  const toggleWantedGroupCollapsed = useUiPrefsStore((s) => s.toggleWantedGroupCollapsed);
  const setWantedCollapsedGroups = useUiPrefsStore((s) => s.setWantedCollapsedGroups);
  const collapsedWantedSet = useMemo(
    () => new Set(wantedCollapsedGroups),
    [wantedCollapsedGroups],
  );
  const labSort = useUiPrefsStore((s) => s.masteringSort);
  const setLabSort = useUiPrefsStore((s) => s.setMasteringSort);
  const labFilter = useUiPrefsStore((s) => s.masteringFilter);
  const setLabFilter = useUiPrefsStore((s) => s.setMasteringFilter);
  const labCompactGrouped = useUiPrefsStore((s) => s.masteringCompactGrouped);
  const setLabCompactGrouped = useUiPrefsStore((s) => s.setMasteringCompactGrouped);
  const masteringExpandedGroups = useUiPrefsStore((s) => s.masteringExpandedGroups);
  const toggleMasteringGroupExpanded = useUiPrefsStore((s) => s.toggleMasteringGroupExpanded);
  const setMasteringExpandedGroups = useUiPrefsStore((s) => s.setMasteringExpandedGroups);
  const expandedLabSet = useMemo(() => new Set(masteringExpandedGroups), [masteringExpandedGroups]);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const enqueueMut = useEnqueueDownloads();

  const [filter, setFilter] = useState('');
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [albumFilter, setAlbumFilter] = useState<AlbumFilter>('all');
  const [artistFilter, setArtistFilter] = useState<ArtistFilter>('all');
  const [missingCoverOnly, setMissingCoverOnly] = useState(false);
  const [songSort, setSongSort] = useState<LibraryTrackSort>('recent');
  const [songDir, setSongDir] = useState<SortDirection>('desc');
  const [editionPickerStack, setEditionPickerStack] = useState<StackedAlbumEntry | null>(null);
  const [duplicatesModalOpen, setDuplicatesModalOpen] = useState(false);
  const [labActionTarget, setLabActionTarget] = useState<MasteringIssueItem | null>(null);
  const [bestAvailableSheetOpen, setBestAvailableSheetOpen] = useState(false);
  const [songsSnapshot, setSongsSnapshot] = useState<LocalTrack[]>([]);
  const songsJumpRef = useRef<((index: number) => void) | null>(null);
  const albumListRef = useRef<HTMLDivElement | null>(null);
  const artistListRef = useRef<HTMLDivElement | null>(null);
  const integritySweep = useIntegritySweep(isOnline && sub === 'lab');
  const unlockBestMut = useMutation({
    mutationFn: (trackId: number) => api.unlockTrackBestAvailable(trackId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      pushToast({
        title: 'Unlocked upgrade checks',
        subtitle: 'Track can be upgraded again in Mastering',
        tone: 'default',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Could not unlock track',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });
  const [albumLimit, setAlbumLimit] = useState(60);
  const [artistLimit, setArtistLimit] = useState(60);
  const [offlineSnap, setOfflineSnap] = useState<OfflineShelfSnapshot | null>(null);
  const dismissedMasteringIds = useMasteringUiStore((s) => s.dismissedIds);
  const dismissMasteringTrack = useMasteringUiStore((s) => s.dismissTrack);
  const restoreAllMastering = useMasteringUiStore((s) => s.restoreAll);

  useEffect(() => {
    void loadOfflineShelfSnapshot().then((snap) => {
      if (snap) setOfflineSnap(snap);
    });
  }, []);

  const {
    data: albumsData,
    isFetching: albumsFetching,
    refetch: refetchAlbums,
  } = useQuery({
    queryKey: ['library', 'albums', 'recent'],
    queryFn: () => api.getAlbums({ sort: 'recent' }),
    enabled: isOnline && (sub === 'albums' || sub === 'artists'),
  });

  const {
    data: artistsData,
    isFetching: artistsFetching,
    refetch: refetchArtists,
  } = useQuery({
    queryKey: ['library', 'artists', 'all'],
    queryFn: () => api.getArtists(),
    enabled: isOnline && (sub === 'artists' || sub === 'albums'),
  });

  const { data: shelvesData } = useQuery({
    queryKey: ['library', 'shelves'],
    queryFn: api.getLibraryShelves,
    enabled: isOnline && (sub === 'albums' || sub === 'songs'),
  });

  const { data: duplicatesPreview } = useQuery({
    queryKey: ['library', 'duplicates'],
    queryFn: api.getDuplicates,
    enabled: isOnline && (sub === 'albums' || sub === 'artists' || sub === 'songs'),
  });

  const albums = albumsData ?? EMPTY_ALBUMS;
  const artists = artistsData ?? EMPTY_ARTISTS;

  useEffect(() => {
    if (!isOnline) return;
    if (!albumsData?.length && !artistsData?.length) return;
    const next: OfflineShelfSnapshot = {
      updatedAt: Date.now(),
      albums: albumsData ?? EMPTY_ALBUMS,
      artists: artistsData ?? EMPTY_ARTISTS,
    };
    setOfflineSnap(next);
    void saveOfflineShelfSnapshot(next);
  }, [isOnline, albumsData, artistsData]);

  const { data: missing } = useQuery({
    queryKey: ['missing', 'summary'],
    queryFn: api.getMissingSummary,
    enabled: isOnline && sub === 'wanted',
  });

  const { data: audit, refetch: refetchAudit } = useQuery({
    queryKey: ['audit', 'summary'],
    queryFn: api.getAuditSummary,
    enabled: isOnline && sub === 'lab',
  });

  const scanMissingMut = useMutation({
    mutationFn: () => api.scanMissing(true),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['missing'] }),
  });

  const batchAuditMut = useMutation({
    mutationFn: () => api.auditBatchFlacs(30),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      pushToast({
        title: 'Mastering audit complete',
        subtitle: 'Updated verified and suspect track counts',
      });
    },
    onError: (err: Error) =>
      pushToast({ title: 'Audit failed', subtitle: err.message, tone: 'error' }),
  });

  const handleRefresh = () => {
    if (sub === 'albums') return refetchAlbums();
    if (sub === 'artists') return refetchArtists();
    if (sub === 'songs') return qc.invalidateQueries({ queryKey: ['library', 'tracks-page'] });
    if (sub === 'wanted') return scanMissingMut.mutateAsync();
    return refetchAudit();
  };

  const ptr = usePullToRefresh(scrollRef, handleRefresh);

  const effectiveAlbums = isOnline ? albums : (offlineSnap?.albums ?? []);
  const effectiveArtists = isOnline ? artists : (offlineSnap?.artists ?? []);
  const missingCoverIdSet = useMemo(
    () => new Set(shelvesData?.missing_covers.album_ids ?? []),
    [shelvesData],
  );
  const missingCoverCount = shelvesData?.missing_covers.count ?? 0;

  useEffect(() => {
    if (missingCoverOnly && missingCoverCount === 0) {
      setMissingCoverOnly(false);
    }
  }, [missingCoverOnly, missingCoverCount]);

  const q = filter.trim().toLowerCase();

  const filteredAlbums = useMemo(() => {
    const base = effectiveAlbums.filter((a) => {
      if (decadeFilter != null) {
        const y = a.release_year;
        if (!y || y < decadeFilter || y >= decadeFilter + 10) return false;
      }
      if (
        q &&
        !(a.title ?? '').toLowerCase().includes(q) &&
        !(a.artist_name ?? '').toLowerCase().includes(q)
      ) {
        return false;
      }
      if (missingCoverOnly) {
        const isMissing = missingCoverIdSet.size > 0
          ? missingCoverIdSet.has(a.id)
          : !a.cover_path?.trim();
        if (!isMissing) return false;
      }
      const total = a.expected_tracks ?? 0;
      const incomplete = !a.artist_is_local_only && total > 0 && a.effective_owned_tracks < total;
      if (albumFilter === 'incomplete') return incomplete;
      if (albumFilter === 'complete') return !incomplete;
      if (albumFilter === 'lossy') return (a.mp3_count ?? 0) > 0;
      if (albumFilter === 'hires') return (a.hires_count ?? 0) > 0;
      return true;
    });

    if (albumSort === 'recent') return base;
    const sorted = [...base];
    sorted.sort((a, b) => {
      if (albumSort === 'title') {
        return (a.title ?? '').localeCompare(b.title ?? '', undefined, { sensitivity: 'base' });
      }
      if (albumSort === 'artist') {
        const cmp = (a.artist_name ?? '').localeCompare(b.artist_name ?? '', undefined, {
          sensitivity: 'base',
        });
        if (cmp !== 0) return cmp;
        return (a.title ?? '').localeCompare(b.title ?? '', undefined, { sensitivity: 'base' });
      }
      const ya = a.release_year ?? 0;
      const yb = b.release_year ?? 0;
      if (yb !== ya) return yb - ya;
      return (a.title ?? '').localeCompare(b.title ?? '', undefined, { sensitivity: 'base' });
    });
    return sorted;
  }, [effectiveAlbums, q, albumFilter, albumSort, missingCoverOnly, missingCoverIdSet, decadeFilter]);

  const stackedAlbums = useMemo(
    () => buildStackedAlbums(filteredAlbums, stackEditions),
    [filteredAlbums, stackEditions],
  );
  const stackedGroupCount = useMemo(
    () => buildStackedAlbums(effectiveAlbums, true).filter((e) => e.editions.length > 1).length,
    [effectiveAlbums],
  );

  const filteredArtists = useMemo(() => {
    const base = effectiveArtists.filter((a) => {
      if (q && !(a.display_name ?? '').toLowerCase().includes(q)) return false;
      if (artistFilter === 'following') return Boolean(a.track_discography);
      if (artistFilter === 'unfollowed') return !a.track_discography;
      return true;
    });

    const sorted = [...base];
    sorted.sort((a, b) => {
      if (Boolean(a.track_discography) !== Boolean(b.track_discography)) {
        return a.track_discography ? -1 : 1;
      }
      if (artistSort === 'albums') {
        if (b.album_count !== a.album_count) return b.album_count - a.album_count;
      } else if (artistSort === 'tracks') {
        if (b.track_count !== a.track_count) return b.track_count - a.track_count;
      }
      return (a.display_name ?? '').localeCompare(b.display_name ?? '', undefined, {
        sensitivity: 'base',
      });
    });
    return sorted;
  }, [effectiveArtists, q, artistFilter, artistSort]);

  const filteredGroups = useMemo(() => {
    const base = (missing?.groups ?? []).filter(
      (g) =>
        !q ||
        (g.album_title ?? '').toLowerCase().includes(q) ||
        (g.artist_name ?? '').toLowerCase().includes(q),
    );
    const sorted = [...base];
    sorted.sort((a, b) => {
      if (wantedSort === 'fewest') return a.tracks.length - b.tracks.length;
      if (wantedSort === 'most') return b.tracks.length - a.tracks.length;
      return (a.album_title ?? '').localeCompare(b.album_title ?? '', undefined, {
        sensitivity: 'base',
      });
    });
    return sorted;
  }, [missing, q, wantedSort]);

  const rawCorruptedTracks = audit?.corrupted_tracks ?? [];
  const rawSuspectTracks = audit?.suspect_tracks ?? [];
  const rawLossyTracks = audit?.lossy_tracks ?? audit?.mp3_tracks ?? [];
  const activeCorruptedPreCount = useMemo(
    () => rawCorruptedTracks.filter((t) => !dismissedMasteringIds[t.id]).length,
    [rawCorruptedTracks, dismissedMasteringIds],
  );
  const activeSuspectPreCount = useMemo(
    () => rawSuspectTracks.filter((t) => !dismissedMasteringIds[t.id]).length,
    [rawSuspectTracks, dismissedMasteringIds],
  );
  const unverifiedFlacCount = audit?.unverified_flac_count ?? 0;
  const effectiveLabFilter: MasteringFilter =
    labFilter ??
    (activeCorruptedPreCount > 0
      ? 'corrupted'
      : activeSuspectPreCount > 0
        ? 'suspect'
        : 'lossy');

  const masteringData = useMemo(() => {
    const built = buildMasteringIssues({
      corruptedTracks: rawCorruptedTracks,
      suspectTracks: rawSuspectTracks,
      lossyTracks: rawLossyTracks,
      dismissedIds: dismissedMasteringIds,
      filter: effectiveLabFilter,
      query: '',
    });
    const sortedFlat = [...built.flatItems].sort((a, b) => {
      if (labSort === 'title') {
        return (a.track.title ?? '').localeCompare(b.track.title ?? '', undefined, {
          sensitivity: 'base',
        });
      }
      if (labSort === 'bitrate') {
        return (a.track.bitrate_kbps ?? 9999) - (b.track.bitrate_kbps ?? 9999);
      }
      const cmp = (a.track.artist_name ?? '').localeCompare(b.track.artist_name ?? '', undefined, {
        sensitivity: 'base',
      });
      if (cmp !== 0) return cmp;
      return (a.track.title ?? '').localeCompare(b.track.title ?? '', undefined, {
        sensitivity: 'base',
      });
    });
    return { ...built, flatItems: sortedFlat };
  }, [
    rawCorruptedTracks,
    rawSuspectTracks,
    rawLossyTracks,
    dismissedMasteringIds,
    effectiveLabFilter,
    filter,
    labSort,
  ]);

  const fastScrollConfig = useMemo<{
    mode: 'alpha' | 'year';
    buckets: FastScrollBucket[];
  } | null>(() => {
    if (sub === 'albums' && stackedAlbums.length >= 6) {
      if (albumSort === 'title') {
        return {
          mode: 'alpha',
          buckets: buildLetterBuckets(stackedAlbums, (e) => e.displayTitle),
        };
      }
      if (albumSort === 'artist') {
        return {
          mode: 'alpha',
          buckets: buildLetterBuckets(stackedAlbums, (e) => e.primary.artist_name),
        };
      }
      if (albumSort === 'year') {
        return {
          mode: 'year',
          buckets: buildYearBuckets(stackedAlbums, (e) =>
            yearBucketForItem(e.primary.release_year, null),
          ),
        };
      }
      return {
        mode: 'year',
        buckets: buildYearBuckets(stackedAlbums, (e) =>
          yearBucketForItem(e.primary.release_year, e.primary.latest_mtime),
        ),
      };
    }
    if (sub === 'artists' && filteredArtists.length >= 6) {
      return {
        mode: 'alpha',
        buckets: buildLetterBuckets(filteredArtists, (a) => a.display_name),
      };
    }
    if (sub === 'songs' && songsSnapshot.length >= 8) {
      if (songSort === 'title') {
        return {
          mode: 'alpha',
          buckets: buildLetterBuckets(songsSnapshot, (t) => t.title),
        };
      }
      if (songSort === 'artist') {
        return {
          mode: 'alpha',
          buckets: buildLetterBuckets(songsSnapshot, (t) => t.artist_name),
        };
      }
      if (songSort === 'album') {
        return {
          mode: 'alpha',
          buckets: buildLetterBuckets(songsSnapshot, (t) => t.album_title),
        };
      }
    }
    return null;
  }, [sub, stackedAlbums, albumSort, filteredArtists, songsSnapshot, songSort]);

  const scrollElementIntoMain = useCallback(
    (container: HTMLDivElement | null, targetIndex: number) => {
      if (!container) return;
      const el = container.querySelector<HTMLElement>(`[data-fast-scroll-idx="${targetIndex}"]`);
      if (!el) return;
      const scroller = scrollRef?.current;
      if (scroller) {
        const scrollerRect = scroller.getBoundingClientRect();
        const elRect = el.getBoundingClientRect();
        const nextTop = Math.max(0, scroller.scrollTop + (elRect.top - scrollerRect.top) - 12);
        scroller.scrollTo({ top: nextTop, behavior: 'auto' });
      } else {
        el.scrollIntoView({ block: 'start', behavior: 'auto' });
      }
    },
    [scrollRef],
  );

  const handleFastScrollJump = useCallback(
    (bucket: FastScrollBucket) => {
      if (sub === 'songs') {
        songsJumpRef.current?.(bucket.index);
        return;
      }
      if (sub === 'albums') {
        if (bucket.index >= albumLimit) {
          setAlbumLimit(bucket.index + 40);
          window.requestAnimationFrame(() =>
            scrollElementIntoMain(albumListRef.current, bucket.index),
          );
        } else {
          scrollElementIntoMain(albumListRef.current, bucket.index);
        }
        return;
      }
      if (sub === 'artists') {
        if (bucket.index >= artistLimit) {
          setArtistLimit(bucket.index + 40);
          window.requestAnimationFrame(() =>
            scrollElementIntoMain(artistListRef.current, bucket.index),
          );
        } else {
          scrollElementIntoMain(artistListRef.current, bucket.index);
        }
      }
    },
    [sub, albumLimit, artistLimit, scrollElementIntoMain],
  );

  const hasFastScrollRail = Boolean(fastScrollConfig && fastScrollConfig.buckets.length >= 2);

  useEffect(() => {
    setAlbumLimit(60);
  }, [q, albumFilter, albumSort, sub]);

  useEffect(() => {
    setArtistLimit(60);
  }, [q, artistFilter, artistSort, sub]);

  const hasActiveFilter =
    (sub === 'albums' && (albumSort !== 'recent' || albumFilter !== 'all' || missingCoverOnly)) ||
    (sub === 'artists' && (artistSort !== 'name' || artistFilter !== 'all')) ||
    (sub === 'songs' && (songSort !== 'recent' || songDir !== 'desc' || missingCoverOnly)) ||
    (sub === 'wanted' && wantedSort !== 'fewest') ||
    (sub === 'lab' && labSort !== 'artist');

  const resetCurrentFilters = () => {
    if (sub === 'albums') {
      setAlbumSort('recent');
      setAlbumFilter('all');
      setMissingCoverOnly(false);
    } else if (sub === 'artists') {
      setArtistSort('name');
      setArtistFilter('all');
    } else if (sub === 'songs') {
      setSongSort('recent');
      setSongDir('desc');
      setMissingCoverOnly(false);
    } else if (sub === 'wanted') {
      setWantedSort('fewest');
    } else {
      setLabSort('artist');
    }
  };

  if (!isOnline && !offlineSnap) {
    return (
      <EmptyState
        icon="cloud_off"
        title="Library Needs Your PC Online"
        description="Open Library once while connected to your PC to cache your library offline, or switch to Search."
      />
    );
  }

  const filterPlaceholder = sub === 'lab' ? 'Filter mastering…' : `Filter ${sub}…`;
  const supportsLayoutToggle = sub === 'albums' || sub === 'artists';

  const openMasteringCert = async (t: LocalTrack) => {
    try {
      const res = await api.auditLocalTrack(t.id);
      onOpenCert({
        localTrackId: t.id,
        title: t.title,
        artist: t.artist_name,
        album: t.album_title,
        masterCeiling: res.track?.master_ceiling ?? t.master_ceiling,
        masterCeilingSource: res.track?.master_ceiling_source ?? t.master_ceiling_source,
        onPickSource: () => {
          hapticMedium();
          enqueueMut.mutate({
            items: [
              {
                target_artist: t.artist_name,
                target_album: t.album_title,
                target_track: t.title,
                target_track_number: t.track_number,
                target_disc_number: t.disc_number,
                target_duration_ms: t.duration_ms,
                target_isrc: t.isrc,
                replace_local_track_id: t.id,
                require_selection: true,
              },
            ],
            openPickerIfManual: true,
          });
        },
        onDismiss: () => {
          dismissMasteringTrack(t.id);
          pushToast({
            title: 'Marked as verified',
            subtitle: `${t.artist_name} — ${t.title}`,
          });
        },
        report: res.report,
      });
    } catch (err) {
      pushToast({
        title: 'Mastering audit failed',
        subtitle: (err as Error).message || 'Could not inspect audio file',
        tone: 'error',
      });
    }
  };

  return (
    <div {...ptr.handlers}>
      <PullToRefreshIndicator state={ptr} />
      <div className="space-y-4">

      {/* Uniform 44px controls — all 5 tabs fit inside 360px with zero scroll or truncation */}
      <div className="space-y-2.5">
        <Segmented<MobileShelfSub>
          size="lg"
          fullWidth
          value={sub}
          onChange={onChangeSub}
          className="[&>button]:px-1 [&>button]:text-[11.5px]"
          options={[
            { value: 'albums', label: 'Albums' },
            { value: 'artists', label: 'Artists' },
            { value: 'songs', label: 'Songs' },
            { value: 'wanted', label: 'Wanted' },
            { value: 'lab', label: 'Mastering' },
          ]}
        />

        {sub === 'albums' && decadeFilter != null && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onClearDecadeFilter?.()}
              style={{
                borderRadius: 'var(--r-pill)',
                backgroundColor: 'var(--pd-accent-soft)',
                color: 'var(--pd-accent)',
                border: '1px solid color-mix(in srgb, var(--pd-accent) 40%, transparent)',
              }}
              className="pd-press pd-body-sm inline-flex min-h-[44px] items-center gap-1.5 px-3.5 font-medium"
            >
              <Icon name="history" size={16} />
              <span className="pd-tabular">Era: {decadeFilter}s</span>
              <Icon name="close" size={16} />
            </button>
          </div>
        )}

        {sub !== 'lab' && (
          <div className="flex w-full min-w-0 items-center gap-2">
            <SearchInput
              size="lg"
              value={filter}
              onValueChange={setFilter}
              placeholder={filterPlaceholder}
              wrapperClassName="min-w-0 flex-1"
            />
            <div
              style={{
                height: 'var(--pd-h-lg)',
                borderRadius: 'var(--r-pill)',
                backgroundColor: 'var(--pd-surface-2)',
                boxShadow: 'inset 0 0 0 1px var(--pd-hairline-strong)',
              }}
              className="inline-flex shrink-0 items-center overflow-hidden"
            >
              <button
                type="button"
                aria-label="Sort and filter"
                aria-pressed={hasActiveFilter}
                onClick={() => setFilterSheetOpen(true)}
                style={{
                  backgroundColor: hasActiveFilter ? 'var(--pd-accent-soft)' : 'transparent',
                  color: hasActiveFilter ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                }}
                className="pd-press inline-flex h-full w-11 items-center justify-center transition-colors hover:text-[var(--pd-ink-1)]"
              >
                <Icon name="tune" size={20} filled={hasActiveFilter} />
              </button>
              <span aria-hidden="true" className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]" />
              {supportsLayoutToggle ? (
                <button
                  type="button"
                  aria-label={libraryLayout === 'grid' ? 'Switch to list view' : 'Switch to grid view'}
                  aria-pressed={libraryLayout === 'list'}
                  onClick={() => setLibraryLayout(libraryLayout === 'grid' ? 'list' : 'grid')}
                  className="pd-press inline-flex h-full w-11 items-center justify-center text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)]"
                >
                  <Icon
                    name={libraryLayout === 'grid' ? 'view_list' : 'grid_view'}
                    size={20}
                  />
                </button>
              ) : (
                <button
                  type="button"
                  aria-label={sub === 'wanted' ? 'Scan wanted tracks' : 'Refresh library'}
                  disabled={sub === 'wanted' && scanMissingMut.isPending}
                  onClick={() => void handleRefresh()}
                  className="pd-press inline-flex h-full w-11 items-center justify-center text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)] disabled:opacity-50"
                >
                  <Icon
                    name="refresh"
                    size={20}
                    className={
                      albumsFetching || artistsFetching || scanMissingMut.isPending
                        ? 'animate-spin'
                        : ''
                    }
                  />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {!isOnline && (
        <Card
          padding="sm"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--pd-warn) 10%, var(--pd-surface-2))',
          }}
          className="flex items-center justify-between gap-2 px-3.5 py-2.5"
        >
          <Badge tone="warn" icon="cloud_off">
            Cached · PC Offline
          </Badge>
          <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
            {effectiveAlbums.length} albums · {effectiveArtists.length} artists
          </span>
        </Card>
      )}

      {!isOnline && (sub === 'wanted' || sub === 'lab' || sub === 'songs') ? (
        <Card radius="lg" padding="lg" className="pd-body-sm text-center text-[var(--pd-ink-2)]">
          Songs, Wanted &amp; Mastering require your PC online. Browse cached Albums &amp; Artists
          or use Search to queue offline.
        </Card>
      ) : (
        sub === 'albums' && (
          <div className="space-y-4">
            {isOnline && (
              <LibraryDynamicShelves
                mobile
                shelves={shelvesData}
                onOpenLocalAlbum={onOpenLocalAlbum}
              />
            )}

            {(missingCoverCount > 0 || stackedGroupCount > 0) && (
              <div className="flex flex-wrap items-center gap-2">
                <FilterChip
                  active={stackEditions}
                  label={
                    stackedGroupCount > 0
                      ? `Stack Editions (${stackedGroupCount})`
                      : 'Stack Editions'
                  }
                  onClick={() => setStackEditions(!stackEditions)}
                />
                {missingCoverCount > 0 && (
                  <FilterChip
                    active={missingCoverOnly}
                    label={`Missing Covers (${missingCoverCount})`}
                    onClick={() => setMissingCoverOnly((v) => !v)}
                  />
                )}
              </div>
            )}

            {albumsFetching && effectiveAlbums.length === 0 ? (
              <div className="grid grid-cols-2 gap-x-3 gap-y-4">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="space-y-2">
                    <Skeleton className="aspect-square w-full" radius="md" />
                    <Skeleton className="h-3.5 w-3/4" radius="sm" />
                    <Skeleton className="h-3 w-1/2" radius="sm" />
                  </div>
                ))}
              </div>
            ) : stackedAlbums.length === 0 ? (
              <EmptyState
                icon="album"
                title="No albums found"
                description={
                  q || albumFilter !== 'all' || missingCoverOnly
                    ? 'Try clearing your search or filter.'
                    : 'Your library albums will appear here.'
                }
              />
            ) : libraryLayout === 'list' ? (
              <div ref={albumListRef} className={`space-y-3 ${hasFastScrollRail ? 'pr-6' : ''}`}>
                <div className="divide-y divide-[var(--pd-hairline)]">
                  {stackedAlbums.slice(0, albumLimit).map((entry, idx) => {
                    const alb = entry.primary;
                    const isStacked = entry.editions.length > 1;
                    const total = alb.expected_tracks ?? 0;
                    const incomplete =
                      !alb.artist_is_local_only &&
                      total > 0 &&
                      alb.effective_owned_tracks < total;
                    return (
                      <button
                        key={entry.key}
                        data-fast-scroll-idx={idx}
                        type="button"
                        disabled={!isOnline}
                        {...getAlbumPrefetchHandlers({ localAlbumId: alb.id })}
                        onClick={() => {
                          if (!isOnline) return;
                          if (isStacked) {
                            setEditionPickerStack(entry);
                            return;
                          }
                          onOpenLocalAlbum(alb.id, {
                            title: alb.title,
                            artistName: alb.artist_name,
                            coverUrl:
                              mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`) ??
                              alb.cover_url,
                            year: alb.release_year ? String(alb.release_year) : null,
                            releaseType: alb.release_type,
                            trackCount: alb.expected_tracks ?? alb.effective_owned_tracks,
                          });
                        }}
                        className="pd-press flex min-h-[60px] w-full items-center gap-3 py-2.5 text-left disabled:opacity-90"
                      >
                        <div className="relative h-12 w-12 shrink-0">
                          {isStacked && (
                            <span
                              aria-hidden="true"
                              style={{
                                borderRadius: 'var(--r-sm)',
                                backgroundColor: 'var(--pd-surface-3)',
                                border: '1px solid var(--pd-hairline-strong)',
                              }}
                              className="pointer-events-none absolute -top-1 left-1 right-1 h-2"
                            />
                          )}
                          <CoverImage
                            src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=160`)}
                            fallbackSrc={alb.cover_url}
                            alt={entry.displayTitle}
                            radius="sm"
                            className="relative aspect-square h-12 w-12 shrink-0"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                            {entry.displayTitle}
                          </p>
                          <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                            {[
                              alb.artist_name,
                              alb.release_year ? String(alb.release_year) : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {isStacked ? (
                            <Badge tone="neutral">{entry.editions.length} ed.</Badge>
                          ) : (alb.mp3_count ?? 0) > 0 ? (
                            <Badge tone="warn">Upgrade</Badge>
                          ) : studioTelemetry && (alb.quality_summary || alb.primary_codec) ? (
                            <Badge tone={(alb.hires_count ?? 0) > 0 ? 'hires' : 'ok'}>
                              {alb.quality_summary || alb.primary_codec.toUpperCase()}
                            </Badge>
                          ) : null}
                          {incomplete ? (
                            <Badge tone="accent">
                              {alb.effective_owned_tracks}/{total}
                            </Badge>
                          ) : (
                            <span className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                              {alb.effective_owned_tracks}t
                            </span>
                          )}
                          <Icon name="chevron_right" size={18} className="text-[var(--pd-ink-3)]" />
                        </div>
                      </button>
                    );
                  })}
                </div>
                <ProgressiveSentinel
                  hasMore={stackedAlbums.length > albumLimit}
                  remaining={stackedAlbums.length - albumLimit}
                  onLoadMore={() => setAlbumLimit((n) => n + 60)}
                />
              </div>
            ) : (
              <div ref={albumListRef} className={`space-y-3 ${hasFastScrollRail ? 'pr-6' : ''}`}>
                <div className="grid grid-cols-2 gap-x-3 gap-y-4">
                  {stackedAlbums.slice(0, albumLimit).map((entry, idx) => {
                    const alb = entry.primary;
                    const isStacked = entry.editions.length > 1;
                    const total = alb.expected_tracks ?? 0;
                    const pct =
                      total > 0
                        ? Math.min(100, Math.round((alb.effective_owned_tracks / total) * 100))
                        : 100;
                    const incomplete =
                      !alb.artist_is_local_only &&
                      total > 0 &&
                      alb.effective_owned_tracks < total;
                    return (
                      <button
                        key={entry.key}
                        data-fast-scroll-idx={idx}
                        type="button"
                        disabled={!isOnline}
                        {...getAlbumPrefetchHandlers({ localAlbumId: alb.id })}
                        onClick={() => {
                          if (!isOnline) return;
                          if (isStacked) {
                            setEditionPickerStack(entry);
                            return;
                          }
                          onOpenLocalAlbum(alb.id, {
                            title: alb.title,
                            artistName: alb.artist_name,
                            coverUrl:
                              mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`) ??
                              alb.cover_url,
                            year: alb.release_year ? String(alb.release_year) : null,
                            releaseType: alb.release_type,
                            trackCount: alb.expected_tracks ?? alb.effective_owned_tracks,
                          });
                        }}
                        className="pd-press min-w-0 text-left disabled:opacity-90"
                      >
                        <div className={`relative w-full ${isStacked ? 'pt-2' : ''}`}>
                          {isStacked && (
                            <>
                              <div
                                aria-hidden="true"
                                style={{
                                  borderRadius: 'var(--r-sm)',
                                  backgroundColor: 'var(--pd-surface-3)',
                                  border: '1px solid var(--pd-hairline)',
                                }}
                                className="pointer-events-none absolute inset-x-3.5 top-0 h-3 opacity-60"
                              />
                              <div
                                aria-hidden="true"
                                style={{
                                  borderRadius: 'var(--r-sm)',
                                  backgroundColor: 'var(--pd-surface-3)',
                                  border: '1px solid var(--pd-hairline-strong)',
                                }}
                                className="pointer-events-none absolute inset-x-1.5 top-1 h-3 opacity-90"
                              />
                            </>
                          )}
                          <div className="relative">
                            <CoverImage
                              src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`)}
                              fallbackSrc={alb.cover_url}
                              alt={entry.displayTitle}
                              radius="md"
                              className="aspect-square w-full"
                            />
                            {isStacked && (
                              <span
                                data-testid="stacked-edition-pill"
                                aria-label={`${entry.editions.length} editions`}
                                style={{
                                  borderRadius: 'var(--r-pill)',
                                  backgroundColor: 'rgba(12, 12, 15, 0.78)',
                                  border: '1px solid rgba(255, 255, 255, 0.14)',
                                  color: '#f7f7f8',
                                }}
                                className="pd-micro pd-tabular pointer-events-none absolute right-2 top-2 inline-flex items-center gap-1 px-2 py-0.5 font-medium backdrop-blur-sm"
                              >
                                <Icon name="layers" size={13} />
                                <span>{entry.editions.length}</span>
                              </span>
                            )}
                          </div>
                        </div>
                        <p className="pd-body-sm mt-2 truncate font-medium text-[var(--pd-ink-1)]">
                          {entry.displayTitle}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {alb.artist_name}
                        </p>
                        {incomplete ? (
                          <div className="mt-1.5 flex items-center gap-2">
                            <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--pd-surface-3)]">
                              <div
                                className="h-full rounded-full bg-[var(--pd-accent)] transition-[width] duration-200"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            <span className="pd-micro pd-tabular text-[var(--pd-ink-2)]">
                              {alb.effective_owned_tracks}/{total}
                            </span>
                          </div>
                        ) : (
                          <div className="mt-0.5 flex items-center justify-between gap-1.5">
                            <p className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                              {alb.effective_owned_tracks}{' '}
                              {alb.effective_owned_tracks === 1 ? 'track' : 'tracks'}
                            </p>
                            {entry.anyUpgradeable ? (
                              <Badge tone="warn">Upgrade</Badge>
                            ) : studioTelemetry && (alb.quality_summary || alb.primary_codec) ? (
                              <Badge tone={(alb.hires_count ?? 0) > 0 ? 'hires' : 'ok'}>
                                {alb.quality_summary || alb.primary_codec.toUpperCase()}
                              </Badge>
                            ) : null}
                          </div>
                        )}
                        {incomplete && entry.anyUpgradeable && (
                          <div className="mt-1">
                            <Badge tone="warn">Upgrade</Badge>
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
                <ProgressiveSentinel
                  hasMore={stackedAlbums.length > albumLimit}
                  remaining={stackedAlbums.length - albumLimit}
                  onLoadMore={() => setAlbumLimit((n) => n + 60)}
                />
              </div>
            )}
          </div>
        )
      )}

      {isOnline && sub === 'songs' && (
        <div className={`space-y-3 ${hasFastScrollRail ? 'pr-6' : ''}`}>
          {missingCoverCount > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <FilterChip
                active={missingCoverOnly}
                label={`Missing Covers (${missingCoverCount})`}
                onClick={() => setMissingCoverOnly((v) => !v)}
              />
            </div>
          )}
          <VirtualizedLibrarySongs
            mobile
            scrollRef={scrollRef}
            sort={songSort}
            dir={songDir}
            searchQuery={filter}
            missingCoverOnly={missingCoverOnly}
            onTracksSnapshotChange={setSongsSnapshot}
            jumpToIndexRef={songsJumpRef}
            onOpenLocalAlbum={(id) => onOpenLocalAlbum(id)}
            onOpenLocalArtist={(id) => onOpenLocalArtist(id)}
            onInspectTrackMobile={(tr) => void openMasteringCert(tr)}
          />
        </div>
      )}

      {isOnline || (sub !== 'wanted' && sub !== 'lab')
        ? sub === 'artists' &&
          (artistsFetching && effectiveArtists.length === 0 ? (
            <div className="grid grid-cols-2 gap-x-4 gap-y-5">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="flex flex-col items-center space-y-2">
                  <Skeleton className="aspect-square w-full rounded-full" radius="pill" />
                  <Skeleton className="h-3.5 w-3/4" radius="sm" />
                  <Skeleton className="h-3 w-1/2" radius="sm" />
                </div>
              ))}
            </div>
          ) : filteredArtists.length === 0 ? (
            <EmptyState
              icon="person"
              title="No artists found"
              description={
                q || artistFilter !== 'all'
                  ? 'Try clearing your search or filter.'
                  : 'Your library artists will appear here.'
              }
            />
          ) : libraryLayout === 'list' ? (
            <div ref={artistListRef} className={`space-y-3 ${hasFastScrollRail ? 'pr-6' : ''}`}>
            <div className="divide-y divide-[var(--pd-hairline)]">
              {filteredArtists.slice(0, artistLimit).map((ar, idx) => (
                <button
                  key={ar.id}
                  data-fast-scroll-idx={idx}
                  type="button"
                  disabled={!isOnline}
                  {...getArtistPrefetchHandlers({
                    localArtistId: ar.id,
                    artistName: ar.display_name,
                    provider: ar.deezer_id ? 'deezer' : ar.itunes_id ? 'itunes' : null,
                    catalogId: ar.deezer_id ?? ar.itunes_id,
                  })}
                  onClick={() => {
                    if (isOnline) onOpenLocalArtist(ar.id);
                  }}
                  className="pd-cv-row pd-press flex min-h-[60px] w-full items-center gap-3 py-2.5 text-left disabled:opacity-90"
                >
                  {(() => {
                    const portrait = resolveArtistPortrait({
                      localArtistId: ar.id,
                      bannerPath: ar.banner_path,
                      localImageUrl: ar.image_url,
                      size: 160,
                    });
                    return (
                      <CoverImage
                        src={portrait.primary}
                        fallbackSrc={portrait.fallback}
                        alt={ar.display_name}
                        radius="pill"
                        fallbackIconName="person"
                        className="aspect-square h-12 w-12 shrink-0 rounded-full overflow-hidden"
                      />
                    );
                  })()}
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <p className="pd-body-md min-w-0 truncate font-medium text-[var(--pd-ink-1)]">
                        {ar.display_name}
                      </p>
                      {ar.track_discography && (
                        <Icon
                          name="favorite"
                          size={14}
                          filled
                          className="shrink-0 text-[var(--pd-accent)]"
                        />
                      )}
                      {ar.is_local_only && (
                        <Icon
                          name="visibility_off"
                          size={14}
                          className="shrink-0 text-[var(--pd-ink-3)]"
                        />
                      )}
                    </div>
                    <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                      {ar.album_count} {ar.album_count === 1 ? 'release' : 'releases'} ·{' '}
                      {ar.track_count} {ar.track_count === 1 ? 'track' : 'tracks'}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Icon name="chevron_right" size={18} className="text-[var(--pd-ink-3)]" />
                  </div>
                </button>
              ))}
            </div>
            <ProgressiveSentinel
              hasMore={filteredArtists.length > artistLimit}
              remaining={filteredArtists.length - artistLimit}
              onLoadMore={() => setArtistLimit((n) => n + 60)}
            />
            </div>
          ) : (
            <div ref={artistListRef} className={`space-y-3 ${hasFastScrollRail ? 'pr-6' : ''}`}>
            <div className="grid grid-cols-2 gap-x-4 gap-y-5">
              {filteredArtists.slice(0, artistLimit).map((ar, idx) => (
                <button
                  key={ar.id}
                  data-fast-scroll-idx={idx}
                  type="button"
                  disabled={!isOnline}
                  {...getArtistPrefetchHandlers({
                    localArtistId: ar.id,
                    artistName: ar.display_name,
                    provider: ar.deezer_id ? 'deezer' : ar.itunes_id ? 'itunes' : null,
                    catalogId: ar.deezer_id ?? ar.itunes_id,
                  })}
                  onClick={() => {
                    if (isOnline) onOpenLocalArtist(ar.id);
                  }}
                  className="pd-press flex min-w-0 flex-col items-center text-center disabled:opacity-90"
                >
                  {(() => {
                    const portrait = resolveArtistPortrait({
                      localArtistId: ar.id,
                      bannerPath: ar.banner_path,
                      localImageUrl: ar.image_url,
                      size: 320,
                    });
                    return (
                      <CoverImage
                        src={portrait.primary}
                        fallbackSrc={portrait.fallback}
                        alt={ar.display_name}
                        radius="pill"
                        fallbackIconName="person"
                        className="aspect-square w-full rounded-full overflow-hidden"
                      />
                    );
                  })()}
                  <div className="mt-2 flex max-w-full items-center justify-center gap-1">
                    <p className="pd-body-sm min-w-0 truncate font-medium text-[var(--pd-ink-1)]">
                      {ar.display_name}
                    </p>
                    {ar.track_discography && (
                      <Icon
                        name="favorite"
                        size={14}
                        filled
                        className="shrink-0 text-[var(--pd-accent)]"
                      />
                    )}
                    {ar.is_local_only && (
                      <Icon
                        name="visibility_off"
                        size={14}
                        className="shrink-0 text-[var(--pd-ink-3)]"
                      />
                    )}
                  </div>
                  <p className="pd-caption pd-tabular w-full truncate text-[var(--pd-ink-2)]">
                    {ar.album_count} {ar.album_count === 1 ? 'release' : 'releases'} ·{' '}
                    {ar.track_count} {ar.track_count === 1 ? 'track' : 'tracks'}
                  </p>
                </button>
              ))}
            </div>
            <ProgressiveSentinel
              hasMore={filteredArtists.length > artistLimit}
              remaining={filteredArtists.length - artistLimit}
              onLoadMore={() => setArtistLimit((n) => n + 60)}
            />
            </div>
          ))
        : null}

      {isOnline && sub === 'wanted' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
              {missing?.total_missing_tracks ?? 0} missing tracks
            </span>
            {filteredGroups.length > 0 && (
              <div className="flex shrink-0 items-center gap-2">
                <IconButton
                  size="lg"
                  variant={wantedCompactGrouped ? 'secondary' : 'ghost'}
                  pill
                  icon={wantedCompactGrouped ? 'view_headline' : 'view_agenda'}
                  active={wantedCompactGrouped}
                  filled={wantedCompactGrouped}
                  aria-pressed={wantedCompactGrouped}
                  label={wantedCompactGrouped ? 'Standard Grouped' : 'Compact Grouped'}
                  onClick={() => setWantedCompactGrouped(!wantedCompactGrouped)}
                />
                <IconButton
                  size="lg"
                  variant="secondary"
                  pill
                  icon={
                    filteredGroups.every((g) => collapsedWantedSet.has(g.catalog_album_id))
                      ? 'unfold_more'
                      : 'unfold_less'
                  }
                  label={
                    filteredGroups.every((g) => collapsedWantedSet.has(g.catalog_album_id))
                      ? 'Expand all'
                      : 'Collapse all'
                  }
                  onClick={() => {
                    const allCollapsed = filteredGroups.every((g) =>
                      collapsedWantedSet.has(g.catalog_album_id),
                    );
                    setWantedCollapsedGroups(
                      allCollapsed ? [] : filteredGroups.map((g) => g.catalog_album_id),
                    );
                  }}
                />
              </div>
            )}
          </div>
          {filteredGroups.length === 0 ? (
            <EmptyState
              icon="check_circle"
              title="Nothing wanted"
              description="All tracked releases are complete."
            />
          ) : (
            <div className="space-y-3">
              {filteredGroups.map((g) => {
                const isCollapsed = collapsedWantedSet.has(g.catalog_album_id);
                const albumCoverUrl = g.local_album_id
                  ? mediaUrl(`/api/v1/artwork/album/${g.local_album_id}?size=160`)
                  : mediaUrl(g.cover_url);
                const openAlbum = () => {
                  if (g.catalog_album_id && onOpenCatalogAlbum) {
                    onOpenCatalogAlbum('deezer', g.catalog_album_id, g.local_album_id);
                  } else if (g.local_album_id) {
                    onOpenLocalAlbum(g.local_album_id);
                  }
                };
                const rows: UnifiedAlbumGroupRowItem[] = g.tracks.map((t) => ({
                  id: t.catalog_track_id,
                  trackNumber: t.track_number,
                  coverUrl: albumCoverUrl,
                  onCoverClick: openAlbum,
                  title: t.title,
                  subtitle: t.artist_name,
                  duration: `${Math.floor(t.duration_ms / 60000)}:${Math.floor(
                    (t.duration_ms % 60000) / 1000,
                  )
                    .toString()
                    .padStart(2, '0')}`,
                  actionSlot: (
                    <IconButton
                      icon="download"
                      size="lg"
                      variant="secondary"
                      pill
                      label={`Grab ${t.title}`}
                      onClick={() => {
                        hapticMedium();
                        enqueueMut.mutate({
                          items: [
                            {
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
                            },
                          ],
                        });
                      }}
                    />
                  ),
                }));

                return (
                  <UnifiedAlbumGroup
                    key={g.catalog_album_id}
                    mobile
                    title={g.album_title}
                    onTitleClick={openAlbum}
                    subtitle={`${g.artist_name} · ${g.tracks.length} missing`}
                    coverUrl={albumCoverUrl}
                    expanded={!isCollapsed}
                    onToggleExpand={() => toggleWantedGroupCollapsed(g.catalog_album_id)}
                    density={wantedCompactGrouped ? 'compact' : 'standard'}
                    rows={rows}
                    headerRight={
                      <IconButton
                        icon="download"
                        size="lg"
                        variant="secondary"
                        pill
                        label={`Grab ${g.album_title}`}
                        onClick={() => {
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
                          });
                        }}
                      />
                    }
                  />
                );
              })}
            </div>
          )}
        </div>
      )}

      {isOnline && sub === 'lab' && (
        <div className="space-y-3">
          {/* 1. Compact Collapsible Library Health Strip (starts collapsed, tap to expand) */}
          <MasteringHealthStrip
            compact
            collapsible
            hiresCount={audit?.verified_hires_count ?? 0}
            cdCount={audit?.verified_cd_count ?? 0}
            lossyCount={masteringData.activeLossyCount}
            suspectCount={masteringData.activeSuspectCount}
            corruptedCount={masteringData.activeCorruptedCount}
            activeFilter={effectiveLabFilter}
            onSelectFilter={setLabFilter}
          />

          {/* Live Integrity Sweep Progress */}
          <IntegritySweepProgressBar
            compact
            onCancel={integritySweep.cancel}
            isCancelling={integritySweep.isCancelling}
          />

          {/* Subtle Best Available count chip */}
          {(audit?.best_available_count ?? 0) > 0 && (
            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={() => setBestAvailableSheetOpen(true)}
                className="pd-press pd-caption pd-tabular inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-full px-3 text-[var(--pd-ink-2)] transition-colors hover:bg-[var(--pd-surface-2)] hover:text-[var(--pd-ink-1)]"
              >
                <Icon name="lock" size={14} />
                Best Available ({audit?.best_available_count})
              </button>
            </div>
          )}

          {/* 2. Standard Filter Segmented — all 4 tabs fit cleanly at 360px with zero truncation */}
          <Segmented<MasteringFilter>
            size="lg"
            fullWidth
            value={effectiveLabFilter}
            onChange={setLabFilter}
            className="[&>button]:px-1.5 [&>button]:text-[12px]"
            options={[
              {
                value: 'corrupted',
                label:
                  masteringData.activeCorruptedCount > 0
                    ? `Corrupted (${masteringData.activeCorruptedCount})`
                    : 'Corrupted',
              },
              { value: 'suspect', label: 'Suspect' },
              { value: 'lossy', label: 'Lossy' },
              { value: 'all', label: 'All' },
            ]}
          />

          {/* 3. Compact Grouped + Collapse/Expand All + Integrity / Corrupted / Audit / Upgrade Actions */}
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2">
            <div className="flex shrink-0 items-center gap-2">
              <IconButton
                size="lg"
                variant={labCompactGrouped ? 'secondary' : 'ghost'}
                pill
                icon={labCompactGrouped ? 'view_headline' : 'view_agenda'}
                active={labCompactGrouped}
                filled={labCompactGrouped}
                aria-pressed={labCompactGrouped}
                label={labCompactGrouped ? 'Standard Grouped' : 'Compact Grouped'}
                onClick={() => setLabCompactGrouped(!labCompactGrouped)}
                className="shrink-0"
              />
              {masteringData.albumGroups.length > 0 && (
                <IconButton
                  size="lg"
                  variant="secondary"
                  pill
                  icon={
                    masteringData.albumGroups.some((g) => expandedLabSet.has(g.key))
                      ? 'unfold_less'
                      : 'unfold_more'
                  }
                  label={
                    masteringData.albumGroups.some((g) => expandedLabSet.has(g.key))
                      ? 'Collapse all'
                      : 'Expand all'
                  }
                  onClick={() => {
                    const anyExpanded = masteringData.albumGroups.some((g) =>
                      expandedLabSet.has(g.key),
                    );
                    setMasteringExpandedGroups(
                      anyExpanded ? [] : masteringData.albumGroups.map((g) => g.key),
                    );
                  }}
                  className="shrink-0"
                />
              )}
            </div>

            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <Button
                size="lg"
                variant="secondary"
                icon="verified_user"
                disabled={integritySweep.isRunning}
                loading={integritySweep.isStarting}
                onClick={() => integritySweep.start()}
                style={{ paddingLeft: '12px', paddingRight: '12px' }}
                className="whitespace-nowrap"
              >
                Verify Integrity
              </Button>
              {masteringData.activeCorruptedCount > 0 && (
                <Button
                  size="lg"
                  variant="danger"
                  icon="swap_horiz"
                  aria-label={`Fix all ${masteringData.activeCorruptedCount} corrupted tracks`}
                  loading={enqueueMut.isPending}
                  onClick={() => {
                    hapticMedium();
                    const allCorrupt = rawCorruptedTracks.filter(
                      (tr) => !dismissedMasteringIds[tr.id],
                    );
                    if (allCorrupt.length === 0) return;
                    enqueueMut.mutate({
                      items: allCorrupt.map((tr) => ({
                        target_artist: tr.artist_name,
                        target_album: tr.album_title,
                        target_track: tr.title,
                        target_track_number: tr.track_number,
                        target_disc_number: tr.disc_number,
                        target_duration_ms: tr.duration_ms,
                        target_isrc: tr.isrc,
                        replace_local_track_id: tr.id,
                      })),
                      toastTitle: `Queued ${allCorrupt.length} corrupted replacements`,
                      toastSubtitle: 'Hunting verified bit-exact FLAC replacements via Soulseek',
                    });
                  }}
                  style={{ paddingLeft: '12px', paddingRight: '12px' }}
                  className="flex-1 whitespace-nowrap"
                >
                  Fix Corrupted ({masteringData.activeCorruptedCount})
                </Button>
              )}
              {(unverifiedFlacCount > 0 || masteringData.activeLossyCount > 0) && (
                <>
                {unverifiedFlacCount > 0 && (
                  <Button
                    size="lg"
                    variant="primary"
                    icon="graphic_eq"
                    aria-label={`Audit ${unverifiedFlacCount} unverified tracks`}
                    loading={batchAuditMut.isPending}
                    onClick={() => batchAuditMut.mutate()}
                    style={
                      masteringData.activeLossyCount > 0
                        ? { paddingLeft: '12px', paddingRight: '12px' }
                        : undefined
                    }
                    className="flex-1 whitespace-nowrap"
                  >
                    {masteringData.activeLossyCount > 0 ? 'Audit' : `Audit (${unverifiedFlacCount})`}
                  </Button>
                )}
                {masteringData.activeLossyCount > 0 && (
                  <Button
                    size="lg"
                    variant={
                      unverifiedFlacCount > 0 || masteringData.activeCorruptedCount > 0
                        ? 'secondary'
                        : 'primary'
                    }
                    icon="upgrade"
                    aria-label={`Upgrade ${masteringData.activeLossyCount} lossy tracks`}
                    loading={enqueueMut.isPending}
                    onClick={() => {
                      hapticMedium();
                      const allLossy = rawLossyTracks.filter((tr) => !dismissedMasteringIds[tr.id]);
                      if (allLossy.length === 0) return;
                      enqueueMut.mutate({
                        items: allLossy.map((tr) => ({
                          target_artist: tr.artist_name,
                          target_album: tr.album_title,
                          target_track: tr.title,
                          target_track_number: tr.track_number,
                          target_disc_number: tr.disc_number,
                          target_duration_ms: tr.duration_ms,
                          target_isrc: tr.isrc,
                          replace_local_track_id: tr.id,
                        })),
                        toastTitle: `Queued ${allLossy.length} lossless upgrades`,
                        toastSubtitle: 'Hunting verified lossless replacements via Soulseek',
                      });
                    }}
                    style={
                      unverifiedFlacCount > 0
                        ? { paddingLeft: '12px', paddingRight: '12px' }
                        : undefined
                    }
                    className="flex-1 whitespace-nowrap"
                  >
                    {unverifiedFlacCount > 0 ? 'Upgrade' : `Upgrade (${masteringData.activeLossyCount})`}
                  </Button>
                )}
                </>
              )}
            </div>
          </div>

          {/* 4. Issue List: Grouped By Album */}
          {masteringData.albumGroups.length === 0 ? (
            <EmptyState
              icon="verified"
              title={
                effectiveLabFilter === 'corrupted'
                  ? 'No corrupted files detected'
                  : effectiveLabFilter === 'suspect'
                    ? 'No suspect files flagged'
                    : effectiveLabFilter === 'lossy'
                      ? 'All tracks lossless'
                      : 'Your library looks clean'
              }
              description={
                effectiveLabFilter === 'corrupted'
                  ? 'Every verified file passed FLAC MD5 & frame-CRC decode checks.'
                  : effectiveLabFilter === 'suspect'
                    ? 'Every audited lossless track passed spectral verification.'
                    : effectiveLabFilter === 'lossy'
                      ? 'No lossy tracks left to upgrade.'
                      : 'No corrupted, suspect, or lossy tracks waiting for attention.'
              }
            />
          ) : (
            <div className="space-y-3">
              {masteringData.albumGroups.map((group) => {
                const isExpanded = expandedLabSet.has(group.key);
                const toggleExpand = () => toggleMasteringGroupExpanded(group.key);
                const hasCorrupted = group.corruptedCount > 0;
                const hasSuspect = group.suspectCount > 0;
                const needsReplace = hasCorrupted || hasSuspect;
                const badgeText =
                  hasCorrupted && group.corruptedCount === group.items.length
                    ? `${group.corruptedCount} Corrupted`
                    : hasCorrupted
                      ? `${group.corruptedCount} Corrupt · ${group.items.length}`
                      : group.suspectCount > 0 && group.lossyCount > 0
                        ? `${group.items.length} Issues`
                        : group.suspectCount > 0
                          ? `${group.suspectCount} Suspect`
                          : `${group.lossyCount} Lossy`;
                const albumCoverUrl = mediaUrl(`/api/v1/artwork/album/${group.albumId}?size=160`);

                const rows: UnifiedAlbumGroupRowItem[] = group.items.map((item) => {
                  const t = item.track;
                  const isCorrupted = item.kind === 'corrupted';
                  const isSuspect = item.kind === 'suspect';
                  const isReplace = isCorrupted || isSuspect;
                  const dotColor = isCorrupted
                    ? 'var(--pd-err)'
                    : isSuspect
                      ? 'color-mix(in srgb, var(--pd-err) 55%, var(--pd-warn))'
                      : 'var(--pd-warn)';
                  const labelText = isCorrupted
                    ? formatCorruptedLabel(t)
                    : isSuspect
                      ? 'Suspect'
                      : 'Lossy';
                  const specSuffix =
                    studioTelemetry && isReplace && t.bit_depth && t.sample_rate
                      ? ` · ${t.bit_depth}/${(t.sample_rate / 1000).toFixed(1)}`
                      : studioTelemetry && !isReplace && t.codec
                        ? ` · ${t.codec.toUpperCase()}${t.bitrate_kbps ? ` ${t.bitrate_kbps}k` : ''}`
                        : '';

                  return {
                    id: String(t.id),
                    trackNumber: t.track_number,
                    statusDotColor: dotColor,
                    coverUrl: mediaUrl(`/api/v1/artwork/album/${t.album_id}?size=160`),
                    onCoverClick: () => onOpenLocalAlbum(t.album_id),
                    coverTooltip: `Open ${t.album_title}`,
                    title: t.title,
                    subtitle: `${t.artist_name} · ${t.album_title}`,
                    statusSlot: isCorrupted ? (
                      <Badge tone="err">{labelText}</Badge>
                    ) : (
                      <span
                        role="img"
                        aria-label={`${labelText}${specSuffix}`}
                        style={{ backgroundColor: dotColor }}
                        className="inline-block h-2 w-2 shrink-0 rounded-full"
                      />
                    ),
                    actionSlot: (
                      <IconButton
                        icon={isReplace ? 'swap_horiz' : 'upgrade'}
                        size="lg"
                        variant="secondary"
                        pill
                        label={isReplace ? `Replace ${t.title}` : `Upgrade ${t.title} to lossless`}
                        onClick={() => {
                          hapticMedium();
                          enqueueMut.mutate({
                            items: [
                              {
                                target_artist: t.artist_name,
                                target_album: t.album_title,
                                target_track: t.title,
                                target_track_number: t.track_number,
                                target_disc_number: t.disc_number,
                                target_duration_ms: t.duration_ms,
                                target_isrc: t.isrc,
                                replace_local_track_id: t.id,
                              },
                            ],
                          });
                        }}
                      />
                    ),
                    onClick: () => void openMasteringCert(t),
                    onContextMenu: (e) => {
                      e.preventDefault();
                      setLabActionTarget(item);
                    },
                  };
                });

                return (
                  <UnifiedAlbumGroup
                    key={group.key}
                    mobile
                    title={group.albumTitle}
                    subtitle={`${group.artistName} · ${group.items.length} ${
                      group.items.length === 1 ? 'track' : 'tracks'
                    }`}
                    coverUrl={albumCoverUrl}
                    expanded={isExpanded}
                    onToggleExpand={toggleExpand}
                    density={labCompactGrouped ? 'compact' : 'standard'}
                    rows={rows}
                    headerRight={
                      <>
                        <Badge tone={hasCorrupted ? 'err' : 'warn'}>{badgeText}</Badge>
                        <IconButton
                          icon={needsReplace ? 'swap_horiz' : 'upgrade'}
                          size="lg"
                          variant="secondary"
                          pill
                          label={
                            needsReplace
                              ? `Fix ${group.albumTitle}`
                              : `Upgrade ${group.albumTitle}`
                          }
                          onClick={() => {
                            hapticMedium();
                            enqueueMut.mutate({
                              items: group.items.map((it) => ({
                                target_artist: it.track.artist_name,
                                target_album: it.track.album_title,
                                target_track: it.track.title,
                                target_track_number: it.track.track_number,
                                target_disc_number: it.track.disc_number,
                                target_duration_ms: it.track.duration_ms,
                                target_isrc: it.track.isrc,
                                replace_local_track_id: it.track.id,
                              })),
                              toastTitle: `Queued ${group.items.length} ${group.items.length === 1 ? 'track' : 'tracks'}`,
                              toastSubtitle: `${group.artistName} — ${group.albumTitle}`,
                            });
                          }}
                        />
                      </>
                    }
                  />
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Clean Mobile Sort & Filter Sheet */}
      <MobileSheet
        open={filterSheetOpen}
        onClose={() => setFilterSheetOpen(false)}
        title="Sort & Filter"
        subtitle={
          sub === 'albums'
            ? 'Library Albums'
            : sub === 'artists'
              ? 'Library Artists'
              : sub === 'songs'
                ? 'Library Songs'
                : sub === 'wanted'
                  ? 'Wanted Releases'
                  : 'Mastering'
        }
      >
        <div className="space-y-5">
          {sub === 'albums' && (
            <>
              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'recent', label: 'Recently Added' },
                      { value: 'title', label: 'Title (A–Z)' },
                      { value: 'artist', label: 'Artist (A–Z)' },
                      { value: 'year', label: 'Newest Release' },
                    ] as const
                  ).map((opt) => (
                    <FilterChip
                      key={opt.value}
                      active={albumSort === opt.value}
                      label={opt.label}
                      onClick={() => setAlbumSort(opt.value)}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Filter</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'all', label: 'All Albums' },
                      { value: 'incomplete', label: 'Incomplete' },
                      { value: 'complete', label: 'Complete' },
                      { value: 'lossy', label: 'Has MP3' },
                      { value: 'hires', label: 'Hi-Res' },
                    ] as const
                  ).map((opt) => (
                    <FilterChip
                      key={opt.value}
                      active={albumFilter === opt.value}
                      label={opt.label}
                      onClick={() => setAlbumFilter(opt.value)}
                    />
                  ))}
                  {missingCoverCount > 0 && (
                    <FilterChip
                      active={missingCoverOnly}
                      label={`Missing Covers (${missingCoverCount})`}
                      onClick={() => setMissingCoverOnly((v) => !v)}
                    />
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Display &amp; Tools</p>
                <div className="flex flex-wrap gap-2">
                  <FilterChip
                    active={libraryLayout === 'grid'}
                    label="Grid View"
                    onClick={() => setLibraryLayout('grid')}
                  />
                  <FilterChip
                    active={libraryLayout === 'list'}
                    label="List View"
                    onClick={() => setLibraryLayout('list')}
                  />
                  <FilterChip
                    active={stackEditions}
                    label="Stack Editions"
                    onClick={() => setStackEditions(!stackEditions)}
                  />
                  <FilterChip
                    active={false}
                    label={
                      (duplicatesPreview?.groups.length ?? 0) > 0
                        ? `Duplicates (${duplicatesPreview?.groups.length})`
                        : 'Duplicates'
                    }
                    onClick={() => {
                      setFilterSheetOpen(false);
                      setDuplicatesModalOpen(true);
                    }}
                  />
                </div>
              </div>
            </>
          )}

          {sub === 'songs' && (
            <>
              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'recent' as LibraryTrackSort, label: 'Recently Added' },
                      { value: 'title' as LibraryTrackSort, label: 'Title (A–Z)' },
                      { value: 'artist' as LibraryTrackSort, label: 'Artist (A–Z)' },
                      { value: 'album' as LibraryTrackSort, label: 'Album (A–Z)' },
                      { value: 'duration' as LibraryTrackSort, label: 'Duration' },
                    ] as const
                  ).map((opt) => (
                    <FilterChip
                      key={opt.value}
                      active={songSort === opt.value}
                      label={opt.label}
                      onClick={() => {
                        setSongSort(opt.value);
                        setSongDir(opt.value === 'recent' ? 'desc' : 'asc');
                      }}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Direction</p>
                <div className="flex flex-wrap gap-2">
                  <FilterChip
                    active={songDir === 'asc'}
                    label="Ascending"
                    onClick={() => setSongDir('asc')}
                  />
                  <FilterChip
                    active={songDir === 'desc'}
                    label="Descending"
                    onClick={() => setSongDir('desc')}
                  />
                </div>
              </div>

              {missingCoverCount > 0 && (
                <div className="space-y-2">
                  <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Filter &amp; Tools</p>
                  <div className="flex flex-wrap gap-2">
                    <FilterChip
                      active={missingCoverOnly}
                      label={`Missing Covers (${missingCoverCount})`}
                      onClick={() => setMissingCoverOnly((v) => !v)}
                    />
                    <FilterChip
                      active={false}
                      label={
                        (duplicatesPreview?.groups.length ?? 0) > 0
                          ? `Duplicates (${duplicatesPreview?.groups.length})`
                          : 'Duplicates'
                      }
                      onClick={() => {
                        setFilterSheetOpen(false);
                        setDuplicatesModalOpen(true);
                      }}
                    />
                  </div>
                </div>
              )}
              {missingCoverCount === 0 && (
                <div className="space-y-2">
                  <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Tools</p>
                  <div className="flex flex-wrap gap-2">
                    <FilterChip
                      active={false}
                      label={
                        (duplicatesPreview?.groups.length ?? 0) > 0
                          ? `Duplicates (${duplicatesPreview?.groups.length})`
                          : 'Duplicates'
                      }
                      onClick={() => {
                        setFilterSheetOpen(false);
                        setDuplicatesModalOpen(true);
                      }}
                    />
                  </div>
                </div>
              )}
            </>
          )}

          {sub === 'artists' && (
            <>
              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'name', label: 'Name (A–Z)' },
                      { value: 'albums', label: 'Most Releases' },
                      { value: 'tracks', label: 'Most Tracks' },
                    ] as const
                  ).map((opt) => (
                    <FilterChip
                      key={opt.value}
                      active={artistSort === opt.value}
                      label={opt.label}
                      onClick={() => setArtistSort(opt.value)}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Filter</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'all', label: 'All Artists' },
                      { value: 'following', label: 'Following' },
                      { value: 'unfollowed', label: 'Not Following' },
                    ] as const
                  ).map((opt) => (
                    <FilterChip
                      key={opt.value}
                      active={artistFilter === opt.value}
                      label={opt.label}
                      onClick={() => setArtistFilter(opt.value)}
                    />
                  ))}
                </div>
              </div>
              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Display</p>
                <div className="flex flex-wrap gap-2">
                  <FilterChip
                    active={libraryLayout === 'grid'}
                    label="Grid View"
                    onClick={() => setLibraryLayout('grid')}
                  />
                  <FilterChip
                    active={libraryLayout === 'list'}
                    label="List View"
                    onClick={() => setLibraryLayout('list')}
                  />
                </div>
              </div>
            </>
          )}

          {sub === 'wanted' && (
            <div className="space-y-2">
              <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { value: 'fewest', label: 'Fewest Missing' },
                    { value: 'most', label: 'Most Missing' },
                    { value: 'title', label: 'Album (A–Z)' },
                  ] as const
                ).map((opt) => (
                  <FilterChip
                    key={opt.value}
                    active={wantedSort === opt.value}
                    label={opt.label}
                    onClick={() => setWantedSort(opt.value)}
                  />
                ))}
              </div>
            </div>
          )}

          {sub === 'lab' && (
            <>
              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Filter</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'corrupted' as MasteringFilter, label: 'Corrupted' },
                      { value: 'suspect' as MasteringFilter, label: 'Suspect' },
                      { value: 'lossy' as MasteringFilter, label: 'Lossy Upgrades' },
                      { value: 'all' as MasteringFilter, label: 'All Issues' },
                    ] as const
                  ).map((opt) => (
                    <FilterChip
                      key={opt.value}
                      active={effectiveLabFilter === opt.value}
                      label={opt.label}
                      onClick={() => setLabFilter(opt.value)}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'artist', label: 'Artist (A–Z)' },
                      { value: 'title', label: 'Track (A–Z)' },
                      { value: 'bitrate', label: 'Lowest Bitrate' },
                    ] as const
                  ).map((opt) => (
                    <FilterChip
                      key={opt.value}
                      active={labSort === opt.value}
                      label={opt.label}
                      onClick={() => setLabSort(opt.value)}
                    />
                  ))}
                </div>
              </div>

              {masteringData.dismissedCount > 0 && (
                <div className="pt-1">
                  <Button
                    size="lg"
                    variant="secondary"
                    icon="undo"
                    fullWidth
                    onClick={() => {
                      restoreAllMastering();
                      pushToast({
                        title: 'Restored dismissed tracks',
                        subtitle: `${masteringData.dismissedCount} track${masteringData.dismissedCount === 1 ? '' : 's'} returned to Mastering`,
                      });
                    }}
                  >
                    Restore Dismissed ({masteringData.dismissedCount})
                  </Button>
                </div>
              )}
            </>
          )}

          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="grid w-full grid-cols-2 gap-3 pt-3"
          >
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              disabled={!hasActiveFilter}
              onClick={resetCurrentFilters}
            >
              Reset
            </Button>
            <Button
              variant="primary"
              size="lg"
              fullWidth
              onClick={() => setFilterSheetOpen(false)}
            >
              Done
            </Button>
          </div>
        </div>
      </MobileSheet>

      {/* Long-Press Mastering Action Sheet (Zero ⋮ buttons) */}
      <MobileSheet
        open={bestAvailableSheetOpen}
        onClose={() => setBestAvailableSheetOpen(false)}
        title="Best Available Tracks"
        subtitle="Locked tracks stay quiet during upgrade checks."
      >
        {(audit?.best_available_tracks ?? []).length === 0 ? (
          <EmptyState
            icon="lock_open"
            title="No locked tracks"
            description="Mark a track as Best Available from its Mastering Certificate."
          />
        ) : (
          <div>
            {(audit?.best_available_tracks ?? []).map((tr, idx) => (
              <div key={tr.id}>
                {idx > 0 && (
                  <div
                    aria-hidden="true"
                    style={{ backgroundColor: 'var(--pd-hairline)' }}
                    className="mx-1 h-px"
                  />
                )}
                <div className="flex min-h-[56px] items-center justify-between gap-2 py-2">
                  <button
                    type="button"
                    onClick={() => {
                      setBestAvailableSheetOpen(false);
                      void openMasteringCert(tr);
                    }}
                    className="min-w-0 flex-1 cursor-pointer text-left"
                  >
                    <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                      {tr.title}
                    </p>
                    <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                      {tr.artist_name} · {tr.album_title}
                    </p>
                  </button>
                  <Button
                    size="lg"
                    variant="ghost"
                    icon="lock_open"
                    loading={unlockBestMut.isPending && unlockBestMut.variables === tr.id}
                    onClick={() => unlockBestMut.mutate(tr.id)}
                    className="shrink-0"
                  >
                    Unlock
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </MobileSheet>

      <EditionPickerOverlay
        mobile
        stack={editionPickerStack}
        onClose={() => setEditionPickerStack(null)}
        onSelectEdition={(alb, seed) => onOpenLocalAlbum(alb.id, seed)}
      />

      <DuplicatesModal
        open={duplicatesModalOpen}
        onClose={() => setDuplicatesModalOpen(false)}
      />

      {hasFastScrollRail && fastScrollConfig && (
        <FastScrollRail
          buckets={fastScrollConfig.buckets}
          mode={fastScrollConfig.mode}
          onJump={handleFastScrollJump}
        />
      )}

      <MobileActionSheet
        open={labActionTarget !== null}
        onClose={() => setLabActionTarget(null)}
        title={labActionTarget?.track.title ?? ''}
        subtitle={
          labActionTarget
            ? `${labActionTarget.track.artist_name} · ${labActionTarget.track.album_title}`
            : undefined
        }
        coverUrl={
          labActionTarget
            ? mediaUrl(`/api/v1/artwork/album/${labActionTarget.track.album_id}?size=160`)
            : undefined
        }
        actions={
          labActionTarget
            ? ([
                {
                  label: 'Inspect Mastering Certificate',
                  icon: 'graphic_eq',
                  onSelect: () => void openMasteringCert(labActionTarget.track),
                },
                {
                  label: 'Manual Peer Pick',
                  icon: 'tune',
                  onSelect: () => {
                    hapticMedium();
                    const t = labActionTarget.track;
                    enqueueMut.mutate({
                      items: [
                        {
                          target_artist: t.artist_name,
                          target_album: t.album_title,
                          target_track: t.title,
                          target_track_number: t.track_number,
                          target_disc_number: t.disc_number,
                          target_duration_ms: t.duration_ms,
                          target_isrc: t.isrc,
                          replace_local_track_id: t.id,
                          require_selection: true,
                        },
                      ],
                      openPickerIfManual: true,
                    });
                  },
                },
                {
                  label:
                    labActionTarget.kind === 'lossy'
                      ? 'Upgrade to Lossless'
                      : 'Replace Track',
                  icon: labActionTarget.kind === 'lossy' ? 'upgrade' : 'swap_horiz',
                  onSelect: () => {
                    hapticMedium();
                    const t = labActionTarget.track;
                    enqueueMut.mutate({
                      items: [
                        {
                          target_artist: t.artist_name,
                          target_album: t.album_title,
                          target_track: t.title,
                          target_track_number: t.track_number,
                          target_disc_number: t.disc_number,
                          target_duration_ms: t.duration_ms,
                          target_isrc: t.isrc,
                          replace_local_track_id: t.id,
                        },
                      ],
                    });
                  },
                },
                {
                  label: 'Open Album',
                  icon: 'album',
                  onSelect: () => onOpenLocalAlbum(labActionTarget.track.album_id),
                },
                {
                  label: 'Mark as Verified / Dismiss',
                  icon: 'check_circle',
                  destructive: true,
                  onSelect: () => {
                    const t = labActionTarget.track;
                    dismissMasteringTrack(t.id);
                    pushToast({
                      title: 'Marked as verified',
                      subtitle: `${t.artist_name} — ${t.title}`,
                    });
                  },
                },
              ] satisfies MobileActionSheetItem[])
            : []
        }
      />
      </div>
    </div>
  );
}
