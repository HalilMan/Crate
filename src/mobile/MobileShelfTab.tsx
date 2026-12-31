import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import { useMasteringUiStore } from '../state/masteringUi';
import {
  loadOfflineShelfSnapshot,
  saveOfflineShelfSnapshot,
  type OfflineShelfSnapshot,
} from '../state/offlineShelfCache';
import { useUiPrefsStore } from '../state/uiPrefs';
const DuplicatesModal = lazy(() =>
  import('../components/DuplicatesModal').then((m) => ({ default: m.DuplicatesModal })),
);
import { EditionPickerOverlay } from '../components/EditionPickerOverlay';
import { VirtualizedLibrarySongs } from '../components/VirtualizedLibrarySongs';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  EmptyState,
  Icon,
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
import type { MobileCertPayload } from './MobileSheets';
import { PullToRefreshIndicator } from './PullToRefreshIndicator';
import { usePullToRefresh } from './usePullToRefresh';

export type MobileShelfSub = 'albums' | 'artists' | 'songs';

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
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const enqueueMut = useEnqueueDownloads();
  const dismissMasteringTrack = useMasteringUiStore((s) => s.dismissTrack);

  const [filter, setFilter] = useState('');
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [albumFilter, setAlbumFilter] = useState<AlbumFilter>('all');
  const [artistFilter, setArtistFilter] = useState<ArtistFilter>('all');
  const [missingCoverOnly, setMissingCoverOnly] = useState(false);
  const [songSort, setSongSort] = useState<LibraryTrackSort>('recent');
  const [songDir, setSongDir] = useState<SortDirection>('desc');
  const [editionPickerStack, setEditionPickerStack] = useState<StackedAlbumEntry | null>(null);
  const [duplicatesModalOpen, setDuplicatesModalOpen] = useState(false);
  const [songsSnapshot, setSongsSnapshot] = useState<LocalTrack[]>([]);
  const songsJumpRef = useRef<((index: number) => void) | null>(null);
  const albumListRef = useRef<HTMLDivElement | null>(null);
  const artistListRef = useRef<HTMLDivElement | null>(null);
  const [albumLimit, setAlbumLimit] = useState(60);
  const [artistLimit, setArtistLimit] = useState(60);
  const [offlineSnap, setOfflineSnap] = useState<OfflineShelfSnapshot | null>(null);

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
    queryKey: ['library', 'artists', ''],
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
    enabled: isOnline,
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

  const handleRefresh = () => {
    if (sub === 'albums') return refetchAlbums();
    if (sub === 'artists') return refetchArtists();
    return qc.invalidateQueries({ queryKey: ['library', 'tracks-page'] });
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
        const isMissing =
          missingCoverIdSet.size > 0 ? missingCoverIdSet.has(a.id) : !a.cover_path?.trim();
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
  }, [
    effectiveAlbums,
    q,
    albumFilter,
    albumSort,
    missingCoverOnly,
    missingCoverIdSet,
    decadeFilter,
  ]);

  const { stackedAlbums, stackedGroupCount } = useMemo(() => {
    const stacked = buildStackedAlbums(filteredAlbums, stackEditions);
    const isUnfiltered = filteredAlbums.length === effectiveAlbums.length;
    const countSource =
      stackEditions && isUnfiltered ? stacked : buildStackedAlbums(effectiveAlbums, true);
    let groupCount = 0;
    for (const e of countSource) {
      if (e.editions.length > 1) groupCount++;
    }
    return { stackedAlbums: stacked, stackedGroupCount: groupCount };
  }, [filteredAlbums, effectiveAlbums, stackEditions]);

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

  // Scrubber configuration:
  // - Alpha (A-Z) ONLY when sorted alphabetically
  // - Chronological Year ONLY when sorted by Year
  // - Smooth thumb-only (NO bubble labels) when sorted by Recently Added / count / duration
  const fastScrollConfig = useMemo<{
    mode: 'alpha' | 'year' | 'smooth';
    buckets: FastScrollBucket[];
  }>(() => {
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
            yearBucketForItem(e.primary.release_year),
          ),
        };
      }
      return { mode: 'smooth', buckets: [] };
    }
    if (sub === 'artists' && filteredArtists.length >= 6) {
      if (artistSort === 'name') {
        return {
          mode: 'alpha',
          buckets: buildLetterBuckets(filteredArtists, (a) => a.display_name),
        };
      }
      return { mode: 'smooth', buckets: [] };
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
      return { mode: 'smooth', buckets: [] };
    }
    return { mode: 'smooth', buckets: [] };
  }, [sub, stackedAlbums, albumSort, filteredArtists, artistSort, songsSnapshot, songSort]);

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

  useEffect(() => {
    setAlbumLimit(60);
  }, [q, albumFilter, albumSort, sub]);

  useEffect(() => {
    setArtistLimit(60);
  }, [q, artistFilter, artistSort, sub]);

  const hasActiveFilter =
    (sub === 'albums' &&
      (albumSort !== 'recent' || albumFilter !== 'all' || missingCoverOnly || !stackEditions)) ||
    (sub === 'artists' && (artistSort !== 'name' || artistFilter !== 'all')) ||
    (sub === 'songs' && (songSort !== 'recent' || songDir !== 'desc' || missingCoverOnly));

  const resetCurrentFilters = () => {
    if (sub === 'albums') {
      setAlbumSort('recent');
      setAlbumFilter('all');
      setMissingCoverOnly(false);
      setStackEditions(true);
    } else if (sub === 'artists') {
      setArtistSort('name');
      setArtistFilter('all');
    } else {
      setSongSort('recent');
      setSongDir('desc');
      setMissingCoverOnly(false);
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

  const filterPlaceholder = `Filter ${sub}...`;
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
            subtitle: `${t.artist_name} · ${t.title}`,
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
        {/* Clean 3-tab segmented switcher: Albums | Artists | Songs */}
        <div className="space-y-2.5">
          <Segmented<MobileShelfSub>
            size="lg"
            fullWidth
            value={sub}
            onChange={onChangeSub}
            options={[
              { value: 'albums', label: 'Albums' },
              { value: 'artists', label: 'Artists' },
              { value: 'songs', label: 'Songs' },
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
                className="pd-press relative inline-flex h-full w-11 items-center justify-center transition-colors hover:text-[var(--pd-ink-1)]"
              >
                <Icon name="tune" size={20} filled={hasActiveFilter} />
                {hasActiveFilter && (
                  <span
                    aria-hidden="true"
                    data-testid="mobile-library-filter-dot"
                    style={{ backgroundColor: 'var(--pd-accent)' }}
                    className="absolute right-2.5 top-2.5 h-1.5 w-1.5 rounded-full"
                  />
                )}
              </button>
              <span
                aria-hidden="true"
                className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]"
              />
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
                  aria-label="Refresh library"
                  onClick={() => void handleRefresh()}
                  className="pd-press inline-flex h-full w-11 items-center justify-center text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)]"
                >
                  <Icon
                    name="refresh"
                    size={20}
                    className={albumsFetching || artistsFetching ? 'animate-spin' : ''}
                  />
                </button>
              )}
            </div>
          </div>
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

        {!isOnline && sub === 'songs' ? (
          <Card radius="lg" padding="lg" className="pd-body-sm text-center text-[var(--pd-ink-2)]">
            Songs require your PC online. Browse cached Albums &amp; Artists or use Search to queue
            offline.
          </Card>
        ) : (
          sub === 'albums' && (
            <div className="space-y-4">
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
                <div ref={albumListRef} className="space-y-3">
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
                <div ref={albumListRef} className="space-y-3">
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
          <div className="space-y-3">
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

        {sub === 'artists' &&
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
            <div ref={artistListRef} className="space-y-3">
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
                    className="pd-press flex min-h-[60px] w-full items-center gap-3 py-2.5 text-left disabled:opacity-90"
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
                          className="aspect-square h-12 w-12 shrink-0 overflow-hidden rounded-full"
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
            <div ref={artistListRef} className="space-y-3">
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
                          className="aspect-square w-full overflow-hidden rounded-full"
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
          ))}

        {/* Mobile Sort & Filter Sheet (holds Stack Editions & Missing Covers cleanly) */}
        <MobileSheet
          open={filterSheetOpen}
          onClose={() => setFilterSheetOpen(false)}
          title="Sort & Filter"
          subtitle={
            sub === 'albums'
              ? 'Library Albums'
              : sub === 'artists'
                ? 'Library Artists'
                : 'Library Songs'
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
                        { value: 'title', label: 'Title (A-Z)' },
                        { value: 'artist', label: 'Artist (A-Z)' },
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
                  <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">
                    Display &amp; Tools
                  </p>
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
                      label={
                        stackedGroupCount > 0
                          ? `Stack Editions (${stackedGroupCount})`
                          : 'Stack Editions'
                      }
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
                        { value: 'title' as LibraryTrackSort, label: 'Title (A-Z)' },
                        { value: 'artist' as LibraryTrackSort, label: 'Artist (A-Z)' },
                        { value: 'album' as LibraryTrackSort, label: 'Album (A-Z)' },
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

                <div className="space-y-2">
                  <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">
                    Filter &amp; Tools
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {missingCoverCount > 0 && (
                      <FilterChip
                        active={missingCoverOnly}
                        label={`Missing Covers (${missingCoverCount})`}
                        onClick={() => setMissingCoverOnly((v) => !v)}
                      />
                    )}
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

            {sub === 'artists' && (
              <>
                <div className="space-y-2">
                  <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        { value: 'name', label: 'Name (A-Z)' },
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

        <EditionPickerOverlay
          mobile
          stack={editionPickerStack}
          onClose={() => setEditionPickerStack(null)}
          onSelectEdition={(alb, seed) => onOpenLocalAlbum(alb.id, seed)}
        />

        {duplicatesModalOpen && (
          <Suspense fallback={null}>
            <DuplicatesModal
              open={duplicatesModalOpen}
              onClose={() => setDuplicatesModalOpen(false)}
            />
          </Suspense>
        )}

        {/* Hidden-at-rest right-edge touch scrubber (0px layout impact) */}
        <FastScrollRail
          scrollRef={scrollRef}
          buckets={fastScrollConfig.buckets}
          mode={fastScrollConfig.mode}
          onJump={handleFastScrollJump}
        />
      </div>
    </div>
  );
}
