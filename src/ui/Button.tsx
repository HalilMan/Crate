import { forwardRef, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { Icon } from './Icon';

export type ControlSize = 'sm' | 'md' | 'lg';
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'glass' | 'glassOnDark';

export const CONTROL_SIZE_MAP: Record<
  ControlSize,
  { height: string; px: string; fontSize: string; iconSize: 18 | 20 | 22; radius: string }
> = {
  sm: { height: 'var(--pd-h-sm)', px: '12px', fontSize: '12px', iconSize: 18, radius: 'var(--r-sm)' },
  md: { height: 'var(--pd-h-md)', px: '16px', fontSize: '13px', iconSize: 20, radius: 'var(--r-sm)' },
  lg: { height: 'var(--pd-h-lg)', px: '20px', fontSize: '14px', iconSize: 22, radius: 'var(--r-sm)' },
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ControlSize;
  icon?: string;
  iconRight?: string;
  iconFilled?: boolean;
  loading?: boolean;
  fullWidth?: boolean;
  children?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    icon,
    iconRight,
    iconFilled = false,
    loading = false,
    fullWidth = false,
    disabled,
    className = '',
    style,
    type = 'button',
    onClick,
    children,
    ...rest
  },
  ref,
) {
  const spec = CONTROL_SIZE_MAP[size];
  const isDisabled = Boolean(disabled || loading);
  const isIconOnly = !children && Boolean(icon || loading) && !iconRight;
  const isGlass = variant === 'glass' || variant === 'glassOnDark';
  const [refreshSpinKey, setRefreshSpinKey] = useState(0);

  const variantStyle: CSSProperties =
    variant === 'primary'
      ? {
          backgroundColor: 'var(--pd-accent)',
          color: 'var(--pd-accent-ink)',
          borderRadius: 'var(--r-pill)',
        }
      : variant === 'secondary'
        ? {
            color: 'var(--pd-ink-1)',
            borderRadius: 'var(--r-pill)',
          }
        : variant === 'danger'
          ? {
              backgroundColor: 'color-mix(in srgb, var(--pd-err) 14%, transparent)',
              color: 'var(--pd-err)',
              borderRadius: 'var(--r-pill)',
            }
          : isGlass
            ? {
                borderRadius: 'var(--r-pill)',
              }
            : {
                borderRadius: 'var(--r-pill)',
              };

  return (
    <button
      ref={ref}
      type={type}
      disabled={isDisabled}
      onClick={(e) => {
        if (icon === 'refresh') {
          setRefreshSpinKey((k) => k + 1);
        }
        onClick?.(e);
      }}
      style={{
        height: spec.height,
        width: isIconOnly && !fullWidth ? spec.height : undefined,
        paddingLeft: isIconOnly ? '0px' : spec.px,
        paddingRight: isIconOnly ? '0px' : spec.px,
        fontSize: spec.fontSize,
        ...variantStyle,
        ...style,
      }}
      className={`pd-press inline-flex shrink-0 items-center justify-center gap-2 border border-transparent font-medium whitespace-nowrap transition-[background-color,border-color,color,filter,transform] ${
        variant === 'primary' ? 'pd-btn-primary' : ''
      } ${
        variant === 'ghost' ? 'bg-transparent text-[var(--pd-ink-2)]' : ''
      } ${
        variant === 'secondary' ? 'pd-btn-secondary' : ''
      } ${
        isGlass ? 'pd-btn-glass' : ''
      } ${
        fullWidth ? 'w-full' : ''
      } ${
        isDisabled
          ? 'cursor-not-allowed opacity-45'
          : variant === 'ghost'
            ? 'cursor-pointer hover:bg-[var(--pd-surface-3)] hover:text-[var(--pd-ink-1)]'
            : variant === 'secondary' || isGlass
              ? 'cursor-pointer'
              : 'cursor-pointer hover:brightness-110'
      } ${className}`}
      {...rest}
    >
      {loading ? (
        <Icon
          name={icon === 'refresh' ? 'refresh' : 'progress_activity'}
          size={spec.iconSize}
          className="animate-spin"
        />
      ) : (
        icon && (
          <Icon
            key={icon === 'refresh' && refreshSpinKey > 0 ? `refresh-${refreshSpinKey}` : undefined}
            name={icon}
            size={spec.iconSize}
            filled={iconFilled}
            className={icon === 'refresh' && refreshSpinKey > 0 ? 'pd-icon-refresh-spin' : undefined}
          />
        )
      )}
      {children && <span className="pd-tabular truncate">{children}</span>}
      {!loading && iconRight && <Icon name={iconRight} size={spec.iconSize} filled={iconFilled} />}
    </button>
  );
});
