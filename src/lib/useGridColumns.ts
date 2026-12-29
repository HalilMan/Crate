import { useLayoutEffect, useState, type RefObject } from 'react';

function measureRenderedColumns(el: HTMLElement | null, fallbackCols: number): number {
  if (!el || typeof window === 'undefined') return fallbackCols;
  const computed = window.getComputedStyle(el).gridTemplateColumns;
  if (!computed || computed === 'none') return fallbackCols;
  const tracks = computed
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0 && token !== '0px');
  return tracks.length > 0 ? tracks.length : fallbackCols;
}

/**
 * Measures the actual rendered CSS grid column count of `ref` via `ResizeObserver`.
 * Re-measures whenever the container width changes or `layoutKey` switches (e.g. Standard <-> Compact).
 */
export function useGridColumns(
  ref: RefObject<HTMLElement | null>,
  fallbackCols = 4,
  layoutKey?: string | number,
): number {
  const [cols, setCols] = useState<number>(fallbackCols);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;

    const update = () => {
      const next = measureRenderedColumns(el, fallbackCols);
      setCols((prev) => (prev === next ? prev : next));
    };

    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, fallbackCols, layoutKey]);

  return cols;
}
