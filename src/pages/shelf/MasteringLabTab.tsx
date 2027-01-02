import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import { api } from '../../api/client';
import { IntegritySweepProgressBar, useIntegritySweep } from '../../components/IntegritySweepBar';
import { useCertificateModalStore } from '../../components/MasteringCertificateModal';
import { MasteringHealthStrip } from '../../components/MasteringHealthStrip';
import { MasteringRowAction } from '../../components/MasteringRowAction';
import {
  UnifiedAlbumGroup,
  type UnifiedAlbumGroupRowItem,
} from '../../components/UnifiedAlbumGroup';
import type { AlbumDetailSeed } from '../../lib/detailSeed';
import { mediaUrl } from '../../state/connection';
import {
  findJobForTrack,
  trackOptimisticKey,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../../state/downloadsUi';
import {
  buildMasteringIssues,
  formatCorruptedLabel,
  useMasteringUiStore,
  type MasteringFilter,
  type MasteringIssueItem,
} from '../../state/masteringUi';
import { useUiPrefsStore } from '../../state/uiPrefs';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  IconButton,
  Modal,
  SearchInput,
  Segmented,
  Skeleton,
  openCrateContextMenu as pdOpenCrateContextMenu,
} from '../../ui';
import { toUpgradeInput } from './shared';

export function MasteringLabTab({
  onOpenLocalAlbum,
}: {
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
}) {
  const qc = useQueryClient();
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const openForLocalTrack = useCertificateModalStore((s) => s.openForLocalTrack);
  const { data: jobs = [] } = useLiveDownloadJobs();
  const enqueueMut = useEnqueueDownloads();

  const {
    studioTelemetry,
    masteringCompactGrouped: labCompactGrouped,
    setMasteringCompactGrouped: setLabCompactGrouped,
    masteringFilter: labFilter,
    setMasteringFilter: setLabFilter,
    masteringExpandedGroups,
    toggleMasteringGroupExpanded,
    setMasteringExpandedGroups,
  } = useUiPrefsStore(
    useShallow((s) => ({
      studioTelemetry: s.studioTelemetry,
      masteringCompactGrouped: s.masteringCompactGrouped,
      setMasteringCompactGrouped: s.setMasteringCompactGrouped,
      masteringFilter: s.masteringFilter,
      setMasteringFilter: s.setMasteringFilter,
      masteringExpandedGroups: s.masteringExpandedGroups,
      toggleMasteringGroupExpanded: s.toggleMasteringGroupExpanded,
      setMasteringExpandedGroups: s.setMasteringExpandedGroups,
    })),
  );

  const dismissedMasteringIds = useMasteringUiStore((s) => s.dismissedIds);
  const dismissMasteringTrack = useMasteringUiStore((s) => s.dismissTrack);
  const restoreAllMastering = useMasteringUiStore((s) => s.restoreAll);

  const [labSearch, setLabSearch] = useState('');
  const expandedLabSet = useMemo(() => new Set(masteringExpandedGroups), [masteringExpandedGroups]);
  const [bestAvailableModalOpen, setBestAvailableModalOpen] = useState(false);
  const integritySweep = useIntegritySweep(true);

  const { data: auditData, isLoading: auditLoading } = useQuery({
    queryKey: ['audit', 'summary'],
    queryFn: api.getAuditSummary,
  });
  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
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

  const batchAuditMut = useMutation({
    mutationFn: () => api.auditBatchFlacs(30),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['library'] });
    },
  });

  const lossyTracks = auditData?.lossy_tracks ?? auditData?.mp3_tracks ?? [];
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
          subtitle: `${tr.artist_name} - ${tr.title}`,
        });
      },
    });
  };

  const unverifiedFlacCount = auditData?.unverified_flac_count ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="pd-display-md text-[var(--pd-ink-1)]">Mastering</h1>
          <p className="pd-body-sm mt-0.5 text-[var(--pd-ink-2)]">
            Spectral and bit-depth checks for your files. Replaced files go to your Trash folder.
          </p>
        </div>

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
      </div>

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
                                    subtitle: `${tr.artist_name} - ${tr.title}`,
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
                                    toastSubtitle: `${group.artistName} - ${group.albumTitle}`,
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
                                    toastSubtitle: `${group.artistName} - ${group.albumTitle}`,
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
    </div>
  );
}
