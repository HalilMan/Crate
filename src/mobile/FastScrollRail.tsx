import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';

export interface FastScrollBucket {
  label: string;
  index: number;
}

export function letterKeyForText(raw?: string | null): string {
  const trimmed = (raw ?? '')
    .trim()
    .replace(/^(the|a|an)\s+/i, '')
    .trim();
  const ch = trimmed.charAt(0).toUpperCase();
  if (ch >= 'A' && ch <= 'Z') return ch;
  return '#';
}

export function yearBucketForItem(year?: number | null): string {
  if (year && Number.isFinite(year) && year >= 1900 && year <= 2100) {
    if (year >= 2020) return String(year);
    const decade = Math.floor(year / 10) * 10;
    return `${decade}s`;
  }
  return 'Other';
}

export function buildLetterBuckets<T>(
  items: T[],
  getText: (item: T) => string,
): FastScrollBucket[] {
  const firstIndex = new Map<string, number>();
  for (let i = 0; i < items.length; i++) {
    const key = letterKeyForText(getText(items[i]!));
    if (!firstIndex.has(key)) {
      firstIndex.set(key, i);
    }
  }
  const order = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')];
  const present: FastScrollBucket[] = [];
  for (const label of order) {
    const idx = firstIndex.get(label);
    if (idx !== undefined) {
      present.push({ label, index: idx });
    }
  }
  return present;
}

export function buildYearBuckets<T>(
  items: T[],
  getBucket: (item: T) => string,
): FastScrollBucket[] {
  const out: FastScrollBucket[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const label = getBucket(items[i]!);
    if (!seen.has(label)) {
      seen.add(label);
      out.push({ label, index: i });
    }
  }
  return out;
}

/**
 * Hidden-at-rest right-edge touch scrubber thumb for Mobile Library.
 * - Zero layout impact (0px margin/padding reserved).
 * - Fades in cleanly only while scrolling or pressing/dragging the right edge.
 * - Pops out a floating indicator bubble ONLY while actively dragging AND when
 *   `mode` is `'alpha'` (A-Z) or `'year'` (chronological Year).
 * - When `mode === 'smooth'` (e.g. Recently Added), acts as a pure smooth scroll thumb
 *   with no index label bubble.
 */
export function FastScrollRail({
  scrollRef,
  buckets,
  mode = 'smooth',
  onJump,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  buckets: FastScrollBucket[];
  mode?: 'alpha' | 'year' | 'smooth';
  onJump?: (bucket: FastScrollBucket) => void;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [scrollRatio, setScrollRatio] = useState(0);
  const [scrollable, setScrollable] = useState(false);
  const [activeLabel, setActiveLabel] = useState<string | null>(null);
  const [bubbleTopPx, setBubbleTopPx] = useState<number>(0);
  const hideTimerRef = useRef<number | null>(null);
  const lastBucketLabelRef = useRef<string | null>(null);

  const scheduleHide = useCallback(() => {
    if (hideTimerRef.current != null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      setVisible(false);
    }, 1050);
  }, []);

  useEffect(() => {
    const el = scrollRef?.current;
    if (!el) return;

    const syncMetrics = (showThumb: boolean) => {
      const maxScroll = el.scrollHeight - el.clientHeight;
      const canScroll = maxScroll > 160;
      setScrollable(canScroll);
      if (!canScroll) {
        setVisible(false);
        return;
      }
      const nextRatio = Math.min(1, Math.max(0, el.scrollTop / maxScroll));
      setScrollRatio(nextRatio);
      if (showThumb) {
        setVisible(true);
        scheduleHide();
      }
    };

    syncMetrics(false);
    const onScroll = () => syncMetrics(true);
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(() => syncMetrics(false));
    ro.observe(el);

    return () => {
      el.removeEventListener('scroll', onScroll);
      ro.disconnect();
      if (hideTimerRef.current != null) window.clearTimeout(hideTimerRef.current);
    };
  }, [scrollRef, scheduleHide]);

  const scrubToClientY = useCallback(
    (clientY: number) => {
      const track = trackRef.current;
      const scroller = scrollRef?.current;
      if (!track) return;
      const rect = track.getBoundingClientRect();
      if (rect.height <= 0) return;

      const ratio = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
      setScrollRatio(ratio);

      const clampedY = Math.min(window.innerHeight - 150, Math.max(120, clientY));
      setBubbleTopPx(clampedY);

      if (mode !== 'smooth' && buckets.length >= 2) {
        const idx = Math.min(buckets.length - 1, Math.floor(ratio * buckets.length));
        const bucket = buckets[idx];
        if (bucket) {
          setActiveLabel(bucket.label);
          if (lastBucketLabelRef.current !== bucket.label) {
            lastBucketLabelRef.current = bucket.label;
            onJump?.(bucket);
          }
          return;
        }
      }

      // Smooth proportional scroll when no index buckets apply (e.g. Recently Added)
      setActiveLabel(null);
      if (scroller) {
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        scroller.scrollTop = ratio * maxScroll;
      }
    },
    [scrollRef, mode, buckets, onJump],
  );

  if (!scrollable || typeof document === 'undefined') return null;

  const showThumb = visible || dragging;

  return createPortal(
    <>
      <div
        ref={trackRef}
        role="slider"
        aria-label={
          mode === 'year'
            ? 'Scroll by year'
            : mode === 'alpha'
              ? 'Scroll A to Z'
              : 'Scroll position'
        }
        aria-valuetext={activeLabel ?? `${Math.round(scrollRatio * 100)}%`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(scrollRatio * 100)}
        data-testid="mobile-touch-scrubber"
        data-visible={showThumb ? 'true' : 'false'}
        style={{
          top: 'calc(var(--p1a-safe-top, 0px) + 140px)',
          bottom:
            'calc(var(--p1a-nav-h, 68px) + var(--p1a-safe-bottom, 0px) + var(--p1a-mini-offset, 0px) + 20px)',
          touchAction: 'none',
        }}
        className="fixed right-0 z-[45] w-5 select-none"
        onPointerDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (hideTimerRef.current != null) {
            window.clearTimeout(hideTimerRef.current);
            hideTimerRef.current = null;
          }
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          setDragging(true);
          setVisible(true);
          lastBucketLabelRef.current = null;
          scrubToClientY(e.clientY);
        }}
        onPointerMove={(e) => {
          if (!dragging) return;
          e.preventDefault();
          scrubToClientY(e.clientY);
        }}
        onPointerUp={(e) => {
          if (!dragging) return;
          try {
            (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
          } catch {
            // ignore
          }
          setDragging(false);
          setActiveLabel(null);
          lastBucketLabelRef.current = null;
          scheduleHide();
        }}
        onPointerCancel={() => {
          setDragging(false);
          setActiveLabel(null);
          lastBucketLabelRef.current = null;
          scheduleHide();
        }}
      >
        <div
          aria-hidden="true"
          style={{
            top: `calc(${scrollRatio * 100}% - ${scrollRatio * 44}px)`,
            borderRadius: 'var(--r-pill)',
            backgroundColor: dragging
              ? 'var(--pd-accent)'
              : 'color-mix(in srgb, var(--pd-ink-2) 60%, transparent)',
            opacity: showThumb ? 1 : 0,
            transition: dragging
              ? 'background-color 120ms ease, width 120ms ease'
              : 'opacity 240ms ease, background-color 150ms ease, width 150ms ease',
          }}
          className={`pointer-events-none absolute right-1 h-11 ${
            dragging ? 'w-1.5 shadow-md' : 'w-1'
          }`}
        />
      </div>

      {dragging && activeLabel && (
        <div
          aria-live="polite"
          data-testid="mobile-fast-scroll-bubble"
          style={{
            top: `${bubbleTopPx - 26}px`,
            right: '28px',
            borderRadius: 'var(--r-lg)',
            boxShadow: 'var(--pd-shadow-lg)',
          }}
          className="pd-glass pointer-events-none fixed z-[75] flex h-[52px] min-w-[52px] items-center justify-center px-3.5"
        >
          <span className="pd-display-sm pd-tabular font-bold text-[var(--pd-accent)]">
            {activeLabel}
          </span>
        </div>
      )}
    </>,
    document.body,
  );
}
