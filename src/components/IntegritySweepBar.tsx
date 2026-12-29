import { useEffect } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api } from '../api/client';
import { useRealtimeStore } from '../api/ws';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { Button, Card, Icon } from '../ui';

export function useIntegritySweep(enabled = true) {
  const sweep = useRealtimeStore((s) => s.integritySweep);
  const setSweep = useRealtimeStore((s) => s.setIntegritySweep);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    void api
      .getIntegritySweepStatus()
      .then((status) => {
        if (!alive) return;
        if (status.running || status.finished_at != null) {
          setSweep(status);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [enabled, setSweep]);

  const startMut = useMutation({
    mutationFn: (force: boolean) => api.startIntegritySweep(force),
    onSuccess: (res) => {
      setSweep(res.status);
    },
    onError: (err) => {
      pushToast({
        title: 'Integrity sweep failed to start',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const cancelMut = useMutation({
    mutationFn: () => api.cancelIntegritySweep(),
    onSuccess: (res) => {
      setSweep(res.status);
    },
  });

  return {
    sweep,
    isRunning: Boolean(sweep?.running),
    start: () => startMut.mutate(false),
    cancel: () => cancelMut.mutate(),
    isStarting: startMut.isPending,
    isCancelling: cancelMut.isPending,
  };
}

export function IntegritySweepProgressBar({
  compact = false,
  onCancel,
  isCancelling = false,
}: {
  compact?: boolean;
  onCancel: () => void;
  isCancelling?: boolean;
}) {
  const sweep = useRealtimeStore((s) => s.integritySweep);
  if (!sweep?.running) return null;

  const total = Math.max(0, sweep.total);
  const processed = Math.max(0, sweep.processed);
  const pct = total > 0 ? Math.min(100, Math.round((processed / total) * 100)) : 0;
  const corruptTotal =
    (sweep.corrupt_count ?? 0) +
    (sweep.md5_mismatch_count ?? 0) +
    (sweep.truncated_count ?? 0);

  return (
    <Card
      radius="xl"
      padding="none"
      surface="surface-1"
      className={compact ? 'px-3.5 py-2.5' : 'px-4 py-3'}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Icon
            name="verified_user"
            size={compact ? 18 : 20}
            filled
            className="shrink-0 text-[var(--pd-accent)]"
          />
          <span className="pd-body-sm font-medium text-[var(--pd-ink-1)]">
            Verifying Integrity
          </span>
          <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
            {processed.toLocaleString()} / {total.toLocaleString()}
            {corruptTotal > 0 ? (
              <span className="ml-1.5 font-semibold text-[var(--pd-err)]">
                · {corruptTotal.toLocaleString()} corrupt
              </span>
            ) : null}
          </span>
        </div>

        <Button
          size={compact ? 'md' : 'sm'}
          variant="ghost"
          icon="close"
          loading={isCancelling}
          onClick={onCancel}
          className={compact ? 'min-h-[44px] shrink-0' : 'shrink-0'}
        >
          Cancel
        </Button>
      </div>

      {/* M3E connected rounded progress track */}
      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-label={`Integrity sweep progress: ${processed} of ${total}`}
        className="mt-2.5 flex h-2 w-full items-center gap-[3px]"
      >
        <div
          style={{
            width: `${Math.max(processed > 0 ? 4 : 2, pct)}%`,
            backgroundColor: corruptTotal > 0 ? 'var(--pd-err)' : 'var(--pd-accent)',
          }}
          className={`h-full transition-[width] duration-200 ${
            pct >= 100 ? 'rounded-full' : 'rounded-l-full rounded-r-[3px]'
          }`}
        />
        {pct < 100 && (
          <div
            style={{ backgroundColor: 'var(--pd-surface-3)' }}
            className="h-full min-w-[4px] flex-1 rounded-l-[3px] rounded-r-full"
          />
        )}
      </div>
    </Card>
  );
}
