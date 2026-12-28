import { Fragment, useState } from 'react';
import { MasteringHealthStrip } from '../../components/MasteringHealthStrip';
import type { MasteringFilter } from '../../state/masteringUi';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  Icon,
  IconButton,
  Segmented,
  type BadgeTone,
} from '../../ui';
import {
  IN_RAINBOWS_MASTERING_TRACKS,
  KID_A_DOWNLOAD_TRACKS,
  SAMPLE_ALBUMS,
} from './sampleData';

interface GroupAndHealthPrototypesProps {
  studioTelemetry: boolean;
  isLightTheme: boolean;
  onActionFeedback: (msg: string) => void;
}

interface UnifiedGroupRow {
  id: string;
  num: number;
  title: string;
  duration: string;
  statusLabel: string;
  statusTone: BadgeTone;
  statusIcon: string;
  telemetry: string;
  primaryActionIcon: string;
  primaryActionLabel: string;
}

interface UnifiedAlbumGroupProps {
  kindLabel: string;
  albumTitle: string;
  artist: string;
  summaryText: string;
  statusTone: BadgeTone;
  statusBadge: string;
  statusIcon: string;
  coverUrl: string;
  ambientRgb: string;
  density: 'standard' | 'compact';
  expanded: boolean;
  onToggleExpand: () => void;
  tracks: UnifiedGroupRow[];
  studioTelemetry: boolean;
  isLightTheme: boolean;
  headerActionLabel: string;
  headerActionIcon: string;
  onHeaderAction: () => void;
  onTrackAction: (track: UnifiedGroupRow) => void;
}

/**
 * Prototype B — Unified Downloads & Mastering Album Group Template
 * - Aligned cover X-axis: chevron overlays cleanly on the 48px cover on hover (no layout shift).
 * - Blurred ambient cover strip on header + subtle contrast-safe wash bleeding into expanded children.
 * - Compact Grouped mode tightens child rows and omits repeated duplicate album covers.
 */
function UnifiedAlbumGroup({
  kindLabel,
  albumTitle,
  artist,
  summaryText,
  statusTone,
  statusBadge,
  statusIcon,
  coverUrl,
  ambientRgb,
  density,
  expanded,
  onToggleExpand,
  tracks,
  studioTelemetry,
  isLightTheme,
  headerActionLabel,
  headerActionIcon,
  onHeaderAction,
  onTrackAction,
}: UnifiedAlbumGroupProps) {
  const [hoveredTrackIdx, setHoveredTrackIdx] = useState<number | null>(null);
  const isCompact = density === 'compact';

  const headerWashAlpha = isLightTheme ? 0.14 : 0.22;
  const childBleedAlpha = isLightTheme ? 0.05 : 0.09;

  return (
    <div
      style={{
        borderRadius: 'var(--r-xl)',
        backgroundColor: 'var(--pd-surface-2)',
        border: '1px solid var(--pd-hairline)',
      }}
      className="relative overflow-hidden transition-colors"
    >
      {/* Subtle contrast-safe ambient wash bleeding from header down into expanded children */}
      <div
        aria-hidden="true"
        style={{
          background: expanded
            ? `linear-gradient(180deg, rgba(${ambientRgb}, ${headerWashAlpha}) 0%, rgba(${ambientRgb}, ${childBleedAlpha}) 92px, transparent 100%)`
            : `linear-gradient(90deg, rgba(${ambientRgb}, ${headerWashAlpha}) 0%, transparent 72%)`,
        }}
        className="pointer-events-none absolute inset-0 z-0 transition-opacity duration-300"
      />

      {/* Group Header with Blurred Ambient Cover Strip */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={onToggleExpand}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggleExpand();
          }
        }}
        className="group/hdr relative z-10 flex cursor-pointer items-center gap-3.5 overflow-hidden px-4 py-3.5"
      >
        {/* Blurred ambient cover strip clipped strictly behind header */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
        >
          <img
            src={coverUrl}
            alt=""
            className="h-full w-full scale-125 object-cover blur-2xl saturate-150"
            style={{ opacity: isLightTheme ? 0.16 : 0.28 }}
          />
          <div
            style={{
              background: isLightTheme
                ? 'linear-gradient(90deg, color-mix(in srgb, var(--pd-surface-2) 55%, transparent) 0%, color-mix(in srgb, var(--pd-surface-2) 88%, transparent) 100%)'
                : 'linear-gradient(90deg, color-mix(in srgb, var(--pd-surface-2) 48%, transparent) 0%, color-mix(in srgb, var(--pd-surface-2) 86%, transparent) 100%)',
            }}
            className="absolute inset-0"
          />
        </div>

        {/* Cover Art on Fixed 48px X-Axis with Hover Expand Chevron Overlay */}
        <div className="relative h-12 w-12 shrink-0 overflow-hidden" style={{ borderRadius: 'var(--r-sm)' }}>
          <CoverImage src={coverUrl} alt={albumTitle} radius="sm" className="h-12 w-12" />
          <div
            className={`absolute inset-0 flex items-center justify-center bg-black/50 text-white transition-opacity duration-150 ${
              expanded ? 'opacity-0 group-hover/hdr:opacity-100' : 'opacity-85 group-hover/hdr:opacity-100'
            }`}
          >
            <Icon
              name="expand_more"
              size={22}
              className={`transition-transform duration-200 ${expanded ? 'rotate-180' : ''}`}
            />
          </div>
        </div>

        {/* Title + Artist + Summary */}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="pd-micro text-[var(--pd-ink-3)]">{kindLabel}</span>
          </div>
          <div className="pd-body-md truncate font-semibold text-[var(--pd-ink-1)]">{albumTitle}</div>
          <div className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
            {artist} · {summaryText}
          </div>
        </div>

        {/* Right-aligned Status Badge + Header Action */}
        <div
          className="flex shrink-0 items-center gap-2"
          onClick={(e) => e.stopPropagation()}
        >
          <Badge tone={statusTone} icon={statusIcon}>
            {statusBadge}
          </Badge>
          <IconButton
            size="sm"
            variant="secondary"
            icon={headerActionIcon}
            label={headerActionLabel}
            onClick={onHeaderAction}
          />
        </div>
      </div>

      {/* Expanded Children */}
      {expanded && (
        <div className="relative z-10 px-2 pb-2">
          <div aria-hidden="true" className="mx-2 mb-1.5 h-px bg-[var(--pd-hairline)]" />

          <div className="flex flex-col" onMouseLeave={() => setHoveredTrackIdx(null)}>
            {tracks.map((tr, idx) => {
              const hideDivider =
                idx === 0 || hoveredTrackIdx === idx || hoveredTrackIdx === idx - 1;
              return (
                <Fragment key={tr.id}>
                  {idx > 0 && (
                    <div
                      aria-hidden="true"
                      style={{
                        backgroundColor: 'var(--pd-hairline)',
                        opacity: hideDivider ? 0 : 0.75,
                      }}
                      className="mx-2.5 h-px transition-opacity duration-150"
                    />
                  )}
                  <div
                    onMouseEnter={() => setHoveredTrackIdx(idx)}
                    style={{ borderRadius: 'var(--r-md)' }}
                    className={`flex items-center gap-3.5 px-2 transition-colors hover:bg-[var(--pd-surface-3)]/55 ${
                      isCompact ? 'min-h-[40px] py-1.5' : 'min-h-[50px] py-2'
                    }`}
                  >
                    {/* X-axis alignment slot matching the 48px cover width above! */}
                    {isCompact ? (
                      <div className="flex w-12 shrink-0 items-center justify-center">
                        <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
                          {String(tr.num).padStart(2, '0')}
                        </span>
                      </div>
                    ) : (
                      <div className="flex w-12 shrink-0 items-center justify-center">
                        <div className="relative h-9 w-9 overflow-hidden" style={{ borderRadius: 'var(--r-sm)' }}>
                          <CoverImage src={coverUrl} alt={tr.title} radius="sm" className="h-9 w-9" />
                        </div>
                      </div>
                    )}

                    {/* Title + optional telemetry */}
                    <div className="min-w-0 flex-1">
                      <div className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                        {tr.title}
                      </div>
                      {studioTelemetry && (
                        <div className="pd-micro pd-tabular truncate text-[var(--pd-ink-2)]">
                          {tr.telemetry}
                        </div>
                      )}
                    </div>

                    {/* Dedicated Right-Aligned Status Badge + Duration + Action */}
                    <div className="flex shrink-0 items-center gap-2">
                      <Badge tone={tr.statusTone} icon={tr.statusIcon}>
                        {tr.statusLabel}
                      </Badge>
                      <span className="pd-caption pd-tabular w-10 text-right text-[var(--pd-ink-3)]">
                        {tr.duration}
                      </span>
                      <IconButton
                        size="sm"
                        variant="ghost"
                        icon={tr.primaryActionIcon}
                        label={tr.primaryActionLabel}
                        onClick={() => onTrackAction(tr)}
                      />
                    </div>
                  </div>
                </Fragment>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

interface HealthPreset {
  id: 'balanced' | 'hires-heavy' | 'attention';
  label: string;
  hires: number;
  cd: number;
  lossy: number;
  suspect: number;
}

const HEALTH_PRESETS: HealthPreset[] = [
  { id: 'balanced', label: 'Balanced Vault', hires: 412, cd: 1280, lossy: 146, suspect: 28 },
  { id: 'hires-heavy', label: 'Studio Master', hires: 980, cd: 820, lossy: 34, suspect: 6 },
  { id: 'attention', label: 'Needs Audit', hires: 140, cd: 510, lossy: 385, suspect: 112 },
];

export function GroupAndHealthPrototypes({
  studioTelemetry,
  isLightTheme,
  onActionFeedback,
}: GroupAndHealthPrototypesProps) {
  // Prototype B state
  const [groupDensity, setGroupDensity] = useState<'standard' | 'compact'>('standard');
  const [downloadsExpanded, setDownloadsExpanded] = useState(true);
  const [masteringExpanded, setMasteringExpanded] = useState(true);

  // Prototype A state
  const [presetId, setPresetId] = useState<HealthPreset['id']>('balanced');
  const [activeFilter, setActiveFilter] = useState<MasteringFilter>('all');
  const [mobileBarExpanded, setMobileBarExpanded] = useState(false);

  const preset = HEALTH_PRESETS.find((p) => p.id === presetId) ?? HEALTH_PRESETS[0];
  const total = preset.hires + preset.cd + preset.lossy + preset.suspect;
  const verifiedTotal = preset.hires + preset.cd;
  const issueTotal = preset.lossy + preset.suspect;
  const healthyPct = total > 0 ? Math.round((verifiedTotal / total) * 100) : 100;

  const segments: Array<{
    key: 'hires' | 'cd' | 'lossy' | 'suspect';
    label: string;
    shortLabel: string;
    count: number;
    color: string;
    target: MasteringFilter;
  }> = [
    {
      key: 'hires',
      label: 'Hi-Res',
      shortLabel: 'Hi-Res',
      count: preset.hires,
      color: 'var(--pd-hires)',
      target: 'all',
    },
    {
      key: 'cd',
      label: 'Verified Lossless',
      shortLabel: 'Verified',
      count: preset.cd,
      color: 'var(--pd-ok)',
      target: 'all',
    },
    {
      key: 'lossy',
      label: 'Lossy Upgrades',
      shortLabel: 'Lossy',
      count: preset.lossy,
      color: 'var(--pd-warn)',
      target: 'lossy',
    },
    {
      key: 'suspect',
      label: 'Suspect',
      shortLabel: 'Suspect',
      count: preset.suspect,
      color: 'var(--pd-err)',
      target: 'suspect',
    },
  ];
  const activeSegments = segments.filter((s) => s.count > 0);

  const kidA = SAMPLE_ALBUMS[2];
  const inRainbows = SAMPLE_ALBUMS[1];

  return (
    <div className="space-y-12">
      {/* =====================================================================
          PROTOTYPE B — Unified Downloads & Mastering Group Component
         ===================================================================== */}
      <section id="group-prototype" className="scroll-mt-32 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="pd-micro text-[var(--pd-accent)]">
              Section 5 · Prototype B (Unified Album Group)
            </p>
            <h2 className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">
              Unified Downloads & Mastering Group Component
            </h2>
            <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">
              One shared group template for both Downloads and Mastering — hover any album cover to expand/collapse on the same X-axis.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              size="md"
              value={groupDensity}
              onChange={setGroupDensity}
              aria-label="Unified group density mode"
              options={[
                { value: 'standard', label: 'Standard Grouped', icon: 'view_agenda' },
                { value: 'compact', label: 'Compact Grouped', icon: 'view_headline' },
              ]}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {/* Downloads Group: KID A MNESIA */}
          <UnifiedAlbumGroup
            kindLabel="Downloads Group"
            albumTitle={kidA.title}
            artist={kidA.artist}
            summaryText={studioTelemetry ? '12/12 completed · FLAC 24/96' : '12/12 completed'}
            statusTone="ok"
            statusBadge="12/12 Done"
            statusIcon="check_circle"
            coverUrl={kidA.coverSvg}
            ambientRgb={kidA.ambientRgb}
            density={groupDensity}
            expanded={downloadsExpanded}
            onToggleExpand={() => setDownloadsExpanded((v) => !v)}
            tracks={KID_A_DOWNLOAD_TRACKS}
            studioTelemetry={studioTelemetry}
            isLightTheme={isLightTheme}
            headerActionLabel="Clear completed group"
            headerActionIcon="clear_all"
            onHeaderAction={() => onActionFeedback('Cleared KID A MNESIA completed group')}
            onTrackAction={(tr) => onActionFeedback(`Inspecting ${tr.title}`)}
          />

          {/* Mastering Group: In Rainbows */}
          <UnifiedAlbumGroup
            kindLabel="Mastering Group"
            albumTitle={inRainbows.title}
            artist={inRainbows.artist}
            summaryText={
              studioTelemetry ? '3 suspect · Cutoff < 17 kHz' : '3 suspect tracks to review'
            }
            statusTone="err"
            statusBadge="3 Suspect"
            statusIcon="warning"
            coverUrl={inRainbows.coverSvg}
            ambientRgb={inRainbows.ambientRgb}
            density={groupDensity}
            expanded={masteringExpanded}
            onToggleExpand={() => setMasteringExpanded((v) => !v)}
            tracks={IN_RAINBOWS_MASTERING_TRACKS}
            studioTelemetry={studioTelemetry}
            isLightTheme={isLightTheme}
            headerActionLabel="Replace all 3 suspect tracks"
            headerActionIcon="swap_horiz"
            onHeaderAction={() => onActionFeedback('Queued replacement hunt for In Rainbows (3)')}
            onTrackAction={(tr) => onActionFeedback(`Opened Spectrogram for ${tr.title}`)}
          />
        </div>
      </section>

      {/* =====================================================================
          PROTOTYPE A — M3E Multi-Segment Library Health Bar
         ===================================================================== */}
      <section id="health-bar" className="scroll-mt-32 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="pd-micro text-[var(--pd-accent)]">
              Section 5 · Prototype A (M3E Connected Corners)
            </p>
            <h2 className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">
              M3E Multi-Segment `Library Health` Bar
            </h2>
            <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">
              Side-by-side comparison of the live flat-joint `MasteringHealthStrip` vs M3E Connected Corners (`9999px` outer caps + `3px` inner corners + `3px` gap).
            </p>
          </div>

          <Segmented
            size="sm"
            value={presetId}
            onChange={setPresetId}
            aria-label="Library health sample dataset"
            options={HEALTH_PRESETS.map((p) => ({ value: p.id, label: p.label }))}
          />
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {/* Current Flat-Joint Bar (Real Production Component) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="pd-caption font-semibold text-[var(--pd-ink-2)]">
                Current Production (`MasteringHealthStrip.tsx`)
              </span>
              <Badge tone="neutral">Flat Inner Joints · 2px Gap</Badge>
            </div>
            <MasteringHealthStrip
              hiresCount={preset.hires}
              cdCount={preset.cd}
              lossyCount={preset.lossy}
              suspectCount={preset.suspect}
              activeFilter={activeFilter}
              onSelectFilter={setActiveFilter}
            />
          </div>

          {/* Proposed M3E Connected Corners Bar */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="pd-caption font-semibold text-[var(--pd-accent)]">
                Proposed M3E Connected Corners
              </span>
              <Badge tone="accent">9999px Caps · 3px Inner Radius · 3px Gap</Badge>
            </div>

            <Card radius="xl" padding="none" surface="surface-2" className="px-4 py-3.5">
              <div className="flex items-center justify-between gap-3">
                <span className="pd-caption font-semibold text-[var(--pd-ink-1)]">
                  Library Health
                </span>
                <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                  {healthyPct}% verified · {issueTotal.toLocaleString()}{' '}
                  {issueTotal === 1 ? 'issue' : 'issues'}
                </span>
              </div>

              {/* M3E Connected Corners Multi-Segment Bar */}
              <div
                role="img"
                aria-label={`M3E Library health: ${preset.hires} Hi-Res, ${preset.cd} Verified Lossless, ${preset.lossy} Lossy, ${preset.suspect} Suspect`}
                className="mt-2.5 flex h-2.5 w-full items-center gap-[3px]"
              >
                {activeSegments.map((seg, i) => {
                  const pct = (seg.count / total) * 100;
                  const isFirst = i === 0;
                  const isLast = i === activeSegments.length - 1;
                  const isHighlighted =
                    (seg.key === 'suspect' && activeFilter === 'suspect') ||
                    (seg.key === 'lossy' && activeFilter === 'lossy');
                  return (
                    <button
                      key={seg.key}
                      type="button"
                      onClick={() => setActiveFilter(seg.target)}
                      aria-label={`${seg.label}: ${seg.count.toLocaleString()}`}
                      data-pd-tooltip={`${seg.label}: ${seg.count.toLocaleString()} (${Math.round(pct)}%)`}
                      style={{
                        width: `${pct}%`,
                        minWidth: '8px',
                        backgroundColor: seg.color,
                        borderTopLeftRadius: isFirst ? '9999px' : '3px',
                        borderBottomLeftRadius: isFirst ? '9999px' : '3px',
                        borderTopRightRadius: isLast ? '9999px' : '3px',
                        borderBottomRightRadius: isLast ? '9999px' : '3px',
                        opacity: activeFilter === 'all' || isHighlighted ? 1 : 0.42,
                      }}
                      className="h-full cursor-pointer transition-[width,opacity,filter] duration-300 hover:brightness-110"
                    />
                  );
                })}
              </div>

              {/* Legend */}
              <div className="mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-1.5">
                {segments.map((seg) => {
                  const isHighlighted =
                    (seg.key === 'suspect' && activeFilter === 'suspect') ||
                    (seg.key === 'lossy' && activeFilter === 'lossy');
                  return (
                    <button
                      key={seg.key}
                      type="button"
                      onClick={() => setActiveFilter(seg.target)}
                      className={`pd-press inline-flex cursor-pointer items-center gap-1.5 text-left transition-opacity ${
                        isHighlighted ? 'opacity-100' : 'opacity-90 hover:opacity-100'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        style={{ backgroundColor: seg.color }}
                        className="h-2 w-2 shrink-0 rounded-full"
                      />
                      <span
                        className={`pd-caption ${
                          isHighlighted
                            ? 'font-semibold text-[var(--pd-ink-1)]'
                            : 'text-[var(--pd-ink-2)]'
                        }`}
                      >
                        {seg.label}
                      </span>
                      <span
                        style={{ color: seg.color }}
                        className="pd-caption pd-tabular font-semibold"
                      >
                        {seg.count.toLocaleString()}
                      </span>
                    </button>
                  );
                })}
              </div>
            </Card>
          </div>
        </div>

        {/* Collapsible Mobile 6px Slim Preview (360px P1A width) */}
        <Card radius="xl" padding="lg" surface="surface-1" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">
                Collapsible Mobile `6px` Slim Preview (P1A · 360px)
              </span>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Tap the mobile card to expand/collapse the 2-column touch-safe legend while keeping the `6px` M3E connected bar always visible.
              </p>
            </div>
            <Button
              size="sm"
              variant="ghost"
              icon={mobileBarExpanded ? 'unfold_less' : 'unfold_more'}
              onClick={() => setMobileBarExpanded((v) => !v)}
            >
              {mobileBarExpanded ? 'Collapse Preview' : 'Expand Preview'}
            </Button>
          </div>

          <div
            style={{
              maxWidth: '360px',
              borderRadius: 'var(--r-xl)',
              backgroundColor: 'var(--pd-surface-0)',
              border: '1px solid var(--pd-hairline-strong)',
            }}
            className="p-3"
          >
            <Card radius="xl" padding="none" surface="surface-1" className="px-3.5 py-1.5">
              <button
                type="button"
                aria-expanded={mobileBarExpanded}
                onClick={() => setMobileBarExpanded((v) => !v)}
                className="flex min-h-[44px] w-full cursor-pointer flex-col justify-center gap-1.5 py-1 text-left"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="pd-caption font-semibold text-[var(--pd-ink-1)]">
                    Library Health
                  </span>
                  <div className="flex min-w-0 items-center gap-1">
                    <span className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                      {healthyPct}% verified · {issueTotal} issues
                    </span>
                    <Icon
                      name="expand_more"
                      size={18}
                      className={`shrink-0 text-[var(--pd-ink-3)] transition-transform duration-200 ${
                        mobileBarExpanded ? 'rotate-180' : ''
                      }`}
                    />
                  </div>
                </div>

                {/* 6px (h-1.5) M3E Connected Corners slim bar */}
                <div className="flex h-1.5 w-full items-center gap-[3px]">
                  {activeSegments.map((seg, i) => {
                    const pct = (seg.count / total) * 100;
                    const isFirst = i === 0;
                    const isLast = i === activeSegments.length - 1;
                    return (
                      <div
                        key={seg.key}
                        style={{
                          width: `${pct}%`,
                          minWidth: '6px',
                          backgroundColor: seg.color,
                          borderTopLeftRadius: isFirst ? '9999px' : '2px',
                          borderBottomLeftRadius: isFirst ? '9999px' : '2px',
                          borderTopRightRadius: isLast ? '9999px' : '2px',
                          borderBottomRightRadius: isLast ? '9999px' : '2px',
                        }}
                        className="h-full transition-[width] duration-300"
                      />
                    );
                  })}
                </div>
              </button>

              {mobileBarExpanded && (
                <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 pb-1.5">
                  {segments.map((seg) => (
                    <button
                      key={seg.key}
                      type="button"
                      onClick={() => setActiveFilter(seg.target)}
                      className="pd-press inline-flex min-h-[44px] cursor-pointer items-center gap-1.5 text-left"
                    >
                      <span
                        aria-hidden="true"
                        style={{ backgroundColor: seg.color }}
                        className="h-2 w-2 shrink-0 rounded-full"
                      />
                      <span className="pd-caption truncate text-[var(--pd-ink-2)]">
                        {seg.shortLabel}
                      </span>
                      <span
                        style={{ color: seg.color }}
                        className="pd-caption pd-tabular font-semibold"
                      >
                        {seg.count.toLocaleString()}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </Card>
          </div>
        </Card>
      </section>
    </div>
  );
}
