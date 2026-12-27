import { useRef, useState, type RefObject, type TouchEventHandler } from 'react';
import { hapticTap } from './mobileNative';

const DEADZONE_PX = 18;
const PULL_THRESHOLD = 76;
const PULL_MAX = 112;
const RESISTANCE = 0.54;
const MIN_REFRESH_MS = 350;

export interface PullToRefreshState {
  pullDist: number;
  progress: number;
  ready: boolean;
  refreshing: boolean;
  handlers: {
    onTouchStart: TouchEventHandler<HTMLElement>;
    onTouchMove: TouchEventHandler<HTMLElement>;
    onTouchEnd: TouchEventHandler<HTMLElement>;
    onTouchCancel: TouchEventHandler<HTMLElement>;
  };
}

/**
 * P1A Pull-to-Refresh bound strictly to the locked `<main>` scroll container (`scrollTop === 0`).
 * - Requires strict top-of-scroll (`scrollTop === 0`), vertical dominance (`|dy| >= 1.5 * |dx|`),
 *   initial deadzone (18px), and deliberate threshold (76px).
 * - Fires a single locked haptic tick on threshold cross.
 * - Tracks `refreshing` state for smooth spin + collapse on completion.
 */
export function usePullToRefresh(
  scrollRef: RefObject<HTMLElement | null> | undefined,
  onRefresh: () => unknown,
): PullToRefreshState {
  const [pullDist, setPullDist] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const startXRef = useRef<number | null>(null);
  const startYRef = useRef<number | null>(null);
  const lockedAxisRef = useRef<'none' | 'vertical' | 'rejected'>('none');
  const crossedRef = useRef(false);
  const refreshingRef = useRef(false);
  const pullDistRef = useRef(0);

  const resetGesture = () => {
    startXRef.current = null;
    startYRef.current = null;
    lockedAxisRef.current = 'none';
    crossedRef.current = false;
    pullDistRef.current = 0;
    setPullDist(0);
  };

  const onTouchStart: TouchEventHandler<HTMLElement> = (e) => {
    if (refreshingRef.current || e.touches.length !== 1) {
      startYRef.current = null;
      return;
    }
    const top = scrollRef?.current ? scrollRef.current.scrollTop : 0;
    if (top === 0) {
      const touch = e.touches[0];
      startXRef.current = touch?.clientX ?? null;
      startYRef.current = touch?.clientY ?? null;
      lockedAxisRef.current = 'none';
      crossedRef.current = false;
    } else {
      startXRef.current = null;
      startYRef.current = null;
      lockedAxisRef.current = 'rejected';
    }
  };

  const onTouchMove: TouchEventHandler<HTMLElement> = (e) => {
    if (refreshingRef.current || startYRef.current === null || startXRef.current === null) return;
    if (lockedAxisRef.current === 'rejected') return;

    const top = scrollRef?.current ? scrollRef.current.scrollTop : 0;
    if (top > 0) {
      lockedAxisRef.current = 'rejected';
      if (pullDistRef.current !== 0) {
        pullDistRef.current = 0;
        setPullDist(0);
      }
      return;
    }

    const touch = e.touches[0];
    if (!touch) return;
    const rawDx = touch.clientX - startXRef.current;
    const rawDy = touch.clientY - startYRef.current;

    // Lock gesture direction early: reject upward or diagonal/horizontal swipes
    if (lockedAxisRef.current === 'none') {
      const absX = Math.abs(rawDx);
      const absY = Math.abs(rawDy);
      if (absX < 8 && absY < 8) return;
      if (rawDy <= 0 || absY < absX * 1.5) {
        lockedAxisRef.current = 'rejected';
        return;
      }
      lockedAxisRef.current = 'vertical';
    }

    if (rawDy <= DEADZONE_PX) {
      if (pullDistRef.current !== 0) {
        pullDistRef.current = 0;
        crossedRef.current = false;
        setPullDist(0);
      }
      return;
    }

    const damped = Math.min(PULL_MAX, (rawDy - DEADZONE_PX) * RESISTANCE);
    pullDistRef.current = damped;
    setPullDist(damped);

    if (damped >= PULL_THRESHOLD && !crossedRef.current) {
      crossedRef.current = true;
      hapticTap();
    } else if (damped < PULL_THRESHOLD && crossedRef.current) {
      crossedRef.current = false;
    }
  };

  const onTouchEnd: TouchEventHandler<HTMLElement> = () => {
    const shouldRefresh =
      !refreshingRef.current &&
      lockedAxisRef.current === 'vertical' &&
      pullDistRef.current >= PULL_THRESHOLD;
    resetGesture();

    if (shouldRefresh) {
      refreshingRef.current = true;
      setRefreshing(true);
      const startedAt = Date.now();
      Promise.resolve(onRefresh())
        .catch(() => {})
        .finally(() => {
          const remaining = Math.max(0, MIN_REFRESH_MS - (Date.now() - startedAt));
          window.setTimeout(() => {
            refreshingRef.current = false;
            setRefreshing(false);
          }, remaining);
        });
    }
  };

  const progress = Math.max(0, Math.min(1, pullDist / PULL_THRESHOLD));

  return {
    pullDist,
    progress,
    ready: pullDist >= PULL_THRESHOLD,
    refreshing,
    handlers: {
      onTouchStart,
      onTouchMove,
      onTouchEnd,
      onTouchCancel: resetGesture,
    },
  };
}
