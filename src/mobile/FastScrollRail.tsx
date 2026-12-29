import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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

export function yearBucketForItem(year?: number | null, mtimeSec?: number | null): string {
  if (year && Number.isFinite(year) && year >= 1900 && year <= 2100) {
    if (year >= 2020) return String(year);
    const decade = Math.floor(year / 10) * 10;
    return `${decade}s`;
  }
  if (mtimeSec && Number.isFinite(mtimeSec) && mtimeSec > 0) {
    const d = new Date(mtimeSec * 1000);
    const y = d.getFullYear();
    if (y >= 1970 && y <= 2100) return String(y);
  }
  return '—';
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
  // Keep at most 14 readable pills along the rail on 780px mobile screens
  if (out.length <= 14) return out;
  const step = out.length / 14;
  const sampled: FastScrollBucket[] = [];
  for (let s = 0; s < 14; s++) {
    const pick = out[Math.min(out.length - 1, Math.round(s * step))];
    if (pick && !sampled.some((x) => x.label === pick.label)) {
      sampled.push(pick);
    }
  }
  return sampled;
}

export function FastScrollRail({
  buckets,
  mode = 'alpha',
  onJump,
}: {
  buckets: FastScrollBucket[];
  mode?: 'alpha' | 'year';
  onJump: (bucket: FastScrollBucket) => void;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [activeBucket, setActiveBucket] = useState<FastScrollBucket | null>(null);
  const [bubbleTopPx, setBubbleTopPx] = useState<number>(0);
  const lastLabelRef = useRef<string | null>(null);
  const fadeTimerRef = useRef<number | null>(null);

  const displayBuckets = useMemo(() => {
    if (buckets.length <= 27) return buckets;
    return buckets.slice(0, 27);
  }, [buckets]);

  useEffect(() => {
    return () => {
      if (fadeTimerRef.current != null) window.clearTimeout(fadeTimerRef.current);
    };
  }, []);

  const selectAtClientY = useCallback(
    (clientY: number) => {
      const rail = railRef.current;
      if (!rail || displayBuckets.length === 0) return;
      const rect = rail.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
      const idx = Math.min(
        displayBuckets.length - 1,
        Math.floor(ratio * displayBuckets.length),
      );
      const bucket = displayBuckets[idx];
      if (!bucket) return;

      const clampedY = Math.min(
        window.innerHeight - 160,
        Math.max(120, clientY),
      );
      setBubbleTopPx(clampedY);
      setActiveBucket(bucket);

      if (lastLabelRef.current !== bucket.label) {
        lastLabelRef.current = bucket.label;
        onJump(bucket);
      }
    },
    [displayBuckets, onJump],
  );

  if (displayBuckets.length < 2 || typeof document === 'undefined') return null;

  return createPortal(
    <>
      <div
        ref={railRef}
        role="slider"
        aria-label={mode === 'year' ? 'Fast scroll by year' : 'Fast scroll A to Z'}
        aria-valuetext={activeBucket?.label ?? displayBuckets[0]?.label}
        aria-valuemin={0}
        aria-valuemax={displayBuckets.length - 1}
        aria-valuenow={
          activeBucket
            ? Math.max(0, displayBuckets.findIndex((b) => b.label === activeBucket.label))
            : 0
        }
        data-testid="mobile-fast-scroll-rail"
        style={{
          top: 'calc(var(--p1a-safe-top, 0px) + 172px)',
          bottom:
            'calc(var(--p1a-nav-h, 68px) + var(--p1a-safe-bottom, 0px) + var(--p1a-mini-offset, 0px) + 20px)',
          touchAction: 'none',
          backgroundColor: dragging
            ? 'color-mix(in srgb, var(--pd-surface-2) 86%, transparent)'
            : 'color-mix(in srgb, var(--pd-surface-1) 65%, transparent)',
          border: '1px solid var(--pd-hairline)',
        }}
        className="fixed right-1 z-[45] flex w-[24px] select-none flex-col items-center justify-between rounded-full py-2 backdrop-blur-sm transition-colors"
        onPointerDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (fadeTimerRef.current != null) {
            window.clearTimeout(fadeTimerRef.current);
            fadeTimerRef.current = null;
          }
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          setDragging(true);
          lastLabelRef.current = null;
          selectAtClientY(e.clientY);
        }}
        onPointerMove={(e) => {
          if (!dragging) return;
          e.preventDefault();
          selectAtClientY(e.clientY);
        }}
        onPointerUp={(e) => {
          if (!dragging) return;
          try {
            (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
          } catch {
            // ignore
          }
          setDragging(false);
          fadeTimerRef.current = window.setTimeout(() => {
            setActiveBucket(null);
            lastLabelRef.current = null;
          }, 550);
        }}
        onPointerCancel={() => {
          setDragging(false);
          setActiveBucket(null);
          lastLabelRef.current = null;
        }}
      >
        {displayBuckets.map((b) => {
          const isCurrent = activeBucket?.label === b.label;
          return (
            <span
              key={b.label}
              className={`pd-tabular leading-none transition-transform ${
                mode === 'year' ? 'text-[8.5px]' : 'text-[10px]'
              } ${
                isCurrent
                  ? 'scale-125 font-bold text-[var(--pd-accent)]'
                  : 'font-semibold text-[var(--pd-ink-3)]'
              }`}
            >
              {mode === 'year' && b.label.length === 4 ? b.label.slice(2) : b.label}
            </span>
          );
        })}
      </div>

      {activeBucket && (
        <div
          aria-live="polite"
          data-testid="mobile-fast-scroll-bubble"
          style={{
            top: `${bubbleTopPx - 28}px`,
            right: '40px',
            borderRadius: 'var(--r-lg)',
            boxShadow: 'var(--pd-shadow-lg)',
          }}
          className="pd-glass pointer-events-none fixed z-[75] flex h-14 min-w-[56px] items-center justify-center px-3.5"
        >
          <span className="pd-display-sm pd-tabular font-bold text-[var(--pd-accent)]">
            {activeBucket.label}
          </span>
        </div>
      )}
    </>,
    document.body,
  );
}
