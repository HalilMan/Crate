import {
  DISPLAY_FONT_PRESETS,
  UI_FONT_PRESETS,
  type DisplayFontPreset,
  type UiFontPreset,
} from '../state/uiPrefs';
import { Icon } from '../ui';

const DISPLAY_FAMILY_CSS: Record<DisplayFontPreset, string> = {
  cabinet: '"Cabinet Grotesk", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  clash: '"Clash Grotesk", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  bricolage:
    '"Bricolage Grotesque Variable", "Bricolage Grotesque", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
};

const UI_FAMILY_CSS: Record<UiFontPreset, string> = {
  rethink: '"Rethink Sans Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  aspekta: '"Aspekta", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  clash: '"Clash Grotesk", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
};

export interface AppearancePreviewCardProps {
  displayFont: DisplayFontPreset;
  uiFont: UiFontPreset;
  fontScale?: number;
  contrastBoost?: boolean;
  appIcon?: string;
  compact?: boolean;
  className?: string;
}

/**
 * Live compact Appearance Preview Card (concentric 16px outer / 8px inner cover + 8px padding).
 * Updates instantaneously when Display Font, UI Font, Theme, Accent, OLED Contrast, or Font Scale changes.
 */
const VALID_APP_ICONS = new Set(['icon1', 'icon2', 'icon3', 'icon4']);

function resolveAppIconSrc(appIcon?: string): string | null {
  if (!appIcon) return null;
  const id = VALID_APP_ICONS.has(appIcon) ? appIcon : 'icon1';
  return `/app-icons/${id}.png`;
}

export function AppearancePreviewCard({
  displayFont,
  uiFont,
  fontScale = 1,
  contrastBoost = false,
  appIcon,
  compact = false,
  className = '',
}: AppearancePreviewCardProps) {
  const displayMeta =
    DISPLAY_FONT_PRESETS.find((p) => p.id === displayFont) ?? DISPLAY_FONT_PRESETS[0];
  const uiMeta = UI_FONT_PRESETS.find((p) => p.id === uiFont) ?? UI_FONT_PRESETS[0];
  const displayCss = DISPLAY_FAMILY_CSS[displayFont];
  const uiCss = UI_FAMILY_CSS[uiFont];

  return (
    <div
      style={{
        borderRadius: 'var(--r-lg)',
        backgroundColor: 'var(--pd-surface-1)',
        border: '1px solid var(--pd-hairline)',
        padding: '8px',
      }}
      className={`overflow-hidden ${className}`}
    >
      <div
        style={{
          borderRadius: 'var(--r-sm)',
          background:
            'linear-gradient(135deg, color-mix(in srgb, var(--pd-accent) 16%, var(--pd-surface-2)) 0%, var(--pd-surface-2) 62%, var(--pd-surface-1) 100%)',
        }}
        className={`flex items-center justify-between gap-3 ${compact ? 'p-3' : 'p-3.5'}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {/* Miniature studio sleeve cover (`8px` inner radius) */}
          <div
            style={{
              borderRadius: 'var(--r-sm)',
              background:
                'radial-gradient(circle at 30% 25%, color-mix(in srgb, var(--pd-accent) 78%, #ffffff) 0%, var(--pd-accent) 42%, #141418 100%)',
              boxShadow: '0 6px 16px rgba(0, 0, 0, 0.28)',
            }}
            className={`relative flex shrink-0 items-center justify-center overflow-hidden ${
              compact ? 'h-12 w-12' : 'h-14 w-14'
            }`}
          >
            {resolveAppIconSrc(appIcon) ? (
              <img
                src={resolveAppIconSrc(appIcon)!}
                alt=""
                className="h-full w-full scale-[1.04] object-cover"
              />
            ) : (
              <>
                <span
                  aria-hidden="true"
                  className="h-7 w-7 rounded-full border border-white/30 bg-black/35"
                />
                <span
                  aria-hidden="true"
                  className="absolute h-2 w-2 rounded-full bg-white/90"
                />
              </>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <p
              style={{
                fontFamily: displayCss,
                fontSize: `calc(${compact ? 16 : 18}px * ${fontScale})`,
                lineHeight: 1.18,
                fontWeight: 700,
                letterSpacing: '-0.02em',
                fontVariantLigatures: 'none',
              }}
              className="truncate text-[var(--pd-ink-1)]"
            >
              In Rainbows
            </p>
            <p
              style={{
                fontFamily: uiCss,
                fontSize: `calc(12.5px * ${fontScale})`,
                lineHeight: 1.35,
              }}
              className="pd-tabular mt-0.5 truncate text-[var(--pd-ink-2)]"
            >
              Radiohead · 2007 · 10 tracks · 42:39
            </p>
            <p
              style={{ fontFamily: uiCss }}
              className="pd-micro pd-tabular mt-1 truncate text-[var(--pd-ink-3)]"
            >
              {displayMeta.label} + {uiMeta.label} · {Math.round(fontScale * 100)}%
              {contrastBoost ? ' · OLED Boost' : ''}
            </p>
          </div>
        </div>

        {/* Live Play Pill */}
        <span
          aria-hidden="true"
          style={{
            height: compact ? '34px' : '38px',
            borderRadius: 'var(--r-pill)',
            backgroundColor: 'var(--pd-accent)',
            color: 'var(--pd-accent-ink)',
            fontFamily: uiCss,
          }}
          className="inline-flex shrink-0 items-center gap-1.5 px-3.5 text-[13px] font-semibold shadow-sm"
        >
          <Icon name="play_arrow" size={18} filled />
          <span>Play</span>
        </span>
      </div>
    </div>
  );
}
