import { Fragment, useState, type MouseEvent, type ReactNode } from 'react';
import { useUiPrefsStore } from '../state/uiPrefs';
import { CoverImage, Icon } from '../ui';

export type UnifiedGroupDensity = 'standard' | 'compact';

export interface UnifiedAlbumGroupRowItem {
  id: string;
  /** Optional leading control (e.g. Wanted selection checkbox) aligned on left X-axis */
  leadingSlot?: ReactNode;
  /** Optional track number displayed in Compact Grouped mode instead of duplicate cover art */
  trackNumber?: number | null;
  /** Optional semantic dot color displayed in Compact Grouped mode when no trackNumber is available */
  statusDotColor?: string;
  /** Cover art shown ONLY in Standard Grouped mode (omitted in Compact Grouped mode) */
  coverUrl?: string | null;
  onCoverClick?: () => void;
  coverTooltip?: string;
  pinned?: boolean;
  title: string;
  /** Secondary subtitle shown in Standard Grouped mode */
  subtitle?: string | null;
  /** Optional inline telemetry line (only pass when studioTelemetry is ON) */
  telemetry?: string | null;
  /** Optional error / details block below track info */
  errorSlot?: ReactNode;
  /** Dedicated right-aligned status badge / progress text */
  statusSlot?: ReactNode;
  /** Optional right-aligned duration (tabular-nums) */
  duration?: string | null;
  /** Right-aligned action button(s) */
  actionSlot?: ReactNode;
  /** Optional flush bottom-edge progress bar (0-100) for active downloads */
  progressPct?: number | null;
  progressColor?: string;
  onClick?: () => void;
  onContextMenu?: (e: MouseEvent) => void;
  /** Optional wrapper (e.g. mobile swipe / long-press handler) */
  renderWrapper?: (children: ReactNode) => ReactNode;
}

export interface UnifiedAlbumGroupProps {
  /** Optional leading control (e.g. Wanted album checkbox) aligned on left X-axis */
  headerLeading?: ReactNode;
  /** Optional subtle eyebrow label (e.g. Sandbox specimens) */
  kindLabel?: string;
  title: string;
  /** Optional click handler on the album title (e.g. open Album detail) without toggling expand */
  onTitleClick?: () => void;
  titleTooltip?: string;
  subtitle: ReactNode;
  coverUrl?: string | null;
  /** Optional explicit ambient RGB triplet (e.g. '124, 92, 230') for vector/sample covers */
  ambientRgb?: string;
  expanded: boolean;
  onToggleExpand: () => void;
  density: UnifiedGroupDensity;
  mobile?: boolean;
  /** Right-aligned badges & actions on the group header */
  headerRight?: ReactNode;
  onHeaderContextMenu?: (e: MouseEvent) => void;
  rows: UnifiedAlbumGroupRowItem[];
  headerAriaLabel?: string;
}

/**
 * Shared Album Group component for Downloads (Grouped) and Mastering (By Album).
 * - Aligned cover X-axis: 44x44 album cover sits flush left (no left chevron offset).
 * - Desktop fine-pointer hover over header/cover reveals the expand/collapse chevron cleanly over the cover.
 * - Mobile keeps a subtle trailing expand cue so left cover alignment never shifts.
 * - Blurred, gradient-masked ambient cover strip on header + subtle contrast-safe wash bleeding into expanded children.
 * - Standard Grouped keeps aligned child covers; Compact Grouped is genuinely dense (34-36px desktop rows, zero duplicate covers).
 */
export function UnifiedAlbumGroup({
  headerLeading,
  kindLabel,
  title,
  onTitleClick,
  titleTooltip,
  subtitle,
  coverUrl,
  ambientRgb,
  expanded,
  onToggleExpand,
  density,
  mobile = false,
  headerRight,
  onHeaderContextMenu,
  rows,
  headerAriaLabel,
}: UnifiedAlbumGroupProps) {
  const [hoveredRowIdx, setHoveredRowIdx] = useState<number | null>(null);
  const theme = useUiPrefsStore((s) => s.theme);
  const isLight = theme === 'linen';
  const isCompact = density === 'compact';

  const headerWashAlpha = isLight ? 0.13 : 0.2;
  const childBleedAlpha = isLight ? 0.045 : 0.085;

  return (
    <div
      style={{
        borderRadius: 'var(--r-lg)',
        backgroundColor: mobile ? 'var(--pd-surface-1)' : 'var(--pd-surface-2)',
        border: '1px solid var(--pd-hairline)',
      }}
      className="relative overflow-hidden transition-colors"
    >
      {/* Subtle contrast-safe ambient wash bleeding smoothly into expanded children */}
      {ambientRgb ? (
        <div
          aria-hidden="true"
          style={{
            background: expanded
              ? `linear-gradient(180deg, rgba(${ambientRgb}, ${headerWashAlpha}) 0%, rgba(${ambientRgb}, ${childBleedAlpha}) 88px, transparent 100%)`
              : `linear-gradient(90deg, rgba(${ambientRgb}, ${headerWashAlpha}) 0%, transparent 72%)`,
          }}
          className="pointer-events-none absolute inset-0 z-0 transition-opacity duration-300"
        />
      ) : coverUrl && expanded ? (
        <div
          aria-hidden="true"
          style={{
            maskImage:
              'linear-gradient(180deg, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.34) 48%, rgba(0,0,0,0) 100%)',
            WebkitMaskImage:
              'linear-gradient(180deg, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.34) 48%, rgba(0,0,0,0) 100%)',
            opacity: isLight ? 0.08 : 0.12,
          }}
          className="pointer-events-none absolute inset-0 z-0 overflow-hidden transition-opacity duration-300"
        >
          <CoverImage
            src={coverUrl}
            alt=""
            radius="none"
            ratio="none"
            className="h-full w-full scale-125 object-cover blur-3xl saturate-150"
          />
        </div>
      ) : null}

      {/* Group Header with Blurred Ambient Cover Strip */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        aria-label={headerAriaLabel}
        onClick={onToggleExpand}
        onContextMenu={onHeaderContextMenu}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggleExpand();
          }
        }}
        className={`group/hdr relative z-10 flex cursor-pointer items-center gap-3 overflow-hidden ${
          mobile ? 'min-h-[64px] px-3.5 py-2.5' : 'min-h-[64px] px-4 py-3'
        }`}
      >
        {/* Blurred gradient-masked ambient cover strip clipped strictly behind header */}
        {coverUrl && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
          >
            <div
              style={{
                maskImage:
                  'linear-gradient(to right, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.48) 50%, rgba(0,0,0,0.08) 100%)',
                WebkitMaskImage:
                  'linear-gradient(to right, rgba(0,0,0,0.9) 0%, rgba(0,0,0,0.48) 50%, rgba(0,0,0,0.08) 100%)',
                opacity: isLight ? 0.18 : 0.28,
              }}
              className="h-full w-full"
            >
              <CoverImage
                src={coverUrl}
                alt=""
                radius="none"
                ratio="none"
                className="h-full w-full scale-125 object-cover blur-2xl saturate-150"
              />
            </div>
            <div
              style={{
                background: isLight
                  ? `linear-gradient(90deg, color-mix(in srgb, ${mobile ? 'var(--pd-surface-1)' : 'var(--pd-surface-2)'} 52%, transparent) 0%, color-mix(in srgb, ${mobile ? 'var(--pd-surface-1)' : 'var(--pd-surface-2)'} 88%, transparent) 100%)`
                  : `linear-gradient(90deg, color-mix(in srgb, ${mobile ? 'var(--pd-surface-1)' : 'var(--pd-surface-2)'} 46%, transparent) 0%, color-mix(in srgb, ${mobile ? 'var(--pd-surface-1)' : 'var(--pd-surface-2)'} 86%, transparent) 100%)`,
              }}
              className="absolute inset-0"
            />
          </div>
        )}

        {/* Optional Leading Slot (e.g. Wanted Selection Checkbox) */}
        {headerLeading && (
          <div
            className="flex shrink-0 items-center"
            onClick={(e) => e.stopPropagation()}
          >
            {headerLeading}
          </div>
        )}

        {/* Flush-Left 44x44 Album Cover on Shared X-Axis + Desktop Cover-Hover Chevron */}
        {mobile && onTitleClick ? (
          <button
            type="button"
            aria-label={titleTooltip ?? `Open ${title}`}
            onClick={(e) => {
              e.stopPropagation();
              onTitleClick();
            }}
            style={{ borderRadius: 'var(--r-sm)' }}
            className="pd-press relative h-11 w-11 shrink-0 cursor-pointer overflow-hidden bg-[var(--pd-surface-3)] shadow-sm"
          >
            <CoverImage
              src={coverUrl}
              alt={title}
              radius="sm"
              className="h-11 w-11 object-cover"
            />
          </button>
        ) : (
          <div
            style={{ borderRadius: 'var(--r-sm)' }}
            className="relative h-11 w-11 shrink-0 overflow-hidden bg-[var(--pd-surface-3)] shadow-sm"
          >
            <CoverImage
              src={coverUrl}
              alt={title}
              radius="sm"
              className="h-11 w-11 object-cover"
            />
            {!mobile && (
              <div
                aria-hidden="true"
                className={`pointer-events-none absolute inset-0 flex items-center justify-center bg-black/50 text-white transition-opacity duration-150 ${
                  expanded
                    ? 'opacity-0 group-hover/hdr:opacity-100'
                    : 'opacity-75 group-hover/hdr:opacity-100'
                }`}
              >
                <Icon
                  name="expand_more"
                  size={22}
                  className={`transition-transform duration-200 ${
                    expanded ? 'rotate-180' : 'rotate-0'
                  }`}
                />
              </div>
            )}
          </div>
        )}

        {/* Title + Artist / Summary */}
        <div className="min-w-0 flex-1">
          {kindLabel && <p className="pd-micro text-[var(--pd-ink-3)]">{kindLabel}</p>}
          {onTitleClick && !mobile ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onTitleClick();
              }}
              data-pd-tooltip={titleTooltip}
              className="pd-body-md block max-w-full truncate text-left font-semibold text-[var(--pd-ink-1)] cursor-pointer hover:underline"
            >
              {title}
            </button>
          ) : (
            <p
              className={`${
                mobile ? 'pd-body-sm' : 'pd-body-md'
              } truncate font-semibold text-[var(--pd-ink-1)]`}
            >
              {title}
            </p>
          )}
          <div
            className={`pd-caption pd-tabular text-[var(--pd-ink-2)] ${
              typeof subtitle === 'string' ? 'truncate' : 'min-w-0'
            }`}
          >
            {subtitle}
          </div>
        </div>

        {/* Right-aligned Badges, Actions, and Touch Expand Cue */}
        <div
          className="flex shrink-0 items-center gap-2"
          onClick={(e) => e.stopPropagation()}
        >
          {headerRight}
          {mobile && (
            <span
              aria-hidden="true"
              onClick={onToggleExpand}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center text-[var(--pd-ink-3)]"
            >
              <Icon
                name="expand_more"
                size={20}
                className={`transition-transform duration-200 ${
                  expanded ? 'rotate-180' : 'rotate-0'
                }`}
              />
            </span>
          )}
        </div>
      </div>

      {/* Smooth Grid-Row Accordion (honors Reduce Motion via --pd-dur-decel) */}
      <div
        style={{
          transition: 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
        }}
        className={`relative z-10 grid ${expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
      >
        <div className="overflow-hidden">
          <div aria-hidden="true" className="mx-3 h-px bg-[var(--pd-hairline)]" />

          <div
            data-album-group-rows="true"
            className={mobile ? 'p-1.5' : 'p-2'}
            onMouseLeave={() => setHoveredRowIdx(null)}
          >
            {rows.map((row, idx) => {
              const hideDivider =
                idx === 0 || hoveredRowIdx === idx || hoveredRowIdx === idx - 1;
              const hasProgress =
                typeof row.progressPct === 'number' && row.progressPct > 0;

              const rowContent = (
                <div
                  role={row.onClick ? 'button' : undefined}
                  tabIndex={row.onClick ? 0 : undefined}
                  data-album-group-row={isCompact ? 'compact' : 'standard'}
                  onMouseEnter={() => setHoveredRowIdx(idx)}
                  onClick={row.onClick}
                  onContextMenu={row.onContextMenu}
                  onKeyDown={
                    row.onClick
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            row.onClick?.();
                          }
                        }
                      : undefined
                  }
                  style={{ borderRadius: 'var(--r-sm)' }}
                  className={`group/row relative flex items-center overflow-hidden transition-colors hover:bg-[var(--pd-surface-3)]/55 ${
                    isCompact ? 'gap-2.5' : 'gap-3'
                  } ${row.onClick ? 'cursor-pointer' : ''} ${
                    mobile
                      ? isCompact
                        ? hasProgress
                          ? 'min-h-[46px] px-3 pt-1.5 pb-2.5'
                          : 'min-h-[44px] px-3 py-1.5'
                        : 'min-h-[54px] px-3 py-2'
                      : isCompact
                        ? hasProgress
                          ? 'min-h-[40px] px-3 pt-1.5 pb-2'
                          : 'min-h-[36px] px-3 py-1.5'
                        : 'min-h-[52px] px-3 py-2'
                  }`}
                >
                  {/* Optional Leading Slot (e.g. Wanted Track Checkbox) */}
                  {row.leadingSlot && (
                    <div
                      className="flex shrink-0 items-center"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {row.leadingSlot}
                    </div>
                  )}

                  {/* Symmetrical Left Slot: compact 24px (w-6) for track#/dot, standard 40px (w-10) for cover */}
                  <div
                    className={`flex shrink-0 items-center justify-center ${
                      isCompact ? 'w-6' : 'w-10'
                    }`}
                  >
                    {isCompact ? (
                      row.trackNumber != null && row.trackNumber > 0 ? (
                        <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
                          {String(row.trackNumber).padStart(2, '0')}
                        </span>
                      ) : (
                        <span
                          aria-hidden="true"
                          style={{
                            backgroundColor: row.statusDotColor ?? 'var(--pd-ink-3)',
                          }}
                          className="h-2 w-2 rounded-full"
                        />
                      )
                    ) : (
                      <div className="relative shrink-0">
                        {row.onCoverClick ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              row.onCoverClick?.();
                            }}
                            data-pd-tooltip={mobile ? undefined : row.coverTooltip}
                            aria-label={row.coverTooltip}
                            style={{ borderRadius: 'var(--r-sm)' }}
                            className="pd-press block h-10 w-10 cursor-pointer overflow-hidden bg-[var(--pd-surface-3)]"
                          >
                            <CoverImage
                              src={row.coverUrl ?? coverUrl}
                              alt={row.title}
                              radius="sm"
                              className="h-10 w-10 object-cover"
                            />
                          </button>
                        ) : (
                          <div
                            style={{ borderRadius: 'var(--r-sm)' }}
                            className="h-10 w-10 overflow-hidden bg-[var(--pd-surface-3)]"
                          >
                            <CoverImage
                              src={row.coverUrl ?? coverUrl}
                              alt={row.title}
                              radius="sm"
                              className="h-10 w-10 object-cover"
                            />
                          </div>
                        )}
                        {row.pinned && (
                          <span
                            data-pd-tooltip={mobile ? undefined : 'Pinned to top'}
                            style={{
                              backgroundColor: 'var(--pd-accent)',
                              color: 'var(--pd-accent-ink)',
                            }}
                            className="absolute -left-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full shadow-sm"
                          >
                            <Icon name="keep" size={10} filled />
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Track Title + Subtitle / Telemetry / Error */}
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <p
                        className={`${
                          isCompact ? 'pd-body-sm' : mobile ? 'pd-body-sm' : 'pd-body-md'
                        } truncate font-medium text-[var(--pd-ink-1)]`}
                      >
                        {row.title}
                      </p>
                      {isCompact && row.pinned && (
                        <Icon
                          name="keep"
                          size={13}
                          filled
                          className="shrink-0 text-[var(--pd-accent)]"
                        />
                      )}
                    </div>

                    {!isCompact && row.subtitle && (
                      <p className="pd-caption truncate text-[var(--pd-ink-2)]">{row.subtitle}</p>
                    )}

                    {row.telemetry && (
                      <p className="pd-micro pd-tabular truncate text-[var(--pd-ink-3)]">
                        {row.telemetry}
                      </p>
                    )}

                    {row.errorSlot && (
                      <div className={isCompact ? 'mt-0.5' : 'mt-1'}>{row.errorSlot}</div>
                    )}
                  </div>

                  {/* Dedicated Right-Aligned Status, Duration & Actions */}
                  <div
                    className={`flex shrink-0 items-center justify-end ${
                      mobile ? 'gap-2' : 'gap-3'
                    }`}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {row.statusSlot}
                    {row.duration && (
                      <span className="pd-caption pd-tabular w-10 text-right text-[var(--pd-ink-3)]">
                        {row.duration}
                      </span>
                    )}
                    {row.actionSlot}
                  </div>

                  {/* Flush bottom-edge progress bar (zero added vertical height) */}
                  {hasProgress && (
                    <div
                      style={{ backgroundColor: 'var(--pd-surface-3)' }}
                      className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden"
                    >
                      <div
                        style={{
                          width: `${Math.max(3, Math.min(100, row.progressPct!))}%`,
                          backgroundColor: row.progressColor ?? 'var(--pd-accent)',
                        }}
                        className="h-full transition-[width] duration-200"
                      />
                    </div>
                  )}
                </div>
              );

              return (
                <Fragment key={row.id}>
                  {idx > 0 && (
                    <div
                      aria-hidden="true"
                      style={{
                        backgroundColor: 'var(--pd-hairline)',
                        opacity: hideDivider ? 0 : 0.72,
                      }}
                      className="mx-2 h-px transition-opacity duration-150"
                    />
                  )}
                  {row.renderWrapper ? row.renderWrapper(rowContent) : rowContent}
                </Fragment>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
