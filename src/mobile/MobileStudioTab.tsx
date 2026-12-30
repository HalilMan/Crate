import { useMemo, useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { AlbumDetailSeed } from '../lib/detailSeed';
import type { LocalTrack } from '../api/types';
import { mediaUrl, useConnectionStore } from '../state/connection';
import { useDownloadsUiStore, useEnqueueDownloads } from '../state/downloadsUi';
import {
  buildMasteringIssues,
  formatCorruptedLabel,
  useMasteringUiStore,
  type MasteringFilter,
  type MasteringIssueItem,
} from '../state/masteringUi';
import { useUiPrefsStore } from '../state/uiPrefs';
import { MasteringHealthStrip } from '../components/MasteringHealthStrip';
import { IntegritySweepProgressBar, useIntegritySweep } from '../components/IntegritySweepBar';
import {
  UnifiedAlbumGroup,
  type UnifiedAlbumGroupRowItem,
} from '../components/UnifiedAlbumGroup';
import {
  Button,
  Card,
  EmptyState,
  Icon,
  IconButton,
  SearchInput,
  Segmented,
} from '../ui';
import { hapticMedium } from './mobileNative';
import { MobileSheet } from './MobileSheet';
import { MobileActionSheet, type MobileActionSheetItem, type MobileCertPayload } from './MobileSheets';
import { PullToRefreshIndicator } from './PullToRefreshIndicator';
import { usePullToRefresh } from './usePullToRefresh';

export type MobileStudioSub = 'lab' | 'wanted';

function StudioFilterChip({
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

export function MobileStudioTab({
  scrollRef,
  sub,
  onChangeSub,
  onOpenLocalAlbum,
  onOpenCatalogAlbum,
  onOpenCert,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  sub: MobileStudioSub;
  onChangeSub: (sub: MobileStudioSub) => void;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenCatalogAlbum?: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenCert: (cert: MobileCertPayload) => void;
}) {
  const qc = useQueryClient();
  const isOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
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

  const [wantedFilter, setWantedFilter] = useState('');
  const [wantedFilterSheetOpen, setWantedFilterSheetOpen] = useState(false);
  const [labActionsSheetOpen, setLabActionsSheetOpen] = useState(false);
  const [labActionTarget, setLabActionTarget] = useState<MasteringIssueItem | null>(null);
  const [bestAvailableSheetOpen, setBestAvailableSheetOpen] = useState(false);

  const dismissedMasteringIds = useMasteringUiStore((s) => s.dismissedIds);
  const dismissMasteringTrack = useMasteringUiStore((s) => s.dismissTrack);
  const restoreAllMastering = useMasteringUiStore((s) => s.restoreAll);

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
    if (sub === 'wanted') return scanMissingMut.mutateAsync();
    return refetchAudit();
  };

  const ptr = usePullToRefresh(scrollRef, handleRefresh);

  const q = wantedFilter.trim().toLowerCase();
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
    labSort,
  ]);

  const queueCorruptedFixes = () => {
    hapticMedium();
    const allCorrupt = rawCorruptedTracks.filter((tr) => !dismissedMasteringIds[tr.id]);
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
  };

  const queueLossyUpgrades = () => {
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
  };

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

  // Single contextual primary action for the compact Mastering control row
  const primaryLabAction = useMemo(() => {
    if (effectiveLabFilter === 'corrupted' && masteringData.activeCorruptedCount > 0) {
      return {
        label: `Fix Corrupted (${masteringData.activeCorruptedCount})`,
        icon: 'swap_horiz',
        variant: 'danger' as const,
        loading: enqueueMut.isPending,
        disabled: false,
        onClick: queueCorruptedFixes,
      };
    }
    if (effectiveLabFilter === 'lossy' && masteringData.activeLossyCount > 0) {
      return {
        label: `Upgrade (${masteringData.activeLossyCount})`,
        icon: 'upgrade',
        variant: 'primary' as const,
        loading: enqueueMut.isPending,
        disabled: false,
        onClick: queueLossyUpgrades,
      };
    }
    if (unverifiedFlacCount > 0) {
      return {
        label: `Audit (${unverifiedFlacCount})`,
        icon: 'graphic_eq',
        variant: 'primary' as const,
        loading: batchAuditMut.isPending,
        disabled: false,
        onClick: () => batchAuditMut.mutate(),
      };
    }
    if (masteringData.activeCorruptedCount > 0) {
      return {
        label: `Fix Corrupted (${masteringData.activeCorruptedCount})`,
        icon: 'swap_horiz',
        variant: 'danger' as const,
        loading: enqueueMut.isPending,
        disabled: false,
        onClick: queueCorruptedFixes,
      };
    }
    if (masteringData.activeLossyCount > 0) {
      return {
        label: `Upgrade (${masteringData.activeLossyCount})`,
        icon: 'upgrade',
        variant: 'primary' as const,
        loading: enqueueMut.isPending,
        disabled: false,
        onClick: queueLossyUpgrades,
      };
    }
    return {
      label: 'Verify Integrity',
      icon: 'verified_user',
      variant: 'secondary' as const,
      loading: integritySweep.isStarting,
      disabled: integritySweep.isRunning,
      onClick: () => integritySweep.start(),
    };
  }, [
    effectiveLabFilter,
    masteringData.activeCorruptedCount,
    masteringData.activeLossyCount,
    unverifiedFlacCount,
    enqueueMut.isPending,
    batchAuditMut.isPending,
    integritySweep.isRunning,
    integritySweep.isStarting,
  ]);

  const anyLabExpanded = masteringData.albumGroups.some((g) => expandedLabSet.has(g.key));
  const allWantedCollapsed =
    filteredGroups.length > 0 &&
    filteredGroups.every((g) => collapsedWantedSet.has(g.catalog_album_id));
  const hasLabSecondarySort = labSort !== 'artist';
  const hasWantedFilter = wantedSort !== 'fewest';

  return (
    <div {...ptr.handlers}>
      <PullToRefreshIndicator state={ptr} />
      <div className="space-y-4">
        <Segmented<MobileStudioSub>
          size="lg"
          fullWidth
          value={sub}
          onChange={onChangeSub}
          options={[
            { value: 'lab', label: 'Mastering' },
            { value: 'wanted', label: 'Wanted' },
          ]}
        />

        {!isOnline ? (
          <Card radius="lg" padding="lg" className="pd-body-sm text-center text-[var(--pd-ink-2)]">
            Studio tools (Mastering &amp; Wanted) require your PC online.
          </Card>
        ) : sub === 'lab' ? (
          <div className="space-y-3">
            {/* 1. Compact Collapsible Library Health Strip */}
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

            {/* 2. Standard Filter Segmented */}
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

            {/* 3. Single Compact Control Row: 1 primary CTA + unified density/expand/actions pill */}
            <div className="flex w-full min-w-0 items-center gap-2">
              <Button
                size="lg"
                variant={primaryLabAction.variant}
                icon={primaryLabAction.icon}
                disabled={primaryLabAction.disabled}
                loading={primaryLabAction.loading}
                onClick={primaryLabAction.onClick}
                className="min-w-0 flex-1 whitespace-nowrap"
              >
                {primaryLabAction.label}
              </Button>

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
                  aria-label={labCompactGrouped ? 'Standard Grouped' : 'Compact Grouped'}
                  aria-pressed={labCompactGrouped}
                  onClick={() => setLabCompactGrouped(!labCompactGrouped)}
                  style={{
                    backgroundColor: labCompactGrouped ? 'var(--pd-accent-soft)' : 'transparent',
                    color: labCompactGrouped ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                  }}
                  className="pd-press inline-flex h-full w-11 items-center justify-center transition-colors hover:text-[var(--pd-ink-1)]"
                >
                  <Icon
                    name={labCompactGrouped ? 'view_headline' : 'view_agenda'}
                    size={20}
                    filled={labCompactGrouped}
                  />
                </button>
                {masteringData.albumGroups.length > 0 && (
                  <>
                    <span
                      aria-hidden="true"
                      className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]"
                    />
                    <button
                      type="button"
                      aria-label={anyLabExpanded ? 'Collapse all' : 'Expand all'}
                      onClick={() =>
                        setMasteringExpandedGroups(
                          anyLabExpanded ? [] : masteringData.albumGroups.map((g) => g.key),
                        )
                      }
                      className="pd-press inline-flex h-full w-11 items-center justify-center text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)]"
                    >
                      <Icon name={anyLabExpanded ? 'unfold_less' : 'unfold_more'} size={20} />
                    </button>
                  </>
                )}
                <span
                  aria-hidden="true"
                  className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]"
                />
                <button
                  type="button"
                  aria-label="Mastering actions and sort"
                  aria-pressed={hasLabSecondarySort}
                  onClick={() => setLabActionsSheetOpen(true)}
                  style={{
                    backgroundColor: hasLabSecondarySort ? 'var(--pd-accent-soft)' : 'transparent',
                    color: hasLabSecondarySort ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                  }}
                  className="pd-press relative inline-flex h-full w-11 items-center justify-center transition-colors hover:text-[var(--pd-ink-1)]"
                >
                  <Icon name="tune" size={20} filled={hasLabSecondarySort} />
                  {hasLabSecondarySort && (
                    <span
                      aria-hidden="true"
                      style={{ backgroundColor: 'var(--pd-accent)' }}
                      className="absolute right-2.5 top-2.5 h-1.5 w-1.5 rounded-full"
                    />
                  )}
                </button>
              </div>
            </div>

            {/* 4. Issue List: Grouped By Album with uncrushed titles (status moved into subtitle) */}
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
                  const statusColor = hasCorrupted ? 'var(--pd-err)' : 'var(--pd-warn)';
                  const statusText =
                    hasCorrupted && group.corruptedCount === group.items.length
                      ? `${group.corruptedCount} corrupted`
                      : hasCorrupted
                        ? `${group.corruptedCount} corrupt · ${group.items.length} issues`
                        : group.suspectCount > 0 && group.lossyCount > 0
                          ? `${group.items.length} issues`
                          : group.suspectCount > 0
                            ? `${group.suspectCount} suspect`
                            : `${group.lossyCount} lossy`;
                  const albumCoverUrl = mediaUrl(
                    `/api/v1/artwork/album/${group.albumId}?size=160`,
                  );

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
                      statusSlot: (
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
                          label={
                            isReplace ? `Replace ${t.title}` : `Upgrade ${t.title} to lossless`
                          }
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
                      onTitleClick={() => onOpenLocalAlbum(group.albumId)}
                      subtitle={
                        <span className="inline-flex max-w-full items-center gap-1.5">
                          <span className="truncate">{group.artistName}</span>
                          <span aria-hidden="true">·</span>
                          <span
                            aria-hidden="true"
                            style={{ backgroundColor: statusColor }}
                            className="inline-block h-2 w-2 shrink-0 rounded-full"
                          />
                          <span
                            style={{ color: statusColor }}
                            className="shrink-0 font-medium"
                          >
                            {statusText}
                          </span>
                        </span>
                      }
                      coverUrl={albumCoverUrl}
                      expanded={isExpanded}
                      onToggleExpand={toggleExpand}
                      density={labCompactGrouped ? 'compact' : 'standard'}
                      rows={rows}
                      headerRight={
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
                              toastSubtitle: `${group.artistName} · ${group.albumTitle}`,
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
        ) : (
          /* Studio -> Wanted */
          <div className="space-y-3">
            <div className="flex w-full min-w-0 items-center gap-2">
              <SearchInput
                size="lg"
                value={wantedFilter}
                onValueChange={setWantedFilter}
                placeholder="Filter wanted..."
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
                  aria-label="Sort wanted"
                  aria-pressed={hasWantedFilter}
                  onClick={() => setWantedFilterSheetOpen(true)}
                  style={{
                    backgroundColor: hasWantedFilter ? 'var(--pd-accent-soft)' : 'transparent',
                    color: hasWantedFilter ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                  }}
                  className="pd-press relative inline-flex h-full w-11 items-center justify-center transition-colors hover:text-[var(--pd-ink-1)]"
                >
                  <Icon name="tune" size={20} filled={hasWantedFilter} />
                </button>
                <span
                  aria-hidden="true"
                  className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]"
                />
                <button
                  type="button"
                  aria-label="Scan wanted tracks"
                  disabled={scanMissingMut.isPending}
                  onClick={() => void handleRefresh()}
                  className="pd-press inline-flex h-full w-11 items-center justify-center text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)] disabled:opacity-50"
                >
                  <Icon
                    name="refresh"
                    size={20}
                    className={scanMissingMut.isPending ? 'animate-spin' : ''}
                  />
                </button>
              </div>
            </div>

            {/* Unified Wanted toolbar row */}
            <div className="flex items-center justify-between gap-2">
              <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                {missing?.total_missing_tracks ?? 0} missing tracks
              </span>
              {filteredGroups.length > 0 && (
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
                    aria-label={wantedCompactGrouped ? 'Standard Grouped' : 'Compact Grouped'}
                    aria-pressed={wantedCompactGrouped}
                    onClick={() => setWantedCompactGrouped(!wantedCompactGrouped)}
                    style={{
                      backgroundColor: wantedCompactGrouped
                        ? 'var(--pd-accent-soft)'
                        : 'transparent',
                      color: wantedCompactGrouped ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                    }}
                    className="pd-press inline-flex h-full w-11 items-center justify-center transition-colors hover:text-[var(--pd-ink-1)]"
                  >
                    <Icon
                      name={wantedCompactGrouped ? 'view_headline' : 'view_agenda'}
                      size={20}
                      filled={wantedCompactGrouped}
                    />
                  </button>
                  <span
                    aria-hidden="true"
                    className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]"
                  />
                  <button
                    type="button"
                    aria-label={allWantedCollapsed ? 'Expand all' : 'Collapse all'}
                    onClick={() =>
                      setWantedCollapsedGroups(
                        allWantedCollapsed ? [] : filteredGroups.map((g) => g.catalog_album_id),
                      )
                    }
                    className="pd-press inline-flex h-full w-11 items-center justify-center text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)]"
                  >
                    <Icon name={allWantedCollapsed ? 'unfold_more' : 'unfold_less'} size={20} />
                  </button>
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
      </div>

      {/* Mastering Actions & Sort Sheet */}
      <MobileSheet
        open={labActionsSheetOpen}
        onClose={() => setLabActionsSheetOpen(false)}
        title="Mastering Tools"
        subtitle="Batch checks, upgrades, and sorting"
      >
        <div className="space-y-5">
          <div className="space-y-2">
            <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Actions</p>
            <div className="space-y-2">
              <Button
                size="lg"
                variant="secondary"
                icon="verified_user"
                fullWidth
                disabled={integritySweep.isRunning}
                loading={integritySweep.isStarting}
                onClick={() => {
                  setLabActionsSheetOpen(false);
                  integritySweep.start();
                }}
              >
                Verify Library Integrity
              </Button>
              {unverifiedFlacCount > 0 && (
                <Button
                  size="lg"
                  variant="secondary"
                  icon="graphic_eq"
                  fullWidth
                  loading={batchAuditMut.isPending}
                  onClick={() => {
                    setLabActionsSheetOpen(false);
                    batchAuditMut.mutate();
                  }}
                >
                  Audit Unverified FLACs ({unverifiedFlacCount})
                </Button>
              )}
              {masteringData.activeCorruptedCount > 0 && (
                <Button
                  size="lg"
                  variant="danger"
                  icon="swap_horiz"
                  fullWidth
                  loading={enqueueMut.isPending}
                  onClick={() => {
                    setLabActionsSheetOpen(false);
                    queueCorruptedFixes();
                  }}
                >
                  Fix Corrupted ({masteringData.activeCorruptedCount})
                </Button>
              )}
              {masteringData.activeLossyCount > 0 && (
                <Button
                  size="lg"
                  variant="secondary"
                  icon="upgrade"
                  fullWidth
                  loading={enqueueMut.isPending}
                  onClick={() => {
                    setLabActionsSheetOpen(false);
                    queueLossyUpgrades();
                  }}
                >
                  Upgrade Lossy Tracks ({masteringData.activeLossyCount})
                </Button>
              )}
              {masteringData.dismissedCount > 0 && (
                <Button
                  size="lg"
                  variant="ghost"
                  icon="undo"
                  fullWidth
                  onClick={() => {
                    restoreAllMastering();
                    setLabActionsSheetOpen(false);
                    pushToast({
                      title: 'Restored dismissed tracks',
                      subtitle: `${masteringData.dismissedCount} track${masteringData.dismissedCount === 1 ? '' : 's'} returned to Mastering`,
                    });
                  }}
                >
                  Restore Dismissed ({masteringData.dismissedCount})
                </Button>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { value: 'artist', label: 'Artist (A-Z)' },
                  { value: 'title', label: 'Track (A-Z)' },
                  { value: 'bitrate', label: 'Lowest Bitrate' },
                ] as const
              ).map((opt) => (
                <StudioFilterChip
                  key={opt.value}
                  active={labSort === opt.value}
                  label={opt.label}
                  onClick={() => setLabSort(opt.value)}
                />
              ))}
            </div>
          </div>

          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="grid w-full grid-cols-2 gap-3 pt-3"
          >
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              disabled={!hasLabSecondarySort}
              onClick={() => setLabSort('artist')}
            >
              Reset
            </Button>
            <Button
              variant="primary"
              size="lg"
              fullWidth
              onClick={() => setLabActionsSheetOpen(false)}
            >
              Done
            </Button>
          </div>
        </div>
      </MobileSheet>

      {/* Wanted Sort Sheet */}
      <MobileSheet
        open={wantedFilterSheetOpen}
        onClose={() => setWantedFilterSheetOpen(false)}
        title="Sort Wanted"
        subtitle="Missing album tracks"
      >
        <div className="space-y-5">
          <div className="space-y-2">
            <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
            <div className="flex flex-wrap gap-2">
              {(
                [
                  { value: 'fewest', label: 'Fewest Missing' },
                  { value: 'most', label: 'Most Missing' },
                  { value: 'title', label: 'Album (A-Z)' },
                ] as const
              ).map((opt) => (
                <StudioFilterChip
                  key={opt.value}
                  active={wantedSort === opt.value}
                  label={opt.label}
                  onClick={() => setWantedSort(opt.value)}
                />
              ))}
            </div>
          </div>
          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="grid w-full grid-cols-2 gap-3 pt-3"
          >
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              disabled={!hasWantedFilter}
              onClick={() => setWantedSort('fewest')}
            >
              Reset
            </Button>
            <Button
              variant="primary"
              size="lg"
              fullWidth
              onClick={() => setWantedFilterSheetOpen(false)}
            >
              Done
            </Button>
          </div>
        </div>
      </MobileSheet>

      {/* Best Available Sheet */}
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

      {/* Long-Press Mastering Action Sheet */}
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
                      subtitle: `${t.artist_name} · ${t.title}`,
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
