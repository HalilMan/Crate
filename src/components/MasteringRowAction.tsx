import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { DownloadJob } from '../api/types';
import { formatSpeed, useDownloadsUiStore } from '../state/downloadsUi';
import { useUiPrefsStore } from '../state/uiPrefs';
import { Badge, Icon, IconButton } from '../ui';
import { useCandidatePickerStore } from '../state/candidatePicker';

const COMPACT_ROW_BTN_CLASS =
  'pd-press pd-btn-secondary inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 px-3 text-[12px] font-medium text-[var(--pd-ink-1)] whitespace-nowrap transition-[background-color,filter,transform] disabled:cursor-not-allowed disabled:opacity-45';

/**
 * Single decluttered action control for Desktop Mastering track rows.
 * Renders at most ONE primary action (`Replace` or `Upgrade`) when idle,
 * transitioning cleanly to inline download progress + cancel when active.
 */
export function MasteringRowAction({
  kind,
  job,
  optimisticQueued = false,
  compact = false,
  onAction,
  onInspectCert,
}: {
  kind: 'corrupted' | 'suspect' | 'lossy';
  job?: DownloadJob;
  optimisticQueued?: boolean;
  compact?: boolean;
  onAction: () => void;
  onInspectCert: () => void;
}) {
  const qc = useQueryClient();
  const openPicker = useCandidatePickerStore((s) => s.openPicker);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);

  const cancelMut = useMutation({
    mutationFn: (id: string) => api.cancelJob(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
    onError: (err) =>
      pushToast({ title: 'Cancel failed', subtitle: (err as Error).message, tone: 'error' }),
  });

  const retryMut = useMutation({
    mutationFn: (id: string) => api.retryJob(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
  });

  const renderMicro = (
    icon: string,
    label: string,
    onClick: () => void,
    opts?: { disabled?: boolean; tone?: 'accent' | 'ok' | 'warn'; spin?: boolean },
  ) => (
    <button
      type="button"
      disabled={opts?.disabled}
      aria-label={label}
      data-pd-tooltip={label}
      data-tone={opts?.tone}
      onClick={onClick}
      className="pd-press pd-micro-action"
    >
      <Icon name={icon} size={16} className={opts?.spin ? 'animate-spin' : undefined} />
    </button>
  );

  if (job?.status === 'completed') {
    return (
      <Badge tone="ok" icon="check">
        Verified
      </Badge>
    );
  }

  if (!job && optimisticQueued) {
    return (
      <span
        style={{
          height: compact ? '24px' : 'var(--pd-h-sm)',
          borderRadius: 'var(--r-sm)',
          backgroundColor: 'var(--pd-surface-3)',
          color: 'var(--pd-ink-2)',
        }}
        className={`${compact ? 'pd-micro px-2' : 'pd-caption px-2.5'} pd-tabular inline-flex shrink-0 items-center gap-1.5`}
      >
        <Icon name="progress_activity" size={compact ? 14 : 15} className="animate-spin text-[var(--pd-accent)]" />
        Queued
      </span>
    );
  }

  if (job && (job.status === 'queued' || job.status === 'searching')) {
    return (
      <div className="flex shrink-0 items-center gap-1.5">
        <span
          style={{
            height: compact ? '24px' : 'var(--pd-h-sm)',
            borderRadius: 'var(--r-sm)',
            backgroundColor: 'var(--pd-surface-3)',
            color: 'var(--pd-ink-1)',
          }}
          className={`${compact ? 'pd-micro px-2' : 'pd-caption px-2.5'} inline-flex items-center gap-1.5`}
        >
          <Icon
            name="progress_activity"
            size={compact ? 14 : 15}
            className="animate-spin text-[var(--pd-accent)]"
          />
          {job.status === 'searching' ? 'Searching' : 'Queued'}
        </span>
        {compact ? (
          renderMicro('close', 'Cancel download', () => cancelMut.mutate(job.id), {
            disabled: cancelMut.isPending,
          })
        ) : (
          <IconButton
            size="sm"
            variant="ghost"
            icon="close"
            label="Cancel download"
            disabled={cancelMut.isPending}
            style={{ height: 'var(--pd-h-sm)', width: 'var(--pd-h-sm)', borderRadius: 'var(--r-sm)' }}
            onClick={() => cancelMut.mutate(job.id)}
          />
        )}
      </div>
    );
  }

  if (job?.status === 'downloading') {
    const pct = Math.min(100, Math.max(0, Math.round(job.progress || 0)));
    const rightLabel =
      studioTelemetry && job.speed_bps > 0 ? formatSpeed(job.speed_bps) : 'Downloading';
    return (
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => openPicker(job)}
          aria-label={`Downloading ${pct}%, click to pick source`}
          data-pd-tooltip="Click to change Soulseek source"
          style={{
            height: compact ? '24px' : 'var(--pd-h-sm)',
            borderRadius: 'var(--r-sm)',
            backgroundColor: 'var(--pd-surface-3)',
          }}
          className="pd-press flex min-w-[126px] cursor-pointer flex-col justify-center px-2.5 text-left transition-colors hover:brightness-110"
        >
          <div className="pd-micro pd-tabular flex items-center justify-between gap-2">
            <span className="text-[var(--pd-ink-1)]">{pct}%</span>
            <span className="truncate text-[var(--pd-ink-2)]">{rightLabel}</span>
          </div>
          <div
            style={{ backgroundColor: 'var(--pd-hairline-strong)' }}
            className="mt-0.5 h-1 w-full overflow-hidden rounded-full"
          >
            <div
              style={{
                width: `${Math.max(4, pct)}%`,
                backgroundColor: 'var(--pd-accent)',
              }}
              className="h-full rounded-full transition-[width] duration-200"
            />
          </div>
        </button>
        {compact ? (
          renderMicro('close', 'Cancel download', () => cancelMut.mutate(job.id), {
            disabled: cancelMut.isPending,
          })
        ) : (
          <IconButton
            size="sm"
            variant="ghost"
            icon="close"
            label="Cancel download"
            disabled={cancelMut.isPending}
            style={{ height: 'var(--pd-h-sm)', width: 'var(--pd-h-sm)', borderRadius: 'var(--r-sm)' }}
            onClick={() => cancelMut.mutate(job.id)}
          />
        )}
      </div>
    );
  }

  if (job?.status === 'verifying' || job?.status === 'importing') {
    const isImporting = job.status === 'importing';
    return (
      <span
        style={{
          height: compact ? '24px' : 'var(--pd-h-sm)',
          borderRadius: 'var(--r-sm)',
          backgroundColor: isImporting
            ? 'color-mix(in srgb, var(--pd-ok) 12%, transparent)'
            : 'color-mix(in srgb, var(--pd-hires) 12%, transparent)',
          color: isImporting ? 'var(--pd-ok-ink)' : 'var(--pd-hires)',
        }}
        className={`${compact ? 'pd-micro px-2' : 'pd-caption px-2.5'} inline-flex shrink-0 items-center gap-1.5`}
      >
        <Icon name="progress_activity" size={compact ? 14 : 15} className="animate-spin" />
        {isImporting ? 'Importing' : 'Verifying'}
      </span>
    );
  }

  if (job?.status === 'awaiting_selection') {
    if (compact) {
      return renderMicro('tune', 'Pick Soulseek source', () => openPicker(job));
    }
    return (
      <button
        type="button"
        style={{ borderRadius: 'var(--r-sm)' }}
        className={COMPACT_ROW_BTN_CLASS}
        onClick={() => openPicker(job)}
      >
        <Icon name="tune" size={16} />
        <span>Pick Source</span>
      </button>
    );
  }

  if (job?.status === 'needs_review') {
    if (compact) {
      return renderMicro('warning', 'Review quality details', onInspectCert, { tone: 'warn' });
    }
    return (
      <button
        type="button"
        style={{ borderRadius: 'var(--r-sm)' }}
        className={COMPACT_ROW_BTN_CLASS}
        onClick={onInspectCert}
      >
        <Icon name="warning" size={16} />
        <span>Review</span>
      </button>
    );
  }

  if (job?.status === 'failed') {
    if (compact) {
      return renderMicro(
        retryMut.isPending ? 'progress_activity' : 'refresh',
        'Retry automatic search',
        () => retryMut.mutate(job.id),
        { disabled: retryMut.isPending, spin: retryMut.isPending },
      );
    }
    return (
      <button
        type="button"
        disabled={retryMut.isPending}
        style={{ borderRadius: 'var(--r-sm)' }}
        className={COMPACT_ROW_BTN_CLASS}
        onClick={() => retryMut.mutate(job.id)}
      >
        <Icon
          name={retryMut.isPending ? 'progress_activity' : 'refresh'}
          size={16}
          className={retryMut.isPending ? 'animate-spin' : undefined}
        />
        <span>Retry</span>
      </button>
    );
  }

  if (compact) {
    return renderMicro(
      kind === 'lossy' ? 'upgrade' : 'swap_horiz',
      kind === 'lossy' ? 'Upgrade to lossless' : 'Replace with verified master',
      onAction,
      { tone: 'accent' },
    );
  }

  return (
    <button
      type="button"
      style={{ borderRadius: 'var(--r-sm)' }}
      className={COMPACT_ROW_BTN_CLASS}
      onClick={onAction}
    >
      <Icon name={kind === 'lossy' ? 'upgrade' : 'swap_horiz'} size={16} />
      <span>{kind === 'lossy' ? 'Upgrade' : 'Replace'}</span>
    </button>
  );
}
