import { useUiPrefsStore } from '../state/uiPrefs';
import { Icon } from '../ui';
import type { PullToRefreshState } from './usePullToRefresh';

const RING_RADIUS = 16;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function PullToRefreshIndicator({ state }: { state: PullToRefreshState }) {
  const reduceMotion = useUiPrefsStore((s) => s.reduceMotion);
  const visible = state.refreshing || state.pullDist > 0;
  const heightPx = state.refreshing ? 52 : visible ? Math.min(56, Math.round(state.pullDist * 0.68)) : 0;
  const opacity = state.refreshing ? 1 : Math.min(1, state.progress * 1.25);
  const accentActive = state.ready || state.refreshing;
  const dashOffset = state.refreshing
    ? RING_CIRCUMFERENCE * 0.25
    : RING_CIRCUMFERENCE * (1 - state.progress);

  return (
    <div
      aria-live="polite"
      aria-hidden={!visible}
      style={{
        height: `${heightPx}px`,
        margin: 0,
        marginBottom: visible ? '8px' : '0px',
        opacity,
        transition:
          state.pullDist > 0 && !state.refreshing
            ? 'none'
            : reduceMotion
              ? 'opacity 100ms ease-out, height 100ms ease-out, margin-bottom 100ms ease-out'
              : 'height 220ms var(--pd-ease-decel), margin-bottom 220ms var(--pd-ease-decel), opacity 180ms var(--pd-ease-decel)',
      }}
      className="pointer-events-none flex items-center justify-center overflow-hidden"
    >
      <div
        style={{
          backgroundColor: 'var(--pd-surface-2)',
          border: '1px solid var(--pd-hairline-strong)',
          boxShadow: '0 6px 18px rgba(0, 0, 0, 0.22)',
          transform: reduceMotion
            ? undefined
            : `scale(${state.refreshing ? 1 : state.ready ? 1.08 : 0.82 + state.progress * 0.2})`,
          transition: reduceMotion
            ? 'none'
            : 'transform 180ms var(--pd-ease-spring), border-color 150ms ease',
        }}
        className="relative flex h-10 w-10 items-center justify-center rounded-full"
      >
        <svg
          width={40}
          height={40}
          viewBox="0 0 40 40"
          aria-hidden="true"
          className={`absolute inset-0 -rotate-90 ${
            state.refreshing && !reduceMotion ? 'animate-spin' : ''
          }`}
        >
          <circle
            cx={20}
            cy={20}
            r={RING_RADIUS}
            fill="none"
            stroke="var(--pd-hairline)"
            strokeWidth={2.25}
          />
          <circle
            cx={20}
            cy={20}
            r={RING_RADIUS}
            fill="none"
            stroke={accentActive ? 'var(--pd-accent)' : 'var(--pd-ink-2)'}
            strokeWidth={2.25}
            strokeLinecap="round"
            strokeDasharray={RING_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
          />
        </svg>
        <Icon
          name="refresh"
          size={19}
          style={{
            color: accentActive ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
            transform:
              reduceMotion || state.refreshing
                ? undefined
                : `rotate(${Math.round(state.progress * 240)}deg)`,
          }}
          className={state.refreshing && !reduceMotion ? 'animate-spin' : ''}
        />
      </div>
    </div>
  );
}
