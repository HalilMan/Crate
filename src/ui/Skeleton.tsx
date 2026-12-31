import type { CSSProperties } from 'react';

export type SkeletonRadius = 'none' | 'sm' | 'lg' | 'pill';

const RADIUS_MAP: Record<SkeletonRadius, string> = {
  none: '0px',
  sm: 'var(--r-sm)',
  lg: 'var(--r-lg)',
  pill: 'var(--r-pill)',
};

export interface SkeletonProps {
  radius?: SkeletonRadius;
  className?: string;
  style?: CSSProperties;
}

export function Skeleton({ radius = 'sm', className = '', style }: SkeletonProps) {
  return (
    <div
      aria-hidden="true"
      style={{
        borderRadius: RADIUS_MAP[radius],
        backgroundColor: 'var(--pd-surface-3)',
        ...style,
      }}
      className={`pd-skeleton ${className}`}
    />
  );
}
