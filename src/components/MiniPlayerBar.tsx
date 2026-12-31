import { Fragment, useEffect, useRef, useState, type CSSProperties } from 'react';
import { create } from 'zustand';
import { api } from '../api/client';
import type { RemotePlayerCommandName, RemotePlayerTrack } from '../api/types';
import { parseTrackArtistCredits } from '../lib/artistCredits';
import { useAmbientArtworkColor } from '../lib/artworkColor';
import { mediaUrl, useConnectionStore } from '../state/connection';
import { useDownloadsUiStore } from '../state/downloadsUi';
import {
  getLocalConnectDevice,
  useRemotePlayerStore,
  type ConnectDevice,
} from '../state/remotePlayer';
import { useUiPrefsStore } from '../state/uiPrefs';
import { CoverImage, Icon, MarqueeText, Slider, copyTextWithToast, openCrateContextMenu, usePresence } from '../ui';

const VOLUME_STORAGE_KEY = 'crate.player.volume.v1';

function readStoredVolume(): { volume: number; muted: boolean } {
  try {
    const raw = localStorage.getItem(VOLUME_STORAGE_KEY);
    if (!raw) return { volume: 0.85, muted: false };
    const parsed = JSON.parse(raw) as { volume?: unknown; muted?: unknown };
    const vol =
      typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)
        ? Math.min(1, Math.max(0, parsed.volume))
        : 0.85;
    const muted = typeof parsed.muted === 'boolean' ? parsed.muted : false;
    return { volume: vol, muted };
  } catch {
    return { volume: 0.85, muted: false };
  }
}

function writeStoredVolume(volume: number, muted: boolean) {
  try {
    localStorage.setItem(VOLUME_STORAGE_KEY, JSON.stringify({ volume, muted }));
  } catch {
    // ignore storage quota errors
  }
}

function rgbTripletToHex(rgb: string | null): string | null {
  if (!rgb) return null;
  const parts = rgb.split(',').map((p) => Number.parseInt(p.trim(), 10));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${toHex(parts[0])}${toHex(parts[1])}${toHex(parts[2])}`.toUpperCase();
}

function isSignedPreviewUrlExpired(rawUrl?: string | null): boolean {
  const url = (rawUrl ?? '').trim();
  if (!url) return true;
  if (!(url.startsWith('https://') || url.startsWith('http://'))) return true;
  const match = url.match(/(?:^|[?&~=;,/])exp=(\d{9,})/i);
  if (!match) return false;
  const exp = Number.parseInt(match[1]!, 10);
  if (!Number.isFinite(exp)) return true;
  return exp <= Math.floor(Date.now() / 1000) + 60;
}

export interface PlayerTrack {
  title: string;
  artist: string;
  artists?: string[];
  album?: string;
  coverUrl?: string | null;
  srcUrl: string;
  isPreview?: boolean;
  localTrackId?: number | null;
  localAlbumId?: number | null;
  catalogProvider?: string | null;
  catalogId?: string | null;
  catalogTrackId?: string | null;
  localArtistId?: number | null;
  catalogArtistProvider?: string | null;
  catalogArtistId?: string | null;
}

let activeAudioSeekHandler: ((seconds: number) => void) | null = null;
let pendingHandoffSeek: { srcUrl: string; sec: number } | null = null;
let suppressNextStopReport = false;
let suppressNextTelemetryFlush = false;
let lastLocalTakeoverAt = 0;

export function seekPlayer(seconds: number): void {
  const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  if (activeAudioSeekHandler) {
    activeAudioSeekHandler(clamped);
  }
  const st = usePlayerStore.getState();
  st.setProgress(clamped, st.duration);
}

interface PlayerState {
  current: PlayerTrack | null;
  queue: PlayerTrack[];
  queueIndex: number;
  playing: boolean;
  progress: number;
  duration: number;
  volume: number;
  muted: boolean;
  playTrack: (track: PlayerTrack, queue?: PlayerTrack[]) => void;
  loadTrackAtPosition: (
    track: PlayerTrack,
    queue: PlayerTrack[],
    queueIndex: number,
    startSec: number,
    autoPlay: boolean,
  ) => void;
  nextTrack: () => void;
  prevTrack: () => void;
  togglePlay: () => void;
  setPlaying: (v: boolean) => void;
  setProgress: (progress: number, duration: number) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  stop: () => void;
  stopLocalSilent: () => void;
}

export function isSamePlayerTrack(
  a?: Pick<PlayerTrack, 'localTrackId' | 'catalogTrackId' | 'srcUrl'> | null,
  b?: Pick<PlayerTrack, 'localTrackId' | 'catalogTrackId' | 'srcUrl'> | null,
): boolean {
  if (!a || !b) return false;
  if (a.localTrackId != null && b.localTrackId != null && a.localTrackId === b.localTrackId) {
    return true;
  }
  if (a.catalogTrackId && b.catalogTrackId && a.catalogTrackId === b.catalogTrackId) {
    return true;
  }
  if (a.srcUrl && b.srcUrl && a.srcUrl === b.srcUrl) {
    return true;
  }
  return false;
}

const initialAudio = readStoredVolume();

export const usePlayerStore = create<PlayerState>((set, get) => ({
  current: null,
  queue: [],
  queueIndex: -1,
  playing: false,
  progress: 0,
  duration: 0,
  volume: initialAudio.volume,
  muted: initialAudio.muted,
  playTrack: (track, queue) => {
    lastLocalTakeoverAt = Date.now();
    const cur = get().current;
    if (isSamePlayerTrack(cur, track)) {
      set({ playing: !get().playing });
      return;
    }
    if (queue && queue.length > 0) {
      const idx = queue.findIndex((t) => isSamePlayerTrack(t, track));
      set({
        current: track,
        queue,
        queueIndex: idx >= 0 ? idx : 0,
        playing: true,
        progress: 0,
        duration: 0,
      });
    } else {
      set({
        current: track,
        queue: [track],
        queueIndex: 0,
        playing: true,
        progress: 0,
        duration: 0,
      });
    }
  },
  loadTrackAtPosition: (track, queue, queueIndex, startSec, autoPlay) => {
    lastLocalTakeoverAt = Date.now();
    const safeStart = Math.max(0, Number.isFinite(startSec) ? startSec : 0);
    pendingHandoffSeek = safeStart > 0.2 ? { srcUrl: track.srcUrl, sec: safeStart } : null;
    const normalizedQueue = queue.length > 0 ? queue : [track];
    const resolvedIdx =
      queueIndex >= 0 && queueIndex < normalizedQueue.length
        ? queueIndex
        : Math.max(
            0,
            normalizedQueue.findIndex((t) => t.srcUrl === track.srcUrl),
          );
    set({
      current: track,
      queue: normalizedQueue,
      queueIndex: resolvedIdx,
      playing: autoPlay,
      progress: safeStart,
      duration: 0,
    });
  },
  nextTrack: () => {
    const { queue, queueIndex } = get();
    if (queue.length > 1 && queueIndex >= 0 && queueIndex < queue.length - 1) {
      const nextIdx = queueIndex + 1;
      set({
        current: queue[nextIdx],
        queueIndex: nextIdx,
        playing: true,
        progress: 0,
        duration: 0,
      });
    }
  },
  prevTrack: () => {
    const { queue, queueIndex } = get();
    if (queue.length > 1 && queueIndex > 0) {
      const prevIdx = queueIndex - 1;
      set({
        current: queue[prevIdx],
        queueIndex: prevIdx,
        playing: true,
        progress: 0,
        duration: 0,
      });
    }
  },
  togglePlay: () => set((s) => ({ playing: !s.playing })),
  setPlaying: (playing) => set({ playing }),
  setProgress: (progress, duration) => set({ progress, duration }),
  setVolume: (raw) => {
    const volume = Math.min(1, Math.max(0, Number(raw.toFixed(3))));
    const muted = volume === 0;
    writeStoredVolume(volume, muted);
    set({ volume, muted });
  },
  toggleMute: () => {
    const cur = get();
    const nextMuted = !cur.muted;
    const nextVolume = !nextMuted && cur.volume === 0 ? 0.5 : cur.volume;
    writeStoredVolume(nextVolume, nextMuted);
    set({ muted: nextMuted, volume: nextVolume });
  },
  stop: () => set({ current: null, playing: false, progress: 0, duration: 0 }),
  stopLocalSilent: () => {
    suppressNextStopReport = true;
    suppressNextTelemetryFlush = true;
    set({ current: null, queue: [], queueIndex: -1, playing: false, progress: 0, duration: 0 });
  },
}));

function computeInterpolatedRemoteSec(
  positionMs: number,
  durationMs: number,
  playing: boolean,
  receivedAt: number,
  serverElapsedAtReceipt: number,
): number {
  let ms = Math.max(0, positionMs || 0);
  if (playing && receivedAt > 0) {
    const localElapsed = Math.max(0, Date.now() - receivedAt);
    ms += Math.min(Math.max(0, serverElapsedAtReceipt) + localElapsed, 60_000);
  }
  if (durationMs > 0) {
    ms = Math.min(ms, durationMs);
  }
  return ms / 1000;
}

export async function handoffPlayback(target: ConnectDevice): Promise<void> {
  const localDevice = getLocalConnectDevice();
  const localState = usePlayerStore.getState();
  const remoteStore = useRemotePlayerStore.getState();
  const remoteState = remoteStore.remoteState;

  if (target === localDevice) {
    if (localState.current) return;
    const track = remoteState?.track;
    if (!track) return;
    const queue = remoteState.queue.length > 0 ? remoteState.queue : [track];
    const queueIndex = remoteState.queue_index >= 0 ? remoteState.queue_index : 0;
    const preservePlaying = Boolean(remoteState.playing);
    const posSec = computeInterpolatedRemoteSec(
      remoteState.position_ms,
      remoteState.duration_ms,
      preservePlaying,
      remoteStore.receivedAt,
      remoteStore.serverElapsedAtReceipt,
    );
    const posMs = Math.round(posSec * 1000);
    const durMs = Math.max(0, remoteState.duration_ms || 0);

    localState.loadTrackAtPosition(track, queue, queueIndex, posSec, preservePlaying);
    remoteStore.setRemoteState({
      track,
      queue,
      queue_index: queueIndex,
      position_ms: posMs,
      duration_ms: durMs,
      playing: preservePlaying,
      active_device: localDevice,
      updated_at: Date.now(),
      mobile_connected: remoteState.mobile_connected,
    });
    await api
      .sendRemotePlayerCommand({
        command: localDevice === 'desktop' ? 'handoff_to_desktop' : 'handoff_to_mobile',
        target_device: localDevice,
        source_device: localDevice,
        track: track as RemotePlayerTrack,
        queue: queue as RemotePlayerTrack[],
        queue_index: queueIndex,
        position_ms: posMs,
        duration_ms: durMs,
        playing: preservePlaying,
      })
      .catch(() => {});
    return;
  }

  // Never strand Desktop playback when Phone is not connected
  if (localDevice === 'desktop' && target === 'mobile' && !remoteState?.mobile_connected) {
    useDownloadsUiStore.getState().pushToast({
      title: 'Phone is offline',
      subtitle: 'Open Crate on your phone to hand off playback.',
      tone: 'default',
    });
    return;
  }

  // Hand off from localDevice -> target
  const track = localState.current ?? remoteState?.track ?? null;
  if (!track) return;
  const preservePlaying = localState.current
    ? localState.playing
    : Boolean(remoteState?.playing);
  const queue = localState.current
    ? localState.queue.length > 0
      ? localState.queue
      : [track]
    : remoteState && remoteState.queue.length > 0
      ? remoteState.queue
      : [track];
  const queueIndex = localState.current
    ? localState.queueIndex
    : (remoteState?.queue_index ?? 0);
  const posMs = localState.current
    ? Math.round(localState.progress * 1000)
    : Math.round(
        computeInterpolatedRemoteSec(
          remoteState?.position_ms ?? 0,
          remoteState?.duration_ms ?? 0,
          Boolean(remoteState?.playing),
          remoteStore.receivedAt,
          remoteStore.serverElapsedAtReceipt,
        ) * 1000,
      );
  const durMs = localState.current
    ? Math.round(localState.duration * 1000)
    : Math.max(0, remoteState?.duration_ms ?? 0);

  if (localState.current) {
    localState.stopLocalSilent();
  }

  remoteStore.setRemoteState({
    track: track as RemotePlayerTrack,
    queue: queue as RemotePlayerTrack[],
    queue_index: queueIndex,
    position_ms: posMs,
    duration_ms: durMs,
    playing: preservePlaying,
    active_device: target,
    updated_at: Date.now(),
    mobile_connected: remoteState?.mobile_connected,
  });

  await api
    .sendRemotePlayerCommand({
      command: target === 'desktop' ? 'handoff_to_desktop' : 'handoff_to_mobile',
      target_device: target,
      source_device: localDevice,
      track: track as RemotePlayerTrack,
      queue: queue as RemotePlayerTrack[],
      queue_index: queueIndex,
      position_ms: posMs,
      duration_ms: durMs,
      playing: preservePlaying,
    })
    .catch(() => {});
}

export function useHasActivePlayer(): boolean {
  const hasLocal = usePlayerStore((s) => Boolean(s.current));
  const remoteState = useRemotePlayerStore((s) => s.remoteState);
  const localDevice = getLocalConnectDevice();
  const hasRemote = Boolean(
    remoteState?.track &&
      remoteState.active_device &&
      remoteState.active_device !== localDevice,
  );
  return hasLocal || hasRemote;
}

export function useEffectivePlayback(opts?: { tickProgress?: boolean }) {
  const tickProgress = opts?.tickProgress ?? true;
  const localCurrent = usePlayerStore((s) => s.current);
  const localQueue = usePlayerStore((s) => s.queue);
  const localQueueIndex = usePlayerStore((s) => s.queueIndex);
  const localPlaying = usePlayerStore((s) => s.playing);
  const localProgress = usePlayerStore((s) => (tickProgress ? s.progress : 0));
  const localDuration = usePlayerStore((s) => (tickProgress ? s.duration : 0));
  const remoteState = useRemotePlayerStore((s) => s.remoteState);
  const remoteReceivedAt = useRemotePlayerStore((s) => s.receivedAt);
  const remoteServerElapsed = useRemotePlayerStore((s) => s.serverElapsedAtReceipt);
  const localDevice = getLocalConnectDevice();
  const isRemoteControl = Boolean(
    !localCurrent &&
      remoteState?.track &&
      remoteState.active_device &&
      remoteState.active_device !== localDevice,
  );

  const [remoteTick, setRemoteTick] = useState(0);
  useEffect(() => {
    if (!tickProgress || !isRemoteControl || !remoteState?.playing) return;
    const id = window.setInterval(() => setRemoteTick((t) => t + 1), 500);
    return () => window.clearInterval(id);
  }, [tickProgress, isRemoteControl, remoteState?.playing]);

  // Reference remoteTick so interpolated progress recomputes smoothly
  void remoteTick;

  const current: PlayerTrack | null = isRemoteControl
    ? (remoteState?.track ?? null)
    : localCurrent;
  const queue: PlayerTrack[] = isRemoteControl ? (remoteState?.queue ?? []) : localQueue;
  const queueIndex = isRemoteControl ? (remoteState?.queue_index ?? -1) : localQueueIndex;
  const playing = isRemoteControl ? Boolean(remoteState?.playing) : localPlaying;
  const duration = isRemoteControl
    ? tickProgress
      ? (remoteState?.duration_ms ?? 0) / 1000
      : 0
    : localDuration;
  const progress = isRemoteControl
    ? tickProgress
      ? computeInterpolatedRemoteSec(
          remoteState?.position_ms ?? 0,
          remoteState?.duration_ms ?? 0,
          Boolean(remoteState?.playing),
          remoteReceivedAt,
          remoteServerElapsed,
        )
      : 0
    : localProgress;
  const activeDevice: ConnectDevice = isRemoteControl
    ? (remoteState?.active_device ?? localDevice)
    : localDevice;

  const sendRemote = (
    command: RemotePlayerCommandName,
    extra?: { position_ms?: number },
  ) => {
    const target = remoteState?.active_device ?? undefined;
    void api
      .sendRemotePlayerCommand({
        command,
        target_device: target,
        source_device: localDevice,
        ...extra,
      })
      .catch(() => {});
  };

  const togglePlay = () => {
    if (isRemoteControl && remoteState) {
      const nextPlaying = !remoteState.playing;
      const curPosSec = tickProgress
        ? progress
        : computeInterpolatedRemoteSec(
            remoteState.position_ms ?? 0,
            remoteState.duration_ms ?? 0,
            Boolean(remoteState.playing),
            remoteReceivedAt,
            remoteServerElapsed,
          );
      useRemotePlayerStore.getState().setRemoteState({
        ...remoteState,
        position_ms: Math.round(curPosSec * 1000),
        playing: nextPlaying,
        updated_at: Date.now(),
      });
      sendRemote(nextPlaying ? 'play' : 'pause');
      return;
    }
    usePlayerStore.getState().togglePlay();
  };

  const nextTrack = () => {
    if (isRemoteControl) {
      sendRemote('next');
      return;
    }
    usePlayerStore.getState().nextTrack();
  };

  const prevTrack = () => {
    if (isRemoteControl) {
      const curPosSec = tickProgress
        ? progress
        : computeInterpolatedRemoteSec(
            remoteState?.position_ms ?? 0,
            remoteState?.duration_ms ?? 0,
            Boolean(remoteState?.playing),
            remoteReceivedAt,
            remoteServerElapsed,
          );
      if (curPosSec > 3) {
        seek(0);
      } else {
        sendRemote('prev');
      }
      return;
    }
    const localState = usePlayerStore.getState();
    if (localState.progress > 3) {
      seekPlayer(0);
      return;
    }
    if (localState.queue.length > 1 && localState.queueIndex > 0) {
      localState.prevTrack();
    } else {
      seekPlayer(0);
    }
  };

  const seek = (seconds: number) => {
    const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    if (isRemoteControl && remoteState) {
      const posMs = Math.round(clamped * 1000);
      useRemotePlayerStore.getState().setRemoteState({
        ...remoteState,
        position_ms: posMs,
        updated_at: Date.now(),
      });
      sendRemote('seek', { position_ms: posMs });
      return;
    }
    seekPlayer(clamped);
  };

  const stop = () => {
    if (isRemoteControl) {
      useRemotePlayerStore.getState().setRemoteState(null);
      sendRemote('stop');
      return;
    }
    usePlayerStore.getState().stop();
  };

  return {
    current,
    queue,
    queueIndex,
    playing,
    progress,
    duration,
    activeDevice,
    isRemoteControl,
    localDevice,
    togglePlay,
    nextTrack,
    prevTrack,
    seek,
    stop,
  };
}

function fmtSec(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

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
            ? 'Playing on Phone — click to switch output'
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

/**
 * PD1 Floating Frosted Mini Player Capsule
 * - Wider Spotify-style (`max-w-[820px]`, `h-14`, `--r-pill`, `.pd-glass`)
 * - Full transport cluster: Previous / Play-Pause / Next / Stop (square `stop`, no far-right `×`)
 * - Wide `flex-1` PD1 Slider + wheel-scrollable (`±5%`) Mute + Volume zone
 */
export function MiniPlayerBar({
  onOpenAlbum,
  onOpenArtist,
  onExpand,
  compact = false,
  hidden = false,
}: {
  onOpenAlbum?: (track: PlayerTrack) => void;
  onOpenArtist?: (track: PlayerTrack) => void;
  onExpand?: () => void;
  compact?: boolean;
  hidden?: boolean;
} = {}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const switchingSrcRef = useRef(false);
  const playSessionRef = useRef<{
    srcUrl: string;
    track: PlayerTrack;
    listenedMs: number;
    lastTickAt: number | null;
    durationMs: number | null;
    startedAtSec: number;
    initialReported: boolean;
    lastSentMs: number;
  } | null>(null);
  const volumeZoneRef = useRef<HTMLDivElement | null>(null);
  const [volumePopoverOpen, setVolumePopoverOpen] = useState(false);
  const lastTrackRef = useRef<PlayerTrack | null>(null);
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
  const lastReportedSrcRef = useRef<string | null>(null);
  const resolvedPreviewCacheRef = useRef<Map<string, { url: string; expiresAt: number | null }>>(
    new Map(),
  );
  const previewResolveSeqRef = useRef(0);
  const previewRetriedSrcRef = useRef<string | null>(null);

  const localCurrent = usePlayerStore((s) => s.current);
  const localQueue = usePlayerStore((s) => s.queue);
  const localQueueIndex = usePlayerStore((s) => s.queueIndex);
  const localPlaying = usePlayerStore((s) => s.playing);
  const volume = usePlayerStore((s) => s.volume);
  const muted = usePlayerStore((s) => s.muted);
  const setPlaying = usePlayerStore((s) => s.setPlaying);
  const setProgress = usePlayerStore((s) => s.setProgress);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);

  const {
    current,
    queue,
    queueIndex,
    playing,
    progress,
    duration,
    isRemoteControl,
    localDevice,
    togglePlay,
    nextTrack,
    prevTrack,
    seek,
    stop,
  } = useEffectivePlayback();

  const pcOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const incognitoListening = useUiPrefsStore((s) => s.incognitoListening);
  const remoteState = useRemotePlayerStore((s) => s.remoteState);
  const remoteReceivedAt = useRemotePlayerStore((s) => s.receivedAt);
  const remoteServerElapsed = useRemotePlayerStore((s) => s.serverElapsedAtReceipt);
  const pendingCommand = useRemotePlayerStore((s) => s.pendingCommand);
  const clearPendingCommand = useRemotePlayerStore((s) => s.clearPendingCommand);

  if (current) {
    lastTrackRef.current = current;
  }
  const { mounted, closing } = usePresence(Boolean(current), 180);
  const displayTrack = current ?? lastTrackRef.current;

  const resolvedCover = mediaUrl(displayTrack?.coverUrl);
  const ambientRgb = useAmbientArtworkColor(mediaUrl(current?.coverUrl));

  // Feed Dynamic Color seed from active playing artwork
  useEffect(() => {
    const setSeed = useUiPrefsStore.getState().setDynamicColorSeed;
    if (!current) {
      setSeed(null, 'playing');
      return;
    }
    const hex = rgbTripletToHex(ambientRgb);
    if (hex) setSeed(hex, 'playing');
  }, [current, ambientRgb]);

  useEffect(() => {
    activeAudioSeekHandler = (seconds: number) => {
      const audio = audioRef.current;
      if (audio) {
        audio.currentTime = seconds;
      }
      const st = usePlayerStore.getState();
      if (st.current && useConnectionStore.getState().pcStatus === 'online') {
        void api
          .reportRemotePlayer({
            device: localDevice,
            track: st.current,
            queue: st.queue,
            queue_index: st.queueIndex,
            position_ms: Math.round(seconds * 1000),
            duration_ms: Math.round(st.duration * 1000),
            playing: st.playing,
          })
          .catch(() => {});
      }
    };
    return () => {
      activeAudioSeekHandler = null;
    };
  }, [localDevice]);

  // Report local playback state to Connect server on track/play changes & stop
  useEffect(() => {
    if (!pcOnline) return;
    if (!localCurrent) {
      if (suppressNextStopReport) {
        suppressNextStopReport = false;
        lastReportedSrcRef.current = null;
        return;
      }
      if (lastReportedSrcRef.current !== null) {
        lastReportedSrcRef.current = null;
        void api
          .reportRemotePlayer({
            device: localDevice,
            track: null,
            playing: false,
          })
          .catch(() => {});
      }
      return;
    }

    const isNewTrack = lastReportedSrcRef.current !== localCurrent.srcUrl;
    lastReportedSrcRef.current = localCurrent.srcUrl;
    const st = usePlayerStore.getState();
    void api
      .reportRemotePlayer({
        device: localDevice,
        track: localCurrent,
        queue: localQueue,
        queue_index: localQueueIndex,
        position_ms: Math.round(st.progress * 1000),
        duration_ms: Math.round(st.duration * 1000),
        playing: localPlaying,
        force_takeover: isNewTrack || localPlaying,
      })
      .catch(() => {});
  }, [localCurrent, localQueue, localQueueIndex, localPlaying, localDevice, pcOnline]);

  // Periodic position heartbeat while playing locally (keeps remote scrub bar in sync)
  useEffect(() => {
    if (!pcOnline || !localCurrent || !localPlaying) return;
    const id = window.setInterval(() => {
      const st = usePlayerStore.getState();
      if (!st.current || !st.playing) return;
      void api
        .reportRemotePlayer({
          device: localDevice,
          track: st.current,
          queue: st.queue,
          queue_index: st.queueIndex,
          position_ms: Math.round(st.progress * 1000),
          duration_ms: Math.round(st.duration * 1000),
          playing: st.playing,
        })
        .catch(() => {});
    }, 2200);
    return () => window.clearInterval(id);
  }, [pcOnline, localCurrent, localPlaying, localDevice]);

  // React to incoming WebSocket Connect commands
  useEffect(() => {
    if (!pendingCommand) return;
    const cmd = pendingCommand;
    clearPendingCommand(cmd.issued_at);

    if (cmd.command === 'handoff_to_desktop') {
      if (localDevice === 'desktop') {
        if (cmd.track) {
          usePlayerStore
            .getState()
            .loadTrackAtPosition(
              cmd.track,
              cmd.queue && cmd.queue.length > 0 ? cmd.queue : [cmd.track],
              cmd.queue_index ?? 0,
              (cmd.position_ms ?? 0) / 1000,
              cmd.playing ?? true,
            );
        }
      } else if (usePlayerStore.getState().current) {
        usePlayerStore.getState().stopLocalSilent();
      }
      return;
    }

    if (cmd.command === 'handoff_to_mobile') {
      if (localDevice === 'mobile') {
        if (cmd.track) {
          usePlayerStore
            .getState()
            .loadTrackAtPosition(
              cmd.track,
              cmd.queue && cmd.queue.length > 0 ? cmd.queue : [cmd.track],
              cmd.queue_index ?? 0,
              (cmd.position_ms ?? 0) / 1000,
              cmd.playing ?? true,
            );
        }
      } else if (usePlayerStore.getState().current) {
        usePlayerStore.getState().stopLocalSilent();
      }
      return;
    }

    // Ignore commands originated by ourselves or targeted at the other device
    if (cmd.source_device === localDevice) return;
    if (cmd.target_device && cmd.target_device !== localDevice) return;

    const st = usePlayerStore.getState();
    if (!st.current) return;

    switch (cmd.command) {
      case 'play':
        st.setPlaying(true);
        break;
      case 'pause':
        st.setPlaying(false);
        break;
      case 'toggle':
        st.togglePlay();
        break;
      case 'seek':
        if (typeof cmd.position_ms === 'number') {
          seekPlayer(cmd.position_ms / 1000);
        }
        break;
      case 'next':
        st.nextTrack();
        break;
      case 'prev':
        if (audioRef.current && audioRef.current.currentTime > 3) {
          seekPlayer(0);
        } else if (st.queue.length > 1 && st.queueIndex > 0) {
          st.prevTrack();
        } else {
          seekPlayer(0);
        }
        break;
      case 'stop':
        st.stopLocalSilent();
        break;
    }
  }, [pendingCommand, clearPendingCommand, localDevice]);

  // Prevent double audio if the other device takes over playback (clock-skew safe)
  useEffect(() => {
    if (!remoteState || !localCurrent || remoteReceivedAt <= 0) return;
    const effectiveLocalUpdatedAt = remoteReceivedAt - remoteServerElapsed;
    if (
      remoteState.active_device &&
      remoteState.active_device !== localDevice &&
      remoteState.playing &&
      effectiveLocalUpdatedAt > lastLocalTakeoverAt + 500
    ) {
      usePlayerStore.getState().stopLocalSilent();
    }
  }, [remoteState, remoteReceivedAt, remoteServerElapsed, localCurrent, localDevice]);

  // Flush listening telemetry (non-blocking, failure-safe).
  // Fires an initial milestone report once the listen threshold is crossed, then
  // keeps accumulating listenedMs until track end/switch/unmount and sends the
  // final duration into telemetry.rs's dedupe window (updating duration_listened_ms to max).
  const flushPlaySession = (final = false) => {
    const sess = playSessionRef.current;
    if (!sess) return;
    if (sess.lastTickAt !== null) {
      const now = Date.now();
      sess.listenedMs += Math.max(0, Math.min(5000, now - sess.lastTickAt));
      sess.lastTickAt = final ? null : now;
    }
    const roundedMs = Math.round(sess.listenedMs);
    if (!final && sess.initialReported) {
      return;
    }
    const localMilestoneMs =
      sess.durationMs && sess.durationMs > 0
        ? Math.min(30000, Math.max(5000, Math.round(sess.durationMs * 0.25)))
        : 30000;
    const minMs = sess.track.isPreview ? 10000 : localMilestoneMs;
    const minFinalMs = sess.track.isPreview ? 10000 : localMilestoneMs;
    if (!final && roundedMs < minMs) {
      return;
    }
    if (final) {
      if (roundedMs < minFinalMs && !sess.initialReported) {
        return;
      }
      if (roundedMs <= sess.lastSentMs) {
        return;
      }
    }
    sess.initialReported = true;
    sess.lastSentMs = roundedMs;
    const t = sess.track;
    const incognito = useUiPrefsStore.getState().incognitoListening;
    void api
      .recordPlayEvent({
        track_title: t.title,
        artist_name: t.artist,
        album_title: t.album ?? null,
        local_track_id: t.localTrackId ?? null,
        local_album_id: t.localAlbumId ?? null,
        local_artist_id: t.localArtistId ?? null,
        catalog_provider: t.catalogProvider ?? t.catalogArtistProvider ?? null,
        catalog_album_id: t.catalogId ?? null,
        catalog_artist_id: t.catalogArtistId ?? null,
        duration_listened_ms: roundedMs,
        track_duration_ms: sess.durationMs,
        source: t.isPreview ? 'preview' : 'local',
        incognito,
        played_at: sess.startedAtSec,
      })
      .catch(() => {
        // telemetry is strictly non-blocking and failure-safe
      });
  };

  useEffect(() => {
    const prev = playSessionRef.current;
    if (prev && (!localCurrent || prev.srcUrl !== localCurrent.srcUrl)) {
      if (suppressNextTelemetryFlush) {
        suppressNextTelemetryFlush = false;
      } else {
        flushPlaySession(true);
      }
      playSessionRef.current = null;
    } else if (!localCurrent && suppressNextTelemetryFlush) {
      suppressNextTelemetryFlush = false;
    }
    if (
      localCurrent &&
      (!playSessionRef.current || playSessionRef.current.srcUrl !== localCurrent.srcUrl)
    ) {
      playSessionRef.current = {
        srcUrl: localCurrent.srcUrl,
        track: localCurrent,
        listenedMs: 0,
        lastTickAt: localPlaying ? Date.now() : null,
        durationMs: null,
        startedAtSec: Math.floor(Date.now() / 1000),
        initialReported: false,
        lastSentMs: 0,
      };
    }
  }, [localCurrent]);

  useEffect(() => {
    return () => {
      flushPlaySession(true);
    };
  }, []);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.volume = volume;
    audio.muted = muted;
  }, [volume, muted, localCurrent]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    previewResolveSeqRef.current += 1;
    if (!localCurrent) {
      previewRetriedSrcRef.current = null;
      switchingSrcRef.current = true;
      audio.pause();
      audio.currentTime = 0;
      if (audio.hasAttribute('src')) {
        audio.removeAttribute('src');
        audio.load();
      }
      switchingSrcRef.current = false;
      return;
    }

    const applyPlayableSrc = (playableUrl: string) => {
      const targetHref = new URL(playableUrl, window.location.origin).href;
      const isNewSrc = audio.src !== targetHref;
      if (isNewSrc) {
        switchingSrcRef.current = true;
        audio.src = playableUrl;
      }
      audio.volume = volume;
      audio.muted = muted;
      if (localPlaying) {
        if (audio.paused || isNewSrc) {
          audio
            .play()
            .then(() => {
              if (audio.src === targetHref) {
                switchingSrcRef.current = false;
              }
            })
            .catch((err: unknown) => {
              if ((err as DOMException)?.name === 'AbortError' || audio.src !== targetHref) {
                return;
              }
              switchingSrcRef.current = false;
              setPlaying(false);
            });
        } else {
          switchingSrcRef.current = false;
        }
      } else {
        switchingSrcRef.current = false;
        if (!audio.paused) {
          audio.pause();
        }
      }
    };

    if (localCurrent.isPreview) {
      const cacheKey = localCurrent.srcUrl;
      const cached = resolvedPreviewCacheRef.current.get(cacheKey);
      if (cached && !isSignedPreviewUrlExpired(cached.url)) {
        applyPlayableSrc(cached.url);
        return;
      }
      if (!isSignedPreviewUrlExpired(localCurrent.srcUrl)) {
        applyPlayableSrc(localCurrent.srcUrl);
        return;
      }

      if (!useConnectionStore.getState().pcStatus || useConnectionStore.getState().pcStatus !== 'online') {
        if (localCurrent.srcUrl.startsWith('http')) {
          applyPlayableSrc(localCurrent.srcUrl);
        } else {
          setPlaying(false);
        }
        return;
      }

      if (!localPlaying) {
        if (!audio.paused) audio.pause();
        return;
      }

      const seq = ++previewResolveSeqRef.current;
      switchingSrcRef.current = true;
      if (!audio.paused) audio.pause();
      void api
        .resolveCatalogPreview({
          provider: localCurrent.catalogProvider ?? 'deezer',
          track_id: localCurrent.catalogTrackId ?? undefined,
          artist: localCurrent.artist,
          title: localCurrent.title,
          album: localCurrent.album,
          cached_url: localCurrent.srcUrl.startsWith('http') ? localCurrent.srcUrl : undefined,
        })
        .then((res) => {
          if (previewResolveSeqRef.current !== seq) return;
          const latest = usePlayerStore.getState();
          if (!latest.current || latest.current.srcUrl !== cacheKey) return;
          if (res.available && res.preview_url) {
            resolvedPreviewCacheRef.current.set(cacheKey, {
              url: res.preview_url,
              expiresAt: res.expires_at,
            });
            applyPlayableSrc(res.preview_url);
          } else {
            switchingSrcRef.current = false;
            setPlaying(false);
            useDownloadsUiStore.getState().pushToast({
              title: 'No 30s preview available',
              subtitle: `${localCurrent.artist} · ${localCurrent.title}`,
              tone: 'default',
            });
          }
        })
        .catch(() => {
          if (previewResolveSeqRef.current !== seq) return;
          switchingSrcRef.current = false;
          setPlaying(false);
          useDownloadsUiStore.getState().pushToast({
            title: 'Could not load 30s preview',
            subtitle: `${localCurrent.artist} · ${localCurrent.title}`,
            tone: 'error',
          });
        });
      return;
    }

    const resolved = mediaUrl(localCurrent.srcUrl) ?? localCurrent.srcUrl;
    applyPlayableSrc(resolved);
  }, [localCurrent, localPlaying, setPlaying]);

  // Close narrow-width volume popover on outside click or Escape
  useEffect(() => {
    if (!volumePopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (volumeZoneRef.current && !volumeZoneRef.current.contains(e.target as Node)) {
        setVolumePopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setVolumePopoverOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [volumePopoverOpen]);

  // Wheel-scrollable volume zone (±5% steps anywhere over Mute + Slider)
  useEffect(() => {
    const el = volumeZoneRef.current;
    if (!el || isRemoteControl) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const state = usePlayerStore.getState();
      const base = state.muted ? 0 : state.volume;
      const delta = e.deltaY < 0 ? 0.05 : -0.05;
      state.setVolume(Math.min(1, Math.max(0, base + delta)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [mounted, hidden, compact, isRemoteControl]);

  // Keep <audio> mounted at a fixed root position across hidden/mounted/compact changes
  // so opening or swiping down MobilePlayerSheet NEVER unmounts or pauses playback.
  const audioEl = (
    <audio
      ref={audioRef}
      className="hidden"
      onPlay={(e) => {
        switchingSrcRef.current = false;
        const st = usePlayerStore.getState();
        if (
          st.current &&
          (!playSessionRef.current ||
            playSessionRef.current.srcUrl !== st.current.srcUrl ||
            (playSessionRef.current.initialReported && e.currentTarget.currentTime < 2))
        ) {
          if (
            playSessionRef.current &&
            playSessionRef.current.srcUrl === st.current.srcUrl &&
            playSessionRef.current.initialReported &&
            e.currentTarget.currentTime < 2
          ) {
            flushPlaySession(true);
          }
          const dur = e.currentTarget.duration;
          playSessionRef.current = {
            srcUrl: st.current.srcUrl,
            track: st.current,
            listenedMs: 0,
            lastTickAt: Date.now(),
            durationMs: Number.isFinite(dur) && dur > 0 ? Math.round(dur * 1000) : null,
            startedAtSec: Math.floor(Date.now() / 1000),
            initialReported: false,
            lastSentMs: 0,
          };
        } else if (playSessionRef.current && playSessionRef.current.lastTickAt === null) {
          playSessionRef.current.lastTickAt = Date.now();
        }
        if (st.current && !st.playing) {
          st.setPlaying(true);
        }
      }}
      onPause={(e) => {
        const el = e.currentTarget;
        if (playSessionRef.current && playSessionRef.current.lastTickAt !== null) {
          const now = Date.now();
          playSessionRef.current.listenedMs += Math.max(
            0,
            Math.min(5000, now - playSessionRef.current.lastTickAt),
          );
          playSessionRef.current.lastTickAt = null;
        }
        if (el.ended || switchingSrcRef.current) return;
        const st = usePlayerStore.getState();
        if (st.current && st.playing) {
          st.setPlaying(false);
        }
      }}
      onLoadedMetadata={(e) => {
        const dur = e.currentTarget.duration || 0;
        const curSrcUrl = usePlayerStore.getState().current?.srcUrl;
        if (pendingHandoffSeek !== null) {
          if (curSrcUrl && pendingHandoffSeek.srcUrl === curSrcUrl) {
            const target =
              Number.isFinite(dur) && dur > 0
                ? Math.min(Math.max(0, pendingHandoffSeek.sec), Math.max(0, dur - 0.25))
                : Math.max(0, pendingHandoffSeek.sec);
            e.currentTarget.currentTime = target;
          }
          pendingHandoffSeek = null;
        }
        if (playSessionRef.current && Number.isFinite(dur) && dur > 0) {
          playSessionRef.current.durationMs = Math.round(dur * 1000);
        }
        setProgress(e.currentTarget.currentTime, dur);
      }}
      onDurationChange={(e) => {
        const dur = e.currentTarget.duration || 0;
        if (playSessionRef.current && Number.isFinite(dur) && dur > 0) {
          playSessionRef.current.durationMs = Math.round(dur * 1000);
        }
        setProgress(e.currentTarget.currentTime, dur);
      }}
      onTimeUpdate={(e) => {
        const sess = playSessionRef.current;
        if (sess && !e.currentTarget.paused) {
          const now = Date.now();
          if (sess.lastTickAt !== null) {
            sess.listenedMs += Math.max(0, Math.min(5000, now - sess.lastTickAt));
          }
          sess.lastTickAt = now;
          if (!sess.initialReported) {
            const localMilestoneMs =
              sess.durationMs && sess.durationMs > 0
                ? Math.min(30000, Math.max(5000, Math.round(sess.durationMs * 0.25)))
                : 30000;
            const threshold = sess.track.isPreview ? 10000 : localMilestoneMs;
            if (sess.listenedMs >= threshold) {
              flushPlaySession(false);
            }
          }
        }
        setProgress(e.currentTarget.currentTime, e.currentTarget.duration || 0);
      }}
      onEnded={() => {
        flushPlaySession(true);
        playSessionRef.current = null;
        const st = usePlayerStore.getState();
        if (st.queue.length > 1 && st.queueIndex >= 0 && st.queueIndex < st.queue.length - 1) {
          st.nextTrack();
        } else {
          st.setPlaying(false);
        }
      }}
      onError={() => {
        const st = usePlayerStore.getState();
        const cur = st.current;
        const audio = audioRef.current;
        if (!cur || !audio) return;
        if (!cur.isPreview) {
          switchingSrcRef.current = false;
          st.setPlaying(false);
          useDownloadsUiStore.getState().pushToast({
            title: 'Could not stream track',
            subtitle: `${cur.artist} · ${cur.title}`,
            tone: 'error',
          });
          return;
        }
        if (previewRetriedSrcRef.current === cur.srcUrl) {
          switchingSrcRef.current = false;
          st.setPlaying(false);
          useDownloadsUiStore.getState().pushToast({
            title: 'Preview unavailable',
            subtitle: `${cur.artist} · ${cur.title}`,
            tone: 'default',
          });
          return;
        }
        if (useConnectionStore.getState().pcStatus !== 'online') {
          st.setPlaying(false);
          return;
        }
        previewRetriedSrcRef.current = cur.srcUrl;
        resolvedPreviewCacheRef.current.delete(cur.srcUrl);
        const seq = ++previewResolveSeqRef.current;
        switchingSrcRef.current = true;
        void api
          .resolveCatalogPreview({
            provider: cur.catalogProvider ?? 'deezer',
            track_id: cur.catalogTrackId ?? undefined,
            artist: cur.artist,
            title: cur.title,
            album: cur.album,
            force_refresh: true,
          })
          .then((res) => {
            if (previewResolveSeqRef.current !== seq) return;
            const latest = usePlayerStore.getState();
            if (!latest.current || latest.current.srcUrl !== cur.srcUrl) return;
            if (res.available && res.preview_url) {
              if (resolvedPreviewCacheRef.current.size >= 100) {
                const oldestKey = resolvedPreviewCacheRef.current.keys().next().value;
                if (oldestKey) resolvedPreviewCacheRef.current.delete(oldestKey);
              }
              resolvedPreviewCacheRef.current.set(cur.srcUrl, {
                url: res.preview_url,
                expiresAt: res.expires_at,
              });
              const targetHref = new URL(res.preview_url, window.location.origin).href;
              audio.src = res.preview_url;
              audio
                .play()
                .then(() => {
                  if (audio.src === targetHref) {
                    switchingSrcRef.current = false;
                  }
                })
                .catch((err: unknown) => {
                  if ((err as DOMException)?.name === 'AbortError' || audio.src !== targetHref) {
                    return;
                  }
                  switchingSrcRef.current = false;
                  latest.setPlaying(false);
                });
            } else {
              switchingSrcRef.current = false;
              latest.setPlaying(false);
              useDownloadsUiStore.getState().pushToast({
                title: 'No 30s preview available',
                subtitle: `${cur.artist} · ${cur.title}`,
                tone: 'default',
              });
            }
          })
          .catch(() => {
            if (previewResolveSeqRef.current !== seq) return;
            switchingSrcRef.current = false;
            usePlayerStore.getState().setPlaying(false);
          });
      }}
    />
  );

  if (hidden || !mounted || !displayTrack) {
    return <>{audioEl}</>;
  }

  const effectiveVol = muted ? 0 : volume;
  const volPct = Math.round(effectiveVol * 100);
  const hasNext = queue.length > 1 && queueIndex >= 0 && queueIndex < queue.length - 1;
  const volumeIconName =
    effectiveVol === 0 ? 'volume_off' : effectiveVol < 0.5 ? 'volume_down' : 'volume_up';

  const handlePrev = () => {
    prevTrack();
  };

  const progressPct = duration > 0 ? Math.min(100, Math.max(0, (progress / duration) * 100)) : 0;

  if (compact) {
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
          handlePrev();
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
      <>
        {audioEl}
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
      </>
    );
  }

  return (
    <>
      {audioEl}
      <div className="pointer-events-none absolute inset-x-0 bottom-5 z-30 flex justify-center">

      <div
        style={{
          height: '56px',
          maxWidth: '820px',
          width: 'min(820px, calc(100% - 48px))',
          borderRadius: 'var(--r-pill)',
          boxShadow: incognitoListening
            ? 'inset 0 0 0 1px rgba(148, 163, 184, 0.36), var(--pd-glass-shadow)'
            : undefined,
        }}
        className={`pd-glass ${
          closing ? 'pd-mini-out pointer-events-none' : 'pd-pop-in pointer-events-auto'
        } flex items-center gap-2.5 px-[9px]`}
      >
        {/* 38x38 Cover Art + Separate Clickable Title (Album) & Artist (Artist Detail) */}
        {(() => {
          const canOpenAlbum = Boolean(
            onOpenAlbum &&
              (displayTrack.localAlbumId ||
                (displayTrack.catalogProvider && displayTrack.catalogId)),
          );
          const canOpenArtist = Boolean(onOpenArtist && displayTrack.artist.trim());
          const albumTitle = displayTrack.album?.trim() || displayTrack.title.trim();
          const albumTooltip =
            canOpenAlbum && albumTitle ? `Open album: ${albumTitle}` : undefined;
          const artistTooltip = canOpenArtist
            ? `Open artist: ${displayTrack.artist.trim()}`
            : undefined;

          return (
            <div
              onContextMenu={(e) =>
                openCrateContextMenu(
                  e,
                  [
                    ...(canOpenAlbum
                      ? [
                          {
                            label: 'Open Album',
                            icon: 'album',
                            onSelect: () => onOpenAlbum!(displayTrack),
                          },
                        ]
                      : []),
                    ...(canOpenArtist
                      ? [
                          {
                            label: 'Open Artist',
                            icon: 'person',
                            onSelect: () => onOpenArtist!(displayTrack),
                          },
                        ]
                      : []),
                    ...(canOpenAlbum || canOpenArtist ? [{ type: 'separator' as const }] : []),
                    {
                      label: 'Copy Track & Artist',
                      icon: 'content_copy',
                      onSelect: () =>
                        void copyTextWithToast(
                          `${displayTrack.artist} — ${displayTrack.title}`,
                          'Copied track',
                        ),
                    },
                    ...(displayTrack.album
                      ? [
                          {
                            label: 'Copy Album Title',
                            icon: 'album',
                            onSelect: () =>
                              void copyTextWithToast(displayTrack.album!, 'Copied album'),
                          },
                        ]
                      : []),
                  ],
                  displayTrack.title,
                )
              }
              className="flex min-w-0 max-w-[196px] shrink items-center gap-2.5"
            >
              <button
                type="button"
                disabled={!onExpand && !canOpenAlbum}
                onClick={() => {
                  if (onExpand) onExpand();
                  else if (canOpenAlbum) onOpenAlbum!(displayTrack);
                }}
                data-pd-tooltip={onExpand ? 'Open Now Playing' : albumTooltip}
                aria-label={onExpand ? `Open Now Playing: ${displayTrack.title}` : (albumTooltip ?? displayTrack.title)}
                style={{
                  width: '38px',
                  height: '38px',
                  borderRadius: 'var(--r-pill)',
                }}
                className={`shrink-0 overflow-hidden bg-[var(--pd-surface-3)] transition-[filter,transform] ${
                  onExpand || canOpenAlbum
                    ? 'pd-press cursor-pointer hover:brightness-110'
                    : 'cursor-default'
                }`}
              >
                <CoverImage
                  src={resolvedCover}
                  alt={displayTrack.title}
                  radius="pill"
                  loading="eager"
                  fallbackIconName="album"
                  fallbackIconSize={18}
                  className="h-full w-full object-cover"
                />
              </button>

              <div className="min-w-0 flex-1">
                {canOpenAlbum ? (
                  <button
                    type="button"
                    onClick={() => onOpenAlbum!(displayTrack)}
                    data-pd-tooltip={albumTooltip}
                    className="selectable pd-body-sm block w-full min-w-0 text-left font-semibold leading-tight text-[var(--pd-ink-1)] transition-[color,filter] hover:underline hover:brightness-110 cursor-pointer"
                  >
                    <MarqueeText as="span" className="block w-full">
                      {displayTrack.title}
                    </MarqueeText>
                  </button>
                ) : (
                  <MarqueeText
                    as="p"
                    className="selectable pd-body-sm font-semibold leading-tight text-[var(--pd-ink-1)]"
                  >
                    {displayTrack.title}
                  </MarqueeText>
                )}
                {(() => {
                  const credits = parseTrackArtistCredits({
                    artist: displayTrack.artist,
                    title: displayTrack.title,
                    artists: displayTrack.artists,
                  });
                  if (!credits.hasMultiple) {
                    return canOpenArtist ? (
                      <button
                        type="button"
                        onClick={() => onOpenArtist!(displayTrack)}
                        data-pd-tooltip={artistTooltip}
                        className="pd-micro mt-0.5 block max-w-full truncate text-left leading-tight text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)] hover:underline cursor-pointer"
                      >
                        {displayTrack.artist}
                      </button>
                    ) : (
                      <p className="pd-micro mt-0.5 truncate leading-tight text-[var(--pd-ink-2)]">
                        {displayTrack.artist}
                      </p>
                    );
                  }
                  return (
                    <p className="pd-micro mt-0.5 truncate leading-tight text-[var(--pd-ink-2)]">
                      {credits.all.map((credit, idx) => (
                        <Fragment key={`${credit}-${idx}`}>
                          {idx > 0 && <span className="text-[var(--pd-ink-3)]">, </span>}
                          {canOpenArtist ? (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenArtist!(
                                  idx === 0
                                    ? displayTrack
                                    : {
                                        ...displayTrack,
                                        artist: credit,
                                        localArtistId: null,
                                        catalogArtistProvider: null,
                                        catalogArtistId: null,
                                      },
                                )
                              }
                              data-pd-tooltip={`Open artist: ${credit}`}
                              className="cursor-pointer transition-colors hover:text-[var(--pd-ink-1)] hover:underline"
                            >
                              {credit}
                            </button>
                          ) : (
                            <span>{credit}</span>
                          )}
                        </Fragment>
                      ))}
                    </p>
                  );
                })()}
              </div>
            </div>
          );
        })()}

        {/* Full Transport Cluster: Output Device / Previous / Play-Pause / Next / Stop */}
        <div className="flex shrink-0 items-center gap-0.5">
          <OutputDeviceSwitcher popoverDirection="up" popoverAlign="left" buttonSize="sm" />

          <button
            type="button"
            aria-label="Previous track"
            data-pd-tooltip="Previous"
            onClick={handlePrev}
            className="pd-press pd-glass-row inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)] cursor-pointer transition-colors"
          >
            <Icon name="skip_previous" size={20} filled />
          </button>

          <button
            type="button"
            aria-label={playing ? 'Pause' : 'Play'}
            data-pd-tooltip={playing ? 'Pause (Space)' : 'Play (Space)'}
            onClick={togglePlay}
            style={{
              width: '38px',
              height: '38px',
              borderRadius: 'var(--r-pill)',
              backgroundColor: 'var(--pd-accent)',
              color: 'var(--pd-accent-ink)',
            }}
            className="pd-press mx-0.5 inline-flex shrink-0 items-center justify-center cursor-pointer hover:brightness-110"
          >
            <Icon name={playing ? 'pause' : 'play_arrow'} size={22} filled />
          </button>

          <button
            type="button"
            aria-label="Next track"
            data-pd-tooltip="Next"
            disabled={!hasNext}
            onClick={nextTrack}
            className={`pd-press inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
              hasNext
                ? 'pd-glass-row text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)] cursor-pointer'
                : 'cursor-not-allowed text-[var(--pd-ink-3)] opacity-40'
            }`}
          >
            <Icon name="skip_next" size={20} filled />
          </button>

          <button
            type="button"
            aria-label="Stop playback"
            data-pd-tooltip="Stop"
            onClick={stop}
            className="pd-press pd-glass-row inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)] cursor-pointer transition-colors"
          >
            <Icon name="stop" size={20} filled />
          </button>
        </div>

        {/* Wide Spotify-style Scrub Timeline */}
        <div className="flex min-w-0 flex-1 items-center gap-2.5 px-1">
          <span className="pd-micro pd-tabular w-9 shrink-0 text-right text-[var(--pd-ink-2)]">
            {fmtSec(progress)}
          </span>
          <Slider
            aria-label="Seek"
            min={0}
            max={duration > 0 ? duration : 100}
            step={0.1}
            value={duration > 0 ? Math.min(duration, progress) : 0}
            onChange={(val) => {
              if (duration <= 0) return;
              seek(val);
            }}
            className="min-w-[80px] flex-1"
          />
          <span className="pd-micro pd-tabular w-9 shrink-0 text-[var(--pd-ink-3)]">
            {fmtSec(duration)}
          </span>
        </div>

        {incognitoListening && (
          <span
            role="status"
            aria-label="Incognito Listening active"
            data-pd-tooltip="Incognito Listening active"
            style={{
              borderRadius: 'var(--r-pill)',
              backgroundColor: 'color-mix(in srgb, var(--pd-ink-2) 16%, transparent)',
              border: '1px solid color-mix(in srgb, var(--pd-ink-2) 32%, transparent)',
              color: 'var(--pd-ink-2)',
            }}
            className="pd-incognito-pulse inline-flex h-7 w-7 shrink-0 items-center justify-center"
          >
            <Icon name="visibility_off" size={16} filled />
          </span>
        )}

        {/* Connected Hover-Only Borderless Volume Pill (symmetric 9px right margin matching left cover; wheel anywhere adjusts ±5%) */}
        <div
          ref={volumeZoneRef}
          data-disabled={isRemoteControl ? 'true' : undefined}
          data-pd-tooltip={
            isRemoteControl
              ? 'Volume is controlled on Phone'
              : `Volume ${volPct}% — scroll mouse wheel to adjust`
          }
          style={{
            height: '38px',
            borderRadius: 'var(--r-pill)',
          }}
          className={`pd-volume-pill relative flex shrink-0 items-center gap-1.5 pl-1 pr-1 lg:pr-3 transition-colors ${
            isRemoteControl ? 'opacity-40 cursor-not-allowed' : ''
          }`}
        >
          <button
            type="button"
            disabled={isRemoteControl}
            aria-label={isRemoteControl ? 'Volume controlled on Phone' : muted ? 'Unmute' : 'Mute'}
            aria-expanded={volumePopoverOpen || undefined}
            data-pd-tooltip={isRemoteControl ? 'Volume is controlled on Phone' : muted ? 'Unmute' : 'Mute'}
            onClick={() => {
              if (typeof window !== 'undefined' && window.innerWidth < 1024) {
                setVolumePopoverOpen((v) => !v);
              } else {
                toggleMute();
              }
            }}
            className={`inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--pd-ink-2)] transition-colors ${
              isRemoteControl
                ? 'cursor-not-allowed'
                : 'pd-press hover:text-[var(--pd-ink-1)] cursor-pointer'
            }`}
          >
            <Icon name={volumeIconName} size={18} />
          </button>
          <Slider
            aria-label="Volume"
            min={0}
            max={100}
            step={1}
            value={volPct}
            disabled={isRemoteControl}
            onChange={(v) => setVolume(v / 100)}
            className="hidden w-20 lg:block"
          />
          {volumePopoverOpen && !isRemoteControl && (
            <div
              role="dialog"
              aria-label="Volume controls"
              style={{ borderRadius: 'var(--r-pill)' }}
              className="pd-glass-strong pd-pop-in absolute right-0 bottom-[calc(100%+12px)] z-50 flex items-center gap-2 px-3 py-2 lg:hidden"
            >
              <button
                type="button"
                aria-label={muted ? 'Unmute' : 'Mute'}
                onClick={toggleMute}
                className="pd-press inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)]"
              >
                <Icon name={volumeIconName} size={18} />
              </button>
              <Slider
                aria-label="Volume"
                min={0}
                max={100}
                step={1}
                value={volPct}
                onChange={(v) => setVolume(v / 100)}
                className="w-28"
              />
              <span className="pd-micro pd-tabular w-8 text-right text-[var(--pd-ink-2)]">
                {volPct}%
              </span>
            </div>
          )}
        </div>
      </div>
      </div>
    </>
  );
}
