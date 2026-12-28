import { useState } from 'react';
import { MasteringHealthStrip } from '../../components/MasteringHealthStrip';
import {
  UnifiedAlbumGroup,
  type UnifiedAlbumGroupRowItem,
} from '../../components/UnifiedAlbumGroup';
import type { MasteringFilter } from '../../state/masteringUi';
import {
  Badge,
  IconButton,
  Segmented,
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
  onActionFeedback,
}: GroupAndHealthPrototypesProps) {
  // Prototype B state
  const [groupDensity, setGroupDensity] = useState<'standard' | 'compact'>('standard');
  const [downloadsExpanded, setDownloadsExpanded] = useState(true);
  const [masteringExpanded, setMasteringExpanded] = useState(true);

  // Prototype A state
  const [presetId, setPresetId] = useState<HealthPreset['id']>('balanced');
  const [activeFilter, setActiveFilter] = useState<MasteringFilter>('all');

  const preset = HEALTH_PRESETS.find((p) => p.id === presetId) ?? HEALTH_PRESETS[0];

  const kidA = SAMPLE_ALBUMS[2];
  const inRainbows = SAMPLE_ALBUMS[1];

  const downloadsRows: UnifiedAlbumGroupRowItem[] = KID_A_DOWNLOAD_TRACKS.map((tr) => ({
    id: tr.id,
    trackNumber: tr.num,
    statusDotColor: 'var(--pd-ok)',
    coverUrl: kidA.coverSvg,
    title: tr.title,
    subtitle: kidA.artist,
    telemetry: studioTelemetry ? tr.telemetry : null,
    duration: tr.duration,
    statusSlot: (
      <Badge tone={tr.statusTone} icon={tr.statusIcon}>
        {tr.statusLabel}
      </Badge>
    ),
    actionSlot: (
      <IconButton
        size="sm"
        variant="ghost"
        icon={tr.primaryActionIcon}
        label={tr.primaryActionLabel}
        onClick={() => onActionFeedback(`Inspecting ${tr.title}`)}
      />
    ),
  }));

  const masteringRows: UnifiedAlbumGroupRowItem[] = IN_RAINBOWS_MASTERING_TRACKS.map((tr) => ({
    id: tr.id,
    trackNumber: tr.num,
    statusDotColor: 'var(--pd-err)',
    coverUrl: inRainbows.coverSvg,
    title: tr.title,
    subtitle: inRainbows.artist,
    telemetry: studioTelemetry ? tr.telemetry : null,
    duration: tr.duration,
    statusSlot: (
      <Badge tone={tr.statusTone} icon={tr.statusIcon}>
        {tr.statusLabel}
      </Badge>
    ),
    actionSlot: (
      <IconButton
        size="sm"
        variant="ghost"
        icon={tr.primaryActionIcon}
        label={tr.primaryActionLabel}
        onClick={() => onActionFeedback(`Opened Spectrogram for ${tr.title}`)}
      />
    ),
  }));

  return (
    <div className="space-y-12">
      {/* =====================================================================
          PROTOTYPE B — Unified Downloads & Mastering Group Component
         ===================================================================== */}
      <section id="group-prototype" className="scroll-mt-32 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="pd-micro text-[var(--pd-accent)]">
              Section 5 · Unified Album Group (Production Component)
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

        <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
          {/* Downloads Group: KID A MNESIA */}
          <UnifiedAlbumGroup
            kindLabel="Downloads Group"
            title={kidA.title}
            subtitle={`${kidA.artist} · ${
              studioTelemetry ? '12/12 completed · FLAC 24/96' : '12/12 completed'
            }`}
            coverUrl={kidA.coverSvg}
            ambientRgb={kidA.ambientRgb}
            density={groupDensity}
            expanded={downloadsExpanded}
            onToggleExpand={() => setDownloadsExpanded((v) => !v)}
            rows={downloadsRows}
            headerRight={
              <>
                <Badge tone="ok" icon="check_circle">
                  12/12 Done
                </Badge>
                <IconButton
                  size="sm"
                  variant="secondary"
                  icon="done_all"
                  label="Clear completed group"
                  onClick={() => onActionFeedback('Cleared KID A MNESIA completed group')}
                />
              </>
            }
          />

          {/* Mastering Group: In Rainbows */}
          <UnifiedAlbumGroup
            kindLabel="Mastering Group"
            title={inRainbows.title}
            subtitle={`${inRainbows.artist} · ${
              studioTelemetry ? '3 suspect · Cutoff < 17 kHz' : '3 suspect tracks to review'
            }`}
            coverUrl={inRainbows.coverSvg}
            ambientRgb={inRainbows.ambientRgb}
            density={groupDensity}
            expanded={masteringExpanded}
            onToggleExpand={() => setMasteringExpanded((v) => !v)}
            rows={masteringRows}
            headerRight={
              <>
                <Badge tone="err" icon="warning">
                  3 Suspect
                </Badge>
                <IconButton
                  size="sm"
                  variant="secondary"
                  icon="swap_horiz"
                  label="Replace all 3 suspect tracks"
                  onClick={() =>
                    onActionFeedback('Queued replacement hunt for In Rainbows (3)')
                  }
                />
              </>
            }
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
              Section 5 · M3E Connected Corners (Production Component)
            </p>
            <h2 className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">
              M3E Multi-Segment Library Health Bar
            </h2>
            <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">
              Production MasteringHealthStrip with 9999px outer caps, 3px inner corners on all adjacent edges, and 3px gaps across Desktop and Mobile 6px slim modes.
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

        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
          {/* Desktop Production Bar */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="pd-caption font-semibold text-[var(--pd-ink-1)]">
                Desktop Production (`MasteringHealthStrip.tsx`)
              </span>
              <Badge tone="accent">9999px Caps · 3px Inner · 3px Gap</Badge>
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

          {/* Mobile 6px Slim Collapsible Production Bar (360px P1A width) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 px-1">
              <span className="pd-caption font-semibold text-[var(--pd-ink-1)]">
                Mobile 6px Slim Collapsible (P1A · 360px)
              </span>
              <Badge tone="neutral">Tap to Expand Legend</Badge>
            </div>
            <div
              style={{
                maxWidth: '360px',
                borderRadius: 'var(--r-lg)',
                backgroundColor: 'var(--pd-surface-0)',
                border: '1px solid var(--pd-hairline-strong)',
              }}
              className="p-3"
            >
              <MasteringHealthStrip
                compact
                collapsible
                hiresCount={preset.hires}
                cdCount={preset.cd}
                lossyCount={preset.lossy}
                suspectCount={preset.suspect}
                activeFilter={activeFilter}
                onSelectFilter={setActiveFilter}
              />
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
