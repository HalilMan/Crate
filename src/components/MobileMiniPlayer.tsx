import { useRef, useState } from 'react';
import { useEffectivePlayback } from '../lib/playerConnect';
import { mediaUrl } from '../state/connection';
import type { PlayerTrack } from '../state/playerStore';
import { useUiPrefsStore } from '../state/uiPrefs';
import { CoverImage, Icon, MarqueeText } from '../ui';

export function MobileMiniPlayer({
  displayTrack,
  closing,
  onExpand,
}: {
  displayTrack: PlayerTrack;
  closing: boolean;
  onExpand?: () => void;
}) {
  const swipeTouchRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    axis: 'none' | 'x' | 'y';
    moved: boolean;
  } | null>(null);
  const swipeOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const suppressTapRef = useRef(false);
  const [swipeOffset, setSwipeOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [swiping, setSwiping] = useState(false);

  const incognitoListening = useUiPrefsStore((s) => s.incognitoListening);
  const {
    queue,
    queueIndex,
    playing,
    progress,
    duration,
    isRemoteControl,
    togglePlay,
    nextTrack,
    prevTrack,
    stop,
  } = useEffectivePlayback();

  const resolvedCover = mediaUrl(displayTrack.coverUrl);
  const hasNext = queue.length > 1 && queueIndex >= 0 && queueIndex < queue.length - 1;
  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (progress / duration) * 100)) : 0;

  const handleCompactTouchStart = (e: React.TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    suppressTapRef.current = false;
    swipeTouchRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      startTime: Date.now(),
      axis: 'none',
      moved: false,
    };
    setSwiping(true);
  };

  const handleCompactTouchMove = (e: React.TouchEvent) => {
    const cur = swipeTouchRef.current;
    const t = e.touches[0];
    if (!cur || !t) return;
    const rawDx = t.clientX - cur.startX;
    const rawDy = t.clientY - cur.startY;
    if (cur.axis === 'none') {
      if (Math.abs(rawDx) > 8 || Math.abs(rawDy) > 8) {
        cur.axis = Math.abs(rawDx) >= Math.abs(rawDy) ? 'x' : 'y';
        cur.moved = true;
      } else {
        return;
      }
    }
    if (cur.axis === 'x') {
      const next = { x: Math.max(-96, Math.min(96, rawDx)), y: 0 };
      swipeOffsetRef.current = next;
      setSwipeOffset(next);
    } else if (cur.axis === 'y') {
      const next = {
        x: 0,
        y: rawDy > 0 ? Math.min(84, rawDy) : Math.max(-56, rawDy * 0.72),
      };
      swipeOffsetRef.current = next;
      setSwipeOffset(next);
    }
  };

  const handleCompactTouchEnd = () => {
    const cur = swipeTouchRef.current;
    const latestOffset = swipeOffsetRef.current;
    swipeTouchRef.current = null;
    swipeOffsetRef.current = { x: 0, y: 0 };
    setSwiping(false);
    if (cur?.moved) {
      suppressTapRef.current = true;
    }
    if (cur?.axis === 'x') {
      if (latestOffset.x < -48 && hasNext) {
        nextTrack();
      } else if (latestOffset.x > 48) {
        prevTrack();
      }
    } else if (cur?.axis === 'y') {
      const elapsed = Math.max(1, Date.now() - cur.startTime);
      const upVelocity = -latestOffset.y / elapsed;
      if (latestOffset.y > 44) {
        stop();
      } else if (latestOffset.y < -28 || (latestOffset.y < -14 && upVelocity > 0.35)) {
        onExpand?.();
      }
    }
    setSwipeOffset({ x: 0, y: 0 });
  };

  const handleExpandTap = () => {
    if (suppressTapRef.current) {
      suppressTapRef.current = false;
      return;
    }
    onExpand?.();
  };

  return (
    <div
      style={{
        bottom:
          'calc(var(--p1a-nav-h, 68px) + var(--p1a-safe-bottom, env(safe-area-inset-bottom, 0px)) + var(--p1a-mini-gap, 8px))',
        left: 'var(--p1a-gutter, 16px)',
        right: 'var(--p1a-gutter, 16px)',
      }}
      className="pointer-events-none fixed z-30 flex justify-center"
    >
      <div
        onTouchStart={handleCompactTouchStart}
        onTouchMove={handleCompactTouchMove}
        onTouchEnd={handleCompactTouchEnd}
        onTouchCancel={handleCompactTouchEnd}
        style={{
          height: 'var(--p1a-mini-h, 60px)',
          borderRadius: 'var(--r-lg)',
          padding: '8px',
          transform:
            swipeOffset.x !== 0 || swipeOffset.y !== 0
              ? `translate3d(${swipeOffset.x.toFixed(1)}px, ${swipeOffset.y.toFixed(1)}px, 0)`
              : undefined,
          opacity:
            swipeOffset.y > 0 ? Math.max(0.35, 1 - swipeOffset.y / 110) : undefined,
          boxShadow: incognitoListening
            ? 'inset 0 0 0 1px color-mix(in srgb, var(--pd-ink-2) 36%, transparent), var(--pd-glass-shadow)'
            : undefined,
          transition: swiping
            ? 'none'
            : 'transform 200ms var(--pd-ease-decel), opacity 180ms ease',
        }}
        className={`pd-glass ${
          closing ? 'pd-mini-out pointer-events-none' : 'pd-pop-in pointer-events-auto'
        } relative flex w-full max-w-lg touch-none items-center gap-2.5 overflow-hidden`}
      >
        <button
          type="button"
          onClick={handleExpandTap}
          aria-label={`Expand Now Playing: ${displayTrack.title}`}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
        >
          <div
            style={{
              width: '44px',
              height: '44px',
              borderRadius: 'var(--r-sm)',
              boxShadow: '0 2px 10px var(--pd-accent-glow)',
            }}
            className="shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
          >
            <CoverImage
              src={resolvedCover}
              alt={displayTrack.title}
              radius="sm"
              loading="eager"
              fallbackIconName="album"
              fallbackIconSize={20}
              className="h-full w-full object-cover"
            />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <MarqueeText
                as="p"
                className="pd-body-md min-w-0 flex-1 font-semibold leading-tight text-[var(--pd-ink-1)]"
              >
                {displayTrack.title}
              </MarqueeText>
              {incognitoListening && (
                <span
                  aria-label="Incognito Listening active"
                  data-pd-tooltip="Incognito Listening active"
                  style={{
                    borderRadius: 'var(--r-pill)',
                    backgroundColor: 'color-mix(in srgb, var(--pd-ink-2) 16%, transparent)',
                    color: 'var(--pd-ink-2)',
                  }}
                  className="pd-incognito-pulse inline-flex h-5 w-5 shrink-0 items-center justify-center"
                >
                  <Icon name="visibility_off" size={13} filled />
                </span>
              )}
            </div>
            <p className="pd-caption mt-0.5 flex items-center gap-1 truncate leading-tight text-[var(--pd-ink-2)]">
              {isRemoteControl && (
                <span className="inline-flex shrink-0 items-center gap-0.5 text-[var(--pd-accent)]">
                  <Icon name="devices" size={12} filled />
                  <span>PC ·</span>
                </span>
              )}
              <span className="truncate">{displayTrack.artist}</span>
            </p>
          </div>
        </button>

        <div className="flex shrink-0 items-center">
          <button
            type="button"
            aria-label={playing ? 'Pause' : 'Play'}
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
            className="pd-press inline-flex h-11 w-11 shrink-0 items-center justify-center cursor-pointer"
          >
            <span
              style={{
                borderRadius: 'var(--r-pill)',
                backgroundColor: 'var(--pd-accent)',
                color: 'var(--pd-accent-ink)',
              }}
              className="inline-flex h-9 w-9 items-center justify-center"
            >
              <Icon name={playing ? 'pause' : 'play_arrow'} size={22} filled />
            </span>
          </button>
          <button
            type="button"
            aria-label="Next track"
            disabled={!hasNext}
            onClick={(e) => {
              e.stopPropagation();
              nextTrack();
            }}
            className={`pd-press inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full ${
              hasNext
                ? 'pd-glass-row text-[var(--pd-ink-1)] cursor-pointer'
                : 'text-[var(--pd-ink-3)] opacity-40'
            }`}
          >
            <Icon name="skip_next" size={22} filled />
          </button>
        </div>

        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-[var(--pd-hairline)]">
          <div
            style={{ width: `${progressPct}%`, backgroundColor: 'var(--pd-accent)' }}
            className="h-full transition-[width] duration-200"
          />
        </div>
      </div>
    </div>
  );
}
