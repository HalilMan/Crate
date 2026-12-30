import type { MouseEvent } from 'react';
import { useAmbientArtworkColor } from '../lib/artworkColor';
import type { HeroCardData, HeroTemplateId } from '../lib/homeHero';
import { CoverImage, Icon, openCrateContextMenu, type ContextMenuEntry } from '../ui';

export interface HomeHeroCardProps {
  card: HeroCardData;
  isLight: boolean;
  studioTelemetry: boolean;
  variant: 'desktop' | 'mobile';
  isQueued?: boolean;
  onCardClick: () => void;
  onGrabMissing?: () => void;
  menuItems?: ContextMenuEntry[];
}

function buildOklchAmbientMesh(
  rgb: string | null,
  isLight: boolean,
  template: HeroTemplateId,
  fallbackToneVar: string,
): string {
  const baseColor = rgb ? `rgb(${rgb})` : fallbackToneVar;

  if (template === 'anniversary') {
    // Muted nostalgic OKLCH ambient wash
    return isLight
      ? `radial-gradient(125% 110% at 15% 10%, color-mix(in oklch, ${baseColor} 28%, var(--pd-surface-2)) 0%, color-mix(in oklch, ${baseColor} 12%, var(--pd-surface-2)) 58%, var(--pd-surface-2) 100%)`
      : `radial-gradient(125% 110% at 15% 10%, color-mix(in oklch, ${baseColor} 44%, #191620) 0%, color-mix(in oklch, ${baseColor} 20%, #121118) 58%, #0e0e13 100%)`;
  }

  if (template === 'vault_spotlight') {
    // Dramatic radial cover glow
    return isLight
      ? `radial-gradient(100% 100% at 24% 28%, color-mix(in oklch, ${baseColor} 34%, var(--pd-surface-2)) 0%, color-mix(in oklch, ${baseColor} 10%, var(--pd-surface-2)) 64%, var(--pd-surface-2) 100%)`
      : `radial-gradient(100% 100% at 24% 28%, color-mix(in oklch, ${baseColor} 56%, #14131c) 0%, color-mix(in oklch, ${baseColor} 20%, #101016) 62%, #0c0c10 100%)`;
  }

  if (template === 'rising_obsession') {
    // Vibrant OKLCH ambient wash
    return isLight
      ? `radial-gradient(120% 105% at 22% 24%, color-mix(in oklch, ${baseColor} 36%, var(--pd-surface-2)) 0%, color-mix(in oklch, var(--pd-accent) 14%, var(--pd-surface-2)) 58%, var(--pd-surface-2) 100%)`
      : `radial-gradient(120% 105% at 22% 24%, color-mix(in oklch, ${baseColor} 60%, #161420) 0%, color-mix(in oklch, var(--pd-accent) 24%, #111118) 60%, #0d0d12 100%)`;
  }

  if (template === 'actionable') {
    return isLight
      ? `radial-gradient(120% 110% at 18% 18%, color-mix(in oklch, ${baseColor} 26%, var(--pd-surface-2)) 0%, color-mix(in oklch, ${baseColor} 10%, var(--pd-surface-2)) 60%, var(--pd-surface-2) 100%)`
      : `radial-gradient(120% 110% at 18% 18%, color-mix(in oklch, ${baseColor} 46%, #14171a) 0%, color-mix(in oklch, ${baseColor} 18%, #101216) 60%, #0d0e12 100%)`;
  }

  // new_drop
  return isLight
    ? `linear-gradient(155deg, color-mix(in oklch, ${baseColor} 30%, #1c1c24) 0%, #111116 100%)`
    : `linear-gradient(155deg, color-mix(in oklch, ${baseColor} 48%, #16161d) 0%, #0c0c10 100%)`;
}

function formatVaultTelemetry(card: HeroCardData, studioTelemetry: boolean): string {
  const vault = card.vault;
  if (!vault) return card.eyebrow;
  if (!studioTelemetry) {
    return vault.isHiRes ? 'Verified Master' : 'Vault Master';
  }
  const parts: string[] = [];
  if (vault.avgDr14 != null && Number.isFinite(vault.avgDr14)) {
    parts.push(`DR${vault.avgDr14.toFixed(1)}`);
  }
  if (vault.avgLufs != null && Number.isFinite(vault.avgLufs)) {
    parts.push(`${vault.avgLufs.toFixed(1)} LUFS`);
  }
  if (parts.length > 0) return parts.join(' · ');
  if (vault.qualitySummary && vault.qualitySummary !== '—') {
    return vault.qualitySummary;
  }
  return vault.isHiRes ? 'Hi-Res Verified' : 'Lossless Verified';
}

/**
 * Unified 5-Template Editorial Hero Card for Home Highlights (Desktop + Mobile).
 *
 * Guarantees:
 * - Identical card height & aligned Y-axis title baseline across all 5 templates.
 * - Mandatory cover-extracted ambient background (blurred cover mesh + OKLCH wash + WCAG AA scrim).
 * - Locked 3-tier radii (`--r-lg: 16px` outer, `--r-sm: 8px` inner art, `--r-pill: 9999px` pills).
 */
export function HomeHeroCard({
  card,
  isLight,
  studioTelemetry,
  variant,
  isQueued = false,
  onCardClick,
  onGrabMissing,
  menuItems,
}: HomeHeroCardProps) {
  const artworkRgb = useAmbientArtworkColor(card.coverUrl ?? card.coverFallback);
  const bgMesh = buildOklchAmbientMesh(artworkRgb, isLight, card.template, card.toneVar);
  const isNewDrop = card.template === 'new_drop';
  // New Drop uses full-bleed edge-to-edge photography + obsidian bottom gradient fade,
  // so its foreground text is always crisp white regardless of Paper/Obsidian theme.
  const useLightInk = !isNewDrop && isLight;

  const isMobile = variant === 'mobile';
  const sizeClasses = isMobile
    ? 'h-[208px] w-[86%] max-w-[320px] shrink-0 snap-start'
    : 'h-[214px] w-[296px] shrink-0';

  const handleContextMenu = (e: MouseEvent) => {
    if (menuItems && menuItems.length > 0) {
      openCrateContextMenu(e, menuItems, card.title);
    }
  };

  const progressPct = (() => {
    const a = card.actionable;
    if (!a || a.totalCount <= 0) return 0;
    return Math.max(6, Math.min(96, Math.round((a.ownedCount / a.totalCount) * 100)));
  })();

  const pillSurface = useLightInk
    ? 'rgba(255, 255, 255, 0.78)'
    : 'rgba(12, 12, 16, 0.56)';
  const pillBorder = useLightInk
    ? '1px solid rgba(20, 20, 22, 0.10)'
    : '1px solid rgba(255, 255, 255, 0.14)';

  const vaultRimStyle =
    card.template === 'vault_spotlight'
      ? {
          boxShadow: isLight
            ? 'inset 0 0 0 1px rgba(20, 20, 22, 0.16), 0 10px 26px rgba(20, 20, 22, 0.08)'
            : 'inset 0 0 0 1px rgba(255, 255, 255, 0.22), 0 12px 28px rgba(0, 0, 0, 0.36)',
        }
      : undefined;

  return (
    <div
      role="button"
      tabIndex={0}
      data-hero-template={card.template}
      onClick={onCardClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onCardClick();
        }
      }}
      onContextMenu={handleContextMenu}
      style={{
        borderRadius: 'var(--r-lg)',
        background: bgMesh,
        ...vaultRimStyle,
      }}
      className={`pd-highlight-card pd-press group relative flex cursor-pointer flex-col overflow-hidden p-4 text-left transition-[transform,box-shadow] duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-accent)] ${
        isMobile ? '' : 'hover:-translate-y-0.5 hover:shadow-xl'
      } ${sizeClasses} ${useLightInk ? 'text-[var(--pd-ink-1)]' : 'text-white'}`}
    >
      {/* Layer 1: Cover-extracted ambient background (blurred mesh OR full-bleed New Drop art) */}
      {isNewDrop ? (
        <>
          {card.coverUrl && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-0 transition-transform duration-500 group-hover:scale-105"
            >
              <CoverImage
                src={card.coverUrl}
                fallbackSrc={card.coverFallback}
                alt=""
                radius="none"
                ratio="none"
                className="h-full w-full object-cover"
              />
            </div>
          )}
          {/* Smooth obsidian bottom gradient fade passing WCAG AA on any cover */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-[1]"
            style={{
              background:
                'linear-gradient(180deg, rgba(9,9,11,0.34) 0%, rgba(9,9,11,0.22) 34%, rgba(9,9,11,0.78) 68%, rgba(9,9,11,0.96) 100%)',
            }}
          />
        </>
      ) : (
        <>
          {card.coverUrl && (
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute inset-0 z-0 transition-transform duration-500 group-hover:scale-105 ${
                isLight ? 'opacity-[0.26]' : 'opacity-[0.42]'
              }`}
            >
              <CoverImage
                src={card.coverUrl}
                fallbackSrc={card.coverFallback}
                alt=""
                radius="none"
                ratio="none"
                className="h-full w-full scale-125 object-cover blur-[26px] saturate-150"
              />
            </div>
          )}
          {/* Dramatic radial cover glow for Vault Spotlight */}
          {card.template === 'vault_spotlight' && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -left-8 -top-8 z-[1] h-44 w-44 rounded-full blur-[34px]"
              style={{
                background: artworkRgb
                  ? `rgba(${artworkRgb}, ${isLight ? 0.34 : 0.52})`
                  : `color-mix(in oklch, var(--pd-hires) ${isLight ? '28%' : '46%'}, transparent)`,
              }}
            />
          )}
          {/* Theme-safe WCAG AA contrast scrim */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-[1]"
            style={{
              background: isLight
                ? 'linear-gradient(168deg, rgba(244,242,237,0.28) 0%, rgba(244,242,237,0.72) 56%, rgba(244,242,237,0.92) 100%)'
                : 'linear-gradient(168deg, rgba(12,12,16,0.18) 0%, rgba(12,12,16,0.62) 56%, rgba(12,12,16,0.90) 100%)',
            }}
          />
        </>
      )}

      {/* Fixed-height Upper Visual Stage (96px across ALL 5 templates so Y-axis title baseline is locked) */}
      <div className="relative z-10 flex h-[96px] shrink-0 items-start justify-between gap-3">
        {card.template === 'anniversary' && (
          <>
            {/* Tilted stacked artwork treatment */}
            <div className="relative h-[84px] w-[92px] shrink-0">
              <div
                aria-hidden="true"
                style={{
                  borderRadius: 'var(--r-sm)',
                  transform: 'rotate(-7deg) translate(-2px, 4px)',
                  backgroundColor: isLight ? 'rgba(20,20,22,0.12)' : 'rgba(255,255,255,0.14)',
                }}
                className="absolute left-1 top-0 h-[76px] w-[76px] overflow-hidden opacity-75 shadow-md"
              >
                {(card.anniversary?.secondaryCoverUrl ?? card.coverUrl) && (
                  <CoverImage
                    src={card.anniversary?.secondaryCoverUrl ?? card.coverUrl}
                    fallbackSrc={card.coverFallback}
                    alt=""
                    radius="sm"
                    className="h-full w-full object-cover brightness-90"
                  />
                )}
              </div>
              <div
                style={{
                  borderRadius: 'var(--r-sm)',
                  transform: 'rotate(2.5deg) translate(10px, 2px)',
                }}
                className="relative h-[80px] w-[80px] overflow-hidden shadow-xl ring-1 ring-black/15"
              >
                <CoverImage
                  src={card.coverUrl}
                  fallbackSrc={card.coverFallback}
                  alt={card.title}
                  radius="sm"
                  className="pd-cover-zoom h-full w-full object-cover"
                />
              </div>
            </div>

            <span
              style={{
                borderRadius: 'var(--r-pill)',
                backgroundColor: pillSurface,
                border: pillBorder,
              }}
              className="pd-micro pd-tabular inline-flex max-w-[155px] items-center gap-1 px-2.5 py-1 backdrop-blur-xs"
            >
              <Icon name="cake" size={14} filled className="shrink-0" />
              <span className="truncate">{card.eyebrow}</span>
            </span>
          </>
        )}

        {card.template === 'vault_spotlight' && (
          <>
            <div
              style={{ borderRadius: 'var(--r-sm)' }}
              className="h-[84px] w-[84px] shrink-0 overflow-hidden shadow-xl ring-1 ring-white/15"
            >
              <CoverImage
                src={card.coverUrl}
                fallbackSrc={card.coverFallback}
                alt={card.title}
                radius="sm"
                className="pd-cover-zoom h-full w-full object-cover"
              />
            </div>

            <span
              style={{
                borderRadius: 'var(--r-pill)',
                backgroundColor: pillSurface,
                border: pillBorder,
              }}
              className="pd-micro pd-tabular inline-flex max-w-[168px] items-center gap-1 px-2.5 py-1 backdrop-blur-xs"
            >
              <Icon
                name={studioTelemetry ? 'graphic_eq' : 'verified'}
                size={14}
                filled
                className="shrink-0"
                style={{
                  color: card.vault?.isHiRes ? 'var(--pd-hires)' : 'var(--pd-ok)',
                }}
              />
              <span className="truncate">{formatVaultTelemetry(card, studioTelemetry)}</span>
            </span>
          </>
        )}

        {card.template === 'actionable' && (
          <div className="flex w-full items-center gap-3">
            {/* Split cover layout */}
            <div
              style={{ borderRadius: 'var(--r-sm)' }}
              className="h-[84px] w-[84px] shrink-0 overflow-hidden shadow-xl"
            >
              <CoverImage
                src={card.coverUrl}
                fallbackSrc={card.coverFallback}
                alt={card.title}
                radius="sm"
                className="pd-cover-zoom h-full w-full object-cover"
              />
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex items-center justify-between gap-1.5">
                <span
                  className={`pd-micro pd-tabular truncate ${
                    useLightInk ? 'text-[var(--pd-ink-2)]' : 'text-white/80'
                  }`}
                >
                  {card.actionable
                    ? `${card.actionable.ownedCount}/${card.actionable.totalCount} owned`
                    : card.eyebrow}
                </span>
              </div>

              {/* Inline progress bar with exact half-height radii (6px tall -> 3px radius, never rounded-l-full beside 3px) */}
              <div
                style={{
                  height: '6px',
                  borderRadius: '3px',
                  backgroundColor: useLightInk
                    ? 'rgba(20, 20, 22, 0.14)'
                    : 'rgba(255, 255, 255, 0.18)',
                }}
                className="w-full overflow-hidden"
              >
                <div
                  style={{
                    width: `${progressPct}%`,
                    height: '6px',
                    borderRadius: '3px',
                    backgroundColor: 'var(--pd-accent)',
                  }}
                  className="transition-[width] duration-300"
                />
              </div>
              <span
                className={`pd-micro pd-tabular truncate ${
                  useLightInk ? 'text-[var(--pd-ink-3)]' : 'text-white/65'
                }`}
              >
                {card.actionable
                  ? `${card.actionable.missingCount} ${
                      card.actionable.missingCount === 1 ? 'track' : 'tracks'
                    } left`
                  : ''}
              </span>
            </div>
          </div>
        )}

        {card.template === 'rising_obsession' && (
          <>
            {/* Strictly circular artist portrait */}
            <div className="relative h-[84px] w-[84px] shrink-0">
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -inset-1 rounded-full opacity-55 blur-md"
                style={{
                  background: artworkRgb ? `rgb(${artworkRgb})` : 'var(--pd-accent)',
                }}
              />
              <div className="relative aspect-square h-[84px] w-[84px] overflow-hidden rounded-full shadow-xl ring-2 ring-white/20">
                <CoverImage
                  src={card.coverUrl}
                  fallbackSrc={card.coverFallback}
                  alt={card.title}
                  radius="pill"
                  className="pd-cover-zoom aspect-square h-full w-full rounded-full object-cover"
                />
              </div>
            </div>

            <span
              style={{
                borderRadius: 'var(--r-pill)',
                backgroundColor: pillSurface,
                border: pillBorder,
              }}
              className="pd-micro pd-tabular inline-flex max-w-[140px] items-center gap-1 px-2.5 py-1 backdrop-blur-xs"
            >
              <Icon
                name="trending_up"
                size={15}
                filled
                className="shrink-0"
                style={{ color: 'var(--pd-ok)' }}
              />
              <span className="truncate">{card.eyebrow}</span>
            </span>
          </>
        )}

        {card.template === 'new_drop' && (
          <div className="h-[84px] w-full shrink-0" aria-hidden="true" />
        )}
      </div>

      {/* Shared Aligned Y-Axis Title Baseline Zone (identical Y offset across all 5 templates) */}
      <div
        data-hero-title-zone="true"
        className={`relative z-10 mt-auto flex flex-col justify-end pt-3 ${
          card.template === 'actionable' ? 'pr-12' : ''
        }`}
      >
        <p
          className={`pd-micro pd-tabular truncate ${
            useLightInk ? 'text-[var(--pd-ink-2)]' : 'text-white/80'
          }`}
        >
          {card.template === 'anniversary'
            ? 'On This Day'
            : card.template === 'vault_spotlight'
              ? 'Vault Spotlight'
              : card.template === 'actionable'
                ? 'Finish This Record'
                : card.template === 'rising_obsession'
                  ? 'Rising Obsession'
                  : card.eyebrow}
        </p>
        <h3
          data-hero-title="true"
          className={`pd-display-md mt-0.5 truncate text-[19px] leading-[1.18] ${
            useLightInk ? 'text-[var(--pd-ink-1)]' : 'text-white'
          }`}
        >
          {card.title}
        </h3>
        <p
          className={`pd-caption mt-1 truncate ${
            useLightInk ? 'text-[var(--pd-ink-2)]' : 'text-white/80'
          }`}
        >
          {card.subtitle}
        </p>
      </div>

      {/* Bottom-right round accent download button on Finish This Record (replaces bulky pill) */}
      {card.template === 'actionable' && (
        <button
          type="button"
          data-hero-grab-btn="true"
          onClick={(e) => {
            e.stopPropagation();
            onGrabMissing?.();
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
          }}
          aria-label={
            isQueued
              ? 'Hunting missing tracks'
              : `Grab ${card.actionable?.missingCount ?? 1} missing tracks`
          }
          data-pd-tooltip={
            isMobile
              ? undefined
              : isQueued
                ? 'Hunting missing tracks'
                : `Grab ${card.actionable?.missingCount ?? 1} missing`
          }
          style={{
            borderRadius: 'var(--r-pill)',
            backgroundColor: isQueued
              ? useLightInk
                ? 'rgba(20, 20, 22, 0.14)'
                : 'rgba(255, 255, 255, 0.18)'
              : 'var(--pd-accent)',
            color: isQueued
              ? useLightInk
                ? 'var(--pd-ink-1)'
                : '#FFFFFF'
              : 'var(--pd-accent-ink)',
            boxShadow: isQueued ? undefined : '0 6px 16px rgba(0, 0, 0, 0.28)',
          }}
          className={`pd-press absolute bottom-3.5 right-3.5 z-20 inline-flex cursor-pointer items-center justify-center transition-transform hover:scale-105 ${
            isMobile ? 'h-11 w-11 min-h-[44px] min-w-[44px]' : 'h-10 w-10'
          }`}
        >
          <Icon
            name={isQueued ? 'progress_activity' : 'download'}
            size={isMobile ? 22 : 20}
            filled={!isQueued}
            className={isQueued ? 'animate-spin' : undefined}
          />
        </button>
      )}
    </div>
  );
}
