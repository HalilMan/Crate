import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { CoverImage } from './CoverImage';
import { Icon } from './Icon';
import { ROW_DENSITY_TOKENS, type RowDensity } from './RowList';

export interface EqualizerBarsProps {
  /** Whether the bars are actively animating right now. */
  playing?: boolean;
  /** Number of bars (default 3 for TrackRow slots; 5 for large Now Playing headers). */
  bars?: 3 | 5;
  /** 'accent' uses var(--pd-accent); 'inverse' uses crisp white over cover thumbnails. */
  tone?: 'accent' | 'inverse';
  /** Tighter spacing for compact 28x28 covers. */
  compact?: boolean;
  className?: string;
  ariaLabel?: string;
}

/**
 * Canonical animated equalizer bars (3-bar default for all playable rows).
 * Honors Reduce Motion automatically via `.pd-eq-bars` rules in `pd1.css`.
 */
export function EqualizerBars({
  playing = true,
  bars = 3,
  tone = 'accent',
  compact = false,
  className = '',
  ariaLabel,
}: EqualizerBarsProps) {
  return (
    <span
      className={`pd-eq-bars ${className}`}
      data-playing={playing ? 'true' : 'false'}
      data-tone={tone}
      data-compact={compact ? 'true' : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
    >
      {Array.from({ length: bars }).map((_, idx) => (
        <span key={idx} className="pd-eq-bar" />
      ))}
    </span>
  );
}

export interface TrackRowProps {
  /** Row density preset: 'standard' (DEFAULT, p-2, 40x40 cover, 32x32 actions) or 'compact' (28x28 cover, 24x24 actions). */
  density?: RowDensity;
  /** Optional leading slot before cover/number (e.g. Checkbox or custom thumbnail). */
  leading?: ReactNode;
  /** Optional artwork URL rendered in the canonical cover slot (40x40 standard / 28x28 compact). */
  coverUrl?: string | null;
  /** Optional fallback artwork URL for CoverImage. */
  coverFallbackUrl?: string | null;
  /** Alt text for coverUrl. */
  coverAlt?: string;
  /** Track number (supports wide numbers like `1012` without clipping). */
  trackNumber?: number | string | null;
  /** Where the universal equalizer/play/pause slot lives ('auto' picks number when trackNumber is set, else cover). */
  playbackSlot?: 'auto' | 'cover' | 'number';
  /** Primary track title. */
  title: ReactNode;
  /** Optional secondary line (e.g. artist / album / subtitle). */
  subtitle?: ReactNode;
  /** Optional badges placed inline next to title. */
  badges?: ReactNode;
  /** Formatted duration string (e.g. "3:42"), rendered far-right in tabular-nums. Omit when row has no duration. */
  duration?: string | null;
  /** Inline action/status slot rendered to the left of duration with a locked 12px (gap-3) gap. */
  actions?: ReactNode;
  /** Whether to render the inline action/status slot (default true when actions is provided). */
  hasActions?: boolean;
  /** Optional play/pause handler (enables universal equalizer at rest -> Pause on hover -> Play on hover). */
  onPlay?: () => void;
  /** Tooltip / aria-label for the hover play trigger. */
  playLabel?: string;
  /** Optional row click handler. */
  onClick?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  /** Optional right-click context menu handler. */
  onContextMenu?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  /** Highlight row as currently playing or active. */
  active?: boolean;
  /** Highlight row as selected (multi-select). */
  selected?: boolean;
  /** Whether this row is actively playing right now (shows 3-bar equalizer at rest, Pause on hover). */
  playing?: boolean;
  /** Calm muted styling for missing / unowned / failed tracks. */
  muted?: boolean;
  /** Extra classes on root container. */
  className?: string;
}

/**
 * PD1 Single-Source-of-Truth TrackRow Preset
 * - Symmetrical p-2 (8px) padding + rounded-[8px] (--r-sm) highlight + locked gap-3 (12px) rhythm.
 * - Universal playable animation contract:
 *   - Playing at rest: animated 3-bar equalizer centered inside playback slot (cover or track number).
 *   - Playing on hover / focus-visible: swaps cleanly to Pause.
 *   - Not playing on hover / focus-visible: shows crisp Play.
 * - Trailing actions sit with a locked 12px (gap-3) gap before the far-right tabular-nums duration.
 */
export function TrackRow({
  density = 'standard',
  leading,
  coverUrl,
  coverFallbackUrl,
  coverAlt = '',
  trackNumber,
  playbackSlot = 'auto',
  title,
  subtitle,
  badges,
  duration,
  actions,
  hasActions,
  onPlay,
  playLabel = 'Play track',
  onClick,
  onContextMenu,
  active = false,
  selected = false,
  playing = false,
  muted = false,
  className = '',
}: TrackRowProps) {
  const tokens = ROW_DENSITY_TOKENS[density];
  const isCompact = density === 'compact';
  const hasLeading = leading !== undefined && leading !== null;
  const hasCover = coverUrl !== undefined;
  const hasNumber = trackNumber !== undefined && trackNumber !== null;
  const highlighted = active || selected;

  const resolvedSlot: 'cover' | 'number' | 'none' =
    !onPlay
      ? 'none'
      : playbackSlot === 'cover'
        ? hasCover
          ? 'cover'
          : 'none'
        : playbackSlot === 'number'
          ? hasNumber
            ? 'number'
            : 'none'
          : hasNumber
            ? 'number'
            : hasCover
              ? 'cover'
              : 'none';

  const showActions = hasActions ?? Boolean(actions);
  const showDuration = duration !== undefined;
  const cleanTitleLabel = playLabel.replace(/^(Play|Pause)\s+/i, '');
  const triggerAriaLabel = playing ? `Pause ${cleanTitleLabel}` : playLabel;
  const triggerTooltip = playing ? 'Pause' : playLabel;

  return (
    <div
      data-track-row="true"
      data-density={density}
      data-row-active={highlighted ? 'true' : undefined}
      data-playing={playing ? 'true' : undefined}
      onClick={onClick}
      onContextMenu={onContextMenu}
      style={{ borderRadius: 'var(--r-sm)' }}
      className={`pd-track-row group/row flex items-center ${tokens.minHeight} ${tokens.rowPad} ${tokens.gap} transition-colors ${
        highlighted ? 'bg-[var(--pd-accent-soft)]' : 'hover:bg-[var(--pd-surface-3)]/55'
      } ${onClick ? 'cursor-pointer' : ''} ${className}`}
    >
      {hasLeading && (
        <div className="flex shrink-0 items-center" onClick={(e) => e.stopPropagation()}>
          {leading}
        </div>
      )}

      {hasNumber && (
        <div
          className={`relative flex shrink-0 items-center justify-center ${
            isCompact ? 'h-7 min-w-[28px]' : 'h-8 min-w-[32px]'
          }`}
        >
          {resolvedSlot === 'number' ? (
            <>
              {playing ? (
                <span className="pd-play-slot-eq pointer-events-none inline-flex items-center justify-center">
                  <EqualizerBars playing bars={3} tone="accent" compact={isCompact} ariaLabel="Playing" />
                </span>
              ) : (
                <span
                  className={`pd-play-slot-idle pd-caption pd-tabular text-center whitespace-nowrap ${
                    highlighted
                      ? 'font-semibold text-[var(--pd-accent)]'
                      : muted
                        ? 'text-[var(--pd-ink-3)]/70'
                        : 'text-[var(--pd-ink-3)]'
                  }`}
                >
                  {trackNumber}
                </span>
              )}
              <button
                type="button"
                data-row-play-trigger="true"
                onClick={(e) => {
                  e.stopPropagation();
                  onPlay?.();
                }}
                aria-label={triggerAriaLabel}
                data-pd-tooltip={triggerTooltip}
                className={`pd-press pd-play-slot-trigger absolute left-1/2 top-1/2 inline-flex -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--pd-accent-soft)] ${
                  isCompact ? 'h-7 w-7' : 'h-8 w-8'
                }`}
              >
                <Icon
                  name={playing ? 'pause' : 'play_arrow'}
                  size={tokens.playIconSize}
                  filled
                  style={{ color: 'var(--pd-accent)' }}
                />
              </button>
            </>
          ) : (
            <span
              className={`pd-caption pd-tabular text-center whitespace-nowrap ${
                highlighted
                  ? 'font-semibold text-[var(--pd-accent)]'
                  : muted
                    ? 'text-[var(--pd-ink-3)]/70'
                    : 'text-[var(--pd-ink-3)]'
              }`}
            >
              {trackNumber}
            </span>
          )}
        </div>
      )}

      {hasCover && (
        resolvedSlot === 'cover' ? (
          <button
            type="button"
            data-row-play-trigger="true"
            onClick={(e) => {
              e.stopPropagation();
              onPlay?.();
            }}
            aria-label={triggerAriaLabel}
            data-pd-tooltip={triggerTooltip}
            style={{ borderRadius: 'var(--r-sm)' }}
            className={`pd-press relative ${tokens.coverClass} shrink-0 cursor-pointer overflow-hidden bg-[var(--pd-surface-3)]`}
          >
            <CoverImage
              src={coverUrl}
              fallbackSrc={coverFallbackUrl}
              alt={coverAlt}
              radius="sm"
              fallbackIconSize={isCompact ? 14 : 18}
              className="h-full w-full object-cover"
            />
            <span
              data-cover-play-overlay="true"
              data-playing={playing ? 'true' : 'false'}
              className="pd-cover-play-scrim absolute inset-0 flex items-center justify-center bg-black/55"
            >
              {playing && (
                <span className="pd-play-slot-eq pointer-events-none absolute inset-0 flex items-center justify-center">
                  <EqualizerBars playing bars={3} tone="inverse" compact={isCompact} ariaLabel="Playing" />
                </span>
              )}
              <span className="pd-play-slot-trigger pointer-events-none flex items-center justify-center">
                <Icon
                  name={playing ? 'pause' : 'play_arrow'}
                  size={tokens.playIconSize}
                  filled
                  className="text-white"
                />
              </span>
            </span>
          </button>
        ) : (
          <div
            style={{ borderRadius: 'var(--r-sm)' }}
            className={`relative ${tokens.coverClass} shrink-0 overflow-hidden bg-[var(--pd-surface-3)]`}
          >
            <CoverImage
              src={coverUrl}
              fallbackSrc={coverFallbackUrl}
              alt={coverAlt}
              radius="sm"
              fallbackIconSize={isCompact ? 14 : 18}
              className="h-full w-full object-cover"
            />
          </div>
        )
      )}

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <div
            className={`${tokens.titleClass} truncate font-medium ${
              highlighted
                ? 'text-[var(--pd-accent)]'
                : muted
                  ? 'text-[var(--pd-ink-3)]'
                  : 'text-[var(--pd-ink-1)]'
            }`}
          >
            {title}
          </div>
          {badges && <div className="flex shrink-0 items-center gap-1.5">{badges}</div>}
        </div>
        {subtitle && (
          <div
            className={`${tokens.subtitleClass} mt-0.5 truncate ${
              muted ? 'text-[var(--pd-ink-3)]/80' : 'text-[var(--pd-ink-2)]'
            }`}
          >
            {subtitle}
          </div>
        )}
      </div>

      {(showActions || showDuration) && (
        <div
          data-track-row-right="true"
          className={`flex shrink-0 items-center justify-end ${tokens.rightGap}`}
          onClick={(e) => {
            if (showActions) e.stopPropagation();
          }}
        >
          {showActions && actions && (
            <div data-track-row-actions="true" className="flex shrink-0 items-center justify-end gap-2">
              {actions}
            </div>
          )}
          {showDuration && (
            <span
              data-track-row-duration="true"
              className={`pd-caption pd-tabular min-w-[38px] text-right whitespace-nowrap ${
                muted ? 'text-[var(--pd-ink-3)]/70' : 'text-[var(--pd-ink-3)]'
              }`}
            >
              {duration ?? '-'}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export interface ListRowProps {
  /** Row density preset: 'standard' (DEFAULT) or 'compact'. */
  density?: RowDensity;
  /** Optional leading slot (cover, circular artist avatar, rank index, checkbox). */
  leading?: ReactNode;
  /** Primary row title. */
  title: ReactNode;
  /** Optional secondary line (artist, album count, peer specs). */
  subtitle?: ReactNode;
  /** Optional inline badges rendered next to title. */
  badges?: ReactNode;
  /** Optional right-aligned metadata (year, track count, plays count). */
  meta?: ReactNode;
  /** Optional right-aligned actions (buttons, badges, InlineTrackAction). Clicks do not bubble to row onClick. */
  actions?: ReactNode;
  /** Optional far-right trailing element (chevron, timestamp, status badge). */
  trailing?: ReactNode;
  /** Highlight row as active. */
  active?: boolean;
  /** Highlight row as selected. */
  selected?: boolean;
  /** Calm muted styling. */
  muted?: boolean;
  /** Disable hover/click affordance. */
  disabled?: boolean;
  onClick?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onContextMenu?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onMouseEnter?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  onMouseLeave?: (e: ReactMouseEvent<HTMLDivElement>) => void;
  className?: string;
}

/**
 * PD1 Single-Source-of-Truth ListRow Preset
 * Shares identical density, padding (p-2), radius (--r-sm / 8px), and gap tokens with TrackRow
 * for non-track rows (Albums List, Artists List, Recent Imports, Peers, Stats, Modals).
 */
export function ListRow({
  density = 'standard',
  leading,
  title,
  subtitle,
  badges,
  meta,
  actions,
  trailing,
  active = false,
  selected = false,
  muted = false,
  disabled = false,
  onClick,
  onContextMenu,
  onMouseEnter,
  onMouseLeave,
  className = '',
}: ListRowProps) {
  const tokens = ROW_DENSITY_TOKENS[density];
  const highlighted = active || selected;
  const clickable = Boolean(onClick && !disabled);

  return (
    <div
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      data-list-row="true"
      data-density={density}
      data-row-active={highlighted ? 'true' : undefined}
      onClick={clickable ? onClick : undefined}
      onContextMenu={onContextMenu}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClick?.(e as unknown as ReactMouseEvent<HTMLDivElement>);
              }
            }
          : undefined
      }
      style={{ borderRadius: 'var(--r-sm)' }}
      className={`group/row flex items-center ${tokens.minHeight} ${tokens.rowPad} ${tokens.gap} text-left transition-colors ${
        highlighted
          ? 'bg-[var(--pd-accent-soft)]'
          : disabled
            ? ''
            : 'hover:bg-[var(--pd-surface-3)]/55'
      } ${clickable ? 'cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-accent)]' : ''} ${className}`}
    >
      {leading && <div className="flex shrink-0 items-center">{leading}</div>}

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <div
            className={`${tokens.titleClass} truncate font-medium ${
              highlighted
                ? 'text-[var(--pd-accent)]'
                : muted
                  ? 'text-[var(--pd-ink-3)]'
                  : 'text-[var(--pd-ink-1)]'
            }`}
          >
            {title}
          </div>
          {badges && <div className="flex shrink-0 items-center gap-1.5">{badges}</div>}
        </div>
        {subtitle && (
          <div
            className={`${tokens.subtitleClass} mt-0.5 truncate ${
              muted ? 'text-[var(--pd-ink-3)]/80' : 'text-[var(--pd-ink-2)]'
            }`}
          >
            {subtitle}
          </div>
        )}
      </div>

      {(meta || actions || trailing) && (
        <div className={`flex shrink-0 items-center justify-end ${tokens.rightGap}`}>
          {meta}
          {actions && (
            <div
              className="flex shrink-0 items-center justify-end gap-2"
              onClick={(e) => e.stopPropagation()}
            >
              {actions}
            </div>
          )}
          {trailing}
        </div>
      )}
    </div>
  );
}
