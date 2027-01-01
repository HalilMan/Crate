import {
  Children,
  Fragment,
  isValidElement,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
} from 'react';

export type RowDensity = 'standard' | 'compact';
export type RowListSurface = 'surface-1' | 'surface-2';
export type RowDividerInset = 'sm' | 'md';

/**
 * Single source of truth for row geometry across Desktop views.
 * - Outer RowList card: 16px (--r-lg) with symmetrical p-2 (8px) padding -> 8px (--r-sm) concentric rows.
 * - standard (DEFAULT): p-2 (8px), min-h-[56px], gap-3 (12px), 40x40 cover, 32x32 ghost actions, 12px gap before duration.
 * - compact (grouped child rows / explicit compact mode): px-2 py-1.5, min-h-[40px], gap-2.5, 28x28 cover, 24x24 .pd-micro-action.
 */
export const ROW_DENSITY_TOKENS = {
  standard: {
    containerPad: 'p-2',
    rowPad: 'p-2',
    minHeight: 'min-h-[56px]',
    gap: 'gap-3',
    rightGap: 'gap-3',
    coverClass: 'h-10 w-10',
    titleClass: 'pd-body-md',
    subtitleClass: 'pd-caption',
    playIconSize: 20 as const,
  },
  compact: {
    containerPad: 'p-2',
    rowPad: 'px-2 py-1.5',
    minHeight: 'min-h-[40px]',
    gap: 'gap-2.5',
    rightGap: 'gap-2.5',
    coverClass: 'h-7 w-7',
    titleClass: 'pd-body-sm',
    subtitleClass: 'pd-micro',
    playIconSize: 18 as const,
  },
} as const;

export function shouldHideRowDivider(
  index: number,
  state: {
    hoveredIndex: number | null;
    focusedIndex?: number | null;
    isCurrentActive?: boolean;
    isPrevActive?: boolean;
    isCurrentSelected?: boolean;
    isPrevSelected?: boolean;
  },
): boolean {
  if (index <= 0) return true;
  if (state.hoveredIndex === index || state.hoveredIndex === index - 1) return true;
  if (
    state.focusedIndex != null &&
    (state.focusedIndex === index || state.focusedIndex === index - 1)
  ) {
    return true;
  }
  if (state.isCurrentActive || state.isPrevActive) return true;
  if (state.isCurrentSelected || state.isPrevSelected) return true;
  return false;
}

export interface RowDividerProps {
  hidden?: boolean;
  inset?: RowDividerInset;
  className?: string;
}

/**
 * Standalone 1px inset hairline separator placed strictly BETWEEN rows.
 * Never combine border-b or divide-y with rounded rows.
 */
export function RowDivider({ hidden = false, inset = 'sm', className = '' }: RowDividerProps) {
  return (
    <div
      aria-hidden="true"
      data-row-divider="true"
      data-hidden={hidden ? 'true' : 'false'}
      style={{
        backgroundColor: 'var(--pd-hairline)',
        opacity: hidden ? 0 : 1,
      }}
      className={`${inset === 'md' ? 'mx-3' : 'mx-2'} h-px shrink-0 transition-opacity duration-150 ${className}`}
    />
  );
}

function isRowChildHighlighted(node: ReactNode): boolean {
  if (!isValidElement(node)) return false;
  const props = node.props as Record<string, unknown>;
  return Boolean(
    props.active ||
      props.selected ||
      props.playing ||
      props['data-row-active'] === 'true' ||
      props['data-row-active'] === true,
  );
}

function flattenChildren(children: ReactNode): ReactNode[] {
  const out: ReactNode[] = [];
  Children.forEach(children, (child) => {
    if (child == null || typeof child === 'boolean') return;
    if (isValidElement(child) && child.type === Fragment) {
      const fragProps = child.props as { children?: ReactNode };
      out.push(...flattenChildren(fragProps.children));
    } else {
      out.push(child);
    }
  });
  return out;
}

export interface RowListProps extends HTMLAttributes<HTMLDivElement> {
  /** Surface elevation when rendered as a standalone 16px card (default 'surface-2'). */
  surface?: RowListSurface;
  /** Omit outer card background/radius when nested inside an existing Card or panel. */
  bare?: boolean;
  /** Horizontal inset for standalone 1px separators ('sm' = mx-2, 'md' = mx-3). */
  dividerInset?: RowDividerInset;
  /** Optional footer block below rows (e.g. "Show more" pagination button). */
  footer?: ReactNode;
  children: ReactNode;
}

const SURFACE_BG: Record<RowListSurface, string> = {
  'surface-1': 'var(--pd-surface-1)',
  'surface-2': 'var(--pd-surface-2)',
};

/**
 * PD1 Locked RowList Container:
 * - 16px (--r-lg) rounded card with symmetrical p-2 (8px) outer padding on all 4 sides
 *   (16px outer - 8px pad = 8px --r-sm inner concentric match).
 * - Renders standalone 1px inset hairline separators between adjacent rows that
 *   automatically fade to opacity-0 above and below hovered, focused, playing, or selected rows.
 */
export function RowList({
  surface = 'surface-2',
  bare = false,
  dividerInset = 'sm',
  footer,
  className = '',
  style,
  children,
  ...rest
}: RowListProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [focusedIdx, setFocusedIdx] = useState<number | null>(null);

  const items = flattenChildren(children);
  const highlightedFlags = items.map(isRowChildHighlighted);

  const containerStyle: CSSProperties = bare
    ? { ...style }
    : {
        borderRadius: 'var(--r-lg)',
        backgroundColor: SURFACE_BG[surface],
        ...style,
      };

  return (
    <div
      data-row-list="true"
      onMouseLeave={() => setHoveredIdx(null)}
      style={containerStyle}
      className={
        bare
          ? `flex flex-col ${className}`
          : `flex flex-col overflow-hidden p-2 ${className}`
      }
      {...rest}
    >
      {items.map((child, idx) => {
        const key =
          isValidElement(child) && (child as ReactElement).key != null
            ? (child as ReactElement).key
            : idx;
        const hideSep = shouldHideRowDivider(idx, {
          hoveredIndex: hoveredIdx,
          focusedIndex: focusedIdx,
          isCurrentActive: highlightedFlags[idx],
          isPrevActive: idx > 0 ? highlightedFlags[idx - 1] : false,
        });

        return (
          <Fragment key={key}>
            {idx > 0 && <RowDivider hidden={hideSep} inset={dividerInset} />}
            <div
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx((cur) => (cur === idx ? null : cur))}
              onFocus={(e) => {
                if (e.target.matches(':focus-visible')) {
                  setFocusedIdx(idx);
                }
              }}
              onBlur={() => setFocusedIdx((cur) => (cur === idx ? null : cur))}
            >
              {child}
            </div>
          </Fragment>
        );
      })}
      {footer && (
        <div
          style={{ borderTop: '1px solid var(--pd-hairline)' }}
          className="mt-1 flex items-center justify-center px-2 pt-2.5 pb-1"
        >
          {footer}
        </div>
      )}
    </div>
  );
}
