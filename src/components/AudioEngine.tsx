import { useEffect, useRef } from 'react';
import { api } from '../api/client';
import { useAmbientArtworkColor } from '../lib/artworkColor';
import { useEffectivePlayback } from '../lib/playerConnect';
import { mediaUrl, useConnectionStore } from '../state/connection';
import { useDownloadsUiStore } from '../state/downloadsUi';
import {
  consumePendingHandoffSeek,
  consumeSuppressNextStopReport,
  consumeSuppressNextTelemetryFlush,
  getLastLocalTakeoverAt,
  seekPlayer,
  setActiveAudioSeekHandler,
  usePlayerStore,
  type PlayerTrack,
} from '../state/playerStore';
import { useRemotePlayerStore } from '../state/remotePlayer';
import { useUiPrefsStore } from '../state/uiPrefs';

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

export function AudioEngine() {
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

  const { current, localDevice } = useEffectivePlayback({ tickProgress: false });

  const pcOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const remoteState = useRemotePlayerStore((s) => s.remoteState);
  const remoteReceivedAt = useRemotePlayerStore((s) => s.receivedAt);
  const remoteServerElapsed = useRemotePlayerStore((s) => s.serverElapsedAtReceipt);
  const pendingCommand = useRemotePlayerStore((s) => s.pendingCommand);
  const clearPendingCommand = useRemotePlayerStore((s) => s.clearPendingCommand);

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
    setActiveAudioSeekHandler((seconds: number) => {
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
    });
    return () => {
      setActiveAudioSeekHandler(null);
    };
  }, [localDevice]);

  // Report local playback state to Connect server on track/play changes & stop
  useEffect(() => {
    if (!pcOnline) return;
    if (!localCurrent) {
      if (consumeSuppressNextStopReport()) {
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
      effectiveLocalUpdatedAt > getLastLocalTakeoverAt() + 500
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
      if (!consumeSuppressNextTelemetryFlush()) {
        flushPlaySession(true);
      }
      playSessionRef.current = null;
    } else if (!localCurrent) {
      consumeSuppressNextTelemetryFlush();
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

  return (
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
        const pendingSeek = consumePendingHandoffSeek();
        if (pendingSeek !== null) {
          if (curSrcUrl && pendingSeek.srcUrl === curSrcUrl) {
            const target =
              Number.isFinite(dur) && dur > 0
                ? Math.min(Math.max(0, pendingSeek.sec), Math.max(0, dur - 0.25))
                : Math.max(0, pendingSeek.sec);
            e.currentTarget.currentTime = target;
          }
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
}
