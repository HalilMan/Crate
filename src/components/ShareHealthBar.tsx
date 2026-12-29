import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useUiPrefsStore } from '../state/uiPrefs';
import { Badge, Card, Icon } from '../ui';

function statusSemanticColor(statusLabel: string, portStatus: string): string {
  const label = statusLabel.toLowerCase();
  if (label === 'healthy' || portStatus === 'open') return 'var(--pd-ok)';
  if (label.includes('port closed') || portStatus === 'closed') return 'var(--pd-warn)';
  if (label.includes('not sharing')) return 'var(--pd-warn)';
  return 'var(--pd-ink-3)';
}

function statusHeadline(statusLabel: string, portStatus: string): string {
  if (statusLabel === 'Healthy' && portStatus === 'open') return 'Healthy · Port Open';
  if (statusLabel === 'Healthy' && portStatus === 'manual') return 'Healthy · Manual Port';
  return statusLabel || 'Offline';
}

function formatPortLabel(portStatus: string, listenPort: number): string {
  if (portStatus === 'open') return `Open (${listenPort})`;
  if (portStatus === 'closed') return `Closed (${listenPort})`;
  if (portStatus === 'manual') return `Manual (${listenPort})`;
  return 'Offline';
}

export function ShareHealthBar({ compact = false }: { compact?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);

  const { data: health } = useQuery({
    queryKey: ['soulseek-health'],
    queryFn: api.getSoulseekHealth,
    refetchInterval: 15000,
    staleTime: 8000,
  });

  const { data: peers } = useQuery({
    queryKey: ['peers'],
    queryFn: api.getPeerReputations,
    enabled: studioTelemetry && expanded,
    staleTime: 15000,
  });

  if (!health) return null;

  const dotColor = statusSemanticColor(health.status_label, health.port_status);
  const headline = statusHeadline(health.status_label, health.port_status);
  const isPortClosed =
    health.port_status === 'closed' || health.status_label.toLowerCase().includes('port closed');
  const shadowBannedCount = (peers ?? []).filter((p) => p.shadow_banned).length;
  const totalFakeStrikes = (peers ?? []).reduce((sum, p) => sum + (p.fake_strikes ?? 0), 0);

  return (
    <Card
      radius="xl"
      padding="none"
      surface="surface-1"
      className={compact ? 'overflow-hidden px-3.5 py-0.5' : 'overflow-hidden px-4 py-1'}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className={`flex w-full cursor-pointer items-center justify-between gap-2 text-left ${
          compact ? 'min-h-[44px] py-1.5' : 'min-h-[42px] py-1.5'
        }`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            style={{ backgroundColor: dotColor }}
            className="h-2.5 w-2.5 shrink-0 rounded-full"
          />
          <span className="pd-body-sm shrink-0 font-semibold text-[var(--pd-ink-1)]">
            Share Health
          </span>
          <span className="pd-caption truncate text-[var(--pd-ink-2)]">{headline}</span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
            {health.shared_files_count.toLocaleString()} shared
          </span>
          <Icon
            name="expand_more"
            size={18}
            className={`shrink-0 text-[var(--pd-ink-3)] transition-transform duration-200 motion-reduce:transition-none ${
              expanded ? 'rotate-180' : ''
            }`}
          />
        </div>
      </button>

      {/* Smooth grid-rows accordion honoring Reduce Motion */}
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none ${
          expanded ? 'grid-rows-[1fr] opacity-100' : 'grid-rows-[0fr] opacity-0'
        }`}
      >
        <div className="overflow-hidden">
          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="space-y-3 py-3"
          >
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div
                style={{ borderRadius: 'var(--r-sm)', backgroundColor: 'var(--pd-surface-2)' }}
                className="px-3 py-2"
              >
                <p className="pd-caption text-[var(--pd-ink-3)]">Upload Slots</p>
                <p className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ink-1)]">
                  {health.upload_slots_limit}
                </p>
              </div>
              <div
                style={{ borderRadius: 'var(--r-sm)', backgroundColor: 'var(--pd-surface-2)' }}
                className="px-3 py-2"
              >
                <p className="pd-caption text-[var(--pd-ink-3)]">Active Uploads</p>
                <p className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ink-1)]">
                  {health.uploading_slots}
                </p>
              </div>
              <div
                style={{ borderRadius: 'var(--r-sm)', backgroundColor: 'var(--pd-surface-2)' }}
                className="px-3 py-2"
              >
                <p className="pd-caption text-[var(--pd-ink-3)]">Shared Library</p>
                <p className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ink-1)]">
                  {health.shared_files_count.toLocaleString()}
                </p>
              </div>
              <div
                style={{ borderRadius: 'var(--r-sm)', backgroundColor: 'var(--pd-surface-2)' }}
                className="px-3 py-2"
              >
                <p className="pd-caption text-[var(--pd-ink-3)]">Port Status</p>
                <p
                  className={`pd-body-sm pd-tabular mt-0.5 font-semibold ${
                    isPortClosed ? 'text-[var(--pd-warn)]' : 'text-[var(--pd-ink-1)]'
                  }`}
                >
                  {formatPortLabel(health.port_status, health.listen_port)}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                {health.upload_speed_limit_kib > 0
                  ? `${health.upload_speed_limit_kib} KiB/s upload floor active`
                  : 'Unlimited upload speed'}
                {health.files_uploaded_session > 0
                  ? ` · ${health.files_uploaded_session.toLocaleString()} sent this session`
                  : ''}
              </span>

              {studioTelemetry && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={shadowBannedCount > 0 ? 'err' : 'neutral'}>
                    {shadowBannedCount} shadow-banned
                  </Badge>
                  <Badge tone={totalFakeStrikes > 0 ? 'warn' : 'neutral'}>
                    {totalFakeStrikes} fake strike{totalFakeStrikes === 1 ? '' : 's'}
                  </Badge>
                </div>
              )}
            </div>

            {health.hint && (
              <p
                style={{
                  borderRadius: 'var(--r-sm)',
                  backgroundColor: isPortClosed ? 'var(--pd-warn-soft)' : 'var(--pd-surface-2)',
                }}
                className="pd-caption px-3 py-2 text-[var(--pd-ink-1)]"
              >
                {health.hint}
              </p>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}
