import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import { api } from '../../api/client';
import type { MissingTrackItem } from '../../api/types';
import { InlineAlbumAction, InlineTrackAction } from '../../components/InlineDownloadControl';
import {
  UnifiedAlbumGroup,
  type UnifiedAlbumGroupRowItem,
} from '../../components/UnifiedAlbumGroup';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../../lib/detailSeed';
import { mediaUrl } from '../../state/connection';
import {
  albumOptimisticKey,
  findJobForTrack,
  findJobsForAlbum,
  trackOptimisticKey,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../../state/downloadsUi';
import { useUiPrefsStore } from '../../state/uiPrefs';
import {
  Button,
  Card,
  Checkbox,
  ConfirmModal,
  EmptyState,
  IconButton,
  Skeleton,
  copyTextWithToast as pdCopyTextWithToast,
  openCrateContextMenu as pdOpenCrateContextMenu,
} from '../../ui';
import { formatReleaseType, toMissingInput } from './shared';

export function WantedTab({
  onOpenLocalAlbum,
  onOpenCatalogAlbum,
  onOpenLocalArtist,
}: {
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
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const { data: jobs = [] } = useLiveDownloadJobs();
  const enqueueMut = useEnqueueDownloads();

  const {
    wantedCompactGrouped,
    setWantedCompactGrouped,
    wantedCollapsedGroups,
    toggleWantedGroupCollapsed,
    setWantedCollapsedGroups,
  } = useUiPrefsStore(
    useShallow((s) => ({
      wantedCompactGrouped: s.wantedCompactGrouped,
      setWantedCompactGrouped: s.setWantedCompactGrouped,
      wantedCollapsedGroups: s.wantedCollapsedGroups,
      toggleWantedGroupCollapsed: s.toggleWantedGroupCollapsed,
      setWantedCollapsedGroups: s.setWantedCollapsedGroups,
    })),
  );

  const [selectedMissing, setSelectedMissing] = useState<Record<string, boolean>>({});
  const collapsedWantedSet = useMemo(
    () => new Set(wantedCollapsedGroups),
    [wantedCollapsedGroups],
  );
  const [diagCopied, setDiagCopied] = useState(false);
  const [confirmApproveSuspectOpen, setConfirmApproveSuspectOpen] = useState(false);

  const { data: artists = [] } = useQuery({
    queryKey: ['library', 'artists', ''],
    queryFn: () => api.getArtists(),
    enabled: false,
  });
  const { data: missingData, isLoading: missingLoading } = useQuery({
    queryKey: ['missing', 'summary'],
    queryFn: api.getMissingSummary,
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

  const toggleGroup = (tracks: MissingTrackItem[], on: boolean) => {
    setSelectedMissing((prev) => {
      const next = { ...prev };
      for (const t of tracks) next[t.catalog_track_id] = on;
      return next;
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="pd-display-md text-[var(--pd-ink-1)]">Wanted</h1>
          <p className="pd-body-sm mt-0.5 text-[var(--pd-ink-2)]">
            Missing tracks from albums you own and artists you follow.
          </p>
        </div>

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
      </div>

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
                              `${group.artist_name} - ${group.album_title}`,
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
