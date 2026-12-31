import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CONTROL_SIZE_MAP, type ControlSize } from './Button';
import { Icon } from './Icon';

export interface SegmentedOption<T extends string> {
  value: T;
  label?: string;
  icon?: string;
  badge?: number | string;
  tooltip?: string;
  ariaLabel?: string;
}

export interface SegmentedProps<T extends string> {
  value: T;
  options: SegmentedOption<T>[];
  onChange: (value: T) => void;
  size?: ControlSize;
  fullWidth?: boolean;
  className?: string;
  'aria-label'?: string;
}

/**
 * PD1 True Concentric Pill-in-Pill Segmented Control:
 * - Outer track: `--r-pill`, mathematically uniform 4-sided padding (`3px` sm / `4px` md+lg)
 * - Active thumb: single persistent `position: absolute` pill smoothly animating `translateX` + `width`
 *   (`220ms cubic-bezier(0.2, 0.9, 0.3, 1)`, disabled cleanly under Reduce Motion)
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  size = 'md',
  fullWidth = false,
  className = '',
  'aria-label': ariaLabel,
}: SegmentedProps<T>) {
  const spec = CONTROL_SIZE_MAP[size];
  const inset = size === 'sm' ? 3 : 4;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef<Map<T, HTMLButtonElement | null>>(new Map());
  const [thumb, setThumb] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });
  const [canAnimate, setCanAnimate] = useState(false);

  const measure = useCallback(() => {
    const btn = btnRefs.current.get(value);
    if (!btn) {
      setThumb((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }
    const left = btn.offsetLeft;
    const width = btn.offsetWidth;
    if (width <= 0) return;
    setThumb((prev) =>
      prev.ready && prev.left === left && prev.width === width
        ? prev
        : { left, width, ready: true },
    );
  }, [value]);

  useLayoutEffect(() => {
    measure();
  }, [measure, options, size, fullWidth]);

  // Enable smooth CSS transitions on the frame AFTER initial measurement so first paint never flies in,
  // while every subsequent selection smoothly slides both translateX and width without teleporting.
  useEffect(() => {
    if (!thumb.ready || canAnimate) return;
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        setCanAnimate(true);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
    };
  }, [thumb.ready, canAnimate]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(container);
    return () => ro.disconnect();
  }, [measure]);

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={ariaLabel}
      style={{
        height: spec.height,
        borderRadius: 'var(--r-pill)',
        backgroundColor: 'var(--pd-surface-2)',
        border: '1px solid var(--pd-hairline)',
        padding: `${inset}px`,
      }}
      className={`pd-scrollbar-none relative inline-flex max-w-full shrink-0 items-center gap-0.5 overflow-x-auto overflow-y-hidden ${fullWidth ? 'w-full' : ''} ${className}`}
    >
      {thumb.ready && (
        <span
          aria-hidden="true"
          data-animate={canAnimate ? 'true' : 'false'}
          style={{
            position: 'absolute',
            top: `${inset}px`,
            bottom: `${inset}px`,
            left: '0px',
            width: `${thumb.width}px`,
            transform: `translateX(${thumb.left}px)`,
            borderRadius: 'var(--r-pill)',
            backgroundColor: 'var(--pd-surface-3)',
            boxShadow: '0 1px 3px rgba(0, 0, 0, 0.18)',
          }}
          className="pd-segmented-thumb pointer-events-none z-0"
        />
      )}
      {options.map((opt) => {
        const active = opt.value === value;
        const iconOnly = !opt.label && Boolean(opt.icon);
        return (
          <button
            key={opt.value}
            ref={(el) => {
              if (el) btnRefs.current.set(opt.value, el);
              else btnRefs.current.delete(opt.value);
            }}
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={opt.ariaLabel ?? opt.tooltip ?? opt.label}
            data-pd-tooltip={opt.tooltip}
            onClick={() => onChange(opt.value)}
            style={{
              height: size === 'lg' ? '44px' : '100%',
              width: iconOnly && !fullWidth ? `calc(${spec.height} - ${inset * 2 + 2}px)` : undefined,
              borderRadius: 'var(--r-pill)',
              fontSize: fullWidth && options.length >= 4 && size === 'lg' ? '13px' : spec.fontSize,
              backgroundColor: 'transparent',
              color: active ? 'var(--pd-ink-1)' : 'var(--pd-ink-2)',
            }}
            className={`pd-press relative z-[1] inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap cursor-pointer transition-colors ${
              size === 'lg' ? '-my-[5px] min-h-[44px] min-w-[44px] py-1' : ''
            } ${
              iconOnly
                ? 'px-0'
                : fullWidth
                  ? options.length >= 4
                    ? 'gap-1 px-2'
                    : 'gap-1 px-2.5'
                  : 'gap-1.5 px-3'
            } ${fullWidth ? 'flex-auto' : ''} ${!active ? 'hover:text-[var(--pd-ink-1)]' : ''}`}
          >
            {opt.icon && <Icon name={opt.icon} size={spec.iconSize - 2} filled={active} />}
            {opt.label && <span>{opt.label}</span>}
            {opt.badge !== undefined && (
              <span
                style={{
                  borderRadius: 'var(--r-pill)',
                  backgroundColor: active ? 'var(--pd-accent-soft)' : 'var(--pd-surface-3)',
                  color: active ? 'var(--pd-accent)' : 'var(--pd-ink-3)',
                }}
                className="pd-micro pd-tabular inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center px-1"
              >
                {opt.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
