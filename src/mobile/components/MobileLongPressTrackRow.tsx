import type { ReactNode } from 'react';
import { MarqueeText } from '../../ui';
import { useLongPress } from '../useLongPress';

export function MobileLongPressTrackRow({
  trackNumber,
  title,
  subtitle,
  active,
  playing,
  muted,
  canPlay,
  onTap,
  onLongPress,
  trailing,
}: {
  trackNumber: number | string;
  title: string;
  subtitle: string;
  active?: boolean;
  playing?: boolean;
  muted?: boolean;
  canPlay?: boolean;
  onTap?: () => void;
  onLongPress: () => void;
  trailing?: ReactNode;
}) {
  const { pressing, handlers, consumeLongPress } = useLongPress({
    delayMs: 450,
    onLongPress,
  });

  return (
    <div
      {...handlers}
      style={{
        backgroundColor: pressing
          ? 'var(--pd-surface-2)'
          : active
            ? 'color-mix(in srgb, var(--pd-accent-soft) 45%, transparent)'
            : 'transparent',
        transition: 'background-color 120ms var(--pd-ease-decel)',
        WebkitTouchCallout: 'none',
      }}
      className={`-mx-2 flex min-h-[54px] select-none items-center gap-2 rounded-[8px] px-2 ${
        muted ? 'opacity-70' : ''
      }`}
    >
      <button
        type="button"
        disabled={!canPlay}
        onClick={() => {
          if (consumeLongPress()) return;
          if (canPlay && onTap) onTap();
        }}
        className={`flex min-h-[54px] min-w-0 flex-1 items-center gap-3 rounded-[8px] py-2.5 text-left focus:outline-none ${
          canPlay ? 'cursor-pointer' : 'cursor-default'
        }`}
      >
        <div className="pd-caption pd-tabular flex w-7 shrink-0 items-center justify-center text-[var(--pd-ink-3)]">
          {active ? (
            <span
              className="pd-eq-bars"
              data-playing={playing ? 'true' : 'false'}
              aria-label={playing ? 'Playing' : 'Paused'}
            >
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
              <span className="pd-eq-bar" />
            </span>
          ) : (
            <span>{trackNumber}</span>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <MarqueeText
            as="p"
            className={`pd-body-md font-medium ${
              active ? 'text-[var(--pd-accent)]' : 'text-[var(--pd-ink-1)]'
            }`}
          >
            {title}
          </MarqueeText>
          <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">{subtitle}</p>
        </div>
      </button>

      {trailing && (
        <div
          data-longpress-ignore="true"
          className="flex shrink-0 items-center gap-1.5"
        >
          {trailing}
        </div>
      )}
    </div>
  );
}
