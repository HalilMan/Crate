import type { MasteringFilter } from '../state/masteringUi';
import { Card } from '../ui';

interface SegmentDef {
  key: 'hires' | 'cd' | 'lossy' | 'suspect';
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
  activeFilter,
  onSelectFilter,
  compact = false,
}: {
  hiresCount: number;
  cdCount: number;
  lossyCount: number;
  suspectCount: number;
  activeFilter: MasteringFilter;
  onSelectFilter: (next: MasteringFilter) => void;
  compact?: boolean;
}) {
  const total = hiresCount + cdCount + lossyCount + suspectCount;
  const verifiedTotal = hiresCount + cdCount;
  const issueTotal = lossyCount + suspectCount;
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
      color: 'var(--pd-err)',
      target: 'suspect',
      tooltip: 'Filter to Suspect tracks',
    },
  ];

  const activeSegments = segments.filter((s) => s.count > 0);

  return (
    <Card
      radius="xl"
      padding="none"
      surface={compact ? 'surface-1' : 'surface-2'}
      className={compact ? 'px-3.5 py-3' : 'px-4 py-3.5'}
    >
      <div className="flex items-center justify-between gap-3">
        <span className="pd-caption font-semibold text-[var(--pd-ink-1)]">Library Health</span>
        <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
          {total === 0
            ? 'No audited tracks yet'
            : issueTotal === 0
              ? '100% verified lossless'
              : `${healthyPct}% verified · ${issueTotal.toLocaleString()} ${issueTotal === 1 ? 'issue' : 'issues'}`}
        </span>
      </div>

      {/* Proportional multi-segment horizontal bar */}
      <div
        role="img"
        aria-label={`Library health: ${hiresCount} Hi-Res, ${cdCount} Verified Lossless, ${lossyCount} Lossy Upgrades, ${suspectCount} Suspect`}
        style={{ backgroundColor: 'var(--pd-surface-3)' }}
        className="mt-2.5 flex h-2 w-full overflow-hidden rounded-full gap-0.5"
      >
        {total > 0 &&
          activeSegments.map((seg) => {
            const pct = (seg.count / total) * 100;
            return (
              <div
                key={seg.key}
                data-pd-tooltip={
                  compact ? undefined : `${seg.label}: ${seg.count.toLocaleString()}`
                }
                style={{
                  width: `${pct}%`,
                  minWidth: '4px',
                  backgroundColor: seg.color,
                }}
                className="h-full first:rounded-l-full last:rounded-r-full transition-[width] duration-300"
              />
            );
          })}
      </div>

      {/* Crisp tabular-nums legend */}
      <div
        className={
          compact
            ? 'mt-2.5 grid grid-cols-2 gap-x-3 gap-y-1.5'
            : 'mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-1.5'
        }
      >
        {segments.map((seg) => {
          const isHighlighted =
            (seg.key === 'suspect' && activeFilter === 'suspect') ||
            (seg.key === 'lossy' && activeFilter === 'lossy');
          return (
            <button
              key={seg.key}
              type="button"
              onClick={() => onSelectFilter(seg.target)}
              data-pd-tooltip={compact ? undefined : seg.tooltip}
              className={`pd-press inline-flex cursor-pointer items-center gap-1.5 text-left transition-opacity ${
                compact ? 'min-h-[28px]' : ''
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
    </Card>
  );
}
