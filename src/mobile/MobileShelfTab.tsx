import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import type { LocalAlbumSummary, LocalArtist, LocalTrack } from '../api/types';
import { mediaUrl, useConnectionStore } from '../state/connection';
import { useDownloadsUiStore, useEnqueueDownloads } from '../state/downloadsUi';
import {
  buildMasteringIssues,
  useMasteringUiStore,
  type MasteringFilter,
  type MasteringIssueItem,
  type MasteringViewMode,
} from '../state/masteringUi';
import {
  loadOfflineShelfSnapshot,
  saveOfflineShelfSnapshot,
  type OfflineShelfSnapshot,
} from '../state/offlineShelfCache';
import { useUiPrefsStore } from '../state/uiPrefs';
import { MasteringHealthStrip } from '../components/MasteringHealthStrip';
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
import { hapticMedium } from './mobileNative';
import { MobileSheet } from './MobileSheet';
import { MobileActionSheet, type MobileActionSheetItem, type MobileCertPayload } from './MobileSheets';
import { PullToRefreshIndicator } from './PullToRefreshIndicator';
import { useLongPress } from './useLongPress';
import { usePullToRefresh } from './usePullToRefresh';

export type MobileShelfSub = 'albums' | 'artists' | 'wanted' | 'lab';

type AlbumSort = 'recent' | 'title' | 'artist' | 'year';
type AlbumFilter = 'all' | 'incomplete' | 'complete' | 'lossy' | 'hires';
type ArtistSort = 'name' | 'albums' | 'tracks';
type ArtistFilter = 'all' | 'following' | 'unfollowed';
type WantedSort = 'fewest' | 'most' | 'title';
type LabSort = 'artist' | 'title' | 'bitrate';

function MobileMasteringTrackRow({
  item,
  studioTelemetry,
  onOpenCert,
  onOpenAlbum,
  onPrimaryAction,
  onLongPress,
}: {
  item: MasteringIssueItem;
  studioTelemetry: boolean;
  onOpenCert: () => void;
  onOpenAlbum: () => void;
  onPrimaryAction: () => void;
  onLongPress: () => void;
}) {
  const t = item.track;
  const isSuspect = item.kind === 'suspect';
  const { pressing, handlers, consumeLongPress } = useLongPress({
    delayMs: 450,
    onLongPress,
  });

  const specSuffix =
    studioTelemetry && isSuspect && t.bit_depth && t.sample_rate
      ? ` · ${t.bit_depth}/${(t.sample_rate / 1000).toFixed(1)}`
      : studioTelemetry && !isSuspect && t.codec
        ? ` · ${t.codec.toUpperCase()}${t.bitrate_kbps ? ` ${t.bitrate_kbps}k` : ''}`
        : '';

  return (
    <div
      {...handlers}
      role="button"
      tabIndex={0}
      onClick={() => {
        if (consumeLongPress()) return;
        onOpenCert();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpenCert();
        }
      }}
      style={{
        borderRadius: 'var(--r-md)',
        backgroundColor: pressing ? 'var(--pd-surface-2)' : 'transparent',
      }}
      className="flex min-h-[60px] items-center justify-between gap-2.5 px-1 py-2 transition-colors"
    >
      <button
        type="button"
        data-longpress-ignore="true"
        onClick={(e) => {
          e.stopPropagation();
          onOpenAlbum();
        }}
        className="pd-press h-11 w-11 shrink-0 overflow-hidden rounded-[var(--r-sm)] bg-[var(--pd-surface-2)]"
        aria-label={`Open ${t.album_title}`}
      >
        <CoverImage
          src={mediaUrl(`/api/v1/artwork/album/${t.album_id}?size=160`)}
          alt={t.album_title}
          radius="sm"
          className="aspect-square h-11 w-11 shrink-0"
        />
      </button>

      <div className="flex min-h-[44px] min-w-0 flex-1 flex-col justify-center text-left">
        <p className="pd-body-sm w-full truncate font-medium text-[var(--pd-ink-1)]">{t.title}</p>
        <p className="pd-caption w-full truncate text-[var(--pd-ink-2)]">
          {t.artist_name} · {t.album_title}
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-2" data-longpress-ignore="true">
        <Badge tone={isSuspect ? 'err' : 'warn'} icon={isSuspect ? 'warning' : 'upgrade'}>
          {isSuspect ? 'Suspect' : 'Lossy'}
          {specSuffix}
        </Badge>
        <IconButton
          icon={isSuspect ? 'swap_horiz' : 'upgrade'}
          size="lg"
          variant="secondary"
          pill
          label={isSuspect ? `Replace ${t.title}` : `Upgrade ${t.title} to lossless`}
          className="shrink-0"
          onClick={(e) => {
            e.stopPropagation();
            onPrimaryAction();
          }}
        />
      </div>
    </div>
  );
}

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
  onChangeSub,
  onOpenLocalAlbum,
  onOpenCatalogAlbum,
  onOpenLocalArtist,
  onOpenCert,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  sub: MobileShelfSub;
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
  const isOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const libraryLayout = useUiPrefsStore((s) => s.libraryLayout);
  const setLibraryLayout = useUiPrefsStore((s) => s.setLibraryLayout);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const enqueueMut = useEnqueueDownloads();

  const [filter, setFilter] = useState('');
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [albumSort, setAlbumSort] = useState<AlbumSort>('recent');
  const [albumFilter, setAlbumFilter] = useState<AlbumFilter>('all');
  const [artistSort, setArtistSort] = useState<ArtistSort>('name');
  const [artistFilter, setArtistFilter] = useState<ArtistFilter>('all');
  const [wantedSort, setWantedSort] = useState<WantedSort>('fewest');
  const [labSort, setLabSort] = useState<LabSort>('artist');
  const [labFilter, setLabFilter] = useState<MasteringFilter | null>(null);
  const [labViewMode, setLabViewMode] = useState<MasteringViewMode>('album');
  const [expandedLabAlbums, setExpandedLabAlbums] = useState<Record<string, boolean>>({});
  const [labActionTarget, setLabActionTarget] = useState<MasteringIssueItem | null>(null);
  const [albumLimit, setAlbumLimit] = useState(60);
  const [artistLimit, setArtistLimit] = useState(60);
  const [labLimit, setLabLimit] = useState(40);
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
    if (sub === 'wanted') return scanMissingMut.mutateAsync();
    return refetchAudit();
  };

  const ptr = usePullToRefresh(scrollRef, handleRefresh);

  const effectiveAlbums = isOnline ? albums : (offlineSnap?.albums ?? []);
  const effectiveArtists = isOnline ? artists : (offlineSnap?.artists ?? []);

  const q = filter.trim().toLowerCase();

  const filteredAlbums = useMemo(() => {
    const base = effectiveAlbums.filter((a) => {
      if (
        q &&
        !(a.title ?? '').toLowerCase().includes(q) &&
        !(a.artist_name ?? '').toLowerCase().includes(q)
      ) {
        return false;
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
  }, [effectiveAlbums, q, albumFilter, albumSort]);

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

  const rawSuspectTracks = audit?.suspect_tracks ?? [];
  const rawLossyTracks = audit?.lossy_tracks ?? audit?.mp3_tracks ?? [];
  const activeSuspectPreCount = useMemo(
    () => rawSuspectTracks.filter((t) => !dismissedMasteringIds[t.id]).length,
    [rawSuspectTracks, dismissedMasteringIds],
  );
  const unverifiedFlacCount = audit?.unverified_flac_count ?? 0;
  const effectiveLabFilter: MasteringFilter =
    labFilter ?? (activeSuspectPreCount > 0 ? 'suspect' : 'lossy');

  const masteringData = useMemo(() => {
    const built = buildMasteringIssues({
      suspectTracks: rawSuspectTracks,
      lossyTracks: rawLossyTracks,
      dismissedIds: dismissedMasteringIds,
      filter: effectiveLabFilter,
      query: filter,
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
  }, [rawSuspectTracks, rawLossyTracks, dismissedMasteringIds, effectiveLabFilter, filter, labSort]);

  useEffect(() => {
    setAlbumLimit(60);
  }, [q, albumFilter, albumSort, sub]);

  useEffect(() => {
    setArtistLimit(60);
  }, [q, artistFilter, artistSort, sub]);

  useEffect(() => {
    setLabLimit(40);
  }, [q, labSort, effectiveLabFilter, sub]);

  const hasActiveFilter =
    (sub === 'albums' && (albumSort !== 'recent' || albumFilter !== 'all')) ||
    (sub === 'artists' && (artistSort !== 'name' || artistFilter !== 'all')) ||
    (sub === 'wanted' && wantedSort !== 'fewest') ||
    (sub === 'lab' && labSort !== 'artist');

  const resetCurrentFilters = () => {
    if (sub === 'albums') {
      setAlbumSort('recent');
      setAlbumFilter('all');
    } else if (sub === 'artists') {
      setArtistSort('name');
      setArtistFilter('all');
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
        title: t.title,
        artist: t.artist_name,
        album: t.album_title,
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
    <div {...ptr.handlers} className="space-y-5">
      <PullToRefreshIndicator state={ptr} />

      {/* Uniform 44px controls — all 4 tabs fit inside 360px with zero scroll or truncation */}
      <div className="space-y-2.5">
        <Segmented<MobileShelfSub>
          size="lg"
          fullWidth
          value={sub}
          onChange={onChangeSub}
          className="[&>button]:px-1.5 [&>button]:text-[12.5px]"
          options={[
            { value: 'albums', label: 'Albums' },
            { value: 'artists', label: 'Artists' },
            { value: 'wanted', label: 'Wanted' },
            { value: 'lab', label: 'Mastering' },
          ]}
        />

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

      {!isOnline && (sub === 'wanted' || sub === 'lab') ? (
        <Card radius="lg" padding="lg" className="pd-body-sm text-center text-[var(--pd-ink-2)]">
          Wanted &amp; Mastering require your PC online. Browse cached Albums &amp; Artists or use
          Search to queue offline.
        </Card>
      ) : (
        sub === 'albums' &&
        (albumsFetching && effectiveAlbums.length === 0 ? (
          <div className="grid grid-cols-2 gap-x-3 gap-y-4">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="aspect-square w-full" radius="md" />
                <Skeleton className="h-3.5 w-3/4" radius="sm" />
                <Skeleton className="h-3 w-1/2" radius="sm" />
              </div>
            ))}
          </div>
        ) : filteredAlbums.length === 0 ? (
          <EmptyState
            icon="album"
            title="No albums found"
            description={
              q || albumFilter !== 'all'
                ? 'Try clearing your search or filter.'
                : 'Your library albums will appear here.'
            }
          />
        ) : libraryLayout === 'list' ? (
          <div className="space-y-3">
          <div className="divide-y divide-[var(--pd-hairline)]">
            {filteredAlbums.slice(0, albumLimit).map((alb) => {
              const total = alb.expected_tracks ?? 0;
              const incomplete =
                !alb.artist_is_local_only && total > 0 && alb.effective_owned_tracks < total;
              return (
                <button
                  key={alb.id}
                  type="button"
                  disabled={!isOnline}
                  onClick={() => {
                    if (isOnline) {
                      onOpenLocalAlbum(alb.id, {
                        title: alb.title,
                        artistName: alb.artist_name,
                        coverUrl:
                          mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`) ?? alb.cover_url,
                        year: alb.release_year ? String(alb.release_year) : null,
                        releaseType: alb.release_type,
                        trackCount: alb.expected_tracks ?? alb.effective_owned_tracks,
                      });
                    }
                  }}
                  className="pd-press flex min-h-[60px] w-full items-center gap-3 py-2.5 text-left disabled:opacity-90"
                >
                  <CoverImage
                    src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=160`)}
                    fallbackSrc={alb.cover_url}
                    alt={alb.title}
                    radius="sm"
                    className="aspect-square h-12 w-12 shrink-0"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                      {alb.title}
                    </p>
                    <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                      {[alb.artist_name, alb.release_year ? String(alb.release_year) : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {(alb.mp3_count ?? 0) > 0 ? (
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
            hasMore={filteredAlbums.length > albumLimit}
            remaining={filteredAlbums.length - albumLimit}
            onLoadMore={() => setAlbumLimit((n) => n + 60)}
          />
          </div>
        ) : (
          <div className="space-y-3">
          <div className="grid grid-cols-2 gap-x-3 gap-y-4">
            {filteredAlbums.slice(0, albumLimit).map((alb) => {
              const total = alb.expected_tracks ?? 0;
              const pct =
                total > 0
                  ? Math.min(100, Math.round((alb.effective_owned_tracks / total) * 100))
                  : 100;
              const incomplete =
                !alb.artist_is_local_only && total > 0 && alb.effective_owned_tracks < total;
              return (
                <button
                  key={alb.id}
                  type="button"
                  disabled={!isOnline}
                  onClick={() => {
                    if (isOnline) {
                      onOpenLocalAlbum(alb.id, {
                        title: alb.title,
                        artistName: alb.artist_name,
                        coverUrl:
                          mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`) ?? alb.cover_url,
                        year: alb.release_year ? String(alb.release_year) : null,
                        releaseType: alb.release_type,
                        trackCount: alb.expected_tracks ?? alb.effective_owned_tracks,
                      });
                    }
                  }}
                  className="pd-press min-w-0 text-left disabled:opacity-90"
                >
                  <CoverImage
                    src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`)}
                    fallbackSrc={alb.cover_url}
                    alt={alb.title}
                    radius="md"
                    className="aspect-square w-full"
                  />
                  <p className="pd-body-sm mt-2 truncate font-medium text-[var(--pd-ink-1)]">
                    {alb.title}
                  </p>
                  <p className="pd-caption truncate text-[var(--pd-ink-2)]">{alb.artist_name}</p>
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
                      {(alb.mp3_count ?? 0) > 0 ? (
                        <Badge tone="warn">Upgrade</Badge>
                      ) : studioTelemetry && (alb.quality_summary || alb.primary_codec) ? (
                        <Badge tone={(alb.hires_count ?? 0) > 0 ? 'hires' : 'ok'}>
                          {alb.quality_summary || alb.primary_codec.toUpperCase()}
                        </Badge>
                      ) : null}
                    </div>
                  )}
                  {incomplete && (alb.mp3_count ?? 0) > 0 && (
                    <div className="mt-1">
                      <Badge tone="warn">Upgrade</Badge>
                    </div>
                  )}
                </button>
              );
            })}
          </div>
          <ProgressiveSentinel
            hasMore={filteredAlbums.length > albumLimit}
            remaining={filteredAlbums.length - albumLimit}
            onLoadMore={() => setAlbumLimit((n) => n + 60)}
          />
          </div>
        ))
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
            <div className="space-y-3">
            <div className="divide-y divide-[var(--pd-hairline)]">
              {filteredArtists.slice(0, artistLimit).map((ar) => (
                <button
                  key={ar.id}
                  type="button"
                  disabled={!isOnline}
                  onClick={() => {
                    if (isOnline) onOpenLocalArtist(ar.id);
                  }}
                  className="pd-press flex min-h-[60px] w-full items-center gap-3 py-2.5 text-left disabled:opacity-90"
                >
                  <CoverImage
                    src={mediaUrl(`/api/v1/artwork/artist/${ar.id}?size=160`)}
                    fallbackSrc={ar.image_url}
                    alt={ar.display_name}
                    radius="pill"
                    fallbackIconName="person"
                    className="aspect-square h-12 w-12 shrink-0 rounded-full overflow-hidden"
                  />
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
            <div className="space-y-3">
            <div className="grid grid-cols-2 gap-x-4 gap-y-5">
              {filteredArtists.slice(0, artistLimit).map((ar) => (
                <button
                  key={ar.id}
                  type="button"
                  disabled={!isOnline}
                  onClick={() => {
                    if (isOnline) onOpenLocalArtist(ar.id);
                  }}
                  className="pd-press flex min-w-0 flex-col items-center text-center disabled:opacity-90"
                >
                  <CoverImage
                    src={mediaUrl(`/api/v1/artwork/artist/${ar.id}?size=320`)}
                    fallbackSrc={ar.image_url}
                    alt={ar.display_name}
                    radius="pill"
                    fallbackIconName="person"
                    className="aspect-square w-full rounded-full overflow-hidden"
                  />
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
          </div>
          {filteredGroups.length === 0 ? (
            <EmptyState
              icon="check_circle"
              title="Nothing wanted"
              description="All tracked releases are complete."
            />
          ) : (
            <div className="divide-y divide-[var(--pd-hairline)]">
              {filteredGroups.map((g) => (
                <div
                  key={g.catalog_album_id}
                  className="flex min-h-[60px] items-center justify-between gap-3 py-2.5"
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (g.catalog_album_id && onOpenCatalogAlbum) {
                        onOpenCatalogAlbum('deezer', g.catalog_album_id, g.local_album_id);
                      } else if (g.local_album_id) {
                        onOpenLocalAlbum(g.local_album_id);
                      }
                    }}
                    className="pd-press flex min-h-[48px] min-w-0 flex-1 items-center gap-3 text-left"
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
                    <div className="min-w-0 flex-1">
                      <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                        {g.album_title}
                      </p>
                      <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                        {g.artist_name} · {g.tracks.length} missing
                      </p>
                    </div>
                  </button>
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
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {isOnline && sub === 'lab' && (
        <div className="space-y-4">
          {/* 1. Compact Proportional Library Health Strip */}
          <MasteringHealthStrip
            compact
            hiresCount={audit?.verified_hires_count ?? 0}
            cdCount={audit?.verified_cd_count ?? 0}
            lossyCount={masteringData.activeLossyCount}
            suspectCount={masteringData.activeSuspectCount}
            activeFilter={effectiveLabFilter}
            onSelectFilter={setLabFilter}
          />

          {/* 2. Compact Filter Pills + By Album / Flat Tracks 2-Icon Toggle (>= 44px touch targets, zero truncation at 360px) */}
          <div className="flex w-full min-w-0 items-center gap-2">
            <Segmented<MasteringFilter>
              size="lg"
              fullWidth
              value={effectiveLabFilter}
              onChange={setLabFilter}
              className="min-w-0 flex-1 [&>button]:px-2 [&>button]:text-[12.5px]"
              options={[
                { value: 'suspect', label: 'Suspect' },
                { value: 'lossy', label: 'Lossy' },
                { value: 'all', label: 'All' },
              ]}
            />

            <div
              role="group"
              aria-label="Mastering view mode"
              style={{
                height: 'var(--pd-h-lg)',
                borderRadius: 'var(--r-pill)',
                backgroundColor: 'var(--pd-surface-2)',
                boxShadow: 'inset 0 0 0 1px var(--pd-hairline-strong)',
              }}
              className="inline-flex shrink-0 items-center overflow-hidden"
            >
              {(
                [
                  { value: 'album' as MasteringViewMode, icon: 'album', label: 'By Album' },
                  {
                    value: 'tracks' as MasteringViewMode,
                    icon: 'format_list_bulleted',
                    label: 'Flat Tracks',
                  },
                ] as const
              ).map((opt) => {
                const active = labViewMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-label={opt.label}
                    aria-pressed={active}
                    onClick={() => setLabViewMode(opt.value)}
                    style={{
                      backgroundColor: active ? 'var(--pd-accent-soft)' : 'transparent',
                      color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                    }}
                    className="pd-press inline-flex h-11 min-h-[44px] w-11 min-w-[44px] items-center justify-center transition-colors"
                  >
                    <Icon name={opt.icon} size={20} filled={active} />
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3. Single-row Mastering Actions (at most ONE primary --pd-accent CTA) */}
          {(unverifiedFlacCount > 0 || masteringData.activeLossyCount > 0) && (
            <div className="flex flex-nowrap items-center gap-2">
              {unverifiedFlacCount > 0 && (
                <Button
                  size="lg"
                  variant="primary"
                  icon="graphic_eq"
                  loading={batchAuditMut.isPending}
                  onClick={() => batchAuditMut.mutate()}
                  style={{ paddingLeft: '14px', paddingRight: '14px', fontSize: '13px' }}
                  className="min-w-0 flex-1 whitespace-nowrap"
                >
                  Audit unverified ({unverifiedFlacCount})
                </Button>
              )}
              {masteringData.activeLossyCount > 0 && (
                <Button
                  size="lg"
                  variant={unverifiedFlacCount > 0 ? 'secondary' : 'primary'}
                  icon="upgrade"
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
                  style={{ paddingLeft: '14px', paddingRight: '14px', fontSize: '13px' }}
                  className={
                    unverifiedFlacCount > 0
                      ? 'shrink-0 whitespace-nowrap'
                      : 'min-w-0 flex-1 whitespace-nowrap'
                  }
                >
                  Upgrade ({masteringData.activeLossyCount})
                </Button>
              )}
            </div>
          )}

          {/* 4. Issue List: Grouped By Album (default) or Flat Tracks */}
          {masteringData.flatItems.length === 0 ? (
            <EmptyState
              icon="verified"
              title={
                q
                  ? 'No matching tracks'
                  : effectiveLabFilter === 'suspect'
                    ? 'No suspect files flagged'
                    : effectiveLabFilter === 'lossy'
                      ? 'All tracks lossless'
                      : 'Your library looks clean'
              }
              description={
                q
                  ? 'Try clearing your search filter.'
                  : effectiveLabFilter === 'suspect'
                    ? 'Every audited lossless track passed spectral verification.'
                    : effectiveLabFilter === 'lossy'
                      ? 'No lossy tracks left to upgrade.'
                      : 'No suspect rips or lossy tracks waiting for attention.'
              }
            />
          ) : labViewMode === 'album' ? (
            <div>
              {masteringData.albumGroups.map((group, gIdx) => {
                const isExpanded = Boolean(expandedLabAlbums[group.key]);
                const toggleExpand = () =>
                  setExpandedLabAlbums((prev) => ({ ...prev, [group.key]: !prev[group.key] }));
                const hasSuspect = group.suspectCount > 0;
                const badgeText =
                  group.suspectCount > 0 && group.lossyCount > 0
                    ? `${group.items.length} Issues`
                    : group.suspectCount > 0
                      ? `${group.suspectCount} Suspect`
                      : `${group.lossyCount} Lossy`;

                return (
                  <div key={group.key}>
                    {gIdx > 0 && (
                      <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />
                    )}
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={isExpanded}
                      onClick={toggleExpand}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          toggleExpand();
                        }
                      }}
                      className="flex min-h-[64px] items-center gap-2.5 py-2.5"
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenLocalAlbum(group.albumId);
                        }}
                        aria-label={`Open ${group.albumTitle}`}
                        className="pd-press h-11 w-11 shrink-0 overflow-hidden rounded-[var(--r-sm)] bg-[var(--pd-surface-2)]"
                      >
                        <CoverImage
                          src={mediaUrl(`/api/v1/artwork/album/${group.albumId}?size=160`)}
                          alt={group.albumTitle}
                          radius="sm"
                          className="aspect-square h-11 w-11 shrink-0"
                        />
                      </button>

                      <div className="min-w-0 flex-1 text-left">
                        <p className="pd-body-sm truncate font-semibold text-[var(--pd-ink-1)]">
                          {group.albumTitle}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {group.artistName}
                        </p>
                      </div>

                      <div
                        className="flex shrink-0 items-center gap-1.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Badge tone={hasSuspect ? 'err' : 'warn'}>{badgeText}</Badge>
                        <IconButton
                          icon={hasSuspect ? 'swap_horiz' : 'upgrade'}
                          size="lg"
                          variant="secondary"
                          pill
                          label={
                            hasSuspect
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
                        <Icon
                          name="expand_more"
                          size={20}
                          className={`shrink-0 text-[var(--pd-ink-2)] transition-transform duration-200 ${
                            isExpanded ? 'rotate-0' : '-rotate-90'
                          }`}
                        />
                      </div>
                    </div>

                    {/* Grid-row accordion honoring Reduce Motion */}
                    <div
                      style={{
                        transition: 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
                      }}
                      className={`grid ${isExpanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
                    >
                      <div className="overflow-hidden">
                        <div className="pb-2 pl-2">
                          {group.items.map((item, tIdx) => (
                            <div key={item.track.id}>
                              {tIdx > 0 && (
                                <div
                                  aria-hidden="true"
                                  className="mx-1 h-px bg-[var(--pd-hairline)]"
                                />
                              )}
                              <MobileMasteringTrackRow
                                item={item}
                                studioTelemetry={studioTelemetry}
                                onOpenCert={() => void openMasteringCert(item.track)}
                                onOpenAlbum={() => onOpenLocalAlbum(item.track.album_id)}
                                onPrimaryAction={() => {
                                  hapticMedium();
                                  enqueueMut.mutate({
                                    items: [
                                      {
                                        target_artist: item.track.artist_name,
                                        target_album: item.track.album_title,
                                        target_track: item.track.title,
                                        target_track_number: item.track.track_number,
                                        target_disc_number: item.track.disc_number,
                                        target_duration_ms: item.track.duration_ms,
                                        target_isrc: item.track.isrc,
                                        replace_local_track_id: item.track.id,
                                      },
                                    ],
                                  });
                                }}
                                onLongPress={() => setLabActionTarget(item)}
                              />
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            /* Flat Tracks Mode */
            <div>
              {masteringData.flatItems.slice(0, labLimit).map((item, idx) => (
                <div key={item.track.id}>
                  {idx > 0 && <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />}
                  <MobileMasteringTrackRow
                    item={item}
                    studioTelemetry={studioTelemetry}
                    onOpenCert={() => void openMasteringCert(item.track)}
                    onOpenAlbum={() => onOpenLocalAlbum(item.track.album_id)}
                    onPrimaryAction={() => {
                      hapticMedium();
                      enqueueMut.mutate({
                        items: [
                          {
                            target_artist: item.track.artist_name,
                            target_album: item.track.album_title,
                            target_track: item.track.title,
                            target_track_number: item.track.track_number,
                            target_disc_number: item.track.disc_number,
                            target_duration_ms: item.track.duration_ms,
                            target_isrc: item.track.isrc,
                            replace_local_track_id: item.track.id,
                          },
                        ],
                      });
                    }}
                    onLongPress={() => setLabActionTarget(item)}
                  />
                </div>
              ))}
              <ProgressiveSentinel
                hasMore={masteringData.flatItems.length > labLimit}
                remaining={masteringData.flatItems.length - labLimit}
                onLoadMore={() => setLabLimit((n) => n + 40)}
              />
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
                    labActionTarget.kind === 'suspect'
                      ? 'Replace Track'
                      : 'Upgrade to Lossless',
                  icon: labActionTarget.kind === 'suspect' ? 'swap_horiz' : 'upgrade',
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
  );
}
