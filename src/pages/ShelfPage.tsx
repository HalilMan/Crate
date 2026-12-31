import { Suspense, lazy, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import { api } from '../api/client';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import { buildStackedAlbums, type StackedAlbumEntry } from '../lib/editionStacking';
import { resolveArtistPortrait } from '../lib/releaseNormalize';
import { useArtistPrefetch } from '../lib/useArtistPrefetch';
import { isNativeMobile, mediaUrl } from '../state/connection';
import type { LibraryTrackSort, LocalTrack, MissingTrackItem, SortDirection } from '../api/types';
import { BatchLibraryBar } from '../components/BatchLibraryBar';
const BatchTagEditModal = lazy(() =>
  import('../components/BatchTagEditModal').then((m) => ({ default: m.BatchTagEditModal })),
);
const DuplicatesModal = lazy(() =>
  import('../components/DuplicatesModal').then((m) => ({ default: m.DuplicatesModal })),
);
import { EditionPickerOverlay } from '../components/EditionPickerOverlay';
import { LiveCardCover } from '../components/LiveCardCover';
import { VirtualizedLibrarySongs } from '../components/VirtualizedLibrarySongs';
import { InlineAlbumAction, InlineTrackAction } from '../components/InlineDownloadControl';
import { useCertificateModalStore } from '../components/MasteringCertificateModal';
import { MasteringHealthStrip } from '../components/MasteringHealthStrip';
import { IntegritySweepProgressBar, useIntegritySweep } from '../components/IntegritySweepBar';
import {
  UnifiedAlbumGroup,
  type UnifiedAlbumGroupRowItem,
} from '../components/UnifiedAlbumGroup';
import { MasteringRowAction } from '../components/MasteringRowAction';
import { useRealtimeStore } from '../api/ws';
import {
  buildMasteringIssues,
  formatCorruptedLabel,
  useMasteringUiStore,
  type MasteringFilter,
  type MasteringIssueItem,
} from '../state/masteringUi';
import {
  albumOptimisticKey,
  findJobForTrack,
  findJobsForAlbum,
  trackOptimisticKey,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import {
  gridColsForCardSize,
  useUiPrefsStore,
  type CollectionLayout,
  type ShelfViewMode,
} from '../state/uiPrefs';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  ConfirmModal,
  CoverImage as PdCoverImage,
  EmptyState,
  Icon,
  IconButton,
  MissingCoverBadge,
  Modal,
  SearchInput,
  Segmented,
  Select,
  Skeleton,
  copyTextWithToast as pdCopyTextWithToast,
  openCrateContextMenu as pdOpenCrateContextMenu,
} from '../ui';

function toMissingInput(t: MissingTrackItem, requireSelection = false) {
  return {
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
    require_selection: requireSelection,
  };
}

function toUpgradeInput(t: LocalTrack, requireSelection = false) {
  return {
    target_artist: t.artist_name,
    target_album: t.album_title,
    target_track: t.title,
    target_track_number: t.track_number,
    target_disc_number: t.disc_number,
    target_duration_ms: t.duration_ms,
    target_isrc: t.isrc,
    replace_local_track_id: t.id,
    require_selection: requireSelection,
  };
}

type AlbumSortMode = 'recent' | 'alpha' | 'year' | 'incomplete';
type CollectionFilter =
  | 'all'
  | 'incomplete'
  | 'following'
  | 'upgradeable'
  | 'ignored'
  | 'missing_covers';

function formatReleaseType(raw?: string | null): string {
  const clean = (raw ?? '').trim().toLowerCase();
  if (!clean || clean === 'unknown' || clean === 'release') return '';
  if (clean === 'ep') return 'EP';
  if (clean === 'album') return 'Album';
  if (clean === 'single') return 'Single';
  if (clean === 'compilation') return 'Compilation';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

export function ShelfPage({
  scrollRef,
  subTab,
  collectionView: controlledCollectionView,
  albumSort: controlledAlbumSort,
  collectionScope: controlledCollectionScope,
  searchText: controlledSearchText,
  decadeFilter = null,
  onClearDecadeFilter,
  onChangeCollectionView,
  onPatchCollectionState,
  onOpenLocalAlbum,
  onOpenCatalogAlbum,
  onOpenLocalArtist,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  subTab: 'collection' | 'wanted' | 'lab';
  collectionView?: ShelfViewMode;
  albumSort?: AlbumSortMode;
  collectionScope?: CollectionFilter;
  searchText?: string;
  decadeFilter?: number | null;
  onClearDecadeFilter?: () => void;
  onChangeSubTab?: (t: 'collection' | 'wanted' | 'lab') => void;
  onChangeCollectionView?: (v: ShelfViewMode) => void;
  onPatchCollectionState?: (patch: {
    albumSort?: AlbumSortMode;
    collectionScope?: CollectionFilter;
    searchText?: string;
  }) => void;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenCatalogAlbum?: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenLocalArtist: (id: number, seed?: ArtistDetailSeed) => void;
}) {
  const qc = useQueryClient();
  const {
    getHoverHandlers: getArtistHoverHandlers,
    getAlbumPrefetchHandlers,
  } = useArtistPrefetch();
  const scanning = useRealtimeStore((s) => s.scanning);
  const scanProgress = useRealtimeStore((s) => s.scanProgress);
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const openForLocalTrack = useCertificateModalStore((s) => s.openForLocalTrack);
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
    masteringCompactGrouped: labCompactGrouped,
    setMasteringCompactGrouped: setLabCompactGrouped,
    masteringFilter: labFilter,
    setMasteringFilter: setLabFilter,
    masteringExpandedGroups,
    toggleMasteringGroupExpanded,
    setMasteringExpandedGroups,
    wantedCompactGrouped,
    setWantedCompactGrouped,
    wantedCollapsedGroups,
    toggleWantedGroupCollapsed,
    setWantedCollapsedGroups,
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
      masteringCompactGrouped: s.masteringCompactGrouped,
      setMasteringCompactGrouped: s.setMasteringCompactGrouped,
      masteringFilter: s.masteringFilter,
      setMasteringFilter: s.setMasteringFilter,
      masteringExpandedGroups: s.masteringExpandedGroups,
      toggleMasteringGroupExpanded: s.toggleMasteringGroupExpanded,
      setMasteringExpandedGroups: s.setMasteringExpandedGroups,
      wantedCompactGrouped: s.wantedCompactGrouped,
      setWantedCompactGrouped: s.setWantedCompactGrouped,
      wantedCollapsedGroups: s.wantedCollapsedGroups,
      toggleWantedGroupCollapsed: s.toggleWantedGroupCollapsed,
      setWantedCollapsedGroups: s.setWantedCollapsedGroups,
    })),
  );
  const { data: jobs = [] } = useLiveDownloadJobs();
  const enqueueMut = useEnqueueDownloads();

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
  const [hoveredAlbumIdx, setHoveredAlbumIdx] = useState<number | null>(null);
  const [hoveredArtistIdx, setHoveredArtistIdx] = useState<number | null>(null);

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

  const [selectedMissing, setSelectedMissing] = useState<Record<string, boolean>>({});
  const collapsedWantedSet = useMemo(
    () => new Set(wantedCollapsedGroups),
    [wantedCollapsedGroups],
  );
  const [labSearch, setLabSearch] = useState('');
  const expandedLabSet = useMemo(() => new Set(masteringExpandedGroups), [masteringExpandedGroups]);
  const [diagCopied, setDiagCopied] = useState(false);
  const [confirmApproveSuspectOpen, setConfirmApproveSuspectOpen] = useState(false);
  const [bestAvailableModalOpen, setBestAvailableModalOpen] = useState(false);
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
  const integritySweep = useIntegritySweep(subTab === 'lab');

  const clearSelection = () => {
    setSelectedAlbumIds({});
    setSelectedTrackIds({});
    lastSelectedIdRef.current = null;
  };

  useEffect(() => {
    clearSelection();
    setSelectMode(false);
  }, [subTab, collectionView]);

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
  const dismissedMasteringIds = useMasteringUiStore((s) => s.dismissedIds);
  const dismissMasteringTrack = useMasteringUiStore((s) => s.dismissTrack);
  const restoreAllMastering = useMasteringUiStore((s) => s.restoreAll);

  useEffect(() => {
    if (!controlledCollectionView) {
      setLocalCollectionView(defaultShelfView);
    }
  }, [defaultShelfView, controlledCollectionView]);

  const { data: albums = [], isLoading: albumsLoading } = useQuery({
    queryKey: ['library', 'albums', albumSort],
    queryFn: () => api.getAlbums({ sort: albumSort }),
    enabled: subTab === 'collection',
  });
  const { data: artists = [], isLoading: artistsLoading } = useQuery({
    queryKey: ['library', 'artists', ''],
    queryFn: () => api.getArtists(),
    enabled: subTab === 'collection',
  });
  const { data: libraryStats } = useQuery({
    queryKey: ['library', 'stats'],
    queryFn: api.getLibraryStats,
    enabled: subTab === 'collection',
  });
  const { data: shelvesData } = useQuery({
    queryKey: ['library', 'shelves'],
    queryFn: api.getLibraryShelves,
    enabled: subTab === 'collection',
  });
  const { data: duplicatesPreview } = useQuery({
    queryKey: ['library', 'duplicates'],
    queryFn: api.getDuplicates,
    enabled: subTab === 'collection',
  });
  const { data: missingData, isLoading: missingLoading } = useQuery({
    queryKey: ['missing', 'summary'],
    queryFn: api.getMissingSummary,
    enabled: subTab === 'wanted' || subTab === 'collection',
  });
  const { data: auditData, isLoading: auditLoading } = useQuery({
    queryKey: ['audit', 'summary'],
    queryFn: api.getAuditSummary,
    enabled: subTab === 'lab',
  });
  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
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

  const scanMissingMut = useMutation({
    mutationFn: () => api.scanMissing(true),
    onSuccess: (res) => {
      qc.setQueryData(['missing', 'summary'], res);
      const next: Record<string, boolean> = {};
      for (const g of res.groups) {
        for (const t of g.tracks) next[t.catalog_track_id] = true;
      }
      setSelectedMissing(next);
    },
  });

  const diagMut = useMutation({
    mutationFn: () => api.getMissingDiagnostics(false),
    onSuccess: async (res) => {
      try {
        await navigator.clipboard.writeText(res.markdown);
        setDiagCopied(true);
        window.setTimeout(() => setDiagCopied(false), 2200);
        pushToast({
          title: `Copied diagnostics (${res.total_missing_tracks} tracks)`,
          subtitle: 'Markdown report copied to clipboard',
        });
      } catch (err) {
        pushToast({
          title: 'Clipboard copy failed',
          subtitle: (err as Error).message,
          tone: 'error',
        });
      }
    },
  });

  const batchAuditMut = useMutation({
    mutationFn: () => api.auditBatchFlacs(30),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['library'] });
    },
  });

  const approveAllSuspectMut = useMutation({
    mutationFn: api.approveAllSuspectJobs,
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['downloads'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
      pushToast({
        title: `Approved ${res.approved} suspect file${res.approved === 1 ? '' : 's'}`,
        subtitle: res.failed.length > 0 ? `${res.failed.length} failed to import` : 'Imported into your library',
      });
    },
  });

  const suspectJobCount = useMemo(
    () => jobs.filter((j) => j.status === 'needs_review').length,
    [jobs],
  );
  const lossyTracks = auditData?.lossy_tracks ?? auditData?.mp3_tracks ?? [];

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

  const missingGroups = missingData?.groups ?? [];
  const allMissingTracks = useMemo(() => missingGroups.flatMap((g) => g.tracks), [missingGroups]);
  const checkedMissingTracks = useMemo(
    () => allMissingTracks.filter((t) => selectedMissing[t.catalog_track_id] ?? true),
    [allMissingTracks, selectedMissing],
  );
  const allWantedCollapsed =
    missingGroups.length > 0 &&
    missingGroups.every((g) => collapsedWantedSet.has(g.catalog_album_id));

  const toggleAllWantedCollapsed = () => {
    if (allWantedCollapsed) {
      setWantedCollapsedGroups([]);
    } else {
      setWantedCollapsedGroups(missingGroups.map((g) => g.catalog_album_id));
    }
  };

  const rawCorruptedTracks = auditData?.corrupted_tracks ?? [];
  const rawSuspectTracks = auditData?.suspect_tracks ?? [];
  const activeCorruptedPreCount = useMemo(
    () => rawCorruptedTracks.filter((t) => !dismissedMasteringIds[t.id]).length,
    [rawCorruptedTracks, dismissedMasteringIds],
  );
  const activeSuspectPreCount = useMemo(
    () => rawSuspectTracks.filter((t) => !dismissedMasteringIds[t.id]).length,
    [rawSuspectTracks, dismissedMasteringIds],
  );
  const effectiveLabFilter: MasteringFilter =
    labFilter ??
    (activeCorruptedPreCount > 0
      ? 'corrupted'
      : activeSuspectPreCount > 0
        ? 'suspect'
        : 'lossy');

  const masteringData = useMemo(
    () =>
      buildMasteringIssues({
        corruptedTracks: rawCorruptedTracks,
        suspectTracks: rawSuspectTracks,
        lossyTracks,
        dismissedIds: dismissedMasteringIds,
        filter: effectiveLabFilter,
        query: labSearch,
      }),
    [
      rawCorruptedTracks,
      rawSuspectTracks,
      lossyTracks,
      dismissedMasteringIds,
      effectiveLabFilter,
      labSearch,
    ],
  );

  const anyMasteringExpanded = masteringData.albumGroups.some((g) => expandedLabSet.has(g.key));
  const toggleAllMasteringExpanded = () => {
    if (anyMasteringExpanded) {
      setMasteringExpandedGroups([]);
    } else {
      setMasteringExpandedGroups(masteringData.albumGroups.map((g) => g.key));
    }
  };

  const openMasteringCertForItem = (item: MasteringIssueItem) => {
    const tr = item.track;
    void openForLocalTrack({
      localTrackId: tr.id,
      title: tr.title,
      artist: tr.artist_name,
      album: tr.album_title,
      existingAuditJson: tr.audit_json,
      masterCeiling: tr.master_ceiling,
      masterCeilingSource: tr.master_ceiling_source,
      onPickSource: () =>
        enqueueMut.mutate({
          items: [toUpgradeInput(tr, true)],
          openPickerIfManual: true,
        }),
      onDismiss: () => {
        dismissMasteringTrack(tr.id);
        pushToast({
          title: 'Marked as verified',
          subtitle: `${tr.artist_name} — ${tr.title}`,
        });
      },
    });
  };

  const toggleGroup = (tracks: MissingTrackItem[], on: boolean) => {
    setSelectedMissing((prev) => {
      const next = { ...prev };
      for (const t of tracks) next[t.catalog_track_id] = on;
      return next;
    });
  };

  const gridClass = gridColsForCardSize(cardSize);
  const unverifiedFlacCount = auditData?.unverified_flac_count ?? 0;

  const pageHeading =
    subTab === 'wanted'
      ? {
          title: 'Wanted',
          subtitle: 'Missing tracks from albums you own and artists you follow.',
        }
      : subTab === 'lab'
        ? {
            title: 'Mastering',
            subtitle:
              'Spectral and bit-depth checks for your files. Replaced files go to your Trash folder.',
          }
        : {
            title: 'Library',
            subtitle: 'Your local albums, artists, and songs.',
          };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="pd-display-md text-[var(--pd-ink-1)]">{pageHeading.title}</h1>
          <p className="pd-body-sm mt-0.5 text-[var(--pd-ink-2)]">{pageHeading.subtitle}</p>
        </div>

        {subTab === 'collection' && (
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
        )}

        {subTab === 'wanted' && (
          <div className="flex shrink-0 items-center gap-2">
            {missingGroups.length > 0 && (
              <IconButton
                size="md"
                variant={wantedCompactGrouped ? 'secondary' : 'ghost'}
                icon={wantedCompactGrouped ? 'view_headline' : 'view_agenda'}
                active={wantedCompactGrouped}
                filled={wantedCompactGrouped}
                aria-pressed={wantedCompactGrouped}
                label={
                  wantedCompactGrouped
                    ? 'Switch to Standard Grouped'
                    : 'Switch to Compact Grouped'
                }
                onClick={() => setWantedCompactGrouped(!wantedCompactGrouped)}
              />
            )}
            {missingGroups.length > 0 && (
              <IconButton
                size="md"
                variant="secondary"
                icon={allWantedCollapsed ? 'unfold_more' : 'unfold_less'}
                label={allWantedCollapsed ? 'Expand all' : 'Collapse all'}
                onClick={toggleAllWantedCollapsed}
              />
            )}
            <Button
              size="md"
              variant="secondary"
              icon="sensors"
              loading={scanMissingMut.isPending}
              onClick={() => scanMissingMut.mutate()}
            >
              Scan
            </Button>
            <Button
              size="md"
              variant="primary"
              icon="download"
              disabled={checkedMissingTracks.length === 0}
              loading={enqueueMut.isPending}
              onClick={() =>
                enqueueMut.mutate({
                  items: checkedMissingTracks.map((t) => toMissingInput(t)),
                  toastTitle: `Queued ${checkedMissingTracks.length} tracks`,
                  toastSubtitle: 'Hunting via Soulseek Complete Pack + failover',
                })
              }
            >
              Grab Selected ({checkedMissingTracks.length})
            </Button>
            <IconButton
              size="md"
              variant="secondary"
              icon="more_horiz"
              label="Wanted actions"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                pdOpenCrateContextMenu(
                  {
                    preventDefault: () => {},
                    stopPropagation: () => {},
                    clientX: rect.left,
                    clientY: rect.bottom + 6,
                  } as unknown as MouseEvent,
                  [
                    ...(suspectJobCount > 0
                      ? [
                          {
                            label: `Approve Suspect (${suspectJobCount})`,
                            icon: 'check_circle',
                            disabled: approveAllSuspectMut.isPending,
                            onSelect: () => setConfirmApproveSuspectOpen(true),
                          },
                          { type: 'separator' as const },
                        ]
                      : []),
                    {
                      label: diagCopied ? 'Copied Diagnostics' : 'Copy Diagnostics',
                      icon: diagCopied ? 'check' : 'content_paste',
                      disabled: diagMut.isPending,
                      onSelect: () => diagMut.mutate(),
                    },
                  ],
                  'Wanted',
                );
              }}
            />
          </div>
        )}

        {subTab === 'lab' && (
          <div className="flex shrink-0 items-center gap-2">
            {masteringData.dismissedCount > 0 && (
              <Button
                size="md"
                variant="ghost"
                icon="undo"
                onClick={() => {
                  restoreAllMastering();
                  pushToast({
                    title: 'Restored dismissed tracks',
                    subtitle: `${masteringData.dismissedCount} track${masteringData.dismissedCount === 1 ? '' : 's'} returned to Mastering`,
                  });
                }}
              >
                Restore ({masteringData.dismissedCount})
              </Button>
            )}
            <Button
              size="md"
              variant="secondary"
              icon="verified_user"
              disabled={integritySweep.isRunning}
              loading={integritySweep.isStarting}
              onClick={() => integritySweep.start()}
            >
              Verify Integrity
            </Button>
            {masteringData.activeCorruptedCount > 0 && (
              <Button
                size="md"
                variant="danger"
                icon="swap_horiz"
                loading={enqueueMut.isPending}
                onClick={() => {
                  const targets = rawCorruptedTracks.filter((tr) => !dismissedMasteringIds[tr.id]);
                  if (targets.length === 0) return;
                  enqueueMut.mutate({
                    items: targets.map((tr) => toUpgradeInput(tr)),
                    toastTitle: `Queued ${targets.length} corrupted replacements`,
                    toastSubtitle: 'Hunting verified bit-exact FLAC replacements via Soulseek',
                  });
                }}
              >
                Fix All Corrupted ({masteringData.activeCorruptedCount})
              </Button>
            )}
            {masteringData.activeLossyCount > 0 && (
              <Button
                size="md"
                variant={
                  unverifiedFlacCount > 0 || masteringData.activeCorruptedCount > 0
                    ? 'secondary'
                    : 'primary'
                }
                icon="upgrade"
                loading={enqueueMut.isPending}
                onClick={() => {
                  const targets = lossyTracks.filter((tr) => !dismissedMasteringIds[tr.id]);
                  if (targets.length === 0) return;
                  enqueueMut.mutate({
                    items: targets.map((tr) => toUpgradeInput(tr)),
                    toastTitle: `Queued ${targets.length} lossless upgrades`,
                    toastSubtitle: 'Hunting verified lossless replacements via Soulseek',
                  });
                }}
              >
                Upgrade Lossy ({masteringData.activeLossyCount})
              </Button>
            )}
            {unverifiedFlacCount > 0 && (
              <Button
                size="md"
                variant="primary"
                icon="graphic_eq"
                loading={batchAuditMut.isPending}
                onClick={() => batchAuditMut.mutate()}
              >
                Audit unverified ({unverifiedFlacCount})
              </Button>
            )}
          </div>
        )}
      </div>

      {/* TAB 1: COLLECTION */}
      {subTab === 'collection' && (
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
                  label={songDir === 'asc' ? 'Ascending order — click to reverse' : 'Descending order — click to reverse'}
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
              <Card padding="none" className="overflow-hidden p-2" data-testid="library-albums-list">
                <div className="flex flex-col">
                  {stackedAlbums.map((entry, idx) => {
                    const alb = entry.primary;
                    const isStacked = entry.editions.length > 1;
                    const total = alb.expected_tracks ?? 0;
                    const missingCount = entry.primaryMissingCount;
                    const isLossy = entry.anyUpgradeable;

                    const isAlbumSelected = Boolean(selectedAlbumIds[alb.id]);
                    const prevEntry = idx > 0 ? stackedAlbums[idx - 1] : null;
                    const prevAlbumSelected =
                      prevEntry != null && Boolean(selectedAlbumIds[prevEntry.primary.id]);
                    const hideTopSep =
                      isAlbumSelected ||
                      prevAlbumSelected ||
                      hoveredAlbumIdx === idx ||
                      hoveredAlbumIdx === idx - 1;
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
                      <div key={entry.key}>
                        {idx > 0 && (
                          <div
                            aria-hidden="true"
                            className={`mx-3 h-px shrink-0 bg-[var(--pd-hairline)] transition-opacity duration-100 ${
                              hideTopSep ? 'opacity-0' : 'opacity-100'
                            }`}
                          />
                        )}
                        <div
                          onMouseEnter={() => setHoveredAlbumIdx(idx)}
                          onMouseLeave={() =>
                            setHoveredAlbumIdx((cur) => (cur === idx ? null : cur))
                          }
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
                          className={`group flex cursor-pointer items-center rounded-[8px] transition-colors ${
                            libraryCompactList
                              ? 'min-h-[40px] gap-3 px-3 py-1'
                              : 'min-h-[58px] gap-3.5 px-3 py-2'
                          } ${
                            isAlbumSelected
                              ? 'bg-[var(--pd-accent-soft)]'
                              : 'hover:bg-[var(--pd-surface-3)]/50'
                          }`}
                        >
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

                        {libraryCompactList ? (
                          <div className="flex min-w-0 flex-1 items-baseline gap-2">
                            <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                              {entry.displayTitle}
                            </p>
                            <span className="pd-caption truncate text-[var(--pd-ink-3)]">
                              {alb.artist_name}
                            </span>
                          </div>
                        ) : (
                          <div className="min-w-0 flex-1">
                            <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                              {entry.displayTitle}
                            </p>
                            <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                              {alb.artist_name}
                            </p>
                          </div>
                        )}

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
                          {alb.release_year ?? '—'}
                        </span>

                        <span className="pd-caption pd-tabular min-w-[76px] shrink-0 text-right text-[var(--pd-ink-3)]">
                          {alb.effective_owned_tracks}
                          {total > 0 && total !== alb.effective_owned_tracks ? `/${total}` : ''}{' '}
                          {alb.effective_owned_tracks === 1 && !total ? 'track' : 'tracks'}
                        </span>

                        <Icon
                          name="chevron_right"
                          size={20}
                          className="shrink-0 text-[var(--pd-ink-3)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--pd-ink-1)]"
                        />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </Card>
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
                                  `${alb.artist_name} — ${entry.displayTitle}`,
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
            <Card padding="none" className="overflow-hidden p-2">
              <div className="flex flex-col">
                {filteredArtists.map((artist, idx) => {
                  const hideArtistSep =
                    hoveredArtistIdx === idx || hoveredArtistIdx === idx - 1;
                  const artistHoverHandlers = getArtistHoverHandlers({
                    localArtistId: artist.id,
                    artistName: artist.display_name,
                    provider: artist.deezer_id ? 'deezer' : artist.itunes_id ? 'itunes' : null,
                    catalogId: artist.deezer_id ?? artist.itunes_id,
                  });
                  return (
                    <div key={artist.id}>
                      {idx > 0 && (
                        <div
                          aria-hidden="true"
                          className={`mx-3 h-px shrink-0 bg-[var(--pd-hairline)] transition-opacity duration-100 ${
                            hideArtistSep ? 'opacity-0' : 'opacity-100'
                          }`}
                        />
                      )}
                      <div
                        {...artistHoverHandlers}
                        onMouseEnter={() => {
                          setHoveredArtistIdx(idx);
                          artistHoverHandlers.onMouseEnter?.();
                        }}
                        onMouseLeave={() => {
                          setHoveredArtistIdx((cur) => (cur === idx ? null : cur));
                          artistHoverHandlers.onMouseLeave?.();
                        }}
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
                        className="group flex min-h-[58px] cursor-pointer items-center gap-3.5 rounded-[8px] px-3 py-2 transition-colors hover:bg-[var(--pd-surface-3)]/50"
                      >
                    <div className="h-10 w-10 shrink-0 overflow-hidden rounded-full bg-[var(--pd-surface-3)]">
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
                            className="h-full w-full object-cover"
                          />
                        );
                      })()}
                    </div>

                    <div className="min-w-0 flex-1">
                      <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                        {artist.display_name}
                      </p>
                      <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                        {artist.album_count} {artist.album_count === 1 ? 'album' : 'albums'}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-3">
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

                      <Icon
                        name="chevron_right"
                        size={20}
                        className="shrink-0 text-[var(--pd-ink-3)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--pd-ink-1)]"
                      />
                    </div>
                  </div>
                </div>
                  );
                })}
              </div>
            </Card>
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
      )}

      {/* TAB 2: WANTED QUEUE */}
      {subTab === 'wanted' && (
        <div className="space-y-5">
          {missingLoading ? (
            <div className="space-y-3">
              <Skeleton className="h-24 w-full" radius="lg" />
              <Skeleton className="h-24 w-full" radius="lg" />
            </div>
          ) : missingGroups.length === 0 ? (
            <Card padding="lg">
              <EmptyState
                icon="auto_awesome"
                title="Zero missing tracks detected"
                description="Your followed artists and paired albums are complete. Run a fresh scan anytime to check for new drops."
                action={
                  <Button
                    size="md"
                    variant="secondary"
                    icon="sensors"
                    loading={scanMissingMut.isPending}
                    onClick={() => scanMissingMut.mutate()}
                  >
                    Scan Missing Now
                  </Button>
                }
              />
            </Card>
          ) : (
            <div className="space-y-3">
              {missingGroups.map((group) => {
                const allChecked = group.tracks.every(
                  (t) => selectedMissing[t.catalog_track_id] ?? true,
                );
                const checkedGroup = group.tracks.filter(
                  (t) => selectedMissing[t.catalog_track_id] ?? true,
                );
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

                const isCollapsed = collapsedWantedSet.has(group.catalog_album_id);
                const toggleCollapse = () => toggleWantedGroupCollapsed(group.catalog_album_id);
                const openWantedAlbum = () => {
                  if (group.catalog_album_id && onOpenCatalogAlbum) {
                    onOpenCatalogAlbum('deezer', group.catalog_album_id, group.local_album_id);
                  } else if (group.local_album_id) {
                    onOpenLocalAlbum(group.local_album_id);
                  }
                };
                const matchedLocalArtist = artists.find(
                  (ar) =>
                    ar.display_name.trim().toLowerCase() ===
                    group.artist_name.trim().toLowerCase(),
                );
                const grabGroupMissing = () => {
                  const targets = checkedGroup.length ? checkedGroup : group.tracks;
                  enqueueMut.mutate({
                    items: targets.map((t) => toMissingInput(t)),
                    albumKey: albKey,
                    toastTitle: `Hunting ${targets.length}-track pack`,
                    toastSubtitle: `${group.artist_name} · ${group.album_title}`,
                  });
                };

                const albumCoverUrl = group.local_album_id
                  ? mediaUrl(`/api/v1/artwork/album/${group.local_album_id}?size=160`)
                  : mediaUrl(group.cover_url);

                const groupRows: UnifiedAlbumGroupRowItem[] = group.tracks.map((tr) => {
                  const checked = selectedMissing[tr.catalog_track_id] ?? true;
                  const job = findJobForTrack(jobs, {
                    catalogTrackId: tr.catalog_track_id,
                    artist: tr.artist_name,
                    track: tr.title,
                  });
                  const tKey = trackOptimisticKey({
                    catalogTrackId: tr.catalog_track_id,
                    artist: tr.artist_name,
                    track: tr.title,
                  });
                  const durationStr = `${Math.floor(tr.duration_ms / 60000)}:${Math.floor(
                    (tr.duration_ms % 60000) / 1000,
                  )
                    .toString()
                    .padStart(2, '0')}`;

                  return {
                    id: tr.catalog_track_id,
                    leadingSlot: (
                      <Checkbox
                        checked={checked}
                        aria-label={`Select ${tr.title}`}
                        onChange={(next) =>
                          setSelectedMissing((p) => ({
                            ...p,
                            [tr.catalog_track_id]: next,
                          }))
                        }
                      />
                    ),
                    trackNumber: tr.track_number,
                    coverUrl: albumCoverUrl,
                    onCoverClick: openWantedAlbum,
                    coverTooltip: `Open ${group.album_title}`,
                    title: tr.title,
                    subtitle: tr.artist_name,
                    duration: durationStr,
                    actionSlot: (
                      <InlineTrackAction
                        compact={wantedCompactGrouped}
                        job={job}
                        optimisticQueued={!!optimisticKeys[tKey]}
                        idleLabel="Grab"
                        onDownload={() =>
                          enqueueMut.mutate({
                            items: [toMissingInput(tr, false)],
                            openPickerIfManual: false,
                          })
                        }
                        onChooseSource={() =>
                          enqueueMut.mutate({
                            items: [toMissingInput(tr, true)],
                            openPickerIfManual: true,
                          })
                        }
                      />
                    ),
                  };
                });

                return (
                  <UnifiedAlbumGroup
                    key={group.catalog_album_id}
                    headerLeading={
                      <Checkbox
                        checked={allChecked}
                        indeterminate={!allChecked && checkedGroup.length > 0}
                        aria-label={`Select all missing tracks in ${group.album_title}`}
                        onChange={(next) => toggleGroup(group.tracks, next)}
                      />
                    }
                    title={group.album_title}
                    onTitleClick={openWantedAlbum}
                    titleTooltip={`Open ${group.album_title}`}
                    subtitle={[
                      group.artist_name,
                      formatReleaseType(group.release_type),
                      `${group.owned_count}/${group.total_count} owned`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    coverUrl={albumCoverUrl}
                    expanded={!isCollapsed}
                    onToggleExpand={toggleCollapse}
                    density={wantedCompactGrouped ? 'compact' : 'standard'}
                    rows={groupRows}
                    onHeaderContextMenu={(e) =>
                      pdOpenCrateContextMenu(
                        e,
                        [
                          {
                            label: isCollapsed ? 'Expand Tracks' : 'Collapse Tracks',
                            icon: isCollapsed ? 'expand_more' : 'expand_less',
                            onSelect: toggleCollapse,
                          },
                          {
                            label: 'Open Album',
                            icon: 'album',
                            onSelect: openWantedAlbum,
                          },
                          ...(matchedLocalArtist
                            ? [
                                {
                                  label: 'Open Artist',
                                  icon: 'person',
                                  onSelect: () => onOpenLocalArtist(matchedLocalArtist.id),
                                },
                              ]
                            : []),
                          {
                            label: `Grab Missing (${checkedGroup.length || group.tracks.length})`,
                            icon: 'download',
                            onSelect: grabGroupMissing,
                          },
                          { type: 'separator' },
                          {
                            label: 'Copy Album Title',
                            icon: 'content_copy',
                            onSelect: () =>
                              void pdCopyTextWithToast(
                                `${group.artist_name} — ${group.album_title}`,
                                'Copied album title',
                              ),
                          },
                        ],
                        group.album_title,
                      )
                    }
                    headerRight={
                      <div className="[&>div]:mt-0 [&>button]:mt-0">
                        <InlineAlbumAction
                          complete={false}
                          ownedTracks={group.owned_count}
                          totalTracks={group.total_count}
                          missingCount={checkedGroup.length || group.tracks.length}
                          albumJobs={albumJobs}
                          optimisticQueued={!!optimisticKeys[albKey]}
                          variant="header"
                          tone="secondary"
                          onGrabMissing={grabGroupMissing}
                        />
                      </div>
                    }
                  />
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: MASTERING */}
      {subTab === 'lab' && (
        <div className="space-y-4">
          {auditLoading || !auditData ? (
            <div className="space-y-3">
              <Skeleton className="h-[88px] w-full" radius="lg" />
              <Skeleton className="h-10 w-full" radius="pill" />
              <Skeleton className="h-16 w-full" radius="lg" />
              <Skeleton className="h-16 w-full" radius="lg" />
            </div>
          ) : (
            <>
              {/* 1. Compact Proportional Library Health Strip */}
              <MasteringHealthStrip
                hiresCount={auditData.verified_hires_count}
                cdCount={auditData.verified_cd_count}
                lossyCount={masteringData.activeLossyCount}
                suspectCount={masteringData.activeSuspectCount}
                corruptedCount={masteringData.activeCorruptedCount}
                activeFilter={effectiveLabFilter}
                onSelectFilter={setLabFilter}
              />

              {/* Live Integrity Sweep Progress */}
              <IntegritySweepProgressBar
                onCancel={integritySweep.cancel}
                isCancelling={integritySweep.isCancelling}
              />

              {/* Subtle Best Available count chip */}
              {(auditData.best_available_count ?? 0) > 0 && (
                <div className="flex items-center justify-end">
                  <button
                    type="button"
                    onClick={() => setBestAvailableModalOpen(true)}
                    className="pd-press pd-caption pd-tabular inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 text-[var(--pd-ink-2)] transition-colors hover:bg-[var(--pd-surface-2)] hover:text-[var(--pd-ink-1)]"
                  >
                    <Icon name="lock" size={14} />
                    Best Available ({auditData.best_available_count})
                  </button>
                </div>
              )}

              {/* 2. Integrated Compact Toolbar: Filter Pills + Search + Compact Grouped + Collapse All */}
              <div className="flex flex-wrap items-center gap-2">
                <Segmented<MasteringFilter>
                  size="md"
                  value={effectiveLabFilter}
                  onChange={setLabFilter}
                  aria-label="Filter mastering list"
                  options={[
                    {
                      value: 'corrupted',
                      label: 'Corrupted',
                      badge: masteringData.activeCorruptedCount,
                    },
                    { value: 'suspect', label: 'Suspect', badge: masteringData.activeSuspectCount },
                    {
                      value: 'lossy',
                      label: 'Lossy Upgrades',
                      badge: masteringData.activeLossyCount,
                    },
                    {
                      value: 'all',
                      label: 'All Issues',
                      badge:
                        masteringData.activeCorruptedCount +
                        masteringData.activeSuspectCount +
                        masteringData.activeLossyCount,
                    },
                  ]}
                />

                <SearchInput
                  size="md"
                  value={labSearch}
                  onValueChange={setLabSearch}
                  placeholder="Filter tracks or albums…"
                  wrapperClassName="min-w-[240px] flex-1"
                />

                <IconButton
                  size="md"
                  variant={labCompactGrouped ? 'secondary' : 'ghost'}
                  icon={labCompactGrouped ? 'view_headline' : 'view_agenda'}
                  active={labCompactGrouped}
                  filled={labCompactGrouped}
                  aria-pressed={labCompactGrouped}
                  label={
                    labCompactGrouped
                      ? 'Switch to Standard Grouped'
                      : 'Switch to Compact Grouped'
                  }
                  onClick={() => setLabCompactGrouped(!labCompactGrouped)}
                />

                {masteringData.albumGroups.length > 0 && (
                  <IconButton
                    size="md"
                    variant="secondary"
                    icon={anyMasteringExpanded ? 'unfold_less' : 'unfold_more'}
                    label={anyMasteringExpanded ? 'Collapse all' : 'Expand all'}
                    onClick={toggleAllMasteringExpanded}
                  />
                )}
              </div>

              {/* 3. Issue List: Grouped By Album */}
              <div key={effectiveLabFilter} className="pd-view-enter space-y-3">
                {masteringData.albumGroups.length === 0 ? (
                  <Card padding="lg">
                    <EmptyState
                      icon="verified"
                      title={
                        labSearch.trim()
                          ? 'No matching tracks'
                          : effectiveLabFilter === 'corrupted'
                            ? 'No corrupted files detected'
                            : effectiveLabFilter === 'suspect'
                              ? 'No suspect files flagged'
                              : effectiveLabFilter === 'lossy'
                                ? 'All checked tracks are lossless'
                                : 'Your library looks clean'
                      }
                      description={
                        labSearch.trim()
                          ? 'Try clearing your search filter.'
                          : effectiveLabFilter === 'corrupted'
                            ? 'Every verified file passed FLAC MD5 & frame-CRC decode checks.'
                            : effectiveLabFilter === 'suspect'
                              ? 'Every audited lossless track passed spectral verification.'
                              : effectiveLabFilter === 'lossy'
                                ? 'No MP3, AAC, or OGG files waiting for a lossless upgrade.'
                                : 'No corrupted, suspect, or lossy tracks waiting for attention.'
                      }
                    />
                  </Card>
                ) : (
                  <div className="space-y-3">
                    {masteringData.albumGroups.map((group) => {
                      const isExpanded = expandedLabSet.has(group.key);
                      const toggleExpand = () => toggleMasteringGroupExpanded(group.key);

                      const groupActiveJobs = group.items
                        .map((it) => {
                          const rj = findJobForTrack(jobs, {
                            replaceLocalTrackId: it.track.id,
                            artist: it.track.artist_name,
                            track: it.track.title,
                          });
                          return rj &&
                            (rj.status !== 'completed' || rj.replace_local_track_id === it.track.id)
                            ? rj
                            : undefined;
                        })
                        .filter(
                          (j): j is NonNullable<typeof j> =>
                            Boolean(j) &&
                            j!.status !== 'completed' &&
                            j!.status !== 'failed' &&
                            j!.status !== 'awaiting_selection' &&
                            j!.status !== 'needs_review',
                        );

                      const albumActionLabel =
                        group.corruptedCount > 0 || group.suspectCount > 0
                          ? 'Fix Album'
                          : 'Upgrade All';
                      const albumActionIcon =
                        group.corruptedCount > 0 || group.suspectCount > 0
                          ? 'swap_horiz'
                          : 'upgrade';
                      const albumCoverUrl = mediaUrl(
                        `/api/v1/artwork/album/${group.albumId}?size=160`,
                      );

                      const groupRows: UnifiedAlbumGroupRowItem[] = group.items.map((item) => {
                        const tr = item.track;
                        const rawJob = findJobForTrack(jobs, {
                          replaceLocalTrackId: tr.id,
                          artist: tr.artist_name,
                          track: tr.title,
                        });
                        const job =
                          rawJob &&
                          (rawJob.status !== 'completed' ||
                            rawJob.replace_local_track_id === tr.id)
                            ? rawJob
                            : undefined;
                        const isReplacementCompleted = job?.status === 'completed';
                        const tKey = trackOptimisticKey({
                          replaceLocalTrackId: tr.id,
                          artist: tr.artist_name,
                          track: tr.title,
                        });
                        const isCorrupted = item.kind === 'corrupted';
                        const isSuspect = item.kind === 'suspect';
                        const statusLabel = isCorrupted
                          ? formatCorruptedLabel(tr)
                          : isSuspect
                            ? 'Suspect'
                            : 'Lossy';
                        const dotColor = isCorrupted
                          ? 'var(--pd-err)'
                          : isSuspect
                            ? 'color-mix(in srgb, var(--pd-err) 55%, var(--pd-warn))'
                            : 'var(--pd-warn)';
                        const specSuffix =
                          studioTelemetry && (isCorrupted || isSuspect) && tr.bit_depth && tr.sample_rate
                            ? ` · ${tr.bit_depth}/${(tr.sample_rate / 1000).toFixed(1)}`
                            : studioTelemetry && item.kind === 'lossy' && tr.codec
                              ? ` · ${tr.codec.toUpperCase()}${tr.bitrate_kbps ? ` ${tr.bitrate_kbps}k` : ''}`
                              : '';

                        return {
                          id: String(tr.id),
                          trackNumber: tr.track_number,
                          statusDotColor: dotColor,
                          coverUrl: mediaUrl(`/api/v1/artwork/album/${tr.album_id}?size=160`),
                          onCoverClick: () => onOpenLocalAlbum(tr.album_id),
                          coverTooltip: `Open ${tr.album_title}`,
                          title: tr.title,
                          subtitle: `${tr.artist_name} · ${tr.album_title}`,
                          statusSlot: !isReplacementCompleted ? (
                            <span
                              role="img"
                              aria-label={`${statusLabel}${specSuffix}`}
                              data-pd-tooltip={`${statusLabel}${specSuffix}`}
                              style={{ backgroundColor: dotColor }}
                              className="inline-block h-2 w-2 shrink-0 rounded-full"
                            />
                          ) : null,
                          actionSlot: (
                            <MasteringRowAction
                              kind={item.kind}
                              job={job}
                              optimisticQueued={!!optimisticKeys[tKey]}
                              compact={labCompactGrouped}
                              onInspectCert={() => openMasteringCertForItem(item)}
                              onAction={() =>
                                enqueueMut.mutate({
                                  items: [toUpgradeInput(tr, false)],
                                  openPickerIfManual: false,
                                })
                              }
                            />
                          ),
                          onClick: () => openMasteringCertForItem(item),
                          onContextMenu: (e) => {
                            pdOpenCrateContextMenu(
                              e,
                              [
                                {
                                  label: 'Mastering Certificate',
                                  icon: 'graphic_eq',
                                  onSelect: () => openMasteringCertForItem(item),
                                },
                                {
                                  label:
                                    item.kind === 'lossy'
                                      ? 'Upgrade to Lossless'
                                      : 'Replace Track',
                                  icon: item.kind === 'lossy' ? 'upgrade' : 'swap_horiz',
                                  onSelect: () =>
                                    enqueueMut.mutate({
                                      items: [
                                        toUpgradeInput(
                                          tr,
                                          settings?.manual_source_selection ?? false,
                                        ),
                                      ],
                                      openPickerIfManual: true,
                                    }),
                                },
                                {
                                  label: 'Manual Peer Pick…',
                                  icon: 'tune',
                                  onSelect: () =>
                                    enqueueMut.mutate({
                                      items: [toUpgradeInput(tr, true)],
                                      openPickerIfManual: true,
                                    }),
                                },
                                {
                                  label: 'Open Album',
                                  icon: 'album',
                                  onSelect: () => onOpenLocalAlbum(tr.album_id),
                                },
                                { type: 'separator' },
                                {
                                  label: 'Mark as Verified / Dismiss',
                                  icon: 'check_circle',
                                  onSelect: () => {
                                    dismissMasteringTrack(tr.id);
                                    pushToast({
                                      title: 'Marked as verified',
                                      subtitle: `${tr.artist_name} — ${tr.title}`,
                                    });
                                  },
                                },
                              ],
                              tr.title,
                            );
                          },
                        };
                      });

                      return (
                        <UnifiedAlbumGroup
                          key={group.key}
                          title={group.albumTitle}
                          subtitle={`${group.artistName} · ${group.items.length} ${
                            group.items.length === 1 ? 'track' : 'tracks'
                          }`}
                          coverUrl={albumCoverUrl}
                          expanded={isExpanded}
                          onToggleExpand={toggleExpand}
                          density={labCompactGrouped ? 'compact' : 'standard'}
                          rows={groupRows}
                          onHeaderContextMenu={(e) => {
                            pdOpenCrateContextMenu(
                              e,
                              [
                                {
                                  label: isExpanded ? 'Collapse Tracks' : 'Expand Tracks',
                                  icon: isExpanded ? 'expand_less' : 'expand_more',
                                  onSelect: toggleExpand,
                                },
                                {
                                  label: albumActionLabel,
                                  icon: albumActionIcon,
                                  onSelect: () =>
                                    enqueueMut.mutate({
                                      items: group.items.map((it) => toUpgradeInput(it.track)),
                                      toastTitle: `Queued ${group.items.length} ${group.items.length === 1 ? 'track' : 'tracks'}`,
                                      toastSubtitle: `${group.artistName} — ${group.albumTitle}`,
                                    }),
                                },
                                {
                                  label: 'Open Album',
                                  icon: 'album',
                                  onSelect: () => onOpenLocalAlbum(group.albumId),
                                },
                              ],
                              group.albumTitle,
                            );
                          }}
                          headerRight={
                            <>
                              {group.corruptedCount > 0 && (
                                <Badge tone="err" icon="broken_image">
                                  {group.corruptedCount} Corrupted
                                </Badge>
                              )}
                              {group.suspectCount > 0 && (
                                <Badge tone="warn" icon="warning">
                                  {group.suspectCount} Suspect
                                </Badge>
                              )}
                              {group.lossyCount > 0 && (
                                <Badge tone="warn" icon="upgrade">
                                  {group.lossyCount} Lossy
                                </Badge>
                              )}

                              {groupActiveJobs.length > 0 ? (
                                <span
                                  style={{
                                    height: 'var(--pd-h-sm)',
                                    borderRadius: 'var(--r-sm)',
                                    backgroundColor: 'var(--pd-surface-3)',
                                    color: 'var(--pd-ink-1)',
                                  }}
                                  className="pd-caption pd-tabular inline-flex items-center gap-1.5 px-3"
                                >
                                  <Icon
                                    name="progress_activity"
                                    size={16}
                                    className="animate-spin text-[var(--pd-accent)]"
                                  />
                                  {groupActiveJobs.length} active
                                </span>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  icon={albumActionIcon}
                                  loading={enqueueMut.isPending}
                                  onClick={() =>
                                    enqueueMut.mutate({
                                      items: group.items.map((it) => toUpgradeInput(it.track)),
                                      toastTitle: `Queued ${group.items.length} ${group.items.length === 1 ? 'track' : 'tracks'}`,
                                      toastSubtitle: `${group.artistName} — ${group.albumTitle}`,
                                    })
                                  }
                                >
                                  {albumActionLabel}
                                </Button>
                              )}
                            </>
                          }
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      <Modal
        open={bestAvailableModalOpen}
        onClose={() => setBestAvailableModalOpen(false)}
        title="Best Available Tracks"
        subtitle="Locked tracks are kept quiet during upgrade checks until unlocked."
        maxWidth="md"
        footer={
          <div className="flex w-full justify-end">
            <Button size="md" variant="secondary" onClick={() => setBestAvailableModalOpen(false)}>
              Close
            </Button>
          </div>
        }
      >
        {(auditData?.best_available_tracks ?? []).length === 0 ? (
          <EmptyState
            icon="lock_open"
            title="No locked tracks"
            description="Mark a track as Best Available from its Mastering Certificate to hide upgrade prompts."
          />
        ) : (
          <div>
            {(auditData?.best_available_tracks ?? []).map((tr, idx) => (
              <div key={tr.id}>
                {idx > 0 && (
                  <div
                    aria-hidden="true"
                    style={{ backgroundColor: 'var(--pd-hairline)' }}
                    className="mx-1 h-px"
                  />
                )}
                <div className="flex items-center justify-between gap-3 py-2.5">
                  <button
                    type="button"
                    onClick={() => {
                      setBestAvailableModalOpen(false);
                      void openForLocalTrack({
                        localTrackId: tr.id,
                        title: tr.title,
                        artist: tr.artist_name,
                        album: tr.album_title,
                        existingAuditJson: tr.audit_json,
                        masterCeiling: tr.master_ceiling,
                        masterCeilingSource: tr.master_ceiling_source,
                      });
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
                  <div className="flex shrink-0 items-center gap-2">
                    <Badge tone="neutral" icon="lock">
                      {tr.master_ceiling === 'lossy_best' ? 'Swarm Ceiling' : 'Best Available'}
                    </Badge>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="lock_open"
                      loading={unlockBestMut.isPending && unlockBestMut.variables === tr.id}
                      onClick={() => unlockBestMut.mutate(tr.id)}
                    >
                      Unlock
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </Modal>

      <EditionPickerOverlay
        stack={editionPickerStack}
        onClose={() => setEditionPickerStack(null)}
        onSelectEdition={(alb, seed) => onOpenLocalAlbum(alb.id, seed)}
      />

      {(() => {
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
          <>
            <BatchLibraryBar
              selectedCount={subTab === 'collection' ? selectedCount : 0}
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
          </>
        );
      })()}

      {duplicatesModalOpen && (
        <Suspense fallback={null}>
          <DuplicatesModal
            open={duplicatesModalOpen}
            onClose={() => setDuplicatesModalOpen(false)}
          />
        </Suspense>
      )}

      <ConfirmModal
        open={confirmApproveSuspectOpen}
        onClose={() => setConfirmApproveSuspectOpen(false)}
        onConfirm={() => {
          setConfirmApproveSuspectOpen(false);
          approveAllSuspectMut.mutate();
        }}
        title={`Approve ${suspectJobCount} suspect ${suspectJobCount === 1 ? 'file' : 'files'}?`}
        description="These downloads failed spectral verification and may be upsampled or transcoded. Importing them anyway will add them to your library."
        confirmLabel={`Import ${suspectJobCount} anyway`}
        loading={approveAllSuspectMut.isPending}
      />
    </div>
  );
}
