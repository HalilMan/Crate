import { Icon } from './Icon';

export interface OwnedCoverBadgeProps {
  corner?: 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left';
  size?: 'sm' | 'md';
  className?: string;
}

export interface MissingCoverBadgeProps {
  count: number;
  corner?: 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left';
  size?: 'sm' | 'md';
  className?: string;
}

const CORNER_CLASS: Record<NonNullable<OwnedCoverBadgeProps['corner']>, Record<'sm' | 'md', string>> = {
  'top-right': { sm: 'top-1 right-1', md: 'top-2 right-2' },
  'top-left': { sm: 'top-1 left-1', md: 'top-2 left-2' },
  'bottom-right': { sm: 'bottom-1 right-1', md: 'bottom-2 right-2' },
  'bottom-left': { sm: 'bottom-1 left-1', md: 'bottom-2 left-2' },
};

/**
 * Borderless green checkmark badge tucked in a cover corner to indicate a release
 * is already owned in the user's library. Uses a crisp dark drop-shadow for contrast
 * over bright and dark artwork alike without a heavy circular container.
 */
export function OwnedCoverBadge({
  corner = 'top-right',
  size = 'md',
  className = '',
}: OwnedCoverBadgeProps) {
  const pos = CORNER_CLASS[corner][size];
  const iconSize = size === 'sm' ? 16 : 20;

  return (
    <span
      aria-label="In your library"
      style={{
        filter:
          'drop-shadow(0 2px 4px rgba(0, 0, 0, 0.85)) drop-shadow(0 0 2px rgba(0, 0, 0, 0.7))',
      }}
      className={`pointer-events-none absolute ${pos} z-10 inline-flex items-center justify-center leading-none ${className}`}
    >
      <Icon name="check_circle" size={iconSize} filled style={{ color: 'var(--pd-ok)' }} />
    </span>
  );
}

/**
 * Minimal borderless amber count pill placed in the same top-right cover corner as
 * `OwnedCoverBadge` to show how many tracks are missing from a partially owned release.
 */
export function MissingCoverBadge({
  count,
  corner = 'top-right',
  size = 'md',
  className = '',
}: MissingCoverBadgeProps) {
  if (!Number.isFinite(count) || count <= 0) return null;
  const pos = CORNER_CLASS[corner][size];
  const sizeClass =
    size === 'sm'
      ? 'h-[18px] min-w-[18px] px-1 text-[10px]'
      : 'h-5 min-w-[20px] px-1.5 text-[11px]';

  return (
    <span
      aria-label={`${count} missing ${count === 1 ? 'track' : 'tracks'}`}
      style={{
        borderRadius: 'var(--r-pill)',
        backgroundColor: 'var(--pd-warn)',
        color: '#141210',
        boxShadow: '0 2px 6px rgba(0, 0, 0, 0.56)',
      }}
      className={`pd-tabular pointer-events-none absolute ${pos} z-10 inline-flex ${sizeClass} items-center justify-center font-bold leading-none ${className}`}
    >
      {count}
    </span>
  );
}
