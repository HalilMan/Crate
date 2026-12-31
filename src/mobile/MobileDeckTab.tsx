import { useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { DownloadJob, ForensicsReport } from '../api/types';
import { humanizeJobError } from '../lib/jobError';
import {
  UnifiedAlbumGroup,
  type UnifiedAlbumGroupRowItem,
} from '../components/UnifiedAlbumGroup';
import { ShareHealthBar } from '../components/ShareHealthBar';
import { useConnectionStore } from '../state/connection';
import { formatSpeed, useDownloadsUiStore, useLiveDownloadJobs } from '../state/downloadsUi';
import { useOfflineQueueStore } from '../state/offlineQueue';
import { useUiPrefsStore, type PersistedDownloadsFilter } from '../state/uiPrefs';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  IconButton,
  MarqueeText,
  SearchInput,
  Segmented,
} from '../ui';
import { hapticMedium } from './mobileNative';
import { MobileSheet } from './MobileSheet';
import {
  MobileActionSheet,
  type MobileActionSheetItem,
  type MobileCertPayload,
} from './MobileSheets';
import { useLongPress } from './useLongPress';
import { usePullToRefresh } from './usePullToRefresh';

type DeckFilter = 'active' | 'action' | 'done' | 'all';

function isActiveStatus(s: DownloadJob['status']): boolean {
  return (
    s === 'queued' ||
    s === 'searching' ||
    s === 'downloading' ||
    s === 'verifying' ||
    s === 'importing'
  );
}

function isActionStatus(s: DownloadJob['status']): boolean {
  return s === 'awaiting_selection' || s === 'failed' || s === 'needs_review';
}

function jobDotColor(status: DownloadJob['status']): string {
  switch (status) {
    case 'completed':
    case 'importing':
      return 'var(--pd-ok)';
    case 'verifying':
      return 'var(--pd-hires)';
    case 'downloading':
    case 'awaiting_selection':
      return 'var(--pd-accent)';
    case 'needs_review':
      return 'var(--pd-warn)';
    case 'failed':
      return 'var(--pd-err)';
    default:
      return 'var(--pd-ink-3)';
  }
}

function jobBadgeTone(status: DownloadJob['status']): 'accent' | 'ok' | 'warn' | 'err' | 'neutral' {
  switch (status) {
    case 'completed':
    case 'importing':
      return 'ok';
    case 'downloading':
    case 'awaiting_selection':
      return 'accent';
    case 'needs_review':
      return 'warn';
    case 'failed':
      return 'err';
    default:
      return 'neutral';
  }
}

function toDeckFilter(f: PersistedDownloadsFilter): DeckFilter {
  return f === 'needs_action' ? 'action' : f;
}

function toPersistedDownloadsFilter(f: DeckFilter): PersistedDownloadsFilter {
  return f === 'action' ? 'needs_action' : f;
}

function formatJobStatus(status: DownloadJob['status'], pct: number): string {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'searching':
      return 'Searching';
    case 'downloading':
      return `${pct}%`;
    case 'verifying':
      return 'Verifying';
    case 'importing':
      return 'Importing';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'awaiting_selection':
      return 'Pick source';
    case 'needs_review':
      return 'Suspect';
    default:
      return 'Active';
  }
}

function SwipeableDeckRow({
  rightLabel,
  onSwipeRight,
  leftLabel,
  onSwipeLeft,
  children,
}: {
  rightLabel?: string;
  onSwipeRight?: () => void;
  leftLabel?: string;
  onSwipeLeft?: () => void;
  children: ReactNode;
}) {
  const [dx, setDx] = useState(0);
  const [swiping, setSwiping] = useState(false);
  const touchRef = useRef<{
    startX: number;
    startY: number;
    axis: 'none' | 'x' | 'y';
  } | null>(null);

  const THRESHOLD = 78;

  return (
    <div style={{ borderRadius: 'var(--r-lg)' }} className="relative overflow-hidden">
      <div className="pd-micro pointer-events-none absolute inset-0 flex items-center justify-between px-4">
        <span
          style={{
            borderRadius: 'var(--r-sm)',
            backgroundColor:
              dx >= THRESHOLD
                ? 'color-mix(in srgb, var(--pd-ok) 20%, transparent)'
                : 'transparent',
            color: dx >= THRESHOLD ? 'var(--pd-ok)' : 'var(--pd-ink-2)',
          }}
          className={`px-2 py-1 transition-opacity ${
            dx > 18 && rightLabel ? 'opacity-100' : 'opacity-0'
          }`}
        >
          {rightLabel}
        </span>
        <span
          style={{
            borderRadius: 'var(--r-sm)',
            backgroundColor:
              dx <= -THRESHOLD
                ? 'color-mix(in srgb, var(--pd-err) 20%, transparent)'
                : 'transparent',
            color: dx <= -THRESHOLD ? 'var(--pd-err)' : 'var(--pd-ink-2)',
          }}
          className={`px-2 py-1 transition-opacity ${
            dx < -18 && leftLabel ? 'opacity-100' : 'opacity-0'
          }`}
        >
          {leftLabel}
        </span>
      </div>
      <div
        onTouchStart={(e) => {
          const t = e.touches[0];
          if (!t) return;
          touchRef.current = { startX: t.clientX, startY: t.clientY, axis: 'none' };
          setSwiping(true);
        }}
        onTouchMove={(e) => {
          const cur = touchRef.current;
          const t = e.touches[0];
          if (!cur || !t) return;
          const rawDx = t.clientX - cur.startX;
          const rawDy = t.clientY - cur.startY;
          if (cur.axis === 'none') {
            if (Math.abs(rawDx) > 10 && Math.abs(rawDx) > Math.abs(rawDy) * 1.25) {
              cur.axis = 'x';
            } else if (Math.abs(rawDy) > 10) {
              cur.axis = 'y';
              return;
            } else {
              return;
            }
          }
          if (cur.axis !== 'x') return;
          const clamped = Math.max(leftLabel ? -112 : -18, Math.min(rightLabel ? 112 : 18, rawDx));
          setDx(clamped);
        }}
        onTouchEnd={() => {
          const cur = touchRef.current;
          touchRef.current = null;
          setSwiping(false);
          if (cur?.axis === 'x') {
            if (dx >= THRESHOLD && onSwipeRight) {
              onSwipeRight();
            } else if (dx <= -THRESHOLD && onSwipeLeft) {
              hapticMedium();
              onSwipeLeft();
            }
          }
          setDx(0);
        }}
        onTouchCancel={() => {
          touchRef.current = null;
          setSwiping(false);
          setDx(0);
        }}
        style={{
          transform: dx !== 0 ? `translateX(${dx.toFixed(1)}px)` : undefined,
          transition: swiping ? 'none' : 'transform 180ms cubic-bezier(0.2, 0.9, 0.2, 1)',
        }}
      >
        {children}
      </div>
    </div>
  );
}

function LongPressDeckCard({
  onLongPress,
  children,
}: {
  onLongPress: () => void;
  children: ReactNode;
}) {
  const { pressing, handlers, consumeLongPress } = useLongPress({
    delayMs: 450,
    onLongPress,
  });

  return (
    <div
      {...handlers}
      onClick={() => {
        consumeLongPress();
      }}
      style={{
        backgroundColor: pressing ? 'var(--pd-surface-2)' : 'var(--pd-surface-1)',
        WebkitTouchCallout: 'none',
      }}
      className="select-none space-y-2 rounded-[16px] p-3.5 transition-colors"
    >
      {children}
    </div>
  );
}

export function MobileDeckTab({
  scrollRef,
  onOpenPicker,
  onOpenCert,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  onOpenPicker: (job: DownloadJob) => void;
  onOpenCert: (cert: MobileCertPayload) => void;
}) {
  const qc = useQueryClient();
  const isOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const { data: jobs = [], refetch: refetchJobs } = useLiveDownloadJobs();
  const offlineItems = useOfflineQueueStore((s) => s.items);
  const removeOffline = useOfflineQueueStore((s) => s.removeItem);
  const flushToPc = useOfflineQueueStore((s) => s.flushToPc);

  const persistedFilter = useUiPrefsStore((s) => s.downloadsFilter);
  const setPersistedFilter = useUiPrefsStore((s) => s.setDownloadsFilter);
  const filter: DeckFilter = toDeckFilter(persistedFilter);
  const setFilter = (next: DeckFilter) => setPersistedFilter(toPersistedDownloadsFilter(next));
  const [search, setSearch] = useState('');
  const groupByAlbum = useUiPrefsStore((s) => s.tapeDeckGroupByAlbum);
  const setGroupByAlbum = useUiPrefsStore((s) => s.setTapeDeckGroupByAlbum);
  const compactGrouped = useUiPrefsStore((s) => s.downloadsCompactGrouped);
  const setCompactGrouped = useUiPrefsStore((s) => s.setDownloadsCompactGrouped);
  const collapsedGroupsList = useUiPrefsStore((s) => s.downloadsCollapsedGroups);
  const toggleDownloadsGroupCollapsed = useUiPrefsStore((s) => s.toggleDownloadsGroupCollapsed);
  const collapsedAlbumsSet = useMemo(() => new Set(collapsedGroupsList), [collapsedGroupsList]);
  const [expandedErrors, setExpandedErrors] = useState<Record<string, boolean>>({});
  const [confirmAction, setConfirmAction] = useState<
    null | 'clear_done' | 'clear_failed' | 'approve_suspect'
  >(null);
  const [menuTarget, setMenuTarget] = useState<{
    title: string;
    subtitle?: string;
    coverUrl?: string | null;
    actions: MobileActionSheetItem[];
  } | null>(null);

  const ptr = usePullToRefresh(scrollRef, async () => {
    await refetchJobs();
  });

  const pushToast = useDownloadsUiStore((s) => s.pushToast);

  const invalidateAllAfterImportChange = () => {
    qc.invalidateQueries({ queryKey: ['downloads'] });
    qc.invalidateQueries({ queryKey: ['library'] });
    qc.invalidateQueries({ queryKey: ['catalog'] });
    qc.invalidateQueries({ queryKey: ['missing'] });
    qc.invalidateQueries({ queryKey: ['audit'] });
  };

  const retryMut = useMutation({
    mutationFn: (id: string) => api.retryJob(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
    onError: (err: Error) =>
      pushToast({ title: 'Retry failed', subtitle: err.message, tone: 'error' }),
  });
  const nextPeerMut = useMutation({
    mutationFn: (id: string) => api.selectJobCandidate(id, { next_best: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
    onError: (err: Error) =>
      pushToast({ title: 'Could not switch peer', subtitle: err.message, tone: 'error' }),
  });
  const approveMut = useMutation({
    mutationFn: (id: string) => api.approveSuspectJob(id),
    onSuccess: invalidateAllAfterImportChange,
    onError: (err: Error) =>
      pushToast({ title: 'Approve failed', subtitle: err.message, tone: 'error' }),
  });
  const approveAllSuspectMut = useMutation({
    mutationFn: () => api.approveAllSuspectJobs(),
    onSuccess: invalidateAllAfterImportChange,
    onError: (err: Error) =>
      pushToast({ title: 'Approve all failed', subtitle: err.message, tone: 'error' }),
  });
  const trashRepickMut = useMutation({
    mutationFn: (id: string) => api.trashAndRepickJob(id),
    onSuccess: (updated) => {
      invalidateAllAfterImportChange();
      onOpenPicker(updated);
    },
    onError: (err: Error) =>
      pushToast({ title: 'Trash & repick failed', subtitle: err.message, tone: 'error' }),
  });
  const cancelMut = useMutation({
    mutationFn: (id: string) => api.cancelJob(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
    onError: (err: Error) =>
      pushToast({ title: 'Cancel failed', subtitle: err.message, tone: 'error' }),
  });
  const retryFailedMut = useMutation({
    mutationFn: () => api.retryFailedJobs(),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
    onError: (err: Error) =>
      pushToast({ title: 'Retry failed', subtitle: err.message, tone: 'error' }),
  });
  const clearDoneMut = useMutation({
    mutationFn: () => api.clearCompletedJobs(),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
    onError: (err: Error) =>
      pushToast({ title: 'Clear completed failed', subtitle: err.message, tone: 'error' }),
  });
  const clearFailedMut = useMutation({
    mutationFn: () => api.clearFailedJobs(),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
    onError: (err: Error) =>
      pushToast({ title: 'Clear failed jobs error', subtitle: err.message, tone: 'error' }),
  });

  const counts = useMemo(() => {
    let active = 0;
    let action = 0;
    let done = 0;
    let suspect = 0;
    let failed = 0;
    for (const j of jobs) {
      if (isActiveStatus(j.status)) active++;
      else if (isActionStatus(j.status)) action++;
      else if (j.status === 'completed') done++;
      if (j.status === 'needs_review') suspect++;
      if (j.status === 'failed') failed++;
    }
    return { all: jobs.length, active, action, done, suspect, failed };
  }, [jobs]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return jobs.filter((j) => {
      if (filter === 'active' && !isActiveStatus(j.status)) return false;
      if (filter === 'action' && !isActionStatus(j.status)) return false;
      if (filter === 'done' && j.status !== 'completed') return false;
      if (!q) return true;
      return (
        j.target_track.toLowerCase().includes(q) ||
        j.target_artist.toLowerCase().includes(q) ||
        j.target_album.toLowerCase().includes(q) ||
        (studioTelemetry && (j.chosen_peer ?? '').toLowerCase().includes(q))
      );
    });
  }, [jobs, filter, search, studioTelemetry]);

  const grouped = useMemo(() => {
    if (!groupByAlbum) return null;
    const map = new Map<
      string,
      {
        artist: string;
        album: string;
        coverUrl: string | null;
        items: DownloadJob[];
        completed: number;
        totalSpeedBps: number;
        avgProgress: number;
        suspectIds: string[];
        retryIds: string[];
        cancellableIds: string[];
      }
    >();
    for (const j of filtered) {
      const key = `${j.target_artist.trim().toLowerCase()}::${j.target_album.trim().toLowerCase()}`;
      let grp = map.get(key);
      if (!grp) {
        grp = {
          artist: j.target_artist,
          album: j.target_album,
          coverUrl: j.cover_url ?? null,
          items: [],
          completed: 0,
          totalSpeedBps: 0,
          avgProgress: 0,
          suspectIds: [],
          retryIds: [],
          cancellableIds: [],
        };
        map.set(key, grp);
      }
      if (!grp.coverUrl && j.cover_url) grp.coverUrl = j.cover_url;
      grp.items.push(j);
      if (j.status === 'completed') grp.completed++;
      if (isActiveStatus(j.status)) grp.totalSpeedBps += j.speed_bps || 0;
      if (j.status === 'needs_review') grp.suspectIds.push(j.id);
      if (j.status === 'failed' || j.status === 'awaiting_selection') grp.retryIds.push(j.id);
      if (j.status !== 'completed') grp.cancellableIds.push(j.id);
    }
    for (const grp of map.values()) {
      const sum = grp.items.reduce(
        (acc, it) =>
          acc + (it.status === 'completed' ? 100 : Math.max(0, Math.min(100, it.progress || 0))),
        0,
      );
      grp.avgProgress = grp.items.length ? sum / grp.items.length : 0;
    }
    return Array.from(map.entries());
  }, [filtered, groupByAlbum]);

  const hasBulkActions =
    isOnline && (counts.suspect > 0 || counts.action > 0 || counts.failed > 0 || counts.done > 0);

  const openBulkMenu = () => {
    const actions: MobileActionSheetItem[] = [];
    if (counts.suspect > 0) {
      actions.push({
        label: `Approve Suspect (${counts.suspect})`,
        icon: 'check_circle',
        onSelect: () => setConfirmAction('approve_suspect'),
      });
    }
    if (counts.action > 0) {
      actions.push({
        label: 'Retry Failed & Pending',
        icon: 'refresh',
        onSelect: () => retryFailedMut.mutate(),
      });
    }
    if (counts.failed > 0) {
      actions.push({
        label: `Clear Failed (${counts.failed})`,
        icon: 'delete',
        destructive: true,
        onSelect: () => setConfirmAction('clear_failed'),
      });
    }
    if (counts.done > 0) {
      actions.push({
        label: `Clear Done (${counts.done})`,
        icon: 'done_all',
        destructive: true,
        onSelect: () => setConfirmAction('clear_done'),
      });
    }
    setMenuTarget({
      title: 'Queue Actions',
      subtitle: `${counts.all} total jobs`,
      actions,
    });
  };

  const renderJobCard = (j: DownloadJob) => {
    const pct = Math.max(0, Math.min(100, Math.round(j.progress || 0)));
    let report: ForensicsReport | null = null;
    if (j.forensics_json) {
      try {
        report = JSON.parse(j.forensics_json) as ForensicsReport;
      } catch {
        report = null;
      }
    }

    const isRetryable = j.status === 'failed' || j.status === 'awaiting_selection';
    const canNext = j.status !== 'completed' && !isRetryable;

    const openJobMenu = () => {
      const actions: MobileActionSheetItem[] = [];
      if (report) {
        actions.push({
          label: 'Mastering Details',
          icon: 'verified',
          onSelect: () =>
            onOpenCert({
              title: j.target_track,
              artist: j.target_artist,
              album: j.target_album,
              peerSource: j.chosen_peer,
              report: report!,
            }),
        });
      }
      if (j.status !== 'completed') {
        actions.push({
          label: 'Pick Soulseek Source',
          icon: 'tune',
          onSelect: () => onOpenPicker(j),
        });
        actions.push({
          label: 'Try Next Peer',
          icon: 'skip_next',
          onSelect: () => nextPeerMut.mutate(j.id),
        });
      }
      if (isRetryable) {
        actions.push({
          label: 'Retry Download',
          icon: 'refresh',
          onSelect: () => retryMut.mutate(j.id),
        });
      }
      if (j.status === 'needs_review') {
        actions.push({
          label: 'Approve & Keep',
          icon: 'check_circle',
          onSelect: () => approveMut.mutate(j.id),
        });
      }
      if (j.status === 'completed') {
        actions.push({
          label: 'Wrong Song? Trash & Re-Pick',
          icon: 'delete',
          destructive: true,
          onSelect: () => trashRepickMut.mutate(j.id),
        });
      }
      actions.push({
        label: j.status === 'completed' ? 'Dismiss Job' : 'Cancel & Remove',
        icon: 'close',
        destructive: true,
        onSelect: () => cancelMut.mutate(j.id),
      });
      setMenuTarget({
        title: j.target_track,
        subtitle: `${j.target_artist} · ${formatJobStatus(j.status, pct)}`,
        coverUrl: j.cover_url ?? null,
        actions,
      });
    };

    // Single calm 44x44 icon action on the right; hold card (450ms / context menu) for full action sheet
    let primaryAction: ReactNode;
    if (j.status === 'needs_review') {
      primaryAction = (
        <IconButton
          icon="check_circle"
          size="lg"
          variant="ghost"
          pill
          style={{
            backgroundColor: 'color-mix(in srgb, var(--pd-ok) 15%, transparent)',
            color: 'var(--pd-ok)',
          }}
          onClick={() => approveMut.mutate(j.id)}
          label={`Approve ${j.target_track}`}
        />
      );
    } else if (j.status === 'awaiting_selection') {
      primaryAction = (
        <IconButton
          icon="tune"
          size="lg"
          variant="ghost"
          pill
          style={{
            backgroundColor: 'var(--pd-accent-soft)',
            color: 'var(--pd-accent)',
          }}
          onClick={() => onOpenPicker(j)}
          label={`Pick source for ${j.target_track}`}
        />
      );
    } else if (j.status === 'failed') {
      primaryAction = (
        <IconButton
          icon="refresh"
          size="lg"
          variant="secondary"
          pill
          disabled={retryMut.isPending}
          onClick={() => retryMut.mutate(j.id)}
          label={`Retry ${j.target_track}`}
        />
      );
    } else if (j.status === 'completed' && report) {
      primaryAction = (
        <IconButton
          icon="verified"
          size="lg"
          variant="secondary"
          pill
          onClick={() =>
            onOpenCert({
              title: j.target_track,
              artist: j.target_artist,
              album: j.target_album,
              peerSource: j.chosen_peer,
              report: report!,
            })
          }
          label="Inspect mastering certificate"
        />
      );
    } else if (j.status === 'completed') {
      primaryAction = (
        <IconButton
          icon="swap_horiz"
          size="lg"
          variant="secondary"
          pill
          onClick={openJobMenu}
          label={`Actions for ${j.target_track}`}
        />
      );
    } else {
      primaryAction = (
        <IconButton
          icon="tune"
          size="lg"
          variant="secondary"
          pill
          onClick={() => onOpenPicker(j)}
          label="Pick source"
        />
      );
    }

    const statusLabel = formatJobStatus(j.status, pct);
    const errInfo = j.error_msg
      ? humanizeJobError(j.error_msg, j.status, {
          studioTelemetry,
          chosenPeer: j.chosen_peer,
        })
      : null;
    const isErrExpanded = !!expandedErrors[j.id];
    const isSuspect = j.status === 'needs_review';
    const showErrSummary =
      errInfo && errInfo.summary.toLowerCase() !== statusLabel.toLowerCase() ? errInfo : null;

    return (
      <SwipeableDeckRow
        key={j.id}
        rightLabel={isRetryable ? 'Retry' : canNext ? 'Next Peer' : undefined}
        onSwipeRight={
          isRetryable
            ? () => retryMut.mutate(j.id)
            : canNext
              ? () => nextPeerMut.mutate(j.id)
              : undefined
        }
        leftLabel="Remove"
        onSwipeLeft={() => cancelMut.mutate(j.id)}
      >
        <LongPressDeckCard onLongPress={openJobMenu}>
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1 space-y-0.5">
              <MarqueeText
                as="p"
                className="pd-body-md min-w-0 font-medium text-[var(--pd-ink-1)]"
              >
                {j.target_track}
              </MarqueeText>
              <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                {j.target_artist} · {j.target_album}
              </p>
              {studioTelemetry &&
                j.chosen_peer &&
                (!showErrSummary ||
                  !showErrSummary.summary.toLowerCase().includes(j.chosen_peer.toLowerCase())) && (
                  <p className="pd-micro pd-tabular truncate text-[var(--pd-ink-3)]">
                    Peer: {j.chosen_peer}
                  </p>
                )}
            </div>

            <div
              data-longpress-ignore="true"
              onClick={(e) => e.stopPropagation()}
              className="flex shrink-0 items-center gap-2"
            >
              <Badge
                tone={
                  j.status === 'completed'
                    ? 'ok'
                    : j.status === 'failed'
                      ? 'err'
                      : j.status === 'needs_review' || j.status === 'awaiting_selection'
                        ? 'warn'
                        : 'neutral'
                }
                className="shrink-0"
              >
                {statusLabel}
              </Badge>
              {primaryAction}
            </div>
          </div>

          {j.status === 'downloading' && (
            <div className="flex items-center gap-2">
              <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--pd-surface-3)]">
                <div
                  className="h-full rounded-full bg-[var(--pd-accent)] transition-[width] duration-200"
                  style={{ width: `${Math.max(4, pct)}%` }}
                />
              </div>
              {studioTelemetry && j.speed_bps > 0 && (
                <span className="pd-micro pd-tabular text-[var(--pd-ok)]">
                  {formatSpeed(j.speed_bps)}
                </span>
              )}
            </div>
          )}

          {showErrSummary && (
            <div
              data-longpress-ignore="true"
              onClick={(e) => e.stopPropagation()}
              className="space-y-1.5"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <Icon
                  name={isSuspect ? 'warning' : 'error'}
                  size={15}
                  className={
                    isSuspect
                      ? 'shrink-0 text-[var(--pd-warn)]'
                      : 'shrink-0 text-[var(--pd-err)]'
                  }
                />
                <span className="pd-caption text-[var(--pd-ink-2)]">{showErrSummary.summary}</span>
                {showErrSummary.showDetails && (
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedErrors((prev) => ({ ...prev, [j.id]: !prev[j.id] }))
                    }
                    className="pd-caption -my-2 inline-flex min-h-[44px] items-center px-1.5 font-medium text-[var(--pd-ink-3)] underline decoration-[var(--pd-hairline-strong)] underline-offset-2 active:text-[var(--pd-ink-1)]"
                  >
                    {isErrExpanded ? 'Hide details' : 'Details'}
                  </button>
                )}
              </div>
              {showErrSummary.showDetails && isErrExpanded && (
                <p
                  style={{
                    backgroundColor: 'var(--pd-surface-2)',
                    borderRadius: 'var(--r-sm)',
                  }}
                  className="selectable pd-tabular break-all px-2.5 py-1.5 text-[11px] leading-snug text-[var(--pd-ink-2)]"
                >
                  {showErrSummary.raw}
                </p>
              )}
            </div>
          )}
        </LongPressDeckCard>
      </SwipeableDeckRow>
    );
  };

  return (
    <div {...ptr.handlers} className="space-y-3">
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

      {/* Offline Queue Block */}
      {offlineItems.length > 0 && (
        <Card
          radius="lg"
          padding="sm"
          style={{
            border: '1px solid color-mix(in srgb, var(--pd-warn) 35%, transparent)',
          }}
          className="space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <Badge tone="warn" icon="cloud_off">
              Offline Queue ({offlineItems.length})
            </Badge>
            {isOnline && (
              <Button variant="primary" size="lg" onClick={() => void flushToPc()}>
                Push to PC
              </Button>
            )}
          </div>
          <div className="space-y-1.5">
            {offlineItems.map((it) => (
              <div
                key={it.id}
                style={{ borderRadius: 'var(--r-md)', backgroundColor: 'var(--pd-surface-0)' }}
                className="flex min-h-[52px] items-center justify-between gap-2 px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                    {it.input.target_track}
                  </p>
                  <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                    {it.input.target_artist} · {it.input.target_album}
                  </p>
                </div>
                <IconButton
                  icon="close"
                  size="lg"
                  variant="ghost"
                  pill
                  onClick={() => {
                    hapticMedium();
                    void removeOffline(it.id);
                  }}
                  label="Remove offline item"
                />
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Calm collapsible Share Health & Port Status Bar */}
      <ShareHealthBar compact />

      {/* Clean 2-Row Toolbar (fits 328px cleanly with zero right-edge cutoff or tab truncation) */}
      <div className="space-y-2.5">
        <Segmented<DeckFilter>
          size="lg"
          fullWidth
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All' },
            { value: 'active', label: 'Active' },
            { value: 'action', label: 'Issues' },
            { value: 'done', label: 'Done' },
          ]}
        />

        <div className="flex w-full min-w-0 items-center gap-2">
          <SearchInput
            size="lg"
            value={search}
            onValueChange={setSearch}
            placeholder={studioTelemetry ? 'Filter track or peer' : 'Filter tracks or albums'}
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
              aria-label="Group by album"
              aria-pressed={groupByAlbum}
              onClick={() => setGroupByAlbum(!groupByAlbum)}
              style={{
                backgroundColor: groupByAlbum ? 'var(--pd-accent-soft)' : 'transparent',
                color: groupByAlbum ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
              }}
              className="pd-press inline-flex h-full w-11 items-center justify-center transition-colors hover:text-[var(--pd-ink-1)]"
            >
              <Icon name="layers" size={20} filled={groupByAlbum} />
            </button>
            {groupByAlbum && (
              <>
                <span aria-hidden="true" className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]" />
                <button
                  type="button"
                  aria-label={compactGrouped ? 'Standard Grouped' : 'Compact Grouped'}
                  aria-pressed={compactGrouped}
                  onClick={() => setCompactGrouped(!compactGrouped)}
                  style={{
                    backgroundColor: compactGrouped ? 'var(--pd-accent-soft)' : 'transparent',
                    color: compactGrouped ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                  }}
                  className="pd-press inline-flex h-full w-11 items-center justify-center transition-colors hover:text-[var(--pd-ink-1)]"
                >
                  <Icon
                    name={compactGrouped ? 'view_headline' : 'view_agenda'}
                    size={20}
                    filled={compactGrouped}
                  />
                </button>
              </>
            )}
            <span aria-hidden="true" className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]" />
            <button
              type="button"
              aria-label="Queue actions"
              disabled={!hasBulkActions}
              onClick={openBulkMenu}
              className="pd-press inline-flex h-full w-11 items-center justify-center text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name="more_vert" size={20} />
            </button>
          </div>
        </div>
      </div>

      {/* Transfers List */}
      {!isOnline ? (
        <EmptyState
          icon="cloud_off"
          title="PC Offline"
          description="Live transfers appear when your PC wakes up."
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon="download"
          title="No jobs in this view"
          description="Queue tracks from Search or Library to start downloading."
        />
      ) : grouped ? (
        <div className="space-y-3">
          {grouped.map(([key, grp]) => {
            const isCollapsed = collapsedAlbumsSet.has(key);
            const pct = Math.max(0, Math.min(100, Math.round(grp.avgProgress)));
            const completedIds = grp.items
              .filter((it) => it.status === 'completed')
              .map((it) => it.id);
            const groupSubtitle = `${grp.artist || 'Various'} · ${grp.completed}/${grp.items.length} (${pct}%)${
              studioTelemetry && grp.totalSpeedBps > 0
                ? ` · ${formatSpeed(grp.totalSpeedBps)}`
                : ''
            }`;

            const rows: UnifiedAlbumGroupRowItem[] = grp.items.map((j) => {
              const jobPct = Math.max(0, Math.min(100, Math.round(j.progress || 0)));
              let report: ForensicsReport | null = null;
              if (j.forensics_json) {
                try {
                  report = JSON.parse(j.forensics_json) as ForensicsReport;
                } catch {
                  report = null;
                }
              }
              const isRetryable = j.status === 'failed' || j.status === 'awaiting_selection';
              const canNext = j.status !== 'completed' && !isRetryable;
              const isSuspect = j.status === 'needs_review';
              const showErrSummary = j.error_msg
                ? humanizeJobError(j.error_msg, j.status, {
                    studioTelemetry,
                    chosenPeer: j.chosen_peer,
                  })
                : null;

              const openJobMenu = () => {
                const actions: MobileActionSheetItem[] = [];
                if (report) {
                  actions.push({
                    label: 'Mastering Details',
                    icon: 'verified',
                    onSelect: () =>
                      onOpenCert({
                        title: j.target_track,
                        artist: j.target_artist,
                        album: j.target_album,
                        peerSource: j.chosen_peer,
                        report: report!,
                      }),
                  });
                }
                if (j.status === 'needs_review') {
                  actions.push({
                    label: 'Approve & Import',
                    icon: 'check_circle',
                    onSelect: () => approveMut.mutate(j.id),
                  });
                }
                if (isRetryable || j.status === 'needs_review') {
                  actions.push({
                    label: 'Retry Download',
                    icon: 'refresh',
                    onSelect: () => retryMut.mutate(j.id),
                  });
                }
                if (j.status !== 'completed') {
                  actions.push({
                    label: 'Pick Soulseek Source',
                    icon: 'tune',
                    onSelect: () => onOpenPicker(j),
                  });
                  if (canNext) {
                    actions.push({
                      label: 'Switch to Next Peer',
                      icon: 'skip_next',
                      onSelect: () => nextPeerMut.mutate(j.id),
                    });
                  }
                } else {
                  actions.push({
                    label: 'Trash & Repick Source',
                    icon: 'refresh',
                    onSelect: () => trashRepickMut.mutate(j.id),
                  });
                }
                actions.push({
                  label: j.status === 'completed' ? 'Remove from List' : 'Cancel Download',
                  icon: 'delete',
                  destructive: true,
                  onSelect: () => {
                    hapticMedium();
                    cancelMut.mutate(j.id);
                  },
                });
                setMenuTarget({
                  title: j.target_track,
                  subtitle: `${j.target_artist}${j.target_album ? ` · ${j.target_album}` : ''}`,
                  coverUrl: j.cover_url,
                  actions,
                });
              };

              const primaryAction =
                j.status === 'needs_review' ? (
                  <IconButton
                    icon="check_circle"
                    size="lg"
                    variant="secondary"
                    pill
                    label={`Approve ${j.target_track}`}
                    onClick={() => approveMut.mutate(j.id)}
                  />
                ) : j.status === 'failed' ? (
                  <IconButton
                    icon="refresh"
                    size="lg"
                    variant="secondary"
                    pill
                    label={`Retry ${j.target_track}`}
                    onClick={() => retryMut.mutate(j.id)}
                  />
                ) : j.status === 'awaiting_selection' ? (
                  <IconButton
                    icon="tune"
                    size="lg"
                    variant="secondary"
                    pill
                    label={`Pick source for ${j.target_track}`}
                    onClick={() => onOpenPicker(j)}
                  />
                ) : j.status === 'completed' && report ? (
                  <IconButton
                    icon="verified"
                    size="lg"
                    variant="secondary"
                    pill
                    label={`Mastering details for ${j.target_track}`}
                    onClick={() =>
                      onOpenCert({
                        title: j.target_track,
                        artist: j.target_artist,
                        album: j.target_album,
                        peerSource: j.chosen_peer,
                        report: report!,
                      })
                    }
                  />
                ) : (
                  <IconButton
                    icon="tune"
                    size="lg"
                    variant="secondary"
                    pill
                    label={`Source options for ${j.target_track}`}
                    onClick={() => onOpenPicker(j)}
                  />
                );

              return {
                id: j.id,
                trackNumber: j.target_track_number,
                statusDotColor: jobDotColor(j.status),
                coverUrl: j.cover_url ?? grp.coverUrl,
                title: j.target_track,
                subtitle: j.target_artist,
                telemetry:
                  studioTelemetry && j.status === 'downloading' && j.speed_bps > 0
                    ? `${jobPct}% · ${formatSpeed(j.speed_bps)}`
                    : null,
                errorSlot: showErrSummary ? (
                  <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                    {showErrSummary.summary}
                  </p>
                ) : null,
                statusSlot: (
                  <Badge tone={jobBadgeTone(j.status)}>{formatJobStatus(j.status, jobPct)}</Badge>
                ),
                actionSlot: primaryAction,
                progressPct: j.status === 'downloading' ? jobPct : null,
                progressColor: isSuspect ? 'var(--pd-warn)' : 'var(--pd-accent)',
                renderWrapper: (children) => (
                  <LongPressDeckCard onLongPress={openJobMenu}>
                    {children}
                  </LongPressDeckCard>
                ),
              };
            });

            return (
              <UnifiedAlbumGroup
                key={key}
                mobile
                title={grp.album || 'Singles'}
                subtitle={groupSubtitle}
                coverUrl={grp.coverUrl}
                expanded={!isCollapsed}
                onToggleExpand={() => toggleDownloadsGroupCollapsed(key)}
                density={compactGrouped ? 'compact' : 'standard'}
                rows={rows}
                headerRight={
                  grp.cancellableIds.length === 0 && completedIds.length > 0 ? (
                    <IconButton
                      icon="done_all"
                      size="lg"
                      variant="secondary"
                      pill
                      label={`Clear ${grp.album || 'completed group'}`}
                      onClick={async () => {
                        await Promise.all(completedIds.map((id) => api.cancelJob(id)));
                        qc.invalidateQueries({ queryKey: ['downloads'] });
                      }}
                    />
                  ) : grp.suspectIds.length > 0 ? (
                    <IconButton
                      icon="check_circle"
                      size="lg"
                      variant="secondary"
                      pill
                      label={`Approve ${grp.suspectIds.length} suspect tracks`}
                      onClick={async () => {
                        await Promise.all(grp.suspectIds.map((id) => api.approveSuspectJob(id)));
                        qc.invalidateQueries({ queryKey: ['downloads'] });
                        qc.invalidateQueries({ queryKey: ['library'] });
                        qc.invalidateQueries({ queryKey: ['missing'] });
                      }}
                    />
                  ) : grp.retryIds.length > 0 ? (
                    <IconButton
                      icon="refresh"
                      size="lg"
                      variant="secondary"
                      pill
                      label={`Retry ${grp.retryIds.length} failed tracks`}
                      onClick={async () => {
                        await Promise.all(grp.retryIds.map((id) => api.retryJob(id)));
                        qc.invalidateQueries({ queryKey: ['downloads'] });
                      }}
                    />
                  ) : null
                }
              />
            );
          })}
        </div>
      ) : (
        <div className="space-y-2.5">{filtered.map(renderJobCard)}</div>
      )}

      <MobileActionSheet
        open={Boolean(menuTarget)}
        onClose={() => setMenuTarget(null)}
        title={menuTarget?.title ?? ''}
        subtitle={menuTarget?.subtitle}
        coverUrl={menuTarget?.coverUrl}
        actions={menuTarget?.actions ?? []}
      />

      <MobileSheet
        open={confirmAction !== null}
        onClose={() => setConfirmAction(null)}
        title={
          confirmAction === 'clear_done'
            ? `Clear ${counts.done} completed ${counts.done === 1 ? 'job' : 'jobs'}?`
            : confirmAction === 'clear_failed'
              ? `Clear ${counts.failed} failed ${counts.failed === 1 ? 'job' : 'jobs'}?`
              : `Approve ${counts.suspect} suspect ${counts.suspect === 1 ? 'file' : 'files'}?`
        }
        subtitle={
          confirmAction === 'approve_suspect'
            ? 'Spectral verification flagged these files'
            : 'This removes them from the Downloads queue'
        }
      >
        <div className="space-y-4">
          <p className="pd-body-sm text-[var(--pd-ink-2)]">
            {confirmAction === 'clear_done'
              ? 'This removes completed jobs from your Downloads list. Your imported audio files stay safely in your library.'
              : confirmAction === 'clear_failed'
                ? 'This removes all failed jobs from your Downloads list so you can start with a clean queue.'
                : 'These downloads failed spectral verification and may be upsampled or transcoded. Importing them anyway will add them to your library.'}
          </p>
          <div className="grid grid-cols-2 gap-2.5">
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              onClick={() => setConfirmAction(null)}
            >
              Cancel
            </Button>
            <Button
              variant={confirmAction === 'approve_suspect' ? 'primary' : 'danger'}
              size="lg"
              fullWidth
              loading={
                clearDoneMut.isPending ||
                clearFailedMut.isPending ||
                approveAllSuspectMut.isPending
              }
              onClick={() => {
                hapticMedium();
                const action = confirmAction;
                setConfirmAction(null);
                if (action === 'clear_done') clearDoneMut.mutate();
                else if (action === 'clear_failed') clearFailedMut.mutate();
                else if (action === 'approve_suspect') approveAllSuspectMut.mutate();
              }}
            >
              {confirmAction === 'clear_done'
                ? 'Clear Done'
                : confirmAction === 'clear_failed'
                  ? 'Clear Failed'
                  : 'Approve & Import'}
            </Button>
          </div>
        </div>
      </MobileSheet>
    </div>
  );
}
