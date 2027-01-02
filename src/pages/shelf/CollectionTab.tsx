import { Suspense, lazy, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import { api } from '../../api/client';
import type { LibraryTrackSort, SortDirection } from '../../api/types';
import { useRealtimeStore } from '../../api/ws';
import { BatchLibraryBar } from '../../components/BatchLibraryBar';
import { EditionPickerOverlay } from '../../components/EditionPickerOverlay';
import { LiveCardCover } from '../../components/LiveCardCover';
import { VirtualizedLibrarySongs } from '../../components/VirtualizedLibrarySongs';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../../lib/detailSeed';
import { buildStackedAlbums, type StackedAlbumEntry } from '../../lib/editionStacking';
import { resolveArtistPortrait } from '../../lib/releaseNormalize';
import { useArtistPrefetch } from '../../lib/useArtistPrefetch';
import { isNativeMobile, mediaUrl } from '../../state/connection';
import { useDownloadsUiStore } from '../../state/downloadsUi';
import {
  gridColsForCardSize,
  useUiPrefsStore,
  type CollectionLayout,
  type ShelfViewMode,
} from '../../state/uiPrefs';
import {
  Badge,
  Button,
  Checkbox,
  CoverImage as PdCoverImage,
  EmptyState,
  Icon,
  IconButton,
  ListRow,
  MissingCoverBadge,
  RowList,
  SearchInput,
  Segmented,
  Select,
  Skeleton,
  copyTextWithToast as pdCopyTextWithToast,
  openCrateContextMenu as pdOpenCrateContextMenu,
} from '../../ui';
import type { AlbumSortMode, CollectionFilter } from './shared';

const BatchTagEditModal = lazy(() =>
  import('../../components/BatchTagEditModal').then((m) => ({ default: m.BatchTagEditModal })),
);
const DuplicatesModal = lazy(() =>
  import('../../components/DuplicatesModal').then((m) => ({ default: m.DuplicatesModal })),
);

export function CollectionTab({
  scrollRef,
  collectionView: controlledCollectionView,
  albumSort: controlledAlbumSort,
  collectionScope: controlledCollectionScope,
  searchText: controlledSearchText,
  decadeFilter = null,
  onClearDecadeFilter,
  onChangeCollectionView,
  onPatchCollectionState,
  onOpenLocalAlbum,
  onOpenLocalArtist,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  collectionView?: ShelfViewMode;
  albumSort?: AlbumSortMode;
  collectionScope?: CollectionFilter;
  searchText?: string;
  decadeFilter?: number | null;
  onClearDecadeFilter?: () => void;
  onChangeCollectionView?: (v: ShelfViewMode) => void;
  onPatchCollectionState?: (patch: {
    albumSort?: AlbumSortMode;
    collectionScope?: CollectionFilter;
    searchText?: string;
  }) => void;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenLocalArtist: (id: number, seed?: ArtistDetailSeed) => void;
}) {
  const qc = useQueryClient();
  const {
    getHoverHandlers: getArtistHoverHandlers,
    getAlbumPrefetchHandlers,
  } = useArtistPrefetch();
  const scanning = useRealtimeStore((s) => s.scanning);
  const scanProgress = useRealtimeStore((s) => s.scanProgress);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);

  const {
    defaultShelfView,
    cardSize,
    studioTelemetry,
    libraryLayout,
    setLibraryLayout,
    libraryAlbumSort,
    setLibraryAlbumSort,
    stackEditions,
    setStackEditions,
  } = useUiPrefsStore(
    useShallow((s) => ({
      defaultShelfView: s.defaultShelfView,
      cardSize: s.cardSize,
      studioTelemetry: s.studioTelemetry,
      libraryLayout: s.libraryLayout,
      setLibraryLayout: s.setLibraryLayout,
      libraryAlbumSort: s.libraryAlbumSort,
      setLibraryAlbumSort: s.setLibraryAlbumSort,
      stackEditions: s.stackEditions,
      setStackEditions: s.setStackEditions,
    })),
  );

  const [localCollectionView, setLocalCollectionView] = useState<ShelfViewMode>(
    controlledCollectionView ?? defaultShelfView,
  );
  const [localAlbumSort, setLocalAlbumSort] = useState<AlbumSortMode>(
    controlledAlbumSort ?? libraryAlbumSort,
  );
  const [localSearchText, setLocalSearchText] = useState(controlledSearchText ?? '');
  const [localCollectionScope, setLocalCollectionScope] = useState<CollectionFilter>(
    controlledCollectionScope ?? 'all',
  );

  const collectionView = controlledCollectionView ?? localCollectionView;
  const albumSort = controlledAlbumSort ?? localAlbumSort;
  const searchText = controlledSearchText ?? localSearchText;
  const collectionScope = controlledCollectionScope ?? localCollectionScope;

  const setCollectionView = (next: ShelfViewMode) => {
    setLocalCollectionView(next);
    onChangeCollectionView?.(next);
  };
  const setAlbumSort = (next: AlbumSortMode) => {
    setLocalAlbumSort(next);
    setLibraryAlbumSort(next);
    onPatchCollectionState?.({ albumSort: next });
  };
  const setSearchText = (next: string) => {
    setLocalSearchText(next);
    onPatchCollectionState?.({ searchText: next });
  };
  const setCollectionScope = (next: CollectionFilter) => {
    setLocalCollectionScope(next);
    onPatchCollectionState?.({ collectionScope: next });
  };

  const [libraryCompactList, setLibraryCompactList] = useState(false);
  const [songSort, setSongSort] = useState<LibraryTrackSort>('recent');
  const [songDir, setSongDir] = useState<SortDirection>('desc');
  const [songsTotalCount, setSongsTotalCount] = useState<number | null>(null);
  const [editionPickerStack, setEditionPickerStack] = useState<StackedAlbumEntry | null>(null);
  const [duplicatesModalOpen, setDuplicatesModalOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedAlbumIds, setSelectedAlbumIds] = useState<Record<number, boolean>>({});
  const [selectedTrackIds, setSelectedTrackIds] = useState<Record<number, boolean>>({});
  const [batchTagModalOpen, setBatchTagModalOpen] = useState(false);
  const lastSelectedIdRef = useRef<number | null>(null);

  const clearSelection = () => {
    setSelectedAlbumIds({});
    setSelectedTrackIds({});
    lastSelectedIdRef.current = null;
  };

  useEffect(() => {
    clearSelection();
    setSelectMode(false);
  }, [collectionView]);

  useEffect(() => {
    if (!controlledCollectionView) {
      setLocalCollectionView(defaultShelfView);
    }
  }, [defaultShelfView, controlledCollectionView]);

  const undoLibraryMut = useMutation({
    mutationFn: (undoId?: string | null) => api.undoLibraryAction(undoId),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      qc.invalidateQueries({ queryKey: ['stats'] });
      pushToast({
        title: `Restored ${res.restored_count} ${res.restored_count === 1 ? 'file' : 'files'}`,
        subtitle: 'Moved back from .trash and re-indexed cleanly',
        tone: 'success',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Undo failed',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const batchTrashMut = useMutation({
    mutationFn: (body: { track_ids?: number[]; album_ids?: number[] }) =>
      api.batchTrashLibrary({ ...body, dry_run: false }),
    onSuccess: (res) => {
      clearSelection();
      setSelectMode(false);
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      qc.invalidateQueries({ queryKey: ['stats'] });
      if (res.moved_count > 0) {
        const undoId = res.undo_id;
        pushToast({
          title: `Moved ${res.moved_count} ${res.moved_count === 1 ? 'track' : 'tracks'} to Trash`,
          subtitle: 'Lyrics sidecars preserved untouched',
          tone: 'success',
          actionLabel: undoId ? 'Undo' : undefined,
          onAction: undoId ? () => undoLibraryMut.mutate(undoId) : undefined,
        });
      }
    },
    onError: (err) => {
      pushToast({
        title: 'Could not move selection to Trash',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const { data: albums = [], isLoading: albumsLoading } = useQuery({
    queryKey: ['library', 'albums', albumSort],
    queryFn: () => api.getAlbums({ sort: albumSort }),
  });
  const { data: artists = [], isLoading: artistsLoading } = useQuery({
    queryKey: ['library', 'artists', ''],
    queryFn: () => api.getArtists(),
  });
  const { data: libraryStats } = useQuery({
    queryKey: ['library', 'stats'],
    queryFn: api.getLibraryStats,
  });
  const { data: shelvesData } = useQuery({
    queryKey: ['library', 'shelves'],
    queryFn: api.getLibraryShelves,
  });
  const { data: duplicatesPreview } = useQuery({
    queryKey: ['library', 'duplicates'],
    queryFn: api.getDuplicates,
  });
  const { data: missingData } = useQuery({
    queryKey: ['missing', 'summary'],
    queryFn: api.getMissingSummary,
  });

  const scanLibMut = useMutation({
    mutationFn: api.triggerLibraryScan,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['library'] }),
  });

  const patchArtistMut = useMutation({
    mutationFn: ({
      id,
      track_discography,
    }: {
      id: number;
      name: string;
      track_discography: boolean;
    }) => api.patchArtist(id, { track_discography }),
    onSuccess: (_res, vars) => {
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      pushToast({
        title: vars.track_discography ? `Following ${vars.name}` : `Unfollowed ${vars.name}`,
        subtitle: vars.track_discography
          ? 'Tracking new releases & missing discography'
          : 'Stopped tracking new releases',
      });
    },
  });

  const incompleteArtistNames = useMemo(() => {
    const s = new Set<string>();
    for (const g of missingData?.groups ?? []) {
      s.add(g.artist_name.trim().toLowerCase());
    }
    return s;
  }, [missingData]);

  const incompleteAlbumIds = useMemo(() => {
    const s = new Set<number>();
    for (const g of missingData?.groups ?? []) {
      if (g.local_album_id != null) s.add(g.local_album_id);
    }
    return s;
  }, [missingData]);

  const missingCoverIdSet = useMemo(
    () => new Set(shelvesData?.missing_covers.album_ids ?? []),
    [shelvesData],
  );
  const missingCoverCount = shelvesData?.missing_covers.count ?? 0;
  const missingCoverOnly = collectionScope === 'missing_covers';

  useEffect(() => {
    if (
      collectionScope === 'missing_covers' &&
      (missingCoverCount === 0 || collectionView === 'artists')
    ) {
      setCollectionScope('all');
    }
  }, [collectionScope, missingCoverCount, collectionView]);

  const filteredAlbums = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return albums.filter((al) => {
      if (decadeFilter != null) {
        const y = al.release_year;
        if (!y || y < decadeFilter || y >= decadeFilter + 10) return false;
      }
      if (q && !al.title.toLowerCase().includes(q) && !al.artist_name.toLowerCase().includes(q)) {
        return false;
      }
      if (collectionScope === 'missing_covers') {
        const isMissing = missingCoverIdSet.size > 0
          ? missingCoverIdSet.has(al.id)
          : !al.cover_path?.trim();
        return isMissing;
      }
      if (collectionScope === 'following') return al.artist_track_discography;
      if (collectionScope === 'ignored') return al.artist_is_local_only;
      if (collectionScope === 'upgradeable') return al.mp3_count > 0;
      if (collectionScope === 'incomplete') {
        const expectedMiss =
          !al.artist_is_local_only &&
          al.expected_tracks != null &&
          al.expected_tracks > al.effective_owned_tracks;
        return expectedMiss || incompleteAlbumIds.has(al.id);
      }
      return true;
    });
  }, [albums, searchText, collectionScope, incompleteAlbumIds, missingCoverIdSet, decadeFilter]);

  const { stackedAlbums, stackedGroupCount } = useMemo(() => {
    const stacked = buildStackedAlbums(filteredAlbums, stackEditions);
    const isUnfiltered = filteredAlbums.length === albums.length;
    const countSource = stackEditions && isUnfiltered ? stacked : buildStackedAlbums(albums, true);
    let groupCount = 0;
    for (const e of countSource) {
      if (e.editions.length > 1) groupCount++;
    }
    return { stackedAlbums: stacked, stackedGroupCount: groupCount };
  }, [filteredAlbums, albums, stackEditions]);
  const displayedSongBadge = songsTotalCount ?? libraryStats?.total_tracks;

  const filteredArtists = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    const list = artists.filter((a) => {
      if (q && !a.display_name.toLowerCase().includes(q)) return false;
      if (collectionScope === 'following') return a.track_discography;
      if (collectionScope === 'ignored') return a.is_local_only;
      if (collectionScope === 'upgradeable') return a.mp3_count > 0;
      if (collectionScope === 'incomplete') {
        return incompleteArtistNames.has(a.display_name.trim().toLowerCase());
      }
      return true;
    });
    // Always sort followed artists to the top, preserving alphabetical order within each group
    return [...list].sort((a, b) => {
      if (a.track_discography !== b.track_discography) {
        return a.track_discography ? -1 : 1;
      }
      return a.display_name.localeCompare(b.display_name, undefined, { sensitivity: 'base' });
    });
  }, [artists, searchText, collectionScope, incompleteArtistNames]);

  const gridClass = gridColsForCardSize(cardSize);

  const selAlbumIds = Object.keys(selectedAlbumIds)
    .filter((k) => selectedAlbumIds[Number(k)])
    .map(Number);
  const selTrackIds = Object.keys(selectedTrackIds)
    .filter((k) => selectedTrackIds[Number(k)])
    .map(Number);
  const isSongs = collectionView === 'songs';
  const selectedCount = isSongs ? selTrackIds.length : selAlbumIds.length;
  const itemLabel = isSongs ? 'song' : 'album';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="pd-display-md text-[var(--pd-ink-1)]">Library</h1>
          <p className="pd-body-sm mt-0.5 text-[var(--pd-ink-2)]">
            Your local albums, artists, and songs.
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {(collectionView === 'albums' || collectionView === 'songs') && (
            <Button
              size="md"
              variant={selectMode ? 'primary' : 'secondary'}
              icon="checklist"
              data-testid="library-select-mode-btn"
              onClick={() => {
                if (selectMode) {
                  clearSelection();
                  setSelectMode(false);
                } else {
                  setSelectMode(true);
                }
              }}
            >
              {selectMode ? 'Selecting' : 'Select'}
            </Button>
          )}
          <Button
            size="md"
            variant="secondary"
            icon="content_copy"
            data-testid="find-duplicates-btn"
            onClick={() => setDuplicatesModalOpen(true)}
          >
            Find Duplicates
            {(duplicatesPreview?.groups.length ?? 0) > 0
              ? ` (${duplicatesPreview?.groups.length})`
              : ''}
          </Button>
        </div>
      </div>

      <div className="space-y-5">
        {/* Uniform Single-Row 38px (md) Toolbar across Albums, Artists, and Songs */}
        <div className="flex flex-wrap items-center gap-1.5">
          <Segmented<ShelfViewMode>
            size="md"
            value={collectionView}
            onChange={setCollectionView}
            options={[
              { value: 'albums', label: 'Albums', badge: stackEditions ? stackedAlbums.length : albums.length },
              { value: 'artists', label: 'Artists', badge: artists.length },
              { value: 'songs', label: 'Songs', badge: displayedSongBadge },
            ]}
          />

          {collectionView !== 'songs' && (
            <Select<CollectionFilter>
              size="md"
              value={collectionScope}
              onChange={setCollectionScope}
              aria-label="Filter collection scope"
              options={[
                { value: 'all', label: 'All' },
                { value: 'incomplete', label: 'Incomplete' },
                { value: 'following', label: 'Following' },
                { value: 'upgradeable', label: 'Upgradeable' },
                { value: 'ignored', label: 'Ignored' },
                ...(collectionView === 'albums' && missingCoverCount > 0
                  ? [
                      {
                        value: 'missing_covers' as const,
                        label: `Missing Covers (${missingCoverCount})`,
                      },
                    ]
                  : []),
              ]}
            />
          )}

          {collectionView === 'albums' && (
            <Select<AlbumSortMode>
              size="md"
              value={albumSort}
              onChange={setAlbumSort}
              aria-label="Sort albums"
              options={[
                { value: 'recent', label: 'Recently Added' },
                { value: 'alpha', label: 'A–Z' },
                { value: 'year', label: 'Release Year' },
                { value: 'incomplete', label: 'Incomplete First' },
              ]}
            />
          )}

          {collectionView === 'songs' && (
            <>
              <Select<LibraryTrackSort>
                size="md"
                value={songSort}
                onChange={(nextSort) => {
                  setSongSort(nextSort);
                  setSongDir(nextSort === 'recent' ? 'desc' : 'asc');
                }}
                aria-label="Sort songs"
                options={[
                  { value: 'recent', label: 'Recently Added' },
                  { value: 'title', label: 'Title' },
                  { value: 'artist', label: 'Artist' },
                  { value: 'album', label: 'Album' },
                  { value: 'duration', label: 'Duration' },
                ]}
              />
              <IconButton
                size="md"
                variant="secondary"
                icon={songDir === 'asc' ? 'arrow_upward' : 'arrow_downward'}
                label={songDir === 'asc' ? 'Ascending order (click to reverse)' : 'Descending order (click to reverse)'}
                onClick={() => setSongDir((d) => (d === 'asc' ? 'desc' : 'asc'))}
              />
            </>
          )}

          <div className="min-w-[240px] flex-1">
            <SearchInput
              size="md"
              data-crate-search="true"
              value={searchText}
              onValueChange={setSearchText}
              placeholder={
                collectionView === 'albums'
                  ? 'Filter albums...'
                  : collectionView === 'songs'
                    ? 'Filter songs...'
                    : 'Filter artists...'
              }
            />
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {collectionView === 'albums' && (
              <IconButton
                size="md"
                variant={stackEditions ? 'secondary' : 'ghost'}
                icon="style"
                active={stackEditions}
                filled={stackEditions}
                aria-pressed={stackEditions}
                label={`Stack Editions${stackedGroupCount > 0 ? ` (${stackedGroupCount})` : ''}`}
                onClick={() => setStackEditions(!stackEditions)}
              />
            )}

            {collectionView !== 'songs' && (
              <Segmented<CollectionLayout>
                size="md"
                value={libraryLayout}
                onChange={setLibraryLayout}
                aria-label="Library layout"
                options={[
                  { value: 'grid', icon: 'grid_view', tooltip: 'Grid view', ariaLabel: 'Grid view' },
                  { value: 'list', icon: 'view_list', tooltip: 'List view', ariaLabel: 'List view' },
                ]}
              />
            )}
          </div>

          {((collectionView === 'albums' && libraryLayout === 'list') ||
            collectionView === 'songs') && (
            <IconButton
              size="md"
              variant={libraryCompactList ? 'secondary' : 'ghost'}
              icon={libraryCompactList ? 'view_headline' : 'view_agenda'}
              active={libraryCompactList}
              filled={libraryCompactList}
              aria-pressed={libraryCompactList}
              label={libraryCompactList ? 'Standard rows' : 'Compact rows'}
              onClick={() => setLibraryCompactList((v) => !v)}
            />
          )}

          <IconButton
            size="md"
            variant="secondary"
            icon="refresh"
            label={scanning ? `Scanning library (${scanProgress?.scanned ?? 0})` : 'Rescan library'}
            disabled={scanning || scanLibMut.isPending}
            iconClassName={scanning || scanLibMut.isPending ? 'animate-spin' : undefined}
            onClick={() => scanLibMut.mutate()}
          />
        </div>

        {collectionView === 'albums' && decadeFilter != null && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onClearDecadeFilter?.()}
              style={{
                height: 'var(--pd-h-sm)',
                borderRadius: 'var(--r-pill)',
                backgroundColor: 'var(--pd-accent-soft)',
                color: 'var(--pd-accent)',
                border: '1px solid color-mix(in srgb, var(--pd-accent) 40%, transparent)',
              }}
              className="pd-press pd-body-sm inline-flex cursor-pointer items-center gap-1.5 px-3 font-medium"
            >
              <Icon name="history" size={16} />
              <span className="pd-tabular">Era: {decadeFilter}s</span>
              <Icon name="close" size={15} />
            </button>
          </div>
        )}

        <div key={collectionView} className="pd-view-enter">
          {collectionView === 'songs' ? (
            <VirtualizedLibrarySongs
              scrollRef={scrollRef}
              sort={songSort}
              dir={songDir}
              searchQuery={searchText}
              missingCoverOnly={missingCoverOnly}
              compact={libraryCompactList}
              selectMode={selectMode}
              selectedTrackIds={selectedTrackIds}
              onToggleSelectTrack={(trackId, shiftKey, orderedIds) => {
                if (!selectMode) setSelectMode(true);
                setSelectedTrackIds((prev) => {
                  const next = { ...prev };
                  if (shiftKey && lastSelectedIdRef.current != null) {
                    const a = orderedIds.indexOf(lastSelectedIdRef.current);
                    const b = orderedIds.indexOf(trackId);
                    if (a >= 0 && b >= 0) {
                      const [lo, hi] = a <= b ? [a, b] : [b, a];
                      for (let i = lo; i <= hi; i++) next[orderedIds[i]!] = true;
                      return next;
                    }
                  }
                  if (next[trackId]) delete next[trackId];
                  else next[trackId] = true;
                  return next;
                });
                lastSelectedIdRef.current = trackId;
              }}
              onOpenLocalAlbum={(id) => onOpenLocalAlbum(id)}
              onOpenLocalArtist={(id) => onOpenLocalArtist(id)}
              onTotalCountChange={setSongsTotalCount}
            />
          ) : collectionView === 'albums' ? (
            albumsLoading ? (
              <div className={`grid gap-4 ${gridClass}`}>
                {Array.from({ length: 12 }).map((_, i) => (
                  <div key={i} className="space-y-2">
                    <Skeleton className="aspect-square w-full" radius="sm" />
                    <Skeleton className="h-3.5 w-3/4" radius="sm" />
                    <Skeleton className="h-3 w-1/2" radius="sm" />
                  </div>
                ))}
              </div>
            ) : stackedAlbums.length === 0 ? (
              <EmptyState
                icon="album"
                title="No albums match your filter"
                description="Try clearing your search or switching the collection scope."
                action={
                  (searchText || collectionScope !== 'all' || missingCoverOnly) && (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        setSearchText('');
                        setCollectionScope('all');
                      }}
                    >
                      Reset Filters
                    </Button>
                  )
                }
              />
            ) : libraryLayout === 'list' ? (
              <RowList data-testid="library-albums-list">
                {stackedAlbums.map((entry) => {
                  const alb = entry.primary;
                  const isStacked = entry.editions.length > 1;
                  const total = alb.expected_tracks ?? 0;
                  const missingCount = entry.primaryMissingCount;
                  const isLossy = entry.anyUpgradeable;
                  const isAlbumSelected = Boolean(selectedAlbumIds[alb.id]);
                  const toggleAlbumSelection = (shiftKey = false) => {
                    const orderedIds = stackedAlbums.map((e) => e.primary.id);
                    setSelectedAlbumIds((prev) => {
                      const next = { ...prev };
                      if (shiftKey && lastSelectedIdRef.current != null) {
                        const a = orderedIds.indexOf(lastSelectedIdRef.current);
                        const b = orderedIds.indexOf(alb.id);
                        if (a >= 0 && b >= 0) {
                          const [lo, hi] = a <= b ? [a, b] : [b, a];
                          for (let i = lo; i <= hi; i++) next[orderedIds[i]!] = true;
                          return next;
                        }
                      }
                      if (next[alb.id]) delete next[alb.id];
                      else next[alb.id] = true;
                      return next;
                    });
                    lastSelectedIdRef.current = alb.id;
                  };

                  const handleOpenEntry = (e?: React.MouseEvent) => {
                    const ctrlOrMeta = Boolean(e?.ctrlKey || e?.metaKey);
                    const shift = Boolean(e?.shiftKey);
                    if (ctrlOrMeta || (shift && (selectMode || lastSelectedIdRef.current != null))) {
                      e?.preventDefault();
                      if (!selectMode) setSelectMode(true);
                      toggleAlbumSelection(shift);
                      return;
                    }
                    if (selectMode) {
                      toggleAlbumSelection(shift);
                      return;
                    }
                    if (isStacked) {
                      setEditionPickerStack(entry);
                      return;
                    }
                    onOpenLocalAlbum(alb.id, {
                      title: alb.title,
                      artistName: alb.artist_name,
                      coverUrl:
                        mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`) ?? alb.cover_url,
                      year: alb.release_year ? String(alb.release_year) : null,
                      releaseType: alb.release_type,
                      trackCount: alb.expected_tracks ?? alb.effective_owned_tracks,
                    });
                  };

                  return (
                    <ListRow
                      key={entry.key}
                      density={libraryCompactList ? 'compact' : 'standard'}
                      selected={isAlbumSelected}
                      onClick={(e) => handleOpenEntry(e)}
                      onContextMenu={(e) =>
                        pdOpenCrateContextMenu(
                          e,
                          [
                            ...(isStacked
                              ? [
                                  {
                                    label: `Choose Edition (${entry.editions.length})`,
                                    icon: 'layers',
                                    onSelect: () => setEditionPickerStack(entry),
                                  },
                                ]
                              : []),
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
                                void pdCopyTextWithToast(
                                  `${alb.artist_name} - ${entry.displayTitle}`,
                                  'Copied album title',
                                ),
                            },
                            ...(alb.folder_path
                              ? [
                                  {
                                    label: 'Copy Folder Path',
                                    icon: 'content_copy',
                                    onSelect: () =>
                                      void pdCopyTextWithToast(
                                        alb.folder_path,
                                        'Copied folder path',
                                      ),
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
                                      void api
                                        .revealInExplorer({ album_id: alb.id })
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
                          ],
                          entry.displayTitle,
                        )
                      }
                      leading={
                        <div className="flex items-center gap-2.5">
                          {selectMode && (
                            <span onClick={(e) => e.stopPropagation()}>
                              <Checkbox
                                checked={isAlbumSelected}
                                aria-label={`Select ${entry.displayTitle}`}
                                onChange={() => toggleAlbumSelection(false)}
                              />
                            </span>
                          )}
                          <div className={`relative shrink-0 ${libraryCompactList ? 'h-7 w-7' : 'h-10 w-10'}`}>
                            {isStacked && !libraryCompactList && (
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
                            <div
                              style={{ borderRadius: 'var(--r-sm)' }}
                              className={`relative overflow-hidden bg-[var(--pd-surface-3)] ${
                                libraryCompactList ? 'h-7 w-7' : 'h-10 w-10'
                              }`}
                            >
                              <PdCoverImage
                                src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`)}
                                fallbackSrc={alb.cover_url}
                                alt={entry.displayTitle}
                                radius="sm"
                                className="h-full w-full object-cover"
                              />
                            </div>
                          </div>
                        </div>
                      }
                      title={
                        libraryCompactList ? (
                          <span className="flex min-w-0 items-baseline gap-2">
                            <span className="truncate">{entry.displayTitle}</span>
                            <span className="pd-caption truncate font-normal text-[var(--pd-ink-3)]">
                              {alb.artist_name}
                            </span>
                          </span>
                        ) : (
                          entry.displayTitle
                        )
                      }
                      subtitle={libraryCompactList ? undefined : alb.artist_name}
                      meta={
                        <>
                          {(isStacked ||
                            missingCount > 0 ||
                            isLossy ||
                            (studioTelemetry && alb.quality_summary)) && (
                            <div className="flex shrink-0 items-center justify-end gap-1.5">
                              {isStacked && (
                                <Badge tone="neutral" icon="layers">
                                  {entry.editions.length} editions
                                </Badge>
                              )}
                              {missingCount > 0 && (
                                <Badge tone="accent" icon="playlist_add">
                                  {missingCount} missing
                                </Badge>
                              )}
                              {isLossy && (
                                <Badge tone="warn" icon="upgrade">
                                  Upgrade
                                </Badge>
                              )}
                              {!missingCount && !isLossy && studioTelemetry && alb.quality_summary && (
                                <Badge
                                  tone={alb.hires_count > 0 ? 'hires' : 'ok'}
                                  icon="verified"
                                >
                                  {alb.quality_summary}
                                </Badge>
                              )}
                            </div>
                          )}
                          <span className="pd-caption pd-tabular hidden shrink-0 text-[var(--pd-ink-2)] sm:inline">
                            {alb.release_year ?? '-'}
                          </span>
                          <span className="pd-caption pd-tabular min-w-[76px] shrink-0 text-right text-[var(--pd-ink-3)]">
                            {alb.effective_owned_tracks}
                            {total > 0 && total !== alb.effective_owned_tracks ? `/${total}` : ''}{' '}
                            {alb.effective_owned_tracks === 1 && !total ? 'track' : 'tracks'}
                          </span>
                        </>
                      }
                      trailing={
                        <Icon
                          name="chevron_right"
                          size={20}
                          className="shrink-0 text-[var(--pd-ink-3)] transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-[var(--pd-ink-1)]"
                        />
                      }
                    />
                  );
                })}
              </RowList>
            ) : (
              <div className={`grid gap-4 ${gridClass}`}>
                {stackedAlbums.map((entry) => {
                  const alb = entry.primary;
                  const isStacked = entry.editions.length > 1;
                  const missingCount = entry.primaryMissingCount;
                  const isLossy = entry.anyUpgradeable;
                  const isAlbumSelected = Boolean(selectedAlbumIds[alb.id]);
                  const toggleGridAlbumSelection = (shiftKey = false) => {
                    const orderedIds = stackedAlbums.map((e) => e.primary.id);
                    setSelectedAlbumIds((prev) => {
                      const next = { ...prev };
                      if (shiftKey && lastSelectedIdRef.current != null) {
                        const a = orderedIds.indexOf(lastSelectedIdRef.current);
                        const b = orderedIds.indexOf(alb.id);
                        if (a >= 0 && b >= 0) {
                          const [lo, hi] = a <= b ? [a, b] : [b, a];
                          for (let i = lo; i <= hi; i++) next[orderedIds[i]!] = true;
                          return next;
                        }
                      }
                      if (next[alb.id]) delete next[alb.id];
                      else next[alb.id] = true;
                      return next;
                    });
                    lastSelectedIdRef.current = alb.id;
                  };

                  return (
                    <button
                      key={entry.key}
                      type="button"
                      {...getAlbumPrefetchHandlers({ localAlbumId: alb.id })}
                      onClick={(e) => {
                        const ctrlOrMeta = e.ctrlKey || e.metaKey;
                        if (ctrlOrMeta || (e.shiftKey && (selectMode || lastSelectedIdRef.current != null))) {
                          e.preventDefault();
                          if (!selectMode) setSelectMode(true);
                          toggleGridAlbumSelection(e.shiftKey);
                          return;
                        }
                        if (selectMode) {
                          toggleGridAlbumSelection(e.shiftKey);
                          return;
                        }
                        if (isStacked) {
                          setEditionPickerStack(entry);
                          return;
                        }
                        onOpenLocalAlbum(alb.id, {
                          title: alb.title,
                          artistName: alb.artist_name,
                          coverUrl:
                            mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`) ?? alb.cover_url,
                          year: alb.release_year ? String(alb.release_year) : null,
                          releaseType: alb.release_type,
                          trackCount: alb.expected_tracks ?? alb.effective_owned_tracks,
                        });
                      }}
                      onContextMenu={(e) =>
                        pdOpenCrateContextMenu(
                          e,
                          [
                            ...(isStacked
                              ? [
                                  {
                                    label: `Choose Edition (${entry.editions.length})`,
                                    icon: 'layers',
                                    onSelect: () => setEditionPickerStack(entry),
                                  },
                                ]
                              : []),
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
                                void pdCopyTextWithToast(
                                  `${alb.artist_name} - ${entry.displayTitle}`,
                                  'Copied album title',
                                ),
                            },
                            ...(alb.folder_path
                              ? [
                                  {
                                    label: 'Copy Folder Path',
                                    icon: 'content_copy',
                                    onSelect: () =>
                                      void pdCopyTextWithToast(
                                        alb.folder_path,
                                        'Copied folder path',
                                      ),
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
                                      void api
                                        .revealInExplorer({ album_id: alb.id })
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
                          ],
                          entry.displayTitle,
                        )
                      }
                      style={{
                        borderRadius: 'var(--r-lg)',
                        backgroundColor: isAlbumSelected ? 'var(--pd-accent-soft)' : undefined,
                        boxShadow: isAlbumSelected
                          ? 'inset 0 0 0 1.5px color-mix(in srgb, var(--pd-accent) 60%, transparent)'
                          : undefined,
                      }}
                      className="pd-press group flex flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)]"
                    >
                      <div className={`relative w-full ${isStacked ? 'pt-2' : ''}`}>
                        {selectMode && (
                          <span
                            aria-hidden="true"
                            style={{
                              borderRadius: 'var(--r-pill)',
                              backgroundColor: isAlbumSelected
                                ? 'var(--pd-accent)'
                                : 'rgba(12, 12, 15, 0.72)',
                              border: isAlbumSelected
                                ? '1px solid var(--pd-accent)'
                                : '1.5px solid rgba(255, 255, 255, 0.5)',
                              color: '#fff',
                            }}
                            className="pointer-events-none absolute left-2 top-2 z-10 inline-flex h-6 w-6 items-center justify-center backdrop-blur-sm"
                          >
                            {isAlbumSelected && <Icon name="check" size={16} />}
                          </span>
                        )}
                        {isStacked && (
                          <>
                            <div
                              aria-hidden="true"
                              style={{
                                borderRadius: 'var(--r-sm)',
                                backgroundColor: 'var(--pd-surface-3)',
                                border: '1px solid var(--pd-hairline)',
                              }}
                              className="pointer-events-none absolute inset-x-4 top-0 h-3 opacity-60 transition-transform duration-150 group-hover:-translate-y-0.5"
                            />
                            <div
                              aria-hidden="true"
                              style={{
                                borderRadius: 'var(--r-sm)',
                                backgroundColor: 'var(--pd-surface-3)',
                                border: '1px solid var(--pd-hairline-strong)',
                              }}
                              className="pointer-events-none absolute inset-x-2 top-1 h-3 opacity-90 transition-transform duration-150 group-hover:-translate-y-0.5"
                            />
                          </>
                        )}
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
                            alt={entry.displayTitle}
                            radius="sm"
                            className="pd-cover-zoom h-full w-full object-cover"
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
                          {missingCount > 0 && <MissingCoverBadge count={missingCount} />}
                          {/* 3-Layer Progressive Disclosure: Upgrade / Studio Telemetry */}
                          {(isLossy || (studioTelemetry && alb.quality_summary)) && (
                            <div className="absolute inset-x-2 bottom-2 flex flex-wrap items-center justify-end gap-1.5">
                              {isLossy && (
                                <Badge tone="warn" icon="upgrade">
                                  Upgrade
                                </Badge>
                              )}
                              {!isLossy && studioTelemetry && alb.quality_summary && (
                                <Badge
                                  tone={alb.hires_count > 0 ? 'hires' : 'ok'}
                                  icon="verified"
                                >
                                  {alb.quality_summary}
                                </Badge>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                      <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                        {entry.displayTitle}
                      </p>
                      <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                        {alb.artist_name}
                        {alb.release_year ? ` · ${alb.release_year}` : ''}
                      </p>
                    </button>
                  );
                })}
              </div>
            )
          ) : artistsLoading ? (
            <div className={`grid gap-4 ${gridClass}`}>
              {Array.from({ length: 12 }).map((_, i) => (
                <div key={i} className="space-y-2">
                  <Skeleton className="aspect-square w-full" radius="sm" />
                  <Skeleton className="h-3.5 w-3/4" radius="sm" />
                  <Skeleton className="h-3 w-1/2" radius="sm" />
                </div>
              ))}
            </div>
          ) : filteredArtists.length === 0 ? (
            <EmptyState
              icon="person"
              title="No artists match your filter"
              description="Try clearing your search or switching the collection scope."
              action={
                (searchText || collectionScope !== 'all') && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setSearchText('');
                      setCollectionScope('all');
                    }}
                  >
                    Reset Filters
                  </Button>
                )
              }
            />
          ) : libraryLayout === 'list' ? (
            <RowList data-testid="library-artists-list">
              {filteredArtists.map((artist) => {
                const artistHoverHandlers = getArtistHoverHandlers({
                  localArtistId: artist.id,
                  artistName: artist.display_name,
                  provider: artist.deezer_id ? 'deezer' : artist.itunes_id ? 'itunes' : null,
                  catalogId: artist.deezer_id ?? artist.itunes_id,
                });
                const portrait = resolveArtistPortrait({
                  localArtistId: artist.id,
                  bannerPath: artist.banner_path,
                  localImageUrl: artist.image_url,
                  size: 320,
                });
                return (
                  <ListRow
                    key={artist.id}
                    density="standard"
                    onMouseEnter={() => artistHoverHandlers.onMouseEnter?.()}
                    onMouseLeave={() => artistHoverHandlers.onMouseLeave?.()}
                    onClick={() =>
                      onOpenLocalArtist(artist.id, {
                        name: artist.display_name,
                        imageUrl: portrait.primary ?? portrait.fallback,
                      })
                    }
                    onContextMenu={(e) =>
                      pdOpenCrateContextMenu(
                        e,
                        [
                          {
                            label: 'Open Artist',
                            icon: 'person',
                            onSelect: () => onOpenLocalArtist(artist.id),
                          },
                          {
                            label: artist.track_discography
                              ? 'Unfollow Artist'
                              : 'Follow Artist',
                            icon: 'favorite',
                            onSelect: () =>
                              patchArtistMut.mutate({
                                id: artist.id,
                                name: artist.display_name,
                                track_discography: !artist.track_discography,
                              }),
                          },
                          { type: 'separator' },
                          {
                            label: 'Copy Artist Name',
                            icon: 'content_copy',
                            onSelect: () =>
                              void pdCopyTextWithToast(artist.display_name, 'Copied artist name'),
                          },
                        ],
                        artist.display_name,
                      )
                    }
                    leading={
                      <div className="h-10 w-10 shrink-0 overflow-hidden rounded-full bg-[var(--pd-surface-3)]">
                        <PdCoverImage
                          src={portrait.primary}
                          fallbackSrc={portrait.fallback}
                          alt={artist.display_name}
                          radius="pill"
                          fallbackIconName="person"
                          className="h-full w-full object-cover"
                        />
                      </div>
                    }
                    title={artist.display_name}
                    subtitle={
                      <span className="pd-tabular">
                        {artist.album_count} {artist.album_count === 1 ? 'album' : 'albums'}
                      </span>
                    }
                    meta={
                      <>
                        {artist.track_discography ? (
                          <Badge tone="accent" icon="favorite">
                            Following
                          </Badge>
                        ) : artist.is_local_only ? (
                          <Badge tone="neutral" icon="visibility_off">
                            Ignored
                          </Badge>
                        ) : null}
                        <span className="pd-caption pd-tabular min-w-[76px] shrink-0 text-right text-[var(--pd-ink-3)]">
                          {artist.track_count} {artist.track_count === 1 ? 'track' : 'tracks'}
                        </span>
                      </>
                    }
                    trailing={
                      <Icon
                        name="chevron_right"
                        size={20}
                        className="shrink-0 text-[var(--pd-ink-3)] transition-transform duration-150 group-hover/row:translate-x-0.5 group-hover/row:text-[var(--pd-ink-1)]"
                      />
                    }
                  />
                );
              })}
            </RowList>
          ) : (
            <div className={`grid gap-4 ${gridClass}`}>
              {filteredArtists.map((artist) => (
                <button
                  key={artist.id}
                  type="button"
                  {...getArtistHoverHandlers({
                    localArtistId: artist.id,
                    artistName: artist.display_name,
                    provider: artist.deezer_id ? 'deezer' : artist.itunes_id ? 'itunes' : null,
                    catalogId: artist.deezer_id ?? artist.itunes_id,
                  })}
                  onClick={() => {
                    const portrait = resolveArtistPortrait({
                      localArtistId: artist.id,
                      bannerPath: artist.banner_path,
                      localImageUrl: artist.image_url,
                      size: 320,
                    });
                    onOpenLocalArtist(artist.id, {
                      name: artist.display_name,
                      imageUrl: portrait.primary ?? portrait.fallback,
                    });
                  }}
                  onContextMenu={(e) =>
                    pdOpenCrateContextMenu(
                      e,
                      [
                        {
                          label: 'Open Artist',
                          icon: 'person',
                          onSelect: () => onOpenLocalArtist(artist.id),
                        },
                        {
                          label: artist.track_discography
                            ? 'Unfollow Artist'
                            : 'Follow Artist',
                          icon: 'favorite',
                          onSelect: () =>
                            patchArtistMut.mutate({
                              id: artist.id,
                              name: artist.display_name,
                              track_discography: !artist.track_discography,
                            }),
                        },
                        { type: 'separator' },
                        {
                          label: 'Copy Artist Name',
                          icon: 'content_copy',
                          onSelect: () =>
                            void pdCopyTextWithToast(artist.display_name, 'Copied artist name'),
                        },
                      ],
                      artist.display_name,
                    )
                  }
                  style={{ borderRadius: 'var(--r-lg)' }}
                  className="pd-press group flex flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)]"
                >
                  <div className="relative aspect-square w-full overflow-hidden rounded-full bg-[var(--pd-surface-2)]">
                    {(() => {
                      const portrait = resolveArtistPortrait({
                        localArtistId: artist.id,
                        bannerPath: artist.banner_path,
                        localImageUrl: artist.image_url,
                        size: 320,
                      });
                      return (
                        <PdCoverImage
                          src={portrait.primary}
                          fallbackSrc={portrait.fallback}
                          alt={artist.display_name}
                          radius="pill"
                          fallbackIconName="person"
                          className="pd-cover-zoom h-full w-full object-cover"
                        />
                      );
                    })()}
                  </div>
                  <div className="mt-2.5 flex min-w-0 items-center gap-1.5">
                    <p className="pd-body-md min-w-0 truncate font-medium leading-[1.25] text-[var(--pd-ink-1)]">
                      {artist.display_name}
                    </p>
                    {artist.track_discography && (
                      <span
                        data-pd-tooltip="Following"
                        aria-label="Following"
                        className="inline-flex h-[14px] w-[14px] shrink-0 translate-y-[0.5px] items-center justify-center leading-none"
                      >
                        <Icon
                          name="favorite"
                          size={14}
                          filled
                          className="leading-none text-[var(--pd-accent)]"
                        />
                      </span>
                    )}
                    {artist.is_local_only && (
                      <span
                        data-pd-tooltip="Hidden from Wanted"
                        aria-label="Hidden from Wanted"
                        className="inline-flex h-[14px] w-[14px] shrink-0 translate-y-[0.5px] items-center justify-center leading-none"
                      >
                        <Icon
                          name="visibility_off"
                          size={14}
                          className="leading-none text-[var(--pd-ink-3)]"
                        />
                      </span>
                    )}
                  </div>
                  <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                    {artist.album_count} {artist.album_count === 1 ? 'album' : 'albums'} ·{' '}
                    {artist.track_count} tracks
                  </p>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <EditionPickerOverlay
        stack={editionPickerStack}
        onClose={() => setEditionPickerStack(null)}
        onSelectEdition={(alb, seed) => onOpenLocalAlbum(alb.id, seed)}
      />

      <BatchLibraryBar
        selectedCount={selectedCount}
        itemLabel={itemLabel}
        busy={batchTrashMut.isPending}
        onEditTags={() => setBatchTagModalOpen(true)}
        onMoveToTrash={() =>
          batchTrashMut.mutate(
            isSongs ? { track_ids: selTrackIds } : { album_ids: selAlbumIds },
          )
        }
        onClear={clearSelection}
      />

      {batchTagModalOpen && (
        <Suspense fallback={null}>
          <BatchTagEditModal
            open={batchTagModalOpen}
            onClose={() => setBatchTagModalOpen(false)}
            trackIds={isSongs ? selTrackIds : []}
            albumIds={isSongs ? [] : selAlbumIds}
            selectionSummary={`${selectedCount} ${selectedCount === 1 ? itemLabel : `${itemLabel}s`} selected`}
            onApplied={() => {
              clearSelection();
              setSelectMode(false);
            }}
          />
        </Suspense>
      )}

      {duplicatesModalOpen && (
        <Suspense fallback={null}>
          <DuplicatesModal
            open={duplicatesModalOpen}
            onClose={() => setDuplicatesModalOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
