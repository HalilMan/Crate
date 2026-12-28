import { useEffect, useRef, useState, type CSSProperties } from 'react';

export type IconSize = 14 | 16 | 18 | 20 | 22 | 24 | 28 | 32 | number;

export interface IconProps {
  /** Material Symbols Rounded ligature name (e.g. "home", "play_arrow", "favorite") */
  name: string;
  /** Variable FILL axis: false -> FILL 0, true -> instant FILL 1 + B1 Center Spring Pop */
  filled?: boolean;
  /** Optical icon size in px (PD1 standard: 18 sm, 20 md/sidebar, 22-24 lg/mobile) */
  size?: IconSize;
  className?: string;
  style?: CSSProperties;
  'aria-hidden'?: boolean;
}

export function Icon({
  name,
  filled = false,
  size = 20,
  className = '',
  style,
  'aria-hidden': ariaHidden = true,
}: IconProps) {
  const prevFilledRef = useRef(filled);
  const [popping, setPopping] = useState(false);

  useEffect(() => {
    const wasFilled = prevFilledRef.current;
    prevFilledRef.current = filled;
    if (!wasFilled && filled) {
      setPopping(true);
    } else if (!filled) {
      setPopping(false);
    }
  }, [filled]);

  return (
    <span
      aria-hidden={ariaHidden}
      data-filled={filled ? 'true' : 'false'}
      onAnimationEnd={(e) => {
        if (e.animationName === 'pd-icon-b1-pop') {
          setPopping(false);
        }
      }}
      className={`pd-icon ${popping ? 'pd-icon-pop' : ''} ${className}`}
      style={{
        fontSize: `${size}px`,
        width: `${size}px`,
        height: `${size}px`,
        ...style,
      }}
    >
      {name}
    </span>
  );
}
