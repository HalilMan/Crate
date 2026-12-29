import { useState } from 'react';
import type { MasteringFilter } from '../state/masteringUi';
import { Card, Icon } from '../ui';

interface SegmentDef {
  key: 'hires' | 'cd' | 'lossy' | 'suspect' | 'corrupted';
  label: string;
  shortLabel: string;
  count: number;
  color: string;
  target: MasteringFilter;
  tooltip: string;
}

export function MasteringHealthStrip({
  hiresCount,
  cdCount,
  lossyCount,
  suspectCount,
  corruptedCount = 0,
  activeFilter,
  onSelectFilter,
  compact = false,
  collapsible = false,
}: {
  hiresCount: number;
  cdCount: number;
  lossyCount: number;
  suspectCount: number;
  corruptedCount?: number;
  activeFilter: MasteringFilter;
  onSelectFilter: (next: MasteringFilter) => void;
  compact?: boolean;
  collapsible?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const total = hiresCount + cdCount + lossyCount + suspectCount + corruptedCount;
  const verifiedTotal = hiresCount + cdCount;
  const issueTotal = lossyCount + suspectCount + corruptedCount;
  const healthyPct = total > 0 ? Math.round((verifiedTotal / total) * 100) : 100;

  const segments: SegmentDef[] = [
    {
      key: 'hires',
      label: 'Hi-Res',
      shortLabel: 'Hi-Res',
      count: hiresCount,
      color: 'var(--pd-hires)',
      target: 'all',
      tooltip: 'Show all issues',
    },
    {
      key: 'cd',
      label: 'Verified Lossless',
      shortLabel: 'Verified',
      count: cdCount,
      color: 'var(--pd-ok)',
      target: 'all',
      tooltip: 'Show all issues',
    },
    {
      key: 'lossy',
      label: 'Lossy Upgrades',
      shortLabel: 'Lossy',
      count: lossyCount,
      color: 'var(--pd-warn)',
      target: 'lossy',
      tooltip: 'Filter to Lossy Upgrades',
    },
    {
      key: 'suspect',
      label: 'Suspect',
      shortLabel: 'Suspect',
      count: suspectCount,
      color: 'color-mix(in srgb, var(--pd-err) 55%, var(--pd-warn))',
      target: 'suspect',
      tooltip: 'Filter to Suspect tracks',
    },
    ...(corruptedCount > 0
      ? [
          {
            key: 'corrupted' as const,
            label: 'Corrupted',
            shortLabel: 'Corrupted',
            count: corruptedCount,
            color: 'var(--pd-err)',
            target: 'corrupted' as MasteringFilter,
            tooltip: 'Filter to Corrupted files',
          },
        ]
      : []),
  ];

  const activeSegments = segments.filter((s) => s.count > 0);
  const segmentRadiusClass = (index: number, count: number, slim: boolean) => {
    if (count <= 1) return 'rounded-full';
    if (slim) {
      if (index === 0) return 'rounded-l-[3px] rounded-r-[2px]';
      if (index === count - 1) return 'rounded-l-[2px] rounded-r-[3px]';
      return 'rounded-[2px]';
    }
    if (index === 0) return 'rounded-l-[4px] rounded-r-[3px]';
    if (index === count - 1) return 'rounded-l-[3px] rounded-r-[4px]';
    return 'rounded-[3px]';
  };

  const showBreakdown = !collapsible || expanded;
  const summaryText =
    total === 0
      ? 'No audited tracks yet'
      : issueTotal === 0
        ? '100% verified lossless'
        : `${healthyPct}% verified · ${issueTotal.toLocaleString()} ${issueTotal === 1 ? 'issue' : 'issues'}`;

  return (
    <Card
      radius="xl"
      padding="none"
      surface={compact ? 'surface-1' : 'surface-2'}
      className={collapsible ? 'px-3.5 py-1.5' : compact ? 'px-3.5 py-3' : 'px-4 py-3.5'}
    >
      {collapsible ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="flex min-h-[44px] w-full flex-col justify-center gap-1.5 py-1 text-left cursor-pointer"
        >
          <div className="flex w-full items-center justify-between gap-2">
            <span className="pd-caption font-semibold text-[var(--pd-ink-1)]">Library Health</span>
            <div className="flex min-w-0 items-center gap-1">
              <span className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                {summaryText}
              </span>
              <Icon
                name="expand_more"
                size={18}
                className={`shrink-0 text-[var(--pd-ink-3)] transition-transform duration-200 ${
                  expanded ? 'rotate-180' : ''
                }`}
              />
            </div>
          </div>

          {/* Slim 6px M3E connected multi-segment bar */}
          <div
            role="img"
            aria-label={`Library health: ${hiresCount} Hi-Res, ${cdCount} Verified Lossless, ${lossyCount} Lossy Upgrades, ${suspectCount} Suspect`}
            style={{
              backgroundColor: activeSegments.length === 0 ? 'var(--pd-surface-3)' : 'transparent',
            }}
            className={`flex h-1.5 w-full items-center gap-[2px] ${
              activeSegments.length === 0 ? 'rounded-full' : ''
            }`}
          >
            {total > 0 &&
              activeSegments.map((seg, idx) => {
                const pct = (seg.count / total) * 100;
                return (
                  <div
                    key={seg.key}
                    style={{
                      width: `${pct}%`,
                      minWidth: '6px',
                      backgroundColor: seg.color,
                    }}
                    className={`h-full transition-[width] duration-300 ${segmentRadiusClass(idx, activeSegments.length, true)}`}
                  />
                );
              })}
          </div>
        </button>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3">
            <span className="pd-caption font-semibold text-[var(--pd-ink-1)]">Library Health</span>
            <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">{summaryText}</span>
          </div>

          {/* M3E connected multi-segment horizontal bar (8px tall, exact 4px outer / 3px inner radii to avoid W3C clamping) */}
          <div
            role="img"
            aria-label={`Library health: ${hiresCount} Hi-Res, ${cdCount} Verified Lossless, ${lossyCount} Lossy Upgrades, ${suspectCount} Suspect`}
            style={{
              backgroundColor: activeSegments.length === 0 ? 'var(--pd-surface-3)' : 'transparent',
            }}
            className={`mt-2.5 flex h-2 w-full items-center gap-[3px] ${
              activeSegments.length === 0 ? 'rounded-full' : ''
            }`}
          >
            {total > 0 &&
              activeSegments.map((seg, idx) => {
                const pct = (seg.count / total) * 100;
                const isHighlighted =
                  (seg.key === 'corrupted' && activeFilter === 'corrupted') ||
                  (seg.key === 'suspect' && activeFilter === 'suspect') ||
                  (seg.key === 'lossy' && activeFilter === 'lossy');
                return (
                  <button
                    key={seg.key}
                    type="button"
                    onClick={() => onSelectFilter(seg.target)}
                    aria-label={`${seg.label}: ${seg.count.toLocaleString()}`}
                    data-pd-tooltip={
                      compact
                        ? undefined
                        : `${seg.label}: ${seg.count.toLocaleString()} (${Math.round(pct)}%)`
                    }
                    style={{
                      width: `${pct}%`,
                      minWidth: '8px',
                      backgroundColor: seg.color,
                      opacity: activeFilter === 'all' || isHighlighted ? 1 : 0.42,
                    }}
                    className={`h-full cursor-pointer transition-[width,opacity,filter] duration-300 hover:brightness-110 ${segmentRadiusClass(idx, activeSegments.length, false)}`}
                  />
                );
              })}
          </div>
        </>
      )}

      {/* Crisp tabular-nums legend */}
      {showBreakdown && (
        <div
          className={
            compact
              ? 'mt-1.5 grid grid-cols-2 gap-x-3 gap-y-0.5 pb-1.5'
              : 'mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-1.5'
          }
        >
          {segments.map((seg) => {
            const isHighlighted =
              (seg.key === 'corrupted' && activeFilter === 'corrupted') ||
              (seg.key === 'suspect' && activeFilter === 'suspect') ||
              (seg.key === 'lossy' && activeFilter === 'lossy');
            return (
              <button
                key={seg.key}
                type="button"
                onClick={() => onSelectFilter(seg.target)}
                data-pd-tooltip={compact ? undefined : seg.tooltip}
                className={`pd-press inline-flex cursor-pointer items-center gap-1.5 text-left transition-opacity ${
                  compact ? 'min-h-[44px]' : ''
                } ${isHighlighted ? 'opacity-100' : 'opacity-90 hover:opacity-100'}`}
              >
                <span
                  aria-hidden="true"
                  style={{ backgroundColor: seg.color }}
                  className="h-2 w-2 shrink-0 rounded-full"
                />
                <span
                  className={`pd-caption truncate ${
                    isHighlighted ? 'font-semibold text-[var(--pd-ink-1)]' : 'text-[var(--pd-ink-2)]'
                  }`}
                >
                  {compact ? seg.shortLabel : seg.label}
                </span>
                <span
                  style={{ color: seg.count > 0 ? seg.color : 'var(--pd-ink-3)' }}
                  className="pd-caption pd-tabular font-semibold"
                >
                  {seg.count.toLocaleString()}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </Card>
  );
}
