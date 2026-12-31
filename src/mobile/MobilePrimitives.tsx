import { Fragment } from 'react';
import { Icon } from '../ui';

export interface MobileFilterChipProps {
  label?: string;
  icon?: string;
  active?: boolean;
  role?: 'tab';
  ariaLabel?: string;
  onClick: () => void;
  className?: string;
}

/**
 * P1A Mobile Filter Chip:
 * - Guaranteed >= 44x44px touch hit box wrapping a sleek 32px visual pill (`--r-pill`).
 */
export function MobileFilterChip({
  label,
  icon,
  active = false,
  role,
  ariaLabel,
  onClick,
  className = '',
}: MobileFilterChipProps) {
  const iconOnly = Boolean(icon && !label);
  return (
    <button
      type="button"
      role={role}
      aria-selected={role === 'tab' ? active : undefined}
      aria-pressed={role ? undefined : active}
      aria-label={ariaLabel ?? label}
      onClick={onClick}
      className={`group inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center py-1.5 ${className}`}
    >
      <span
        style={{
          borderRadius: 'var(--r-pill)',
          backgroundColor: active ? 'var(--pd-accent-soft)' : 'var(--pd-surface-2)',
          border: active
            ? '1px solid color-mix(in srgb, var(--pd-accent) 34%, transparent)'
            : iconOnly
              ? '1px solid var(--pd-hairline-strong)'
              : '1px solid var(--pd-hairline)',
          color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
        }}
        className={`pd-press inline-flex h-8 items-center justify-center whitespace-nowrap text-[12px] leading-none transition-colors group-hover:text-[var(--pd-ink-1)] ${
          iconOnly ? 'w-8' : 'gap-1.5 px-3'
        } ${active ? 'font-semibold' : 'font-medium'}`}
      >
        {icon && <Icon name={icon} size={16} filled={active} />}
        {label && <span>{label}</span>}
      </span>
    </button>
  );
}

export interface MobileToolbarPillItem {
  key: string;
  icon: string;
  label: string;
  active?: boolean;
  badgeDot?: boolean;
  disabled?: boolean;
  spin?: boolean;
  onClick: () => void;
}

/**
 * P1A Connected Toolbar Pill:
 * - Uniform 44px (`--pd-h-lg`) outer pill containing 44x44px icon controls
 *   separated by 1px vertical hairlines.
 */
export function MobileToolbarPill({
  items,
  className = '',
}: {
  items: MobileToolbarPillItem[];
  className?: string;
}) {
  if (items.length === 0) return null;
  return (
    <div
      style={{
        height: 'var(--pd-h-lg)',
        borderRadius: 'var(--r-pill)',
        backgroundColor: 'var(--pd-surface-2)',
        boxShadow: 'inset 0 0 0 1px var(--pd-hairline-strong)',
      }}
      className={`inline-flex shrink-0 items-center overflow-hidden ${className}`}
    >
      {items.map((item, idx) => (
        <Fragment key={item.key}>
          {idx > 0 && (
            <span
              aria-hidden="true"
              className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]"
            />
          )}
          <button
            type="button"
            aria-label={item.label}
            aria-pressed={item.active !== undefined ? item.active : undefined}
            disabled={item.disabled}
            onClick={item.onClick}
            style={{
              backgroundColor: item.active ? 'var(--pd-accent-soft)' : 'transparent',
              color: item.active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
            }}
            className="pd-press relative inline-flex h-full w-11 cursor-pointer items-center justify-center transition-colors hover:text-[var(--pd-ink-1)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon
              name={item.icon}
              size={20}
              filled={Boolean(item.active)}
              className={item.spin ? 'animate-spin' : ''}
            />
            {item.badgeDot && (
              <span
                aria-hidden="true"
                style={{ backgroundColor: 'var(--pd-accent)' }}
                className="absolute right-2.5 top-2.5 h-1.5 w-1.5 rounded-full"
              />
            )}
          </button>
        </Fragment>
      ))}
    </div>
  );
}
