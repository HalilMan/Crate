import { Fragment, useState } from 'react';
import { Badge, Button, CoverImage, Icon, IconButton, Segmented } from '../../ui';
import { SHELL_QUEUE_TRACKS } from './sampleData';

type ShellStyle = 'current' | 'borderless' | 'panels';
type PreviewWidth = 'wide' | 'narrow';

const SHELL_NAV = [
  { id: 'home', label: 'Home', icon: 'home' },
  { id: 'search', label: 'Search', icon: 'search' },
  { id: 'library', label: 'Library', icon: 'library_music' },
  { id: 'wanted', label: 'Wanted', icon: 'auto_awesome' },
  { id: 'mastering', label: 'Mastering', icon: 'graphic_eq' },
  { id: 'downloads', label: 'Downloads', icon: 'download' },
] as const;

const SHELL_DESCRIPTIONS: Record<ShellStyle, { title: string; summary: string }> = {
  current: {
    title: '1. Current Shell',
    summary:
      'Full-height sidebar with vertical border + half-width 48px topbar with bottom hairline + bordered right Up Next rail.',
  },
  borderless: {
    title: '2. Borderless Tonal Shell',
    summary:
      'Pure tonal surface contrast (surface-1 sidebar, surface-0 stage) with zero topbar hairline and a clean single-row Up Next header.',
  },
  panels: {
    title: '3. Separated Rounded Panels (Spotify / Linear style)',
    summary:
      'Full-width 44px topbar [Crate / <- -> | - □ ×] above equal 16px rounded Sidebar, Main Stage, and Up Next panels separated by 8px gaps over --pd-surface-0.',
  },
};

export function ShellLayoutPrototype({
  onActionFeedback,
}: {
  onActionFeedback: (msg: string) => void;
}) {
  const [shellStyle, setShellStyle] = useState<ShellStyle>('panels');
  const [previewWidth, setPreviewWidth] = useState<PreviewWidth>('wide');
  const [activeNav, setActiveNav] = useState<string>('library');
  const [queueOpen, setQueueOpen] = useState(true);
  const [activeTrackId, setActiveTrackId] = useState<string>(SHELL_QUEUE_TRACKS[0].id);
  const [playing, setPlaying] = useState(true);
  const [hoveredQueueIdx, setHoveredQueueIdx] = useState<number | null>(null);

  const isNarrow = previewWidth === 'narrow';
  const currentTrack =
    SHELL_QUEUE_TRACKS.find((t) => t.id === activeTrackId) ?? SHELL_QUEUE_TRACKS[0];
  const meta = SHELL_DESCRIPTIONS[shellStyle];

  const renderUpNextContent = (isFloatingDrawer: boolean) => (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Single-Row Up Next Header + Close Button */}
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="queue_music" size={18} filled className="text-[var(--pd-accent)]" />
          <span className="pd-body-sm truncate font-semibold text-[var(--pd-ink-1)]">Up Next</span>
          <span className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
            {SHELL_QUEUE_TRACKS.length}
          </span>
        </div>
        <IconButton
          size="sm"
          variant="ghost"
          pill
          icon="close"
          label="Close Up Next"
          onClick={() => setQueueOpen(false)}
        />
      </div>

      {!isFloatingDrawer && shellStyle === 'current' && (
        <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />
      )}

      {/* Queue Rows with Standalone 1px Dividers */}
      <div
        className="flex-1 overflow-y-auto px-2 pb-2"
        onMouseLeave={() => setHoveredQueueIdx(null)}
      >
        {SHELL_QUEUE_TRACKS.map((tr, idx) => {
          const isCurrent = tr.id === activeTrackId;
          const prev = idx > 0 ? SHELL_QUEUE_TRACKS[idx - 1] : null;
          const hideDivider =
            idx === 0 ||
            isCurrent ||
            prev?.id === activeTrackId ||
            hoveredQueueIdx === idx ||
            hoveredQueueIdx === idx - 1;

          return (
            <Fragment key={tr.id}>
              {idx > 0 && (
                <div
                  aria-hidden="true"
                  style={{
                    backgroundColor: 'var(--pd-hairline)',
                    opacity: hideDivider ? 0 : 0.75,
                  }}
                  className="mx-2 h-px transition-opacity duration-150"
                />
              )}
              <button
                type="button"
                onMouseEnter={() => setHoveredQueueIdx(idx)}
                onClick={() => setActiveTrackId(tr.id)}
                style={{
                  borderRadius: 'var(--r-sm)',
                  backgroundColor: isCurrent ? 'var(--pd-accent-soft)' : undefined,
                }}
                className={`flex w-full cursor-pointer items-center gap-2.5 px-2 py-2 text-left transition-colors ${
                  isCurrent ? '' : 'hover:bg-[var(--pd-surface-3)]/60'
                }`}
              >
                <div className="h-9 w-9 shrink-0 overflow-hidden" style={{ borderRadius: '6px' }}>
                  <CoverImage src={tr.cover} alt={tr.title} radius="none" className="h-9 w-9" />
                </div>
                <div className="min-w-0 flex-1">
                  <div
                    className={`pd-caption truncate font-semibold ${
                      isCurrent ? 'text-[var(--pd-accent)]' : 'text-[var(--pd-ink-1)]'
                    }`}
                  >
                    {tr.title}
                  </div>
                  <div className="pd-micro truncate text-[var(--pd-ink-2)]">{tr.artist}</div>
                </div>
                <span className="pd-micro pd-tabular shrink-0 text-[var(--pd-ink-3)]">
                  {tr.duration}
                </span>
              </button>
            </Fragment>
          );
        })}
      </div>
    </div>
  );

  const renderWindowControls = () => (
    <div className="flex shrink-0 items-center gap-0.5">
      <button
        type="button"
        aria-label="Minimize window"
        onClick={() => onActionFeedback('Window minimize')}
        className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-[6px] text-[var(--pd-ink-2)] hover:bg-[var(--pd-surface-3)] hover:text-[var(--pd-ink-1)]"
      >
        <Icon name="remove" size={16} />
      </button>
      <button
        type="button"
        aria-label="Maximize window"
        onClick={() => onActionFeedback('Window maximize')}
        className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-[6px] text-[var(--pd-ink-2)] hover:bg-[var(--pd-surface-3)] hover:text-[var(--pd-ink-1)]"
      >
        <Icon name="crop_square" size={14} />
      </button>
      <button
        type="button"
        aria-label="Close window"
        onClick={() => onActionFeedback('Window close')}
        className="inline-flex h-7 w-8 cursor-pointer items-center justify-center rounded-[6px] text-[var(--pd-ink-2)] hover:bg-[var(--pd-err)] hover:text-white"
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  );

  const renderSidebarNav = (collapsed: boolean, showBrandHeader: boolean) => (
    <div className="flex h-full flex-col justify-between p-2">
      <div className="space-y-1">
        {showBrandHeader && (
          <div
            className={`mb-2 flex h-10 items-center ${
              collapsed ? 'justify-center' : 'gap-2 px-2.5'
            }`}
          >
            <span
              style={{ backgroundColor: 'var(--pd-accent)', color: 'var(--pd-accent-ink)' }}
              className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
            >
              <Icon name="album" size={18} filled />
            </span>
            {!collapsed && (
              <span className="pd-heading-sm truncate text-[var(--pd-ink-1)]">Crate</span>
            )}
          </div>
        )}
        {SHELL_NAV.map((item) => {
          const active = activeNav === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveNav(item.id)}
              aria-label={item.label}
              data-pd-tooltip={collapsed ? item.label : undefined}
              data-active={active ? 'true' : 'false'}
              style={{ borderRadius: 'var(--r-pill)' }}
              className={`pd-sidebar-item flex h-9 w-full cursor-pointer items-center transition-colors ${
                collapsed ? 'justify-center px-0' : 'gap-2.5 px-3'
              }`}
            >
              <Icon name={item.icon} size={18} filled={active} />
              {!collapsed && <span className="pd-body-sm truncate font-medium">{item.label}</span>}
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={() => onActionFeedback('Opened Settings in shell preview')}
        aria-label="Settings"
        data-pd-tooltip={collapsed ? 'Settings' : undefined}
        style={{ borderRadius: 'var(--r-pill)' }}
        className={`pd-sidebar-item flex h-9 w-full cursor-pointer items-center transition-colors ${
          collapsed ? 'justify-center px-0' : 'gap-2.5 px-3'
        }`}
      >
        <Icon name="settings" size={18} />
        {!collapsed && <span className="pd-body-sm truncate font-medium">Settings</span>}
      </button>
    </div>
  );

  const renderMainStage = () => (
    <div className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-center overflow-hidden px-5 py-6">
      {/* Top-right Queue Toggle inside Now Playing stage */}
      <div className="absolute right-3.5 top-3 z-10 flex items-center gap-2">
        <Badge tone="neutral">{isNarrow ? '760px · Drawer Mode' : '1280px · Docked Mode'}</Badge>
        <Button
          size="sm"
          variant={queueOpen ? 'secondary' : 'ghost'}
          icon="queue_music"
          iconFilled={queueOpen}
          onClick={() => setQueueOpen((v) => !v)}
        >
          Up Next
        </Button>
      </div>

      {/* Centered Now Playing Stage (Never squashed even when narrow!) */}
      <div className="flex max-w-[340px] flex-col items-center text-center">
        <div
          style={{
            borderRadius: 'var(--r-lg)',
            boxShadow: '0 18px 40px rgba(0, 0, 0, 0.34)',
          }}
          className="h-36 w-36 overflow-hidden"
        >
          <CoverImage src={currentTrack.cover} alt={currentTrack.title} radius="lg" />
        </div>
        <h3 className="pd-heading-sm mt-4 text-[var(--pd-ink-1)]">{currentTrack.title}</h3>
        <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
          {currentTrack.artist} · {currentTrack.album}
        </p>

        {/* Transport cluster */}
        <div className="mt-4 flex items-center gap-2">
          <IconButton
            size="sm"
            variant="ghost"
            pill
            icon="skip_previous"
            filled
            label="Previous track"
            onClick={() => {
              const idx = SHELL_QUEUE_TRACKS.findIndex((t) => t.id === activeTrackId);
              const prev =
                SHELL_QUEUE_TRACKS[(idx - 1 + SHELL_QUEUE_TRACKS.length) % SHELL_QUEUE_TRACKS.length];
              setActiveTrackId(prev.id);
            }}
          />
          <IconButton
            size="md"
            variant="primary"
            pill
            icon={playing ? 'pause' : 'play_arrow'}
            filled
            label={playing ? 'Pause' : 'Play'}
            onClick={() => setPlaying((v) => !v)}
          />
          <IconButton
            size="sm"
            variant="ghost"
            pill
            icon="skip_next"
            filled
            label="Next track"
            onClick={() => {
              const idx = SHELL_QUEUE_TRACKS.findIndex((t) => t.id === activeTrackId);
              const next = SHELL_QUEUE_TRACKS[(idx + 1) % SHELL_QUEUE_TRACKS.length];
              setActiveTrackId(next.id);
            }}
          />
        </div>
      </div>

      {/* Narrow Mode: Floating Slide-Over Up Next Drawer (never squashes or replaces Now Playing!) */}
      {isNarrow && queueOpen && (
        <>
          <div
            onClick={() => setQueueOpen(false)}
            className="pd-backdrop-in absolute inset-0 z-20 bg-black/35"
          />
          <aside
            style={{ borderRadius: 'var(--r-lg)' }}
            className="pd-glass pd-sheet-in-right absolute bottom-3 right-3 top-3 z-30 w-[264px] max-w-[calc(100%-24px)] overflow-hidden"
          >
            {renderUpNextContent(true)}
          </aside>
        </>
      )}
    </div>
  );

  return (
    <section id="shell-layouts" className="scroll-mt-32 space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="pd-micro text-[var(--pd-accent)]">
            Section 5 · Prototype C (Desktop Shell Geometry)
          </p>
          <h2 className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">
            Desktop Shell Layout Switcher
          </h2>
          <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">{meta.summary}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            size="md"
            value={shellStyle}
            onChange={setShellStyle}
            aria-label="Desktop shell architecture"
            options={[
              { value: 'current', label: 'Current Shell' },
              { value: 'borderless', label: 'Borderless Tonal' },
              { value: 'panels', label: 'Rounded Panels' },
            ]}
          />
          <Segmented
            size="md"
            value={previewWidth}
            onChange={setPreviewWidth}
            aria-label="Shell viewport width"
            options={[
              { value: 'wide', label: 'Wide (1280px)', icon: 'desktop_windows' },
              { value: 'narrow', label: 'Narrow (760px)', icon: 'tablet' },
            ]}
          />
        </div>
      </div>

      {/* Scaled Interactive Workspace Frame */}
      <div className="flex w-full min-w-0 justify-center">
        <div
          style={{
            width: isNarrow ? 'min(100%, 760px)' : '100%',
            maxWidth: '100%',
            height: '460px',
            borderRadius: 'var(--r-lg)',
            backgroundColor: 'var(--pd-surface-0)',
            border: '1px solid var(--pd-hairline-strong)',
            boxShadow: '0 20px 50px rgba(0, 0, 0, 0.28)',
          }}
          className="relative flex min-w-0 flex-col overflow-hidden transition-[width] duration-300"
        >
          {/* MODE 3: Separated Rounded Panels — Full-width 44px topbar + 8px gap rounded panels */}
          {shellStyle === 'panels' ? (
            <>
              {/* Full-width 44px Topbar: [Crate / <- -> | - □ ×] */}
              <header className="flex h-11 shrink-0 items-center justify-between gap-3 px-3">
                <div className="flex items-center gap-2">
                  <span
                    style={{ backgroundColor: 'var(--pd-accent)', color: 'var(--pd-accent-ink)' }}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-full"
                  >
                    <Icon name="album" size={16} filled />
                  </span>
                  <span className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Crate</span>
                  <div className="ml-2 flex items-center gap-1">
                    <IconButton
                      size="sm"
                      variant="ghost"
                      pill
                      icon="chevron_left"
                      label="Back"
                      onClick={() => onActionFeedback('Navigate back')}
                    />
                    <IconButton
                      size="sm"
                      variant="ghost"
                      pill
                      icon="chevron_right"
                      label="Forward"
                      onClick={() => onActionFeedback('Navigate forward')}
                    />
                  </div>
                </div>

                <span className="pd-micro hidden min-w-0 truncate text-[var(--pd-ink-3)] lg:inline">
                  Full-width 44px Titlebar · 8px Panel Gutters · 16px Panel Radii
                </span>

                {renderWindowControls()}
              </header>

              {/* Equal 16px Rounded Panels over --pd-surface-0 separated by 8px gaps */}
              <div className="flex min-h-0 min-w-0 flex-1 gap-2 px-2 pb-2">
                {/* Sidebar Panel */}
                <aside
                  style={{
                    borderRadius: 'var(--r-lg)',
                    backgroundColor: 'var(--pd-surface-1)',
                  }}
                  className={`shrink-0 overflow-hidden transition-[width] duration-200 ${
                    isNarrow ? 'w-[60px]' : 'w-[152px] lg:w-[188px]'
                  }`}
                >
                  {renderSidebarNav(isNarrow, false)}
                </aside>

                {/* Main Stage Panel */}
                <div
                  style={{
                    borderRadius: 'var(--r-lg)',
                    backgroundColor: 'var(--pd-surface-1)',
                  }}
                  className="relative flex min-w-0 flex-1 overflow-hidden"
                >
                  {renderMainStage()}
                </div>

                {/* Docked Right Up Next Panel (Wide only; Narrow uses floating drawer inside stage) */}
                {!isNarrow && queueOpen && (
                  <aside
                    style={{
                      borderRadius: 'var(--r-lg)',
                      backgroundColor: 'var(--pd-surface-1)',
                    }}
                    className="w-[216px] lg:w-[248px] shrink-0 overflow-hidden"
                  >
                    {renderUpNextContent(false)}
                  </aside>
                )}
              </div>
            </>
          ) : (
            /* MODE 1 (Current Shell) & MODE 2 (Borderless Tonal Shell) */
            <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
              {/* Full-height Sidebar */}
              <aside
                style={{
                  backgroundColor: 'var(--pd-surface-1)',
                  borderRight:
                    shellStyle === 'current' ? '1px solid var(--pd-hairline)' : 'none',
                }}
                className={`shrink-0 overflow-hidden transition-[width] duration-200 ${
                  isNarrow ? 'w-[60px]' : 'w-[156px] lg:w-[192px]'
                }`}
              >
                {renderSidebarNav(isNarrow, true)}
              </aside>

              {/* Right Column: Half-Width Topbar + Stage + Docked Queue */}
              <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <header
                  style={{
                    borderBottom:
                      shellStyle === 'current' ? '1px solid var(--pd-hairline)' : 'none',
                    backgroundColor:
                      shellStyle === 'current' ? 'var(--pd-surface-1)' : 'var(--pd-surface-0)',
                  }}
                  className="flex h-12 shrink-0 items-center justify-between gap-2 px-3"
                >
                  <div className="flex items-center gap-1">
                    <IconButton
                      size="sm"
                      variant="ghost"
                      pill
                      icon="chevron_left"
                      label="Back"
                      onClick={() => onActionFeedback('Navigate back')}
                    />
                    <IconButton
                      size="sm"
                      variant="ghost"
                      pill
                      icon="chevron_right"
                      label="Forward"
                      onClick={() => onActionFeedback('Navigate forward')}
                    />
                  </div>
                  <span className="pd-micro hidden min-w-0 truncate text-[var(--pd-ink-3)] lg:inline">
                    {shellStyle === 'current'
                      ? 'Half-width 48px Topbar + Hairline Borders'
                      : 'Borderless Tonal Contrast · Zero Hairlines'}
                  </span>
                  {renderWindowControls()}
                </header>

                <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                  <div className="relative flex min-w-0 flex-1 overflow-hidden bg-[var(--pd-surface-0)]">
                    {renderMainStage()}
                  </div>

                  {!isNarrow && queueOpen && (
                    <aside
                      style={{
                        backgroundColor: 'var(--pd-surface-1)',
                        borderLeft:
                          shellStyle === 'current' ? '1px solid var(--pd-hairline)' : 'none',
                      }}
                      className="w-[216px] lg:w-[248px] shrink-0 overflow-hidden"
                    >
                      {renderUpNextContent(false)}
                    </aside>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
