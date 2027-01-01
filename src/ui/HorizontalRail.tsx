import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './Icon';

export interface HorizontalRailProps {
  children: ReactNode;
  itemCount: number;
  /**
   * Adds invisible vertical + horizontal shadow-bleed breathing room (`py-5 -my-5 px-4 -mx-4`)
   * so hovered cards with lift transforms and full box-shadows expand freely with zero clipping.
   */
  bleedShadow?: boolean;
  /** Optional arrow navigation buttons (default true on desktop rails) */
  showArrows?: boolean;
  /** Optional gap class (default `gap-4`) */
  gapClassName?: string;
  /** Extra classes on the scrollable inner rail */
  className?: string;
}

/**
 * Shared scroll-aware HorizontalRail (P1D + P1A locked invariant).
 * - Fades left edge ONLY when scrolled past start (`scrollLeft > 4`).
 * - Fades right edge ONLY when more content remains (`scrollLeft + clientWidth < scrollWidth - 4`).
 * - Uses 0px invisible scrollbars (`.pd-scrollbar-none`).
 */
export function HorizontalRail({
  children,
  itemCount,
  bleedShadow = false,
  showArrows = true,
  gapClassName = 'gap-4',
  className = '',
}: HorizontalRailProps) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScroll = useCallback(() => {
    const el = railRef.current;
    if (!el) {
      setCanScrollLeft(false);
      setCanScrollRight(false);
      return;
    }
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    updateScroll();
    const raf = window.requestAnimationFrame(updateScroll);
    const ro = new ResizeObserver(updateScroll);
    ro.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [itemCount, updateScroll]);

  const scrollByDir = (dir: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    const step = Math.max(240, Math.round(el.clientWidth * 0.8));
    el.scrollBy({ left: dir * step, behavior: 'smooth' });
  };

  const mask =
    canScrollLeft && canScrollRight
      ? 'linear-gradient(to right, transparent 0, black 32px, black calc(100% - 32px), transparent 100%)'
      : canScrollLeft
        ? 'linear-gradient(to right, transparent 0, black 32px, black 100%)'
        : canScrollRight
          ? 'linear-gradient(to right, black 0, black calc(100% - 32px), transparent 100%)'
          : undefined;

  return (
    <div className="relative" data-pd-rail="true">
      {showArrows && canScrollLeft && (
        <button
          type="button"
          aria-label="Scroll left"
          data-pd-tooltip="Scroll left"
          onClick={() => scrollByDir(-1)}
          style={{ borderRadius: 'var(--r-pill)' }}
          className="pd-glass pd-press absolute left-2 top-1/2 z-20 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center text-[var(--pd-ink-1)] transition-transform hover:scale-105"
        >
          <Icon name="chevron_left" size={18} />
        </button>
      )}
      {showArrows && canScrollRight && (
        <button
          type="button"
          aria-label="Scroll right"
          data-pd-tooltip="Scroll right"
          onClick={() => scrollByDir(1)}
          style={{ borderRadius: 'var(--r-pill)' }}
          className="pd-glass pd-press absolute right-2 top-1/2 z-20 flex h-8 w-8 -translate-y-1/2 cursor-pointer items-center justify-center text-[var(--pd-ink-1)] transition-transform hover:scale-105"
        >
          <Icon name="chevron_right" size={18} />
        </button>
      )}

      <div
        ref={railRef}
        onScroll={updateScroll}
        data-fade-left={canScrollLeft ? 'true' : 'false'}
        data-fade-right={canScrollRight ? 'true' : 'false'}
        style={mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
        className={`pd-scrollbar-none flex overflow-x-auto ${gapClassName} ${
          bleedShadow ? '-mx-4 -my-5 px-4 py-5' : 'pb-1'
        } ${className}`}
      >
        {children}
      </div>
    </div>
  );
}
