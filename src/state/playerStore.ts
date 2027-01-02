import { create } from 'zustand';
import { getLocalConnectDevice, useRemotePlayerStore } from './remotePlayer';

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

export interface PendingHandoffSeek {
  srcUrl: string;
  sec: number;
}

let activeAudioSeekHandler: ((seconds: number) => void) | null = null;
let pendingHandoffSeek: PendingHandoffSeek | null = null;
let suppressNextStopReport = false;
let suppressNextTelemetryFlush = false;
let lastLocalTakeoverAt = 0;

export function setActiveAudioSeekHandler(handler: ((seconds: number) => void) | null): void {
  activeAudioSeekHandler = handler;
}

export function consumePendingHandoffSeek(): PendingHandoffSeek | null {
  const cur = pendingHandoffSeek;
  pendingHandoffSeek = null;
  return cur;
}

export function consumeSuppressNextStopReport(): boolean {
  if (!suppressNextStopReport) return false;
  suppressNextStopReport = false;
  return true;
}

export function consumeSuppressNextTelemetryFlush(): boolean {
  if (!suppressNextTelemetryFlush) return false;
  suppressNextTelemetryFlush = false;
  return true;
}

export function getLastLocalTakeoverAt(): number {
  return lastLocalTakeoverAt;
}

export function seekPlayer(seconds: number): void {
  const clamped = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  if (activeAudioSeekHandler) {
    activeAudioSeekHandler(clamped);
  }
  const st = usePlayerStore.getState();
  st.setProgress(clamped, st.duration);
}

export interface PlayerState {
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
