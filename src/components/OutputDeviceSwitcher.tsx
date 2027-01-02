import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { handoffPlayback, useEffectivePlayback } from '../lib/playerConnect';
import { useRemotePlayerStore } from '../state/remotePlayer';
import { Icon } from '../ui';

/**
 * Unified Output Device Switcher (Connect: PC / Phone)
 * Shared by Desktop MiniPlayerBar and Desktop NowPlayingPage so both surfaces
 * render the exact same circular icon button and frosted popover menu.
 */
export function OutputDeviceSwitcher({
  popoverDirection = 'up',
  popoverAlign = 'left',
  buttonSize = 'sm',
}: {
  popoverDirection?: 'up' | 'down';
  popoverAlign?: 'left' | 'right' | 'center';
  buttonSize?: 'sm' | 'md';
} = {}) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const { activeDevice, isRemoteControl } = useEffectivePlayback({ tickProgress: false });
  const remoteState = useRemotePlayerStore((s) => s.remoteState);
  const phoneConnected = Boolean(remoteState?.mobile_connected);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const posClass =
    popoverDirection === 'up' ? 'bottom-[calc(100%+12px)]' : 'top-[calc(100%+10px)]';
  const alignClass =
    popoverAlign === 'right'
      ? 'right-0'
      : popoverAlign === 'center'
        ? 'left-1/2 -translate-x-1/2'
        : 'left-0';
  const btnClass = buttonSize === 'md' ? 'h-[38px] w-[38px]' : 'h-8 w-8';
  const iconSize = buttonSize === 'md' ? 20 : 18;

  return (
    <div ref={menuRef} className="relative shrink-0">
      <button
        type="button"
        aria-label="Output Device"
        aria-expanded={open}
        data-pd-tooltip={
          isRemoteControl
            ? 'Playing on Phone (click to switch output)'
            : 'Output Device (PC / Phone)'
        }
        onClick={() => setOpen((v) => !v)}
        className={`pd-press pd-glass-row inline-flex ${btnClass} items-center justify-center rounded-full cursor-pointer transition-colors ${
          isRemoteControl || open
            ? 'text-[var(--pd-accent)]'
            : 'text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)]'
        }`}
      >
        <Icon name="devices" size={iconSize} filled={isRemoteControl || open} />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Output Device"
          style={
            {
              borderRadius: 'var(--r-lg)',
              transformOrigin: `${popoverDirection === 'up' ? 'bottom' : 'top'} ${popoverAlign}`,
              '--pd-pop-dy': popoverDirection === 'up' ? '4px' : '-4px',
            } as CSSProperties
          }
          className={`pd-glass-strong pd-pop-in absolute ${posClass} ${alignClass} z-50 w-56 p-2`}
        >
          <p className="pd-micro px-2.5 pt-1 pb-1.5 text-[var(--pd-ink-3)]">
            Output Device
          </p>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              void handoffPlayback('desktop');
            }}
            style={{ borderRadius: 'var(--r-sm)' }}
            className="pd-glass-row flex w-full items-center gap-2.5 px-2.5 py-2 text-left transition-colors cursor-pointer"
          >
            <Icon
              name="computer"
              size={20}
              filled={activeDevice === 'desktop'}
              className={
                activeDevice === 'desktop'
                  ? 'text-[var(--pd-accent)]'
                  : 'text-[var(--pd-ink-2)]'
              }
            />
            <div className="min-w-0 flex-1">
              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                PC (Desktop)
              </p>
              <p className="pd-micro truncate text-[var(--pd-ink-3)]">
                {activeDevice === 'desktop' ? 'Active output' : 'Pull playback here'}
              </p>
            </div>
            {activeDevice === 'desktop' && (
              <Icon name="check" size={18} className="shrink-0 text-[var(--pd-accent)]" />
            )}
          </button>

          <button
            type="button"
            role="menuitem"
            disabled={activeDevice !== 'mobile' && !phoneConnected}
            onClick={() => {
              if (activeDevice !== 'mobile' && !phoneConnected) return;
              setOpen(false);
              void handoffPlayback('mobile');
            }}
            style={{ borderRadius: 'var(--r-sm)' }}
            className={`flex w-full items-center gap-2.5 px-2.5 py-2 text-left transition-colors ${
              activeDevice !== 'mobile' && !phoneConnected
                ? 'cursor-not-allowed opacity-50'
                : 'pd-glass-row cursor-pointer'
            }`}
          >
            <div className="relative shrink-0">
              <Icon
                name="smartphone"
                size={20}
                filled={activeDevice === 'mobile'}
                className={
                  activeDevice === 'mobile'
                    ? 'text-[var(--pd-accent)]'
                    : 'text-[var(--pd-ink-2)]'
                }
              />
              <span
                style={{
                  backgroundColor: phoneConnected
                    ? 'var(--pd-ok)'
                    : 'var(--pd-ink-3)',
                }}
                className="absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--pd-surface-2)]"
              />
            </div>
            <div className="min-w-0 flex-1">
              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                Phone (Mobile)
              </p>
              <p className="pd-micro truncate text-[var(--pd-ink-3)]">
                {activeDevice === 'mobile'
                  ? 'Active output'
                  : phoneConnected
                    ? 'Connected · Hand off to phone'
                    : 'Phone offline'}
              </p>
            </div>
            {activeDevice === 'mobile' && (
              <Icon name="check" size={18} className="shrink-0 text-[var(--pd-accent)]" />
            )}
          </button>
        </div>
      )}
    </div>
  );
}
