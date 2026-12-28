import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  Icon,
  IconButton,
  Input,
  MissingCoverBadge,
  OwnedCoverBadge,
  SearchInput,
  Segmented,
  Select,
  Toggle,
  ToggleRow,
  type ControlSize,
} from '../../ui';
import { SAMPLE_ALBUMS } from './sampleData';

interface FoundationsAndControlsProps {
  studioTelemetry: boolean;
  onActionFeedback: (msg: string) => void;
}

const SURFACE_LADDER = [
  { token: '--pd-surface-0', alias: '--pd-bg / Canvas', note: 'Window root & deep well' },
  { token: '--pd-surface-1', alias: 'Rail / Top Strip', note: 'Sidebar & quiet containers' },
  { token: '--pd-surface-2', alias: 'Card / Control Well', note: 'Elevated cards, inputs, panels' },
  { token: '--pd-surface-3', alias: 'Hover / Active Pill', note: 'Secondary fills & active thumbs' },
];

const SEMANTIC_SWATCHES = [
  { token: '--pd-ok', label: 'Verified', meaning: 'Lossless / Completed', icon: 'check_circle' },
  { token: '--pd-warn', label: 'Upgrade', meaning: 'Lossy / Missing / Paused', icon: 'upgrade' },
  { token: '--pd-err', label: 'Suspect', meaning: 'Failed / Corrupted / Fake', icon: 'error' },
  { token: '--pd-hires', label: 'Hi-Res', meaning: '24-bit / >48 kHz Master', icon: 'high_quality' },
];

const SORT_OPTIONS = [
  { value: 'recent', label: 'Recently Added', icon: 'schedule', description: 'Newest imports first' },
  { value: 'artist', label: 'Artist A–Z', icon: 'person', description: 'Alphabetical by album artist' },
  { value: 'year', label: 'Release Year', icon: 'calendar_today', description: 'Chronological order' },
  { value: 'missing', label: 'Most Missing', icon: 'playlist_add', description: 'Closest to complete first' },
];

const PROVIDER_OPTIONS = [
  { value: 'all', label: 'All Sources', icon: 'public' },
  { value: 'local', label: 'Local Vault', icon: 'hard_drive' },
  { value: 'soulseek', label: 'Soulseek Peers', icon: 'hub' },
];

export function FoundationsAndControls({
  studioTelemetry,
  onActionFeedback,
}: FoundationsAndControlsProps) {
  const [toggleA, setToggleA] = useState(true);
  const [toggleB, setToggleB] = useState(false);
  const [showCenterGuide, setShowCenterGuide] = useState(false);

  const [toolbarSearchMd, setToolbarSearchMd] = useState('');
  const [toolbarInputMd, setToolbarInputMd] = useState('Daft Punk — 2013');
  const [toolbarSelectMd, setToolbarSelectMd] = useState('recent');

  const [toolbarSearchLg, setToolbarSearchLg] = useState('');
  const [toolbarInputLg, setToolbarInputLg] = useState('Radiohead — In Rainbows');
  const [toolbarSelectLg, setToolbarSelectLg] = useState('all');

  // Section 3: Sliding Pill Selectors state
  const [artistTab, setArtistTab] = useState<'overview' | 'albums' | 'singles' | 'songs'>('overview');
  const [dlFilter, setDlFilter] = useState<'all' | 'active' | 'needs_action' | 'completed'>('all');
  const [layoutMode, setLayoutMode] = useState<'grid' | 'list'>('grid');
  const [densityMode, setDensityMode] = useState<'standard' | 'compact'>('standard');
  const [groupMode, setGroupMode] = useState<'album' | 'flat'>('album');
  const [mobileTab, setMobileTab] = useState<'albums' | 'artists' | 'songs'>('albums');

  const lightCoverAlbum = SAMPLE_ALBUMS[1]; // In Rainbows (bright warm cover)
  const darkCoverAlbum = SAMPLE_ALBUMS[0]; // Random Access Memories (deep dark cover)

  return (
    <div className="space-y-12">
      {/* =====================================================================
          SECTION 1 — Foundations & Concentric Math
         ===================================================================== */}
      <section id="tokens" className="scroll-mt-32 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="pd-micro text-[var(--pd-accent)]">Section 1 · Foundations</p>
            <h2 className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">
              Typography, Surfaces & Concentric Math
            </h2>
          </div>
          <Badge tone="neutral" icon="verified">
            2 Voices · Zero Monospace · liga 0
          </Badge>
        </div>

        {/* Typography Specimen */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Card radius="xl" padding="lg" surface="surface-2" className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">Cabinet Grotesk (Display)</span>
              <Badge tone="accent">Headings & Heroes</Badge>
            </div>
            <div className="space-y-3">
              <div>
                <div className="pd-micro text-[var(--pd-ink-3)]">display-lg · 32px / 700 / -0.025em</div>
                <div className="pd-display-lg mt-0.5 text-[var(--pd-ink-1)]">Random Access Memories</div>
              </div>
              <div>
                <div className="pd-micro text-[var(--pd-ink-3)]">display-md · 24px / 700 / -0.025em</div>
                <div className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">KID A MNESIA</div>
              </div>
              <div>
                <div className="pd-micro text-[var(--pd-ink-3)]">heading-sm · 17px / 600 / -0.015em</div>
                <div className="pd-heading-sm mt-0.5 text-[var(--pd-ink-1)]">
                  Recently Added & Finish These Records
                </div>
              </div>
            </div>
          </Card>

          <Card radius="xl" padding="lg" surface="surface-2" className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">Rethink Sans (UI + Tabular)</span>
              <Badge tone="ok" icon="spellcheck">
                Ligatures Disabled
              </Badge>
            </div>
            <div className="space-y-2.5">
              <div className="pd-body-md text-[var(--pd-ink-1)]">
                body-md (14px) — Complete (3) tracks · In Rainbows · Daft Punk
              </div>
              <div className="pd-body-sm text-[var(--pd-ink-2)]">
                body-sm (13px) — Buttons, navigation labels, inputs, and metadata subtitles.
              </div>
              <div className="pd-caption text-[var(--pd-ink-2)]">
                caption (12px) — Ligature guard test: (3) (12) fi fl -&gt; =&gt; !=
              </div>
              <div
                style={{ borderRadius: 'var(--r-md)', backgroundColor: 'var(--pd-surface-1)' }}
                className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
              >
                <span className="pd-caption text-[var(--pd-ink-2)]">Tabular Numerals Check</span>
                <div className="pd-body-sm pd-tabular flex items-center gap-4 font-semibold text-[var(--pd-ink-1)]">
                  <span>01:11</span>
                  <span>08:88</span>
                  <span>24/96</span>
                  <span>2,940 kbps</span>
                </div>
              </div>
            </div>
          </Card>
        </div>

        {/* Surface Elevation Ladder + Protected Semantic Swatches */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <Card radius="xl" padding="lg" surface="surface-1" className="lg:col-span-7 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">Surface Elevation Ladder</span>
              <span className="pd-caption text-[var(--pd-ink-3)]">Tonal depth · Restrained glass</span>
            </div>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
              {SURFACE_LADDER.map((s) => (
                <div
                  key={s.token}
                  style={{
                    borderRadius: 'var(--r-md)',
                    backgroundColor: `var(${s.token})`,
                    border: '1px solid var(--pd-hairline-strong)',
                  }}
                  className="flex min-h-[88px] flex-col justify-between p-2.5"
                >
                  <span className="pd-micro text-[var(--pd-ink-1)]">{s.token.replace('--pd-', '')}</span>
                  <div>
                    <div className="pd-caption font-semibold text-[var(--pd-ink-1)]">{s.alias}</div>
                    <div className="pd-micro mt-0.5 text-[var(--pd-ink-3)]">{s.note}</div>
                  </div>
                </div>
              ))}

              {/* .pd-glass tile over vibrant gradient backdrop */}
              <div
                style={{
                  borderRadius: 'var(--r-md)',
                  background:
                    'linear-gradient(135deg, var(--pd-accent) 0%, #3B82F6 50%, #A855F7 100%)',
                }}
                className="relative flex min-h-[88px] items-center justify-center overflow-hidden p-2"
              >
                <div
                  style={{ borderRadius: 'var(--r-sm)' }}
                  className="pd-glass flex h-full w-full flex-col justify-between p-2"
                >
                  <span className="pd-micro text-[var(--pd-ink-1)]">.pd-glass</span>
                  <span className="pd-micro text-[var(--pd-ink-2)]">Floating chrome only</span>
                </div>
              </div>
            </div>
          </Card>

          <Card radius="xl" padding="lg" surface="surface-2" className="lg:col-span-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">Protected Semantic Tokens</span>
              <span className="pd-caption text-[var(--pd-ink-3)]">Immune to accent</span>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              {SEMANTIC_SWATCHES.map((sw) => (
                <div
                  key={sw.token}
                  style={{
                    borderRadius: 'var(--r-md)',
                    backgroundColor: `color-mix(in srgb, var(${sw.token}) 12%, var(--pd-surface-1))`,
                    border: `1px solid color-mix(in srgb, var(${sw.token}) 26%, transparent)`,
                  }}
                  className="flex items-center gap-2.5 p-2.5"
                >
                  <span
                    style={{
                      backgroundColor: `var(${sw.token})`,
                      borderRadius: 'var(--r-sm)',
                    }}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center text-[#0E0E11]"
                  >
                    <Icon name={sw.icon} size={18} filled />
                  </span>
                  <div className="min-w-0">
                    <div
                      style={{ color: `var(${sw.token})` }}
                      className="pd-body-sm font-semibold truncate"
                    >
                      {sw.label}
                    </div>
                    <div className="pd-micro truncate text-[var(--pd-ink-2)]">{sw.token}</div>
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>

        {/* Visual Concentric Corner Verifier */}
        <Card radius="xl" padding="lg" surface="surface-2" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">
                Visual Concentric Corner Verifier
              </span>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Enforces outer radius = inner radius + padding across every nested shell, card, and menu.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone="neutral">--r-sm 8px</Badge>
              <Badge tone="neutral">--r-md 12px</Badge>
              <Badge tone="neutral">--r-lg 16px</Badge>
              <Badge tone="neutral">--r-xl 20px</Badge>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {/* 8 + 8 = 16 */}
            <div
              style={{
                borderRadius: 'var(--r-lg)',
                padding: '8px',
                backgroundColor: 'var(--pd-surface-1)',
                border: '1px solid var(--pd-hairline-strong)',
              }}
            >
              <div
                style={{
                  borderRadius: 'var(--r-sm)',
                  backgroundColor: 'var(--pd-accent-soft)',
                  border: '1px solid color-mix(in srgb, var(--pd-accent) 40%, transparent)',
                }}
                className="flex items-center justify-between gap-2 px-3 py-3"
              >
                <div>
                  <div className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Menu / Popover</div>
                  <div className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                    16px outer = 8px inner + 8px pad
                  </div>
                </div>
                <Icon name="check_circle" size={20} filled className="text-[var(--pd-ok)]" />
              </div>
            </div>

            {/* 12 + 8 = 20 */}
            <div
              style={{
                borderRadius: 'var(--r-xl)',
                padding: '8px',
                backgroundColor: 'var(--pd-surface-1)',
                border: '1px solid var(--pd-hairline-strong)',
              }}
            >
              <div
                style={{
                  borderRadius: 'var(--r-md)',
                  backgroundColor: 'var(--pd-surface-3)',
                  border: '1px solid var(--pd-hairline-strong)',
                }}
                className="flex items-center justify-between gap-2 px-3 py-3"
              >
                <div>
                  <div className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Recommended Card</div>
                  <div className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                    20px outer = 12px cover + 8px pad
                  </div>
                </div>
                <Icon name="check_circle" size={20} filled className="text-[var(--pd-ok)]" />
              </div>
            </div>

            {/* Pill in Pill: 9999 + 4 = 9999 */}
            <div
              style={{
                borderRadius: 'var(--r-pill)',
                padding: '4px',
                backgroundColor: 'var(--pd-surface-1)',
                border: '1px solid var(--pd-hairline-strong)',
              }}
              className="flex items-center"
            >
              <div
                style={{
                  borderRadius: 'var(--r-pill)',
                  backgroundColor: 'var(--pd-surface-3)',
                }}
                className="flex w-full items-center justify-between gap-2 px-4 py-2.5"
              >
                <div>
                  <div className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Pill-in-Pill</div>
                  <div className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                    9999px track + 4px inset + 9999px thumb
                  </div>
                </div>
                <Icon name="check_circle" size={20} filled className="text-[var(--pd-ok)]" />
              </div>
            </div>
          </div>
        </Card>
      </section>

      {/* =====================================================================
          SECTION 2 — All Core Controls Side-by-Side
         ===================================================================== */}
      <section id="controls" className="scroll-mt-32 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="pd-micro text-[var(--pd-accent)]">Section 2 · Core Primitives</p>
            <h2 className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">
              All Core Controls Side-by-Side
            </h2>
          </div>
          <Badge tone="neutral" icon="straighten">
            Locked Heights: sm 32px · md 38px · lg 44px
          </Badge>
        </div>

        {/* Button Matrix */}
        <Card radius="xl" padding="lg" surface="surface-2" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="pd-heading-sm text-[var(--pd-ink-1)]">Button (Real `src/ui/Button`)</span>
            <span className="pd-caption text-[var(--pd-ink-3)]">
              Solid accent reserved for 1 primary CTA per section
            </span>
          </div>

          <div className="space-y-3">
            {(['sm', 'md', 'lg'] as ControlSize[]).map((sz) => {
              const pxLabel = sz === 'sm' ? '32px' : sz === 'md' ? '38px' : '44px';
              return (
                <div
                  key={sz}
                  style={{ borderRadius: 'var(--r-md)', backgroundColor: 'var(--pd-surface-1)' }}
                  className="flex flex-wrap items-center gap-2.5 p-3"
                >
                  <span className="pd-micro pd-tabular w-16 shrink-0 text-[var(--pd-ink-3)]">
                    {sz} · {pxLabel}
                  </span>
                  <Button
                    size={sz}
                    variant="primary"
                    icon="play_arrow"
                    iconFilled
                    onClick={() => onActionFeedback(`Button primary (${sz})`)}
                  >
                    Play Album
                  </Button>
                  <Button
                    size={sz}
                    variant="secondary"
                    icon="download"
                    onClick={() => onActionFeedback(`Button secondary (${sz})`)}
                  >
                    Grab Missing
                  </Button>
                  <Button
                    size={sz}
                    variant="ghost"
                    icon="graphic_eq"
                    onClick={() => onActionFeedback(`Button ghost (${sz})`)}
                  >
                    Inspect
                  </Button>
                  <Button
                    size={sz}
                    variant="danger"
                    icon="delete"
                    onClick={() => onActionFeedback(`Button danger (${sz})`)}
                  >
                    Remove
                  </Button>
                  <Button size={sz} variant="secondary" icon="sync" disabled>
                    Disabled
                  </Button>
                  <div
                    style={{
                      borderRadius: 'var(--r-pill)',
                      background: 'linear-gradient(135deg, #1E1B4B 0%, #581C87 100%)',
                    }}
                    className="inline-flex p-0.5"
                  >
                    <Button
                      size={sz}
                      variant="glassOnDark"
                      icon="auto_awesome"
                      onClick={() => onActionFeedback(`Button glassOnDark (${sz})`)}
                    >
                      Glass CTA
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </Card>

        {/* IconButton Matrix + Toggle / ToggleRow */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <Card radius="xl" padding="lg" surface="surface-2" className="lg:col-span-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">IconButton</span>
              <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">32 / 38 / 44px</span>
            </div>

            <div className="space-y-3">
              {(['sm', 'md', 'lg'] as ControlSize[]).map((sz) => {
                const pxLabel = sz === 'sm' ? '32px' : sz === 'md' ? '38px' : '44px';
                return (
                  <div
                    key={sz}
                    style={{ borderRadius: 'var(--r-md)', backgroundColor: 'var(--pd-surface-1)' }}
                    className="flex flex-wrap items-center gap-2.5 p-2.5"
                  >
                    <span className="pd-micro pd-tabular w-14 shrink-0 text-[var(--pd-ink-3)]">
                      {sz} {pxLabel}
                    </span>
                    <IconButton
                      size={sz}
                      variant="primary"
                      pill
                      icon="play_arrow"
                      filled
                      label={`Primary play (${sz})`}
                      onClick={() => onActionFeedback(`IconButton primary (${sz})`)}
                    />
                    <IconButton
                      size={sz}
                      variant="secondary"
                      icon="download"
                      label={`Secondary download (${sz})`}
                      onClick={() => onActionFeedback(`IconButton secondary (${sz})`)}
                    />
                    <IconButton
                      size={sz}
                      variant="ghost"
                      icon="favorite"
                      label={`Ghost follow (${sz})`}
                      onClick={() => onActionFeedback(`IconButton ghost (${sz})`)}
                    />
                    <IconButton
                      size={sz}
                      variant="secondary"
                      active
                      icon="favorite"
                      label={`Active favorite (${sz})`}
                      onClick={() => onActionFeedback(`IconButton active (${sz})`)}
                    />
                    <IconButton
                      size={sz}
                      variant="danger"
                      icon="delete"
                      label={`Danger delete (${sz})`}
                      onClick={() => onActionFeedback(`IconButton danger (${sz})`)}
                    />
                  </div>
                );
              })}
            </div>
          </Card>

          <Card radius="xl" padding="lg" surface="surface-2" className="lg:col-span-7 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">Toggle & ToggleRow Centering</span>
              <Toggle
                checked={showCenterGuide}
                onChange={setShowCenterGuide}
                label="Show center guide"
              />
            </div>

            <div className="space-y-1">
              <div className="relative">
                {showCenterGuide && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-3 top-1/2 z-10 h-px bg-[var(--pd-accent)]/60"
                  />
                )}
                <ToggleRow
                  icon="graphic_eq"
                  title="Single-line ToggleRow"
                  checked={toggleA}
                  onChange={setToggleA}
                />
              </div>

              <div className="h-px bg-[var(--pd-hairline)] mx-3.5" />

              <div className="relative">
                {showCenterGuide && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-3 top-1/2 z-10 h-px bg-[var(--pd-accent)]/60"
                  />
                )}
                <ToggleRow
                  icon="auto_awesome"
                  title="Multi-line ToggleRow Alignment Audit"
                  description="Verifies that the 44x24px spring switch stays mathematically vertically centered even when descriptions wrap across two full lines of helper copy."
                  checked={toggleB}
                  onChange={setToggleB}
                />
              </div>
            </div>
          </Card>
        </div>

        {/* Toolbar Height Alignment Row: Input + SearchInput + Portaled Select */}
        <Card radius="xl" padding="lg" surface="surface-2" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">
                Toolbar Row Height Parity (`Input`, `SearchInput`, Portaled `Select`)
              </span>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Sibling controls on the same row share exact height (`38px` md / `44px` lg), radius, and vertical alignment.
              </p>
            </div>
          </div>

          <div className="space-y-3">
            {/* md = 38px toolbar */}
            <div
              style={{ borderRadius: 'var(--r-md)', backgroundColor: 'var(--pd-surface-1)' }}
              className="space-y-2 p-3"
            >
              <div className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                md toolbar row · 38px (--pd-h-md)
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-[180px] flex-1">
                  <SearchInput
                    size="md"
                    value={toolbarSearchMd}
                    onValueChange={setToolbarSearchMd}
                    placeholder="Filter albums or tracks..."
                    shortcutHint="Ctrl K"
                  />
                </div>
                <div className="min-w-[170px] flex-1">
                  <Input
                    size="md"
                    icon="album"
                    value={toolbarInputMd}
                    onChange={(e) => setToolbarInputMd(e.target.value)}
                    placeholder="Album metadata"
                  />
                </div>
                <Select
                  size="md"
                  value={toolbarSelectMd}
                  options={SORT_OPTIONS}
                  onChange={setToolbarSelectMd}
                  aria-label="Sort library"
                  className="w-[184px] shrink-0"
                />
                <Button
                  size="md"
                  variant="secondary"
                  icon="refresh"
                  onClick={() => onActionFeedback('Refreshed md toolbar')}
                >
                  Refresh
                </Button>
              </div>
            </div>

            {/* lg = 44px toolbar */}
            <div
              style={{ borderRadius: 'var(--r-md)', backgroundColor: 'var(--pd-surface-1)' }}
              className="space-y-2 p-3"
            >
              <div className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                lg toolbar row · 44px (--pd-h-lg / mobile touch floor)
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-[180px] flex-1">
                  <SearchInput
                    size="lg"
                    value={toolbarSearchLg}
                    onValueChange={setToolbarSearchLg}
                    placeholder="Dig catalog, Soulseek, or paste URL..."
                  />
                </div>
                <div className="min-w-[170px] flex-1">
                  <Input
                    size="lg"
                    icon="folder_open"
                    value={toolbarInputLg}
                    onChange={(e) => setToolbarInputLg(e.target.value)}
                    placeholder="Target folder"
                  />
                </div>
                <Select
                  size="lg"
                  value={toolbarSelectLg}
                  options={PROVIDER_OPTIONS}
                  onChange={setToolbarSelectLg}
                  aria-label="Source filter"
                  className="w-[172px] shrink-0"
                />
                <Button
                  size="lg"
                  variant="primary"
                  icon="search"
                  onClick={() => onActionFeedback('Ran lg search')}
                >
                  Search
                </Button>
              </div>
            </div>
          </div>
        </Card>

        {/* Badges + Cover Badges over Light & Dark Artwork (Telemetry-Reactive) */}
        <Card radius="xl" padding="lg" surface="surface-2" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">
                Badges, Cover Badges & Live Telemetry Gate
              </span>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                {studioTelemetry
                  ? 'Studio Telemetry is ON — Layer 3 technical specs (24/88.2, 320k, bitrate) are revealed.'
                  : 'Studio Telemetry is OFF — Layer 1 stays calm; only actionable states speak.'}
              </p>
            </div>
            <Badge tone={studioTelemetry ? 'hires' : 'ok'} icon={studioTelemetry ? 'insights' : 'spa'}>
              {studioTelemetry ? 'Layer 3 · Telemetry ON' : 'Layer 1 · Calm Default'}
            </Badge>
          </div>

          {/* Inline Semantic Badges */}
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="ok" icon="check_circle">
              Completed
            </Badge>
            <Badge tone="warn" icon="upgrade">
              Upgrade
            </Badge>
            <Badge tone="err" icon="warning">
              Suspect
            </Badge>
            <Badge tone="accent" icon="downloading">
              Downloading
            </Badge>
            <Badge tone="neutral" icon="schedule">
              Queued
            </Badge>
            {studioTelemetry && (
              <>
                <Badge tone="hires" icon="high_quality">
                  FLAC 24/88.2
                </Badge>
                <Badge tone="neutral">2,814 kbps</Badge>
                <Badge tone="warn">MP3 320k</Badge>
              </>
            )}
          </div>

          {/* OwnedCoverBadge & MissingCoverBadge over Dark & Light covers */}
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            {/* Dark cover + OwnedCoverBadge */}
            <div className="space-y-2">
              <div className="relative overflow-hidden" style={{ borderRadius: 'var(--r-md)' }}>
                <CoverImage
                  src={darkCoverAlbum.coverSvg}
                  alt={darkCoverAlbum.title}
                  radius="md"
                />
                <OwnedCoverBadge corner="top-right" size="md" />
              </div>
              <div className="min-w-0">
                <div className="pd-body-sm truncate font-semibold text-[var(--pd-ink-1)]">
                  Owned on Dark Cover
                </div>
                <div className="pd-caption truncate text-[var(--pd-ink-2)]">
                  {studioTelemetry ? darkCoverAlbum.codecSpec : 'Drop-shadow checkmark'}
                </div>
              </div>
            </div>

            {/* Light cover + OwnedCoverBadge */}
            <div className="space-y-2">
              <div className="relative overflow-hidden" style={{ borderRadius: 'var(--r-md)' }}>
                <CoverImage
                  src={lightCoverAlbum.coverSvg}
                  alt={lightCoverAlbum.title}
                  radius="md"
                />
                <OwnedCoverBadge corner="top-right" size="md" />
              </div>
              <div className="min-w-0">
                <div className="pd-body-sm truncate font-semibold text-[var(--pd-ink-1)]">
                  Owned on Light Cover
                </div>
                <div className="pd-caption truncate text-[var(--pd-ink-2)]">
                  {studioTelemetry ? lightCoverAlbum.codecSpec : 'Zero heavy box behind tick'}
                </div>
              </div>
            </div>

            {/* Dark cover + MissingCoverBadge */}
            <div className="space-y-2">
              <div className="relative overflow-hidden" style={{ borderRadius: 'var(--r-md)' }}>
                <CoverImage
                  src={SAMPLE_ALBUMS[3].coverSvg}
                  alt={SAMPLE_ALBUMS[3].title}
                  radius="md"
                />
                <MissingCoverBadge count={2} corner="top-right" size="md" />
              </div>
              <div className="min-w-0">
                <div className="pd-body-sm truncate font-semibold text-[var(--pd-ink-1)]">
                  Missing on Dark Cover
                </div>
                <div className="pd-caption truncate text-[var(--pd-ink-2)]">
                  {studioTelemetry ? 'MP3 320k · 2 missing' : 'Amber count dot (2)'}
                </div>
              </div>
            </div>

            {/* Light cover + MissingCoverBadge */}
            <div className="space-y-2">
              <div className="relative overflow-hidden" style={{ borderRadius: 'var(--r-md)' }}>
                <CoverImage
                  src={lightCoverAlbum.coverSvg}
                  alt={lightCoverAlbum.title}
                  radius="md"
                />
                <MissingCoverBadge count={3} corner="top-right" size="md" />
              </div>
              <div className="min-w-0">
                <div className="pd-body-sm truncate font-semibold text-[var(--pd-ink-1)]">
                  Missing on Light Cover
                </div>
                <div className="pd-caption truncate text-[var(--pd-ink-2)]">
                  {studioTelemetry ? 'FLAC 16/44.1 · 3 missing' : 'Amber count dot (3)'}
                </div>
              </div>
            </div>
          </div>
        </Card>
      </section>

      {/* =====================================================================
          SECTION 3 — Animated Sliding Pill Selectors (`Segmented`)
         ===================================================================== */}
      <section id="sliding-pills" className="scroll-mt-32 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="pd-micro text-[var(--pd-accent)]">Section 3 · Sliding Pill Motion</p>
            <h2 className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">
              Animated Sliding Pill Selectors (`Segmented`)
            </h2>
          </div>
          <Badge tone="neutral" icon="animation">
            translateX + width · Honors Reduce Motion
          </Badge>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {/* Standard Text Tabs */}
          <Card radius="xl" padding="lg" surface="surface-2" className="space-y-3">
            <div>
              <div className="pd-heading-sm text-[var(--pd-ink-1)]">Standard Artist / Detail Tabs</div>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Variable-width text options glide smoothly across widths without clipping.
              </p>
            </div>
            <Segmented
              size="md"
              value={artistTab}
              onChange={setArtistTab}
              aria-label="Artist discography tabs"
              options={[
                { value: 'overview', label: 'Overview' },
                { value: 'albums', label: 'Albums' },
                { value: 'singles', label: 'Singles & EPs' },
                { value: 'songs', label: 'Songs' },
              ]}
            />
          </Card>

          {/* Status + Count Filter Pills */}
          <Card radius="xl" padding="lg" surface="surface-2" className="space-y-3">
            <div>
              <div className="pd-heading-sm text-[var(--pd-ink-1)]">Status + Count Filter Pills</div>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Downloads / Mastering filter pills glide smoothly instead of snapping.
              </p>
            </div>
            <Segmented
              size="md"
              value={dlFilter}
              onChange={setDlFilter}
              aria-label="Downloads status filters"
              options={[
                { value: 'all', label: 'All', badge: 15 },
                { value: 'active', label: 'Active', badge: 0 },
                { value: 'needs_action', label: 'Needs Action', badge: 0 },
                { value: 'completed', label: 'Completed', badge: 15 },
              ]}
            />
          </Card>

          {/* 2-Icon Density & View Toggles */}
          <Card radius="xl" padding="lg" surface="surface-2" className="space-y-3">
            <div>
              <div className="pd-heading-sm text-[var(--pd-ink-1)]">2-Icon Density & View Toggles</div>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Locked `sm (32px)` section-header controls with icon fill morphing and tooltips.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex items-center gap-2">
                <span className="pd-caption text-[var(--pd-ink-2)]">View</span>
                <Segmented
                  size="sm"
                  value={layoutMode}
                  onChange={setLayoutMode}
                  aria-label="Grid or List view"
                  options={[
                    { value: 'grid', icon: 'grid_view', tooltip: 'Grid view', ariaLabel: 'Grid view' },
                    { value: 'list', icon: 'view_list', tooltip: 'List view', ariaLabel: 'List view' },
                  ]}
                />
              </div>

              <div className="flex items-center gap-2">
                <span className="pd-caption text-[var(--pd-ink-2)]">Density</span>
                <Segmented
                  size="sm"
                  value={densityMode}
                  onChange={setDensityMode}
                  aria-label="Standard or Compact density"
                  options={[
                    {
                      value: 'standard',
                      icon: 'view_agenda',
                      tooltip: 'Standard density',
                      ariaLabel: 'Standard density',
                    },
                    {
                      value: 'compact',
                      icon: 'view_headline',
                      tooltip: 'Compact density',
                      ariaLabel: 'Compact density',
                    },
                  ]}
                />
              </div>

              <div className="flex items-center gap-2">
                <span className="pd-caption text-[var(--pd-ink-2)]">Grouping</span>
                <Segmented
                  size="sm"
                  value={groupMode}
                  onChange={setGroupMode}
                  aria-label="By Album or Flat Tracks"
                  options={[
                    {
                      value: 'album',
                      icon: 'library_music',
                      tooltip: 'Group by album',
                      ariaLabel: 'Group by album',
                    },
                    {
                      value: 'flat',
                      icon: 'format_list_bulleted',
                      tooltip: 'Flat track list',
                      ariaLabel: 'Flat track list',
                    },
                  ]}
                />
              </div>
            </div>
          </Card>

          {/* Mobile 44px Touch-Floor Variant */}
          <Card radius="xl" padding="lg" surface="surface-2" className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="pd-heading-sm text-[var(--pd-ink-1)]">
                  Mobile `44px` Touch-Floor Variant (P1A)
                </div>
                <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                  Full-width `size="lg"` inside a 360px phone container with zero truncation.
                </p>
              </div>
              <Badge tone="neutral">360px</Badge>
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
              <Segmented
                size="lg"
                fullWidth
                value={mobileTab}
                onChange={setMobileTab}
                aria-label="Mobile library tabs"
                options={[
                  { value: 'albums', label: 'Albums', badge: 48 },
                  { value: 'artists', label: 'Artists', badge: 19 },
                  { value: 'songs', label: 'Songs', badge: 612 },
                ]}
              />
            </div>
          </Card>
        </div>
      </section>
    </div>
  );
}
