import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '../styles/pd1.css';
import './sandboxFonts.css';
import {
  buildPd1DynamicPalette,
  type PdDynamicColorMode,
  type PdThemeMode,
} from '../styles/pd1DynamicColor';
import { CURATED_ACCENT_SWATCHES, type AccentSwatchId } from '../state/uiPrefs';
import {
  Badge,
  ContextMenuHost,
  Icon,
  Segmented,
  Toggle,
  TooltipHost,
} from '../ui';
import { CardsAndRowsSection } from './sandbox/CardsAndRowsSection';
import { FoundationsAndControls } from './sandbox/FoundationsAndControls';
import { GroupAndHealthPrototypes } from './sandbox/GroupAndHealthPrototypes';
import { OverlaysSection } from './sandbox/OverlaysSection';
import { SANDBOX_SECTIONS } from './sandbox/sampleData';
import { ShellLayoutPrototype } from './sandbox/ShellLayoutPrototype';

const DYNAMIC_ROOT_VARS = [
  '--pd-accent',
  '--pd-accent-ink',
  '--pd-surface-0',
  '--pd-surface-1',
  '--pd-surface-2',
  '--pd-surface-3',
] as const;

export default function DesignSystemSandbox() {
  const [theme, setTheme] = useState<PdThemeMode>('dark');
  const [accentId, setAccentId] = useState<AccentSwatchId>('crimson');
  const [subtleTint, setSubtleTint] = useState(false);
  const [studioTelemetry, setStudioTelemetry] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);
  const [activeSection, setActiveSection] = useState<string>('tokens');
  const [feedback, setFeedback] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);

  const activeSwatch = useMemo(
    () => CURATED_ACCENT_SWATCHES.find((s) => s.id === accentId) ?? CURATED_ACCENT_SWATCHES[0],
    [accentId],
  );

  const dynamicMode: PdDynamicColorMode = subtleTint
    ? 'full-tint'
    : accentId === 'crimson'
      ? 'off'
      : 'accent';

  const palette = useMemo(
    () => buildPd1DynamicPalette(activeSwatch.hex, theme, dynamicMode),
    [activeSwatch.hex, theme, dynamicMode],
  );

  // Apply live sandbox theme, accent, subtle tint, and Reduce Motion to <html> so portaled overlays inherit them
  useEffect(() => {
    const root = document.documentElement;
    const prevTheme = root.dataset.pdTheme;
    const prevLegacyTheme = root.dataset.theme;
    const prevReduce = root.dataset.pdReduceMotion;
    const prevTelemetry = root.dataset.studioTelemetry;
    const prevVars = DYNAMIC_ROOT_VARS.map((k) => [k, root.style.getPropertyValue(k)] as const);

    root.dataset.pdTheme = theme;
    root.dataset.theme = theme === 'light' ? 'linen' : 'obsidian';
    root.dataset.pdReduceMotion = String(reduceMotion);
    root.dataset.studioTelemetry = String(studioTelemetry);

    for (const k of DYNAMIC_ROOT_VARS) {
      root.style.removeProperty(k);
    }
    for (const [k, v] of Object.entries(palette.cssVars)) {
      if (typeof v === 'string') {
        root.style.setProperty(k, v);
      }
    }

    return () => {
      if (prevTheme !== undefined) root.dataset.pdTheme = prevTheme;
      else delete root.dataset.pdTheme;
      if (prevLegacyTheme !== undefined) root.dataset.theme = prevLegacyTheme;
      else delete root.dataset.theme;
      if (prevReduce !== undefined) root.dataset.pdReduceMotion = prevReduce;
      else delete root.dataset.pdReduceMotion;
      if (prevTelemetry !== undefined) root.dataset.studioTelemetry = prevTelemetry;
      else delete root.dataset.studioTelemetry;
      for (const [k, v] of prevVars) {
        if (v) root.style.setProperty(k, v);
        else root.style.removeProperty(k);
      }
    };
  }, [theme, reduceMotion, studioTelemetry, palette]);

  // Track active section while scrolling
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;

    const onScroll = () => {
      const containerTop = container.getBoundingClientRect().top;
      let current = SANDBOX_SECTIONS[0].id;
      for (const sec of SANDBOX_SECTIONS) {
        const el = document.getElementById(sec.id);
        if (!el) continue;
        const offsetTop = el.getBoundingClientRect().top - containerTop;
        if (offsetTop <= 140) {
          current = sec.id;
        }
      }
      setActiveSection(current);
    };

    container.addEventListener('scroll', onScroll, { passive: true });
    return () => container.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  const showFeedback = useCallback((msg: string) => {
    setFeedback(msg);
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = window.setTimeout(() => {
      setFeedback(null);
      feedbackTimerRef.current = null;
    }, 2600);
  }, []);

  const jumpToSection = (sectionId: string) => {
    setActiveSection(sectionId);
    const el = document.getElementById(sectionId);
    const container = scrollRef.current;
    if (!el || !container) return;
    const targetTop =
      el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - 20;
    container.scrollTo({
      top: Math.max(0, targetTop),
      behavior: reduceMotion ? 'auto' : 'smooth',
    });
  };

  return (
    <div
      data-pd-theme={theme}
      data-pd-reduce-motion={String(reduceMotion)}
      style={{
        ['--pd-bg' as string]: 'var(--pd-surface-0)',
        ...palette.cssVars,
      }}
      className="pd1-root flex h-screen w-full max-w-full flex-col overflow-hidden bg-[var(--pd-surface-0)] text-[var(--pd-ink-1)]"
    >
      {/* =====================================================================
          STICKY LIVE CONTROL BAR (Pinned above scrolling audit stage)
         ===================================================================== */}
      <header
        style={{
          backgroundColor: 'var(--pd-surface-1)',
          borderBottom: '1px solid var(--pd-hairline)',
        }}
        className="z-30 shrink-0 px-4 py-2.5 lg:px-6"
      >
        <div className="mx-auto flex max-w-[1360px] flex-col gap-2.5">
          {/* Top Row: Identity + Theme + Accent Swatches + Subtle Tint + Telemetry + Reduce Motion */}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            {/* Brand Title + Contrast Readout */}
            <div className="flex items-center gap-2.5">
              <span
                style={{
                  backgroundColor: 'var(--pd-accent)',
                  color: 'var(--pd-accent-ink)',
                }}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
              >
                <Icon name="album" size={18} filled />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="pd-heading-sm whitespace-nowrap text-[var(--pd-ink-1)]">
                    Platter Audit Sandbox
                  </span>
                  <Badge tone="accent">P1D + P1A</Badge>
                </div>
              </div>
            </div>

            {/* Live Environment Controls */}
            <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2">
              {/* Theme Switcher: Obsidian <-> Paper */}
              <Segmented
                size="sm"
                value={theme}
                onChange={setTheme}
                aria-label="Theme mode"
                options={[
                  { value: 'dark', label: 'Obsidian', icon: 'dark_mode' },
                  { value: 'light', label: 'Paper', icon: 'light_mode' },
                ]}
              />

              {/* Accent Swatch Picker */}
              <div
                role="radiogroup"
                aria-label="Accent color swatch"
                style={{
                  borderRadius: 'var(--r-pill)',
                  backgroundColor: 'var(--pd-surface-2)',
                  border: '1px solid var(--pd-hairline)',
                }}
                className="inline-flex h-8 items-center gap-1.5 px-2"
              >
                {CURATED_ACCENT_SWATCHES.map((sw) => {
                  const selected = sw.id === accentId;
                  return (
                    <button
                      key={sw.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={`${sw.label} accent`}
                      data-pd-tooltip={`${sw.label} (${sw.hex})`}
                      onClick={() => setAccentId(sw.id)}
                      style={{
                        backgroundColor: sw.hex,
                        boxShadow: selected
                          ? '0 0 0 2px var(--pd-surface-2), 0 0 0 4px var(--pd-ink-1)'
                          : 'inset 0 0 0 1px rgba(255,255,255,0.2)',
                      }}
                      className="pd-press h-4 w-4 shrink-0 cursor-pointer rounded-full transition-transform hover:scale-110"
                    />
                  );
                })}
              </div>

              {/* Subtle Tint Toggle */}
              <Toggle
                checked={subtleTint}
                onChange={setSubtleTint}
                label="Subtle Tint"
              />

              {/* Studio Telemetry Toggle */}
              <Toggle
                checked={studioTelemetry}
                onChange={setStudioTelemetry}
                label="Studio Telemetry"
              />

              {/* Reduce Motion Toggle */}
              <Toggle
                checked={reduceMotion}
                onChange={setReduceMotion}
                label="Reduce Motion"
              />
            </div>
          </div>

          {/* Bottom Row: Quick Section-Jump Pills + Live Contrast Pill */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <nav
              aria-label="Sandbox sections"
              className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 py-0.5"
            >
              {SANDBOX_SECTIONS.map((sec) => {
                const isActive = activeSection === sec.id;
                return (
                  <button
                    key={sec.id}
                    type="button"
                    onClick={() => jumpToSection(sec.id)}
                    style={{
                      borderRadius: 'var(--r-pill)',
                      backgroundColor: isActive ? 'var(--pd-accent-soft)' : 'var(--pd-surface-2)',
                      color: isActive ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                    }}
                    className={`pd-press inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors ${
                      isActive ? '' : 'hover:bg-[var(--pd-surface-3)] hover:text-[var(--pd-ink-1)]'
                    }`}
                  >
                    <Icon name={sec.icon} size={16} filled={isActive} />
                    <span>{sec.label}</span>
                  </button>
                );
              })}
            </nav>

            <div className="hidden shrink-0 items-center gap-2 xl:flex">
              <span className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                AA {palette.contrastRatio.toFixed(1)}:1 · {palette.accentHex}
              </span>
            </div>
          </div>
        </div>
      </header>

      {/* =====================================================================
          SCROLLING AUDIT CANVAS
         ===================================================================== */}
      <main
        ref={scrollRef}
        className="flex-1 min-h-0 min-w-0 w-full overflow-y-auto overflow-x-hidden px-4 py-8 pb-24 lg:px-6"
      >
        <div className="mx-auto w-full min-w-0 max-w-[1360px] space-y-14">
          {/* Sections 1, 2, 3 */}
          <FoundationsAndControls
            studioTelemetry={studioTelemetry}
            onActionFeedback={showFeedback}
          />

          {/* Section 4 */}
          <CardsAndRowsSection
            studioTelemetry={studioTelemetry}
            onActionFeedback={showFeedback}
          />

          {/* Section 5 — Prototype B (Unified Groups) & Prototype A (M3E Health Bar) */}
          <GroupAndHealthPrototypes
            studioTelemetry={studioTelemetry}
            isLightTheme={theme === 'light'}
            onActionFeedback={showFeedback}
          />

          {/* Section 5 — Prototype C (Desktop Shell Layout Switcher) */}
          <ShellLayoutPrototype onActionFeedback={showFeedback} />

          {/* Section 6 — Overlays & Floating Chrome */}
          <OverlaysSection
            studioTelemetry={studioTelemetry}
            onActionFeedback={showFeedback}
          />
        </div>
      </main>

      {/* Floating Tactile Action Feedback Toast */}
      {feedback && (
        <div className="pointer-events-none fixed bottom-5 right-5 z-[95]">
          <div
            style={{ borderRadius: 'var(--r-pill)' }}
            className="pd-glass pd-pop-in flex items-center gap-2 px-4 py-2 text-[var(--pd-ink-1)]"
          >
            <Icon name="check_circle" size={18} filled className="text-[var(--pd-ok)]" />
            <span className="pd-caption font-medium whitespace-nowrap">{feedback}</span>
          </div>
        </div>
      )}

      {/* Real P1D Portaled Global Hosts */}
      <ContextMenuHost />
      <TooltipHost />
    </div>
  );
}
