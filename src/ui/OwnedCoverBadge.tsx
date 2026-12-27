import { Icon } from './Icon';

export interface OwnedCoverBadgeProps {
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
 * Subtle green checkmark badge tucked in a cover corner to indicate a release
 * is already owned in the user's library. Uses a crisp dark scrim for contrast
 * over bright artwork and never sits inline next to title text.
 */
export function OwnedCoverBadge({
  corner = 'top-right',
  size = 'md',
  className = '',
}: OwnedCoverBadgeProps) {
  const pos = CORNER_CLASS[corner][size];
  const boxClass = size === 'sm' ? 'h-[18px] w-[18px]' : 'h-6 w-6';
  const iconSize = size === 'sm' ? 14 : 18;

  return (
    <span
      aria-label="In your library"
      style={{
        backgroundColor: 'rgba(10, 10, 14, 0.74)',
        boxShadow: '0 2px 8px rgba(0, 0, 0, 0.36)',
        border: '1px solid rgba(255, 255, 255, 0.14)',
      }}
      className={`pointer-events-none absolute ${pos} z-10 inline-flex ${boxClass} items-center justify-center rounded-full backdrop-blur-xs ${className}`}
    >
      <Icon name="check_circle" size={iconSize} filled style={{ color: 'var(--pd-ok)' }} />
    </span>
  );
}
