import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';
import { CONTROL_SIZE_MAP, type ControlSize } from './Button';
import { Icon } from './Icon';

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> {
  size?: ControlSize;
  icon?: string;
  leading?: ReactNode;
  trailing?: ReactNode;
  error?: boolean;
  pill?: boolean;
  wrapperClassName?: string;
  wrapperStyle?: CSSProperties;
  inputStyle?: CSSProperties;
}

/**
 * PD1 Input:
 * - Zero browser focus box on inner `<input>` (`.pd-input-field`)
 * - Clean accent focus ring on outer shell via `:focus-within` (`.pd-input-shell`)
 * - Scroll-aware CSS `mask-image` edge fade when text overflows so characters never hard-clip mid-letter.
 */
let placeholderMeasureCtx: CanvasRenderingContext2D | null = null;

function isPlaceholderOverflowing(el: HTMLInputElement): boolean {
  if (!el.placeholder || el.clientWidth <= 0) return false;
  if (typeof document === 'undefined') return false;
  if (!placeholderMeasureCtx) {
    placeholderMeasureCtx = document.createElement('canvas').getContext('2d');
  }
  if (!placeholderMeasureCtx) return false;
  const cs = window.getComputedStyle(el);
  placeholderMeasureCtx.font = `${cs.fontWeight || '400'} ${cs.fontSize || '14px'} ${cs.fontFamily || 'sans-serif'}`;
  const width = placeholderMeasureCtx.measureText(el.placeholder).width;
  return width > el.clientWidth - 2;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    size = 'md',
    icon,
    leading,
    trailing,
    error = false,
    pill = false,
    disabled = false,
    className = '',
    wrapperClassName = '',
    wrapperStyle,
    inputStyle,
    onScroll,
    ...rest
  },
  ref,
) {
  const spec = CONTROL_SIZE_MAP[size];
  const isNumber = rest.type === 'number';
  const isLg = size === 'lg';
  const innerRef = useRef<HTMLInputElement | null>(null);
  const [overflowLeft, setOverflowLeft] = useState(false);
  const [overflowRight, setOverflowRight] = useState(false);

  const assignRef = useCallback(
    (node: HTMLInputElement | null) => {
      innerRef.current = node;
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [ref],
  );

  const measureOverflow = useCallback(() => {
    const el = innerRef.current;
    if (!el || el.type === 'password' || el.type === 'number') {
      setOverflowLeft(false);
      setOverflowRight(false);
      return;
    }
    if (!el.value && el.placeholder) {
      setOverflowLeft(false);
      setOverflowRight(isPlaceholderOverflowing(el));
      return;
    }
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    if (maxScroll <= 2) {
      setOverflowLeft(false);
      setOverflowRight(false);
      return;
    }
    setOverflowLeft(el.scrollLeft > 2);
    setOverflowRight(el.scrollLeft < maxScroll - 2);
  }, []);

  useEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    measureOverflow();
    const raf = window.requestAnimationFrame(measureOverflow);
    const ro = new ResizeObserver(measureOverflow);
    ro.observe(el);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [rest.value, rest.defaultValue, rest.placeholder, measureOverflow]);

  const hasLeading = Boolean(icon || leading);

  return (
    <div
      data-error={error ? 'true' : undefined}
      style={{
        height: spec.height,
        borderRadius: pill ? 'var(--r-pill)' : spec.radius,
        backgroundColor: 'var(--pd-surface-2)',
        border: isLg ? 'none' : `1px solid ${error ? 'var(--pd-err)' : 'var(--pd-hairline-strong)'}`,
        boxShadow: isLg
          ? `inset 0 0 0 1px ${error ? 'var(--pd-err)' : 'var(--pd-hairline-strong)'}`
          : undefined,
        paddingLeft: hasLeading ? (pill ? '14px' : '10px') : pill ? '16px' : '12px',
        paddingRight: trailing ? (pill ? '10px' : '8px') : pill ? '16px' : '12px',
        ...wrapperStyle,
      }}
      className={`pd-input-shell flex min-w-0 w-full items-center gap-2 ${
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-text'
      } ${wrapperClassName}`}
    >
      {leading ? (
        <div className="flex shrink-0 items-center">{leading}</div>
      ) : icon ? (
        <Icon name={icon} size={spec.iconSize - 2} className="text-[var(--pd-ink-3)]" />
      ) : null}
      <input
        ref={assignRef}
        disabled={disabled}
        inputMode={rest.inputMode ?? (isNumber ? 'numeric' : undefined)}
        data-overflow-left={overflowLeft ? 'true' : undefined}
        data-overflow-right={overflowRight ? 'true' : undefined}
        onScroll={(e) => {
          measureOverflow();
          onScroll?.(e);
        }}
        style={{ fontSize: spec.fontSize, color: 'var(--pd-ink-1)', ...inputStyle }}
        className={`pd-input-field selectable h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--pd-ink-3)] ${
          isNumber ? 'pd-tabular' : ''
        } ${className}`}
        {...rest}
      />
      {trailing && <div className="flex shrink-0 items-center gap-1">{trailing}</div>}
    </div>
  );
});
