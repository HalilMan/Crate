import { useEffect, useRef, useState } from 'react';
import {
  ArtworkLightbox,
  Badge,
  Button,
  Card,
  ConfirmModal,
  CoverImage,
  Icon,
  IconButton,
  MarqueeText,
  Modal,
  Sheet,
  Slider,
  openCrateContextMenu,
  type ContextMenuEntry,
} from '../../ui';
import { SAMPLE_ALBUMS } from './sampleData';

interface OverlaysSectionProps {
  studioTelemetry: boolean;
  onActionFeedback: (msg: string) => void;
}

export function OverlaysSection({
  studioTelemetry,
  onActionFeedback,
}: OverlaysSectionProps) {
  const [modalOpen, setModalOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sheetSide, setSheetSide] = useState<'right' | 'bottom'>('right');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  // Live MiniPlayerBar visual specimen state
  const [miniPlaying, setMiniPlaying] = useState(true);
  const [miniProgress, setMiniProgress] = useState(214);
  const [miniVolume, setMiniVolume] = useState(0.82);
  const [miniMuted, setMiniMuted] = useState(false);
  const [deviceTarget, setDeviceTarget] = useState<'desktop' | 'phone'>('desktop');
  const specimenVolRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = specimenVolRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.05 : -0.05;
      setMiniVolume((prevVol) => {
        const next = Math.min(1, Math.max(0, Number((prevVol + delta).toFixed(2))));
        setMiniMuted(next === 0);
        return next;
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const ram = SAMPLE_ALBUMS[0];
  const miniDuration = 544; // 9:04

  const fmtSec = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  };

  const buildSampleContextItems = (): ContextMenuEntry[] => [
    {
      label: 'Play Preview',
      icon: 'play_arrow',
      shortcut: 'Space',
      onSelect: () => onActionFeedback('ContextMenu -> Play Preview'),
    },
    {
      label: 'Mastering Details (Spectrogram)',
      icon: 'graphic_eq',
      shortcut: 'I',
      onSelect: () => {
        setSheetSide('right');
        setSheetOpen(true);
      },
    },
    {
      label: 'Upgrade / Repick Source',
      icon: 'swap_horiz',
      onSelect: () => onActionFeedback('ContextMenu -> Repick Source'),
    },
    { type: 'separator' },
    {
      label: 'Copy Title',
      icon: 'content_copy',
      shortcut: 'Ctrl+C',
      onSelect: () => onActionFeedback('Copied Random Access Memories'),
    },
    { type: 'separator' },
    {
      label: 'Move to Trash',
      icon: 'delete',
      danger: true,
      onSelect: () => setConfirmOpen(true),
    },
  ];

  const volPct = miniMuted ? 0 : Math.round(miniVolume * 100);
  const volIcon =
    miniMuted || volPct === 0 ? 'volume_off' : volPct < 50 ? 'volume_down' : 'volume_up';

  return (
    <section id="overlays" className="scroll-mt-32 space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="pd-micro text-[var(--pd-accent)]">Section 6 · Overlays & Floating Chrome</p>
          <h2 className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">
            Portaled Overlays, Tooltips & Floating Mini Player
          </h2>
        </div>
        <Badge tone="ok" icon="layers">
          createPortal(..., document.body) · .pd-glass
        </Badge>
      </div>

      {/* Interactive Trigger Grid */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {/* Modal & ConfirmModal */}
        <Card radius="xl" padding="lg" surface="surface-2" className="flex flex-col justify-between gap-4">
          <div>
            <div className="pd-heading-sm text-[var(--pd-ink-1)]">Portaled Modal & Confirm</div>
            <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">
              Renders via `createPortal` above all shell chrome (`z-[110]`) with frosted `.pd-glass`, `Esc` dismissal, and `20px` radius.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" icon="open_in_new" onClick={() => setModalOpen(true)}>
              Open Modal
            </Button>
            <Button size="sm" variant="danger" icon="delete" onClick={() => setConfirmOpen(true)}>
              Confirm Dialog
            </Button>
          </div>
        </Card>

        {/* Sheet (Right & Bottom) */}
        <Card radius="xl" padding="lg" surface="surface-2" className="flex flex-col justify-between gap-4">
          <div>
            <div className="pd-heading-sm text-[var(--pd-ink-1)]">Portaled Sheet</div>
            <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">
              Slide-in inspection drawers for Mastering Certificates and source pickers (`side="right"` or `side="bottom"`).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              icon="dock_to_left"
              onClick={() => {
                setSheetSide('right');
                setSheetOpen(true);
              }}
            >
              Right Sheet
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon="bottom_sheets"
              onClick={() => {
                setSheetSide('bottom');
                setSheetOpen(true);
              }}
            >
              Bottom Sheet
            </Button>
          </div>
        </Card>

        {/* Square ArtworkLightbox with Live Play/Pause Toggle */}
        <Card radius="xl" padding="lg" surface="surface-2" className="flex flex-col justify-between gap-4">
          <div>
            <div className="pd-heading-sm text-[var(--pd-ink-1)]">Square ArtworkLightbox</div>
            <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">
              Strictly `shape="square"` (`z-[120]`) with live animated artwork Play/Pause toggle in top-right controls.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setLightboxOpen(true)}
              aria-label="Open artwork lightbox"
              className="pd-press h-11 w-11 shrink-0 cursor-pointer overflow-hidden"
              style={{ borderRadius: 'var(--r-sm)' }}
            >
              <CoverImage src={ram.coverSvg} alt={ram.title} radius="sm" />
            </button>
            <Button
              size="sm"
              variant="secondary"
              icon="zoom_in"
              onClick={() => setLightboxOpen(true)}
            >
              Open Live Lightbox
            </Button>
          </div>
        </Card>

        {/* ContextMenu Trigger + Right-Click Pad */}
        <Card
          radius="xl"
          padding="lg"
          surface="surface-2"
          onContextMenu={(e) => openCrateContextMenu(e, buildSampleContextItems(), ram.title)}
          className="flex flex-col justify-between gap-4"
        >
          <div>
            <div className="pd-heading-sm text-[var(--pd-ink-1)]">Dynamic ContextMenu</div>
            <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">
              Right-click anywhere on this card or click below to trigger the live `.pd-glass` keyboard-navigable menu (`16px` outer / `8px` inner).
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              icon="menu_open"
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                openCrateContextMenu(
                  {
                    preventDefault: () => {},
                    stopPropagation: () => {},
                    clientX: rect.left,
                    clientY: rect.bottom + 8,
                  } as unknown as React.MouseEvent,
                  buildSampleContextItems(),
                  `${ram.artist} — ${ram.title}`,
                );
              }}
            >
              Open Context Menu
            </Button>
          </div>
        </Card>

        {/* Custom P1D Tooltip Targets */}
        <Card radius="xl" padding="lg" surface="surface-2" className="flex flex-col justify-between gap-4 md:col-span-2">
          <div>
            <div className="pd-heading-sm text-[var(--pd-ink-1)]">Custom P1D Tooltip (`TooltipHost`)</div>
            <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">
              Element-anchored by default (`8px` above/below with directional origin, `620ms` warm-up, instant hide on click/scroll). Hover to inspect.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Button
              size="sm"
              variant="secondary"
              icon="center_focus_strong"
              data-pd-tooltip="Element-anchored P1D glass tooltip (default · 8px above/below)"
              onClick={() => onActionFeedback('Tested element tooltip')}
            >
              Hover Element Tooltip
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon="mouse"
              data-pd-tooltip="Opt-in cursor-anchored tooltip (+12px pointer offset)"
              data-pd-tooltip-anchor="cursor"
              onClick={() => onActionFeedback('Tested cursor tooltip')}
            >
              Hover Cursor Opt-In
            </Button>
            <IconButton
              size="sm"
              variant="ghost"
              icon="verified"
              label="Verified Lossless · FLAC 24/88.2"
              onClick={() => onActionFeedback('Verified badge clicked')}
            />
          </div>
        </Card>
      </div>

      {/* Live MiniPlayerBar Visual Specimen */}
      <Card radius="xl" padding="lg" surface="surface-1" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className="pd-heading-sm text-[var(--pd-ink-1)]">
              Floating `MiniPlayerBar` Visual Specimen
            </span>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              `h-14` (`56px`) `--r-pill` `.pd-glass` capsule with `38x38` cover, `MarqueeText`, Device Switcher left of `Prev`, square `Stop`, continuous scrub, and wheel-scrollable volume with symmetric padding.
            </p>
          </div>
          <Badge tone="neutral">Zero 30s Badge · Zero Muddy Bleed</Badge>
        </div>

        {/* Vibrant stage backdrop to verify .pd-glass refraction */}
        <div
          style={{
            borderRadius: 'var(--r-lg)',
            background:
              'radial-gradient(circle at 18% 40%, color-mix(in srgb, var(--pd-accent) 26%, transparent) 0%, transparent 55%), radial-gradient(circle at 82% 60%, color-mix(in srgb, var(--pd-hires) 22%, transparent) 0%, transparent 58%), var(--pd-surface-0)',
          }}
          className="flex items-center justify-center px-4 py-8"
        >
          <div
            style={{ borderRadius: 'var(--r-pill)' }}
            className="pd-glass flex h-14 w-full max-w-[820px] items-center gap-3 px-[9px]"
          >
            {/* 38x38 Cover + MarqueeText Track Info */}
            <div className="flex min-w-0 max-w-[215px] shrink-0 items-center gap-2.5">
              <div
                style={{ borderRadius: 'var(--r-pill)' }}
                className="h-[38px] w-[38px] shrink-0 overflow-hidden ring-1 ring-white/15"
              >
                <CoverImage src={ram.coverSvg} alt={ram.title} radius="pill" className="h-[38px] w-[38px]" />
              </div>
              <div className="min-w-0 flex-1">
                <MarqueeText className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                  Giorgio by Moroder (feat. Giorgio Moroder) — Studio Master
                </MarqueeText>
                <div className="pd-micro truncate text-[var(--pd-ink-2)]">
                  {studioTelemetry ? 'Daft Punk · FLAC 24/88.2' : 'Daft Punk'}
                </div>
              </div>
            </div>

            {/* Transport Cluster: Device Switcher | Prev | Play/Pause | Next | Stop */}
            <div className="flex shrink-0 items-center gap-1">
              <IconButton
                size="sm"
                variant="ghost"
                pill
                active={deviceTarget === 'phone'}
                icon={deviceTarget === 'phone' ? 'smartphone' : 'devices'}
                label={
                  deviceTarget === 'phone'
                    ? 'Playing on Phone (click to switch to Desktop)'
                    : 'Switch playback output device'
                }
                onClick={() =>
                  setDeviceTarget((d) => (d === 'desktop' ? 'phone' : 'desktop'))
                }
              />
              <IconButton
                size="sm"
                variant="ghost"
                pill
                icon="skip_previous"
                filled
                label="Previous track"
                onClick={() => setMiniProgress(0)}
              />
              <IconButton
                size="sm"
                variant="primary"
                pill
                icon={miniPlaying ? 'pause' : 'play_arrow'}
                filled
                label={miniPlaying ? 'Pause' : 'Play'}
                onClick={() => setMiniPlaying((v) => !v)}
              />
              <IconButton
                size="sm"
                variant="ghost"
                pill
                icon="skip_next"
                filled
                label="Next track"
                onClick={() => setMiniProgress(0)}
              />
              <IconButton
                size="sm"
                variant="ghost"
                icon="stop"
                filled
                label="Stop playback"
                onClick={() => {
                  setMiniPlaying(false);
                  setMiniProgress(0);
                }}
              />
            </div>

            {/* Wide Continuous Scrub Slider */}
            <div className="hidden min-w-0 flex-1 items-center gap-2 sm:flex">
              <span className="pd-micro pd-tabular w-9 text-right text-[var(--pd-ink-2)]">
                {fmtSec(miniProgress)}
              </span>
              <Slider
                value={miniProgress}
                min={0}
                max={miniDuration}
                step={1}
                onChange={setMiniProgress}
                aria-label="Playback position"
                className="min-w-0 flex-1"
              />
              <span className="pd-micro pd-tabular w-9 text-[var(--pd-ink-3)]">
                {fmtSec(miniDuration)}
              </span>
            </div>

            {/* Connected Hover-Only Borderless Volume Pill (symmetric 9px right margin matching left cover) */}
            <div
              ref={specimenVolRef}
              data-pd-tooltip={`Volume ${volPct}% — scroll mouse wheel to adjust`}
              style={{
                height: '38px',
                borderRadius: 'var(--r-pill)',
              }}
              className="pd-volume-pill flex shrink-0 items-center gap-1.5 pl-1 pr-3 transition-colors"
            >
              <button
                type="button"
                aria-label={miniMuted ? 'Unmute' : 'Mute'}
                data-pd-tooltip={miniMuted ? 'Unmute' : 'Mute'}
                onClick={() => setMiniMuted((v) => !v)}
                className="pd-press inline-flex h-[30px] w-[30px] cursor-pointer items-center justify-center rounded-full text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)]"
              >
                <Icon name={volIcon} size={18} />
              </button>
              <Slider
                value={miniMuted ? 0 : miniVolume}
                min={0}
                max={1}
                step={0.01}
                wheelStep={0.05}
                onChange={(v) => {
                  setMiniVolume(v);
                  setMiniMuted(v === 0);
                }}
                aria-label="Volume (scroll wheel adjusts ±5%)"
                className="w-20"
              />
            </div>
          </div>
        </div>
      </Card>

      {/* Portaled Live Overlays */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Album Pairing & Source Audit"
        subtitle="Random Access Memories · Daft Punk (2013)"
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon="check"
              onClick={() => {
                setModalOpen(false);
                onActionFeedback('Saved Modal changes');
              }}
            >
              Confirm Match
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="flex items-center gap-3">
            <div className="h-14 w-14 shrink-0 overflow-hidden" style={{ borderRadius: 'var(--r-sm)' }}>
              <CoverImage src={ram.coverSvg} alt={ram.title} radius="sm" />
            </div>
            <div className="min-w-0">
              <div className="pd-body-md font-semibold text-[var(--pd-ink-1)]">{ram.title}</div>
              <div className="pd-caption text-[var(--pd-ink-2)]">
                13 tracks · Verified Lossless Master
              </div>
            </div>
          </div>
          <p className="pd-body-sm text-[var(--pd-ink-2)]">
            Portaled cleanly to `document.body` so modals sit centered above the Sidebar, Topbar, and Mini Player without clipping inside scrollable viewports.
          </p>
        </div>
      </Modal>

      <ConfirmModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          onActionFeedback('Confirmed destructive action');
        }}
        title="Move sample track to Trash?"
        description="This demonstrates the standard P1D destructive ConfirmModal with Esc support and danger button styling."
        confirmLabel="Move to Trash"
        danger
      />

      <Sheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        side={sheetSide}
        title="Mastering Certificate Preview"
        subtitle="Giorgio by Moroder · Daft Punk"
        footer={
          <Button size="sm" variant="secondary" onClick={() => setSheetOpen(false)}>
            Close Sheet
          </Button>
        }
      >
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="ok" icon="verified">
              Pass · Genuine Hi-Res
            </Badge>
            <Badge tone="hires" icon="high_quality">
              FLAC 24/88.2
            </Badge>
          </div>
          <div
            style={{
              borderRadius: 'var(--r-md)',
              background:
                'linear-gradient(180deg, rgba(167,139,250,0.35) 0%, rgba(60,198,122,0.28) 48%, rgba(9,9,11,0.92) 100%)',
              border: '1px solid var(--pd-hairline-strong)',
            }}
            className="flex h-36 flex-col justify-between p-3.5"
          >
            <div className="flex items-center justify-between text-white/80">
              <span className="pd-micro">FFT Spectral Ceiling</span>
              <span className="pd-micro pd-tabular">44.1 kHz Nyquist</span>
            </div>
            <div className="flex items-end gap-1 h-16">
              {[58, 72, 66, 84, 79, 91, 86, 74, 88, 94, 78, 69, 82, 75, 64, 71].map((h, i) => (
                <span
                  key={i}
                  style={{
                    height: `${h}%`,
                    backgroundColor: i % 3 === 0 ? 'var(--pd-hires)' : 'var(--pd-ok)',
                    borderRadius: '3px',
                  }}
                  className="flex-1 opacity-85"
                />
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <div
              style={{ borderRadius: 'var(--r-md)', backgroundColor: 'var(--pd-surface-1)' }}
              className="p-3"
            >
              <div className="pd-micro text-[var(--pd-ink-3)]">MD5 Integrity</div>
              <div className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ok)]">
                Verified Match
              </div>
            </div>
            <div
              style={{ borderRadius: 'var(--r-md)', backgroundColor: 'var(--pd-surface-1)' }}
              className="p-3"
            >
              <div className="pd-micro text-[var(--pd-ink-3)]">Bitrate</div>
              <div className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ink-1)]">
                2,940 kbps
              </div>
            </div>
          </div>
        </div>
      </Sheet>

      <ArtworkLightbox
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        src={ram.coverSvg}
        previewSrc={ram.coverSvg}
        alt={ram.title}
        title={ram.title}
        subtitle={ram.artist}
        shape="square"
        liveMediaUrl={ram.liveCoverSvg}
        liveMediaKind="gif"
        liveMediaActive
      />
    </section>
  );
}
