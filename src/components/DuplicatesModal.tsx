import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { DuplicateGroup, DuplicateTrackItem } from '../api/types';
import { mediaUrl } from '../state/connection';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { useUiPrefsStore } from '../state/uiPrefs';
import { Badge, Button, Card, CoverImage, EmptyState, Icon, Modal, Skeleton } from '../ui';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatSpecLine(t: DuplicateTrackItem): string {
  const codec = (t.codec || '').toUpperCase();
  if (t.bit_depth && t.sample_rate) {
    const khz = Number((t.sample_rate / 1000).toFixed(1));
    return `${codec} ${t.bit_depth}/${khz}`;
  }
  if (t.bitrate_kbps) {
    return `${codec} ${t.bitrate_kbps}k`;
  }
  return codec || 'Audio';
}

function isLosslessCodec(codec?: string | null): boolean {
  const c = (codec || '').toLowerCase();
  return ['flac', 'wav', 'aiff', 'aif', 'alac', 'ape', 'wv', 'dsf', 'dff'].includes(c);
}

export function DuplicatesModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const [keeperOverrides, setKeeperOverrides] = useState<Record<string, number>>({});
  const autoStartedRef = useRef(false);

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['library', 'duplicates'],
    queryFn: api.getDuplicates,
    enabled: open,
    refetchInterval: (query) => (query.state.data?.status.running ? 1000 : false),
  });

  const scanMut = useMutation({
    mutationFn: api.startDuplicatesScan,
    onSuccess: () => {
      void refetch();
    },
    onError: (err) => {
      pushToast({
        title: 'Could not start duplicate scan',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const undoMut = useMutation({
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

  const resolveMut = useMutation({
    mutationFn: (resolutions: Array<{ keeper_track_id: number; remove_track_ids: number[] }>) =>
      api.resolveDuplicates({ resolutions, dry_run: false }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      qc.invalidateQueries({ queryKey: ['stats'] });
      void refetch();
      if (res.moved_count > 0) {
        const undoId = res.undo_id;
        pushToast({
          title: `Moved ${res.moved_count} duplicate ${res.moved_count === 1 ? 'file' : 'files'} to Trash`,
          subtitle: `${formatBytes(res.freed_bytes)} reclaimed${res.preserved_lyrics_count > 0 ? ` · ${res.preserved_lyrics_count} .lrc preserved` : ''}`,
          tone: 'success',
          actionLabel: undoId ? 'Undo' : undefined,
          onAction: undoId ? () => undoMut.mutate(undoId) : undefined,
        });
      }
    },
    onError: (err) => {
      pushToast({
        title: 'Duplicate cleanup failed',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  // Auto-start scan the first time user opens Find Duplicates if never scanned yet
  useEffect(() => {
    if (!open) {
      autoStartedRef.current = false;
      return;
    }
    if (!data || autoStartedRef.current) return;
    const s = data.status;
    if (!s.running && s.finished_at == null && data.groups.length === 0) {
      autoStartedRef.current = true;
      scanMut.mutate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, data]);

  const groups = data?.groups ?? [];
  const status = data?.status;
  const isScanning = Boolean(status?.running || scanMut.isPending);

  const totalReclaimable = useMemo(
    () =>
      groups.reduce((acc, g) => {
        const keeperId = keeperOverrides[g.group_id] ?? g.recommended_keeper_id;
        const sum = g.tracks
          .filter((t) => t.track_id !== keeperId)
          .reduce((s, t) => s + Math.max(0, t.file_size), 0);
        return acc + sum;
      }, 0),
    [groups, keeperOverrides],
  );

  const resolveGroup = (g: DuplicateGroup) => {
    const keeperId = keeperOverrides[g.group_id] ?? g.recommended_keeper_id;
    const removeIds = g.tracks
      .filter((t) => t.track_id !== keeperId)
      .map((t) => t.track_id);
    if (removeIds.length === 0) return;
    resolveMut.mutate([{ keeper_track_id: keeperId, remove_track_ids: removeIds }]);
  };

  const resolveAllGroups = () => {
    const resolutions = groups
      .map((g) => {
        const keeperId = keeperOverrides[g.group_id] ?? g.recommended_keeper_id;
        return {
          keeper_track_id: keeperId,
          remove_track_ids: g.tracks
            .filter((t) => t.track_id !== keeperId)
            .map((t) => t.track_id),
        };
      })
      .filter((r) => r.remove_track_ids.length > 0);
    if (resolutions.length === 0) return;
    resolveMut.mutate(resolutions);
  };

  const progressPct =
    status && status.total > 0 ? Math.min(100, Math.round((status.processed / status.total) * 100)) : 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Acoustic Duplicate Finder"
      subtitle="Matches identical recordings across formats. Lower-quality copies move safely to .trash with 1-click Undo."
      maxWidth="xl"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              size="md"
              variant="secondary"
              icon="refresh"
              loading={isScanning}
              onClick={() => scanMut.mutate()}
            >
              {isScanning ? 'Scanning…' : 'Rescan Library'}
            </Button>
            {groups.length > 0 && (
              <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                {groups.length} {groups.length === 1 ? 'group' : 'groups'} ·{' '}
                {formatBytes(totalReclaimable)} reclaimable
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button size="md" variant="ghost" onClick={onClose}>
              Close
            </Button>
            {groups.length > 0 && (
              <Button
                size="md"
                variant="primary"
                icon="auto_fix_high"
                loading={resolveMut.isPending}
                onClick={resolveAllGroups}
              >
                Move All Lower Quality to Trash
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="space-y-4" data-testid="duplicates-modal-body">
        {isScanning && (
          <Card surface="surface-1" padding="md" className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Icon
                  name="progress_activity"
                  size={18}
                  className="animate-spin text-[var(--pd-accent)]"
                />
                <span className="pd-body-sm font-medium text-[var(--pd-ink-1)]">
                  Fingerprinting audio with Chromaprint…
                </span>
              </div>
              <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                {status?.processed ?? 0} / {status?.total ?? 0} ({progressPct}%)
              </span>
            </div>
            <div
              style={{ backgroundColor: 'var(--pd-surface-3)' }}
              className="h-1.5 w-full overflow-hidden rounded-full"
            >
              <div
                style={{
                  width: `${Math.max(4, progressPct)}%`,
                  backgroundColor: 'var(--pd-accent)',
                }}
                className="h-full rounded-full transition-[width] duration-200"
              />
            </div>
            {status?.current_file && (
              <p className="pd-micro truncate text-[var(--pd-ink-3)]">{status.current_file}</p>
            )}
          </Card>
        )}

        {isLoading && !data ? (
          <div className="space-y-3">
            <Skeleton className="h-28 w-full" radius="lg" />
            <Skeleton className="h-28 w-full" radius="lg" />
          </div>
        ) : groups.length === 0 && !isScanning ? (
          <EmptyState
            icon="verified"
            title="No duplicate recordings found"
            description="Your library passed acoustic Chromaprint and metadata duplicate checks cleanly."
          />
        ) : (
          <div className="space-y-3">
            {groups.map((group) => {
              const selectedKeeperId =
                keeperOverrides[group.group_id] ?? group.recommended_keeper_id;
              const keeper =
                group.tracks.find((t) => t.track_id === selectedKeeperId) ?? group.tracks[0]!;
              const dupes = group.tracks.filter((t) => t.track_id !== keeper.track_id);
              const groupReclaim = dupes.reduce((s, d) => s + Math.max(0, d.file_size), 0);

              return (
                <Card
                  key={group.group_id}
                  surface="surface-1"
                  padding="md"
                  className="space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <CoverImage
                        src={mediaUrl(`/api/v1/artwork/album/${keeper.album_id}?size=128`)}
                        alt={keeper.album_title}
                        radius="sm"
                        className="h-10 w-10 shrink-0"
                      />
                      <div className="min-w-0">
                        <p className="pd-body-md truncate font-semibold text-[var(--pd-ink-1)]">
                          {keeper.title}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {keeper.artist_name} · {group.keeper_reason}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <Badge
                        tone={group.match_kind === 'acoustic' ? 'hires' : 'neutral'}
                        icon={group.match_kind === 'acoustic' ? 'graphic_eq' : 'sell'}
                      >
                        {group.match_kind === 'acoustic'
                          ? `${Math.round(group.similarity * 100)}% Acoustic`
                          : 'Tag Match'}
                      </Badge>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="delete_outline"
                        loading={resolveMut.isPending}
                        onClick={() => resolveGroup(group)}
                      >
                        Move Lower Quality to Trash ({formatBytes(groupReclaim)})
                      </Button>
                    </div>
                  </div>

                  {/* Side-by-side Keeper vs Duplicate(s) */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {group.tracks.map((tr) => {
                      const isKeeper = tr.track_id === keeper.track_id;
                      return (
                        <button
                          key={tr.track_id}
                          type="button"
                          onClick={() =>
                            setKeeperOverrides((prev) => ({
                              ...prev,
                              [group.group_id]: tr.track_id,
                            }))
                          }
                          style={{
                            borderRadius: 'var(--r-sm)',
                            backgroundColor: isKeeper
                              ? 'var(--pd-accent-soft)'
                              : 'var(--pd-surface-2)',
                          }}
                          className="pd-press flex w-full cursor-pointer items-center justify-between gap-2.5 p-2.5 text-left transition-colors"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <Icon
                                name={isKeeper ? 'check_circle' : 'radio_button_unchecked'}
                                size={16}
                                filled={isKeeper}
                                className={
                                  isKeeper ? 'text-[var(--pd-ok-ink)]' : 'text-[var(--pd-ink-3)]'
                                }
                              />
                              <span className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {tr.album_title}
                              </span>
                            </div>
                            <p className="pd-micro pd-tabular mt-0.5 truncate text-[var(--pd-ink-2)]">
                              {studioTelemetry ? formatSpecLine(tr) : isLosslessCodec(tr.codec) ? 'Lossless' : 'Lossy'} · {formatBytes(tr.file_size)}
                              {studioTelemetry && tr.dr_score != null ? ` · DR${Math.round(tr.dr_score)}` : ''}
                            </p>
                            {studioTelemetry && (
                              <p className="pd-micro truncate text-[var(--pd-ink-3)]">
                                {tr.filename}
                              </p>
                            )}
                          </div>

                          <div className="flex shrink-0 flex-col items-end gap-1">
                            <Badge tone={isKeeper ? 'ok' : 'warn'}>
                              {isKeeper ? 'Keeper' : 'To Trash'}
                            </Badge>
                            {tr.is_recommended_keeper && !isKeeper && (
                              <span className="pd-micro text-[var(--pd-ink-3)]">Recommended</span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
