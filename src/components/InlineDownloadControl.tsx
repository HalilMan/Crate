import type { ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Badge, Button, Icon, IconButton } from '../ui';
import { api } from '../api/client';
import type { DownloadJob, ForensicsReport } from '../api/types';
import { formatSpeed, useDownloadsUiStore } from '../state/downloadsUi';
import { useUiPrefsStore } from '../state/uiPrefs';
import { useCandidatePickerStore } from '../state/candidatePicker';
import { useCertificateModalStore } from './MasteringCertificateModal';
import { QualityBadge } from './QualityBadge';

function parseJobReport(job: DownloadJob): ForensicsReport | null {
  if (!job.forensics_json) return null;
  try {
    return JSON.parse(job.forensics_json) as ForensicsReport;
  } catch {
    return null;
  }
}

export function InlineTrackAction({
  owned = false,
  ownedSlot,
  job,
  optimisticQueued = false,
  idleLabel = 'Grab',
  compact = false,
  onDownload,
  onChooseSource,
}: {
  owned?: boolean;
  ownedSlot?: ReactNode;
  job?: DownloadJob;
  optimisticQueued?: boolean;
  idleLabel?: string;
  compact?: boolean;
  onDownload: () => void;
  onChooseSource?: () => void;
}) {
  const qc = useQueryClient();
  const openPicker = useCandidatePickerStore((s) => s.openPicker);
  const openFromReport = useCertificateModalStore((s) => s.openFromReport);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);

  const nextPeerMut = useMutation({
    mutationFn: (id: string) => api.selectJobCandidate(id, { next_best: true }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
    onError: (err) => {
      pushToast({
        title: 'No next peer saved',
        subtitle: (err as Error).message,
        tone: 'error',
      });
      if (job) openPicker(job);
    },
  });

  const retryMut = useMutation({
    mutationFn: (id: string) => api.retryJob(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['downloads'] }),
  });

  const approveMut = useMutation({
    mutationFn: (id: string) => api.approveSuspectJob(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['downloads'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
      pushToast({ title: 'Approved & imported', tone: 'success' });
    },
    onError: (err) => {
      pushToast({ title: 'Approval failed', subtitle: (err as Error).message, tone: 'error' });
    },
  });

  const hasActiveJob = job && job.status !== 'completed' && job.status !== 'failed';
  const chipHeight = compact ? '24px' : 'var(--pd-h-sm)';

  const renderMicroBtn = ({
    icon,
    label,
    onClick,
    disabled,
    tone,
    spin,
  }: {
    icon: string;
    label: string;
    onClick: () => void;
    disabled?: boolean;
    tone?: 'accent' | 'ok' | 'warn';
    spin?: boolean;
  }) => (
    <button
      type="button"
      disabled={disabled}
      aria-label={label}
      data-pd-tooltip={label}
      data-tone={tone}
      onClick={onClick}
      className="pd-press pd-micro-action"
    >
      <Icon name={icon} size={16} className={spin ? 'animate-spin' : undefined} />
    </button>
  );

  const wrap = (content: ReactNode) => (
    <div
      className={`flex w-auto shrink-0 items-center justify-end ${
        compact ? 'min-w-[56px] gap-1.5' : 'min-w-[72px] gap-2'
      }`}
    >
      {content}
    </div>
  );

  if (owned && !hasActiveJob && !optimisticQueued) {
    return wrap(
      ownedSlot ?? (
        <Badge tone="ok" icon="check">
          Owned
        </Badge>
      ),
    );
  }

  if (job?.status === 'completed') {
    const report = parseJobReport(job);
    if (report) {
      const openCert = () =>
        openFromReport({
          title: job.target_track,
          artist: job.target_artist,
          album: job.target_album,
          peerSource: job.chosen_peer,
          report,
        });
      const isSuspectReport = report.verdict === 'Suspect' || report.verdict === 'Fail';
      if (!studioTelemetry) {
        return wrap(
          <button
            type="button"
            onClick={openCert}
            aria-label={`Inspect mastering details for ${job.target_track}`}
            data-pd-tooltip="Inspect Mastering Certificate"
            className="pd-press inline-flex shrink-0 cursor-pointer items-center rounded-full hover:brightness-110"
          >
            {isSuspectReport ? (
              <Badge tone="warn" icon="warning">
                Suspect
              </Badge>
            ) : (
              <Badge tone="ok" icon="check">
                Verified
              </Badge>
            )}
          </button>,
        );
      }
      const isHiRes =
        report.verdict === 'Pass' &&
        ((report.bit_depth ?? 16) >= 24 || (report.sample_rate ?? 44100) > 48000);
      return wrap(
        <QualityBadge
          tier={isSuspectReport ? 'suspect' : isHiRes ? 'hires_verified' : 'cd_verified'}
          codec={report.codec}
          bitDepth={report.bit_depth}
          sampleRate={report.sample_rate}
          onClick={openCert}
        />,
      );
    }
    return wrap(
      <Badge tone="ok" icon="check">
        Owned
      </Badge>,
    );
  }

  if (!job && optimisticQueued) {
    return wrap(
      <span
        style={{
          height: chipHeight,
          borderRadius: 'var(--r-sm)',
          backgroundColor: 'var(--pd-surface-3)',
          color: 'var(--pd-ink-2)',
        }}
        className={`${compact ? 'pd-micro px-2' : 'pd-caption px-3'} pd-tabular inline-flex items-center gap-1.5`}
      >
        <Icon
          name="progress_activity"
          size={compact ? 14 : 16}
          className="animate-spin text-[var(--pd-accent)]"
        />
        Queued
      </span>,
    );
  }

  if (job?.status === 'queued') {
    if (compact) {
      return wrap(
        <button
          type="button"
          onClick={() => openPicker(job)}
          aria-label="Queued — click to pick a source manually"
          data-pd-tooltip="Queued — click to pick a source manually"
          style={{
            height: '24px',
            borderRadius: 'var(--r-sm)',
            backgroundColor: 'var(--pd-surface-3)',
            color: 'var(--pd-ink-1)',
          }}
          className="pd-press pd-micro inline-flex cursor-pointer items-center gap-1.5 px-2 transition-colors hover:brightness-110"
        >
          <Icon name="progress_activity" size={14} className="animate-spin text-[var(--pd-accent)]" />
          Queued
        </button>,
      );
    }
    return wrap(
      <Button
        size="sm"
        variant="secondary"
        loading
        onClick={() => openPicker(job)}
        data-pd-tooltip="Queued — click to pick a source manually"
      >
        Queued
      </Button>,
    );
  }

  if (job?.status === 'searching') {
    return wrap(
      <>
        <span
          style={{
            height: chipHeight,
            borderRadius: 'var(--r-sm)',
            backgroundColor: 'var(--pd-surface-3)',
            color: 'var(--pd-ink-1)',
          }}
          className={`${compact ? 'pd-micro px-2' : 'pd-caption px-3'} inline-flex items-center gap-1.5`}
        >
          <Icon
            name="progress_activity"
            size={compact ? 14 : 16}
            className="animate-spin text-[var(--pd-accent)]"
          />
          Searching
        </span>
        {compact ? (
          renderMicroBtn({
            icon: 'tune',
            label: 'Pick source',
            onClick: () => openPicker(job),
          })
        ) : (
          <IconButton
            size="sm"
            variant="secondary"
            icon="tune"
            label="Pick source"
            onClick={() => openPicker(job)}
          />
        )}
      </>,
    );
  }

  if (job?.status === 'downloading') {
    const pct = Math.min(100, Math.max(0, Math.round(job.progress || 0)));
    const speedLabel = studioTelemetry
      ? job.speed_bps > 0
        ? formatSpeed(job.speed_bps)
        : 'Queued'
      : 'Downloading';
    return wrap(
      <>
        <button
          type="button"
          onClick={() => openPicker(job)}
          aria-label={`Downloading ${pct}%, click to change source`}
          data-pd-tooltip={`Downloading from ${job.chosen_peer ?? 'peer'} — click to change source`}
          style={{
            height: 'var(--pd-h-sm)',
            borderRadius: 'var(--r-sm)',
            backgroundColor: 'var(--pd-surface-3)',
          }}
          className="pd-press flex min-w-[144px] cursor-pointer flex-col justify-center px-2.5 text-left transition-colors hover:brightness-110 sm:min-w-[164px]"
        >
          <div className="pd-micro pd-tabular flex items-center justify-between gap-2">
            <span className="text-[var(--pd-ink-1)]">{pct}%</span>
            <span className="truncate text-[var(--pd-ink-2)]">{speedLabel}</span>
          </div>
          <div
            style={{ backgroundColor: 'var(--pd-hairline-strong)' }}
            className="mt-1 h-1 w-full overflow-hidden rounded-full"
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
        {(job.chosen_peer || job.candidates_json) &&
          (compact ? (
            renderMicroBtn({
              icon: 'skip_next',
              label: 'Try next fastest source',
              disabled: nextPeerMut.isPending,
              onClick: () => nextPeerMut.mutate(job.id),
            })
          ) : (
            <IconButton
              size="sm"
              variant="ghost"
              icon="skip_next"
              label="Try next fastest source"
              disabled={nextPeerMut.isPending}
              onClick={() => nextPeerMut.mutate(job.id)}
            />
          ))}
        {compact ? (
          renderMicroBtn({
            icon: 'tune',
            label: 'Pick source',
            onClick: () => openPicker(job),
          })
        ) : (
          <IconButton
            size="sm"
            variant="ghost"
            icon="tune"
            label="Pick source"
            onClick={() => openPicker(job)}
          />
        )}
      </>,
    );
  }

  if (job?.status === 'verifying') {
    return wrap(
      <span
        style={{
          height: chipHeight,
          borderRadius: 'var(--r-sm)',
          backgroundColor: 'color-mix(in srgb, var(--pd-hires) 12%, transparent)',
          color: 'var(--pd-hires)',
        }}
        className={`${compact ? 'pd-micro px-2' : 'pd-caption px-3'} inline-flex items-center gap-1.5`}
      >
        <Icon name="progress_activity" size={compact ? 14 : 16} className="animate-spin" />
        Checking quality
      </span>,
    );
  }

  if (job?.status === 'importing') {
    return wrap(
      <span
        style={{
          height: chipHeight,
          borderRadius: 'var(--r-sm)',
          backgroundColor: 'color-mix(in srgb, var(--pd-ok) 12%, transparent)',
          color: 'var(--pd-ok-ink)',
        }}
        className={`${compact ? 'pd-micro px-2' : 'pd-caption px-3'} inline-flex items-center gap-1.5`}
      >
        <Icon name="progress_activity" size={compact ? 14 : 16} className="animate-spin" />
        Adding to library
      </span>,
    );
  }

  const idleIcon =
    idleLabel === 'Upgrade' ? 'upgrade' : idleLabel === 'Replace' ? 'swap_horiz' : 'download';
  const idleTooltip =
    idleLabel === 'Upgrade'
      ? 'Upgrade to lossless'
      : idleLabel === 'Replace'
        ? 'Replace with verified master'
        : idleLabel;

  if (
    job?.status === 'awaiting_selection' ||
    job?.status === 'failed' ||
    job?.status === 'needs_review'
  ) {
    const isWarn = job.status === 'needs_review';
    const report = parseJobReport(job);
    const primaryLabel = isWarn
      ? job.error_msg
        ? `Review quality — ${job.error_msg}`
        : 'Review quality details'
      : job.error_msg
        ? `Pick Source — ${job.error_msg}`
        : 'Pick Soulseek source';
    const handlePrimary = () => {
      if (isWarn && report) {
        openFromReport({
          title: job.target_track,
          artist: job.target_artist,
          album: job.target_album,
          peerSource: job.chosen_peer,
          approveJobId: job.id,
          report,
        });
      } else {
        openPicker(job);
      }
    };
    if (compact) {
      return wrap(
        <>
          {renderMicroBtn({
            icon: isWarn ? 'warning' : 'tune',
            label: primaryLabel,
            tone: isWarn ? 'warn' : undefined,
            onClick: handlePrimary,
          })}
          {isWarn &&
            renderMicroBtn({
              icon: 'check',
              label: approveMut.isPending ? 'Adding to library…' : 'Approve and add to library',
              disabled: approveMut.isPending,
              tone: 'ok',
              onClick: () => approveMut.mutate(job.id),
            })}
          {job.status === 'awaiting_selection' &&
            renderMicroBtn({
              icon: idleIcon,
              label: idleTooltip,
              tone: 'accent',
              onClick: onDownload,
            })}
          {job.status === 'failed' &&
            renderMicroBtn({
              icon: 'refresh',
              label: 'Retry automatic search',
              disabled: retryMut.isPending,
              onClick: () => retryMut.mutate(job.id),
            })}
        </>,
      );
    }
    return wrap(
      <>
        <IconButton
          size="sm"
          variant="secondary"
          icon={isWarn ? 'warning' : 'tune'}
          label={primaryLabel}
          onClick={handlePrimary}
          style={
            isWarn
              ? {
                  backgroundColor: 'color-mix(in srgb, var(--pd-warn) 14%, transparent)',
                  color: 'var(--pd-warn)',
                }
              : undefined
          }
        />
        {isWarn && (
          <IconButton
            size="sm"
            variant="secondary"
            icon="check"
            label={approveMut.isPending ? 'Adding to library…' : 'Approve and add to library'}
            disabled={approveMut.isPending}
            onClick={() => approveMut.mutate(job.id)}
            style={{
              backgroundColor: 'color-mix(in srgb, var(--pd-ok) 14%, transparent)',
              color: 'var(--pd-ok)',
            }}
          />
        )}
        {job.status === 'awaiting_selection' && (
          <IconButton
            size="sm"
            variant="secondary"
            icon={idleIcon}
            label={idleTooltip}
            onClick={onDownload}
            style={{
              backgroundColor: 'var(--pd-accent-soft)',
              color: 'var(--pd-accent)',
            }}
          />
        )}
        {job.status === 'failed' && (
          <IconButton
            size="sm"
            variant="ghost"
            icon="refresh"
            label="Retry automatic search"
            disabled={retryMut.isPending}
            onClick={() => retryMut.mutate(job.id)}
          />
        )}
      </>,
    );
  }

  if (compact) {
    return wrap(
      <>
        {onChooseSource &&
          renderMicroBtn({
            icon: 'tune',
            label: 'Choose Soulseek source',
            onClick: onChooseSource,
          })}
        {renderMicroBtn({
          icon: idleIcon,
          label: idleTooltip,
          tone: 'accent',
          onClick: onDownload,
        })}
      </>,
    );
  }

  return wrap(
    <>
      {onChooseSource && (
        <IconButton
          size="sm"
          variant="secondary"
          icon="tune"
          label="Choose Soulseek source"
          onClick={onChooseSource}
        />
      )}
      <IconButton
        size="sm"
        variant="secondary"
        icon={idleIcon}
        label={idleTooltip}
        onClick={onDownload}
        style={{
          backgroundColor: 'var(--pd-accent-soft)',
          color: 'var(--pd-accent)',
        }}
      />
    </>,
  );
}

export function InlineAlbumAction({
  complete,
  ownedTracks,
  totalTracks,
  albumJobs,
  optimisticQueued = false,
  missingCount,
  variant = 'card',
  tone = 'primary',
  hideCount = false,
  onGrabMissing,
}: {
  complete: boolean;
  ownedTracks: number;
  totalTracks: number;
  albumJobs: DownloadJob[];
  optimisticQueued?: boolean;
  missingCount?: number;
  variant?: 'card' | 'header';
  tone?: 'primary' | 'secondary';
  hideCount?: boolean;
  onGrabMissing: () => void;
}) {
  const setDrawerOpen = useDownloadsUiStore((s) => s.setDrawerOpen);
  const openPicker = useCandidatePickerStore((s) => s.openPicker);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);

  const activeJobs = albumJobs.filter(
    (j) =>
      j.status === 'queued' ||
      j.status === 'searching' ||
      j.status === 'downloading' ||
      j.status === 'verifying' ||
      j.status === 'importing',
  );
  const downloadingJobs = activeJobs.filter((j) => j.status === 'downloading');
  const verifyingJobs = activeJobs.filter((j) => j.status === 'verifying');
  const importingJobs = activeJobs.filter((j) => j.status === 'importing');
  const searchingJobs = activeJobs.filter((j) => j.status === 'searching');
  const failedOrAwait = albumJobs.filter(
    (j) => j.status === 'failed' || j.status === 'awaiting_selection' || j.status === 'needs_review',
  );

  if (optimisticQueued && activeJobs.length === 0) {
    return (
      <span
        style={{ height: 'var(--pd-h-sm)', color: 'var(--pd-ink-2)' }}
        className="pd-caption inline-flex items-center gap-1.5"
      >
        <Icon name="progress_activity" size={16} className="animate-spin text-[var(--pd-accent)]" />
        Queued
      </span>
    );
  }

  if (downloadingJobs.length > 0) {
    const avgPct = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          downloadingJobs.reduce((acc, j) => acc + Math.max(0, Math.min(100, j.progress || 0)), 0) /
            downloadingJobs.length,
        ),
      ),
    );
    const totalSpeed = downloadingJobs.reduce((acc, j) => acc + (j.speed_bps || 0), 0);
    return (
      <button
        type="button"
        onClick={() => setDrawerOpen(true)}
        data-pd-tooltip="View active downloads"
        style={{
          borderRadius: 'var(--r-sm)',
          backgroundColor: variant === 'header' ? 'var(--pd-surface-3)' : 'transparent',
        }}
        className={`pd-press group flex cursor-pointer flex-col gap-1 text-left ${
          variant === 'header' ? 'mt-4 w-56 px-3 py-2' : 'w-full'
        }`}
      >
        <div className="pd-caption pd-tabular flex items-center justify-between gap-2">
          <span className="font-medium text-[var(--pd-ink-1)]">
            {avgPct}% · {activeJobs.length} active
          </span>
          <span className="text-[var(--pd-ink-2)]">
            {studioTelemetry && totalSpeed > 0 ? formatSpeed(totalSpeed) : 'Downloading'}
          </span>
        </div>
        <div
          style={{ backgroundColor: 'var(--pd-hairline-strong)' }}
          className="h-1 w-full overflow-hidden rounded-full"
        >
          <div
            style={{
              width: `${Math.max(5, avgPct)}%`,
              backgroundColor: 'var(--pd-accent)',
            }}
            className="h-full rounded-full transition-[width] duration-200"
          />
        </div>
      </button>
    );
  }

  if (verifyingJobs.length > 0) {
    return (
      <Button
        size={variant === 'header' ? 'md' : 'sm'}
        variant="secondary"
        loading
        onClick={() => setDrawerOpen(true)}
        style={{
          backgroundColor: 'color-mix(in srgb, var(--pd-hires) 12%, transparent)',
          color: 'var(--pd-hires)',
        }}
        className={variant === 'header' ? 'mt-4' : ''}
      >
        Checking quality ({verifyingJobs.length})
      </Button>
    );
  }

  if (importingJobs.length > 0) {
    return (
      <Button
        size={variant === 'header' ? 'md' : 'sm'}
        variant="secondary"
        loading
        onClick={() => setDrawerOpen(true)}
        style={{
          backgroundColor: 'color-mix(in srgb, var(--pd-ok) 12%, transparent)',
          color: 'var(--pd-ok)',
        }}
        className={variant === 'header' ? 'mt-4' : ''}
      >
        Adding to library ({importingJobs.length})
      </Button>
    );
  }

  if (activeJobs.length > 0) {
    const label =
      searchingJobs.length > 0
        ? `Searching (${activeJobs.length})`
        : `Queued (${activeJobs.length})`;
    return (
      <Button
        size={variant === 'header' ? 'md' : 'sm'}
        variant="secondary"
        loading
        onClick={() => setDrawerOpen(true)}
        className={variant === 'header' ? 'mt-4' : ''}
      >
        {label}
      </Button>
    );
  }

  if (complete) {
    return (
      <Badge tone="ok" icon="check">
        {variant === 'header' ? 'In your library' : 'Owned'}
      </Badge>
    );
  }

  if (failedOrAwait.length > 0 && variant === 'card') {
    return (
      <div className="flex w-full items-center justify-between gap-2">
        <Button
          size="sm"
          variant="secondary"
          icon="tune"
          onClick={() => openPicker(failedOrAwait[0]!)}
        >
          Source ({failedOrAwait.length})
        </Button>
        <Button size="sm" variant="ghost" icon="refresh" onClick={onGrabMissing}>
          Retry
        </Button>
      </div>
    );
  }

  if (variant === 'header') {
    const count = missingCount ?? Math.max(0, totalTracks - ownedTracks);
    if (count <= 0) return null;
    return (
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button
          size="md"
          variant={tone === 'secondary' ? 'secondary' : 'primary'}
          icon="download"
          onClick={onGrabMissing}
        >
          Grab {count} missing
        </Button>
        {failedOrAwait.length > 0 && (
          <Button
            size="md"
            variant="secondary"
            icon="tune"
            onClick={() => openPicker(failedOrAwait[0]!)}
          >
            Pick Source ({failedOrAwait.length})
          </Button>
        )}
      </div>
    );
  }

  return (
    <div
      className={`flex min-w-0 w-full items-center gap-2 ${hideCount ? 'justify-end' : 'justify-between'}`}
    >
      {!hideCount && (
        <span className="pd-caption pd-tabular min-w-0 truncate text-[var(--pd-ink-2)]">
          {ownedTracks > 0
            ? totalTracks > 0
              ? `${ownedTracks}/${totalTracks}`
              : `${ownedTracks} owned`
            : totalTracks > 0
              ? `${totalTracks} ${totalTracks === 1 ? 'track' : 'tracks'}`
              : 'Missing'}
        </span>
      )}
      <IconButton
        size="sm"
        variant="secondary"
        icon="download"
        label="Grab missing tracks"
        onClick={onGrabMissing}
        className="shrink-0"
      />
    </div>
  );
}
