import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { RemotePlayerCommandName, RemotePlayerTrack } from '../api/types';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { seekPlayer, usePlayerStore, type PlayerTrack } from '../state/playerStore';
import {
  getLocalConnectDevice,
  useRemotePlayerStore,
  type ConnectDevice,
} from '../state/remotePlayer';

export function computeInterpolatedRemoteSec(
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

export function fmtSec(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}
