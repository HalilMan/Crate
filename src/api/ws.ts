import { useEffect } from 'react';
import { create } from 'zustand';
import { useQueryClient } from '@tanstack/react-query';
import { api } from './client';
import { clearStreamSearchCache } from '../lib/useStreamingCatalogSearch';
import {
  isNativeMobile,
  useConnectionStore,
  wsProtocols,
  wsUrl,
} from '../state/connection';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { useRemotePlayerStore } from '../state/remotePlayer';
import { useUiPrefsStore } from '../state/uiPrefs';
import { useUpdaterStore, type UpdaterProgressEvent } from '../state/updater';
import type {
  AppSettings,
  DownloadJob,
  IntegritySweepStatus,
  RemotePlayerCommandEvent,
  RemotePlayerState,
} from './types';

export interface WsScanProgress {
  scanned: number;
  total_estimate: number;
  current_folder: string;
}

export interface WsEventPayload {
  type: string;
  data: any;
}

interface RealtimeState {
  connected: boolean;
  scanning: boolean;
  scanProgress: WsScanProgress | null;
  integritySweep: IntegritySweepStatus | null;
  lastEvent: WsEventPayload | null;
  windowMaximized: boolean;
  setConnected: (v: boolean) => void;
  setScanning: (v: boolean, progress?: WsScanProgress | null) => void;
  setIntegritySweep: (s: IntegritySweepStatus | null) => void;
  setLastEvent: (e: WsEventPayload) => void;
  setWindowMaximized: (v: boolean) => void;
}

export const useRealtimeStore = create<RealtimeState>((set) => ({
  connected: false,
  scanning: false,
  scanProgress: null,
  integritySweep: null,
  lastEvent: null,
  windowMaximized: false,
  setConnected: (connected) => set({ connected }),
  setScanning: (scanning, scanProgress = null) => set({ scanning, scanProgress }),
  setIntegritySweep: (integritySweep) => set({ integritySweep }),
  setLastEvent: (lastEvent) => set({ lastEvent }),
  setWindowMaximized: (windowMaximized) => set({ windowMaximized }),
}));

export function useBackendWebSocket(opts?: { enabled?: boolean }) {
  const enabled = opts?.enabled ?? true;
  const queryClient = useQueryClient();
  const hydrated = useConnectionStore((s) => s.hydrated);
  const serverBaseUrl = useConnectionStore((s) => s.serverBaseUrl);
  const authToken = useConnectionStore((s) => s.authToken);
  const authError = useConnectionStore((s) => s.authError);

  useEffect(() => {
    if (!enabled || !hydrated || !authToken || authError) return;
    const ensureTicket = () => {
      void useConnectionStore.getState().refreshMediaTicket();
    };
    const st = useConnectionStore.getState();
    if (
      !st.mediaTicket ||
      !st.mediaTicketExpiresAt ||
      st.mediaTicketExpiresAt - Date.now() < 5 * 60 * 1000
    ) {
      ensureTicket();
    }
    const timer = window.setInterval(ensureTicket, 10 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [enabled, hydrated, serverBaseUrl, authToken, authError]);

  useEffect(() => {
    const { setConnected, setScanning, setLastEvent } = useRealtimeStore.getState();
    const isDesignSystemRoute =
      typeof window !== 'undefined' && window.location.hash.startsWith('#design-system');
    const url = wsUrl();
    if (!enabled || !hydrated || isDesignSystemRoute || !url || authError) {
      setConnected(false);
      return;
    }

    let currentWs: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;
    let alive = true;

    const connect = () => {
      if (!alive || useConnectionStore.getState().authError) return;
      const protocols = wsProtocols();
      const ws = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
      currentWs = ws;

      ws.onopen = () => {
        if (!alive || currentWs !== ws) return;
        attempt = 0;
        setConnected(true);
        void api
          .getRemotePlayer()
          .then((st) => {
            if (!alive || currentWs !== ws) return;
            useRemotePlayerStore.getState().setRemoteState(st);
          })
          .catch(() => {});
      };
      ws.onclose = () => {
        if (!alive || currentWs !== ws) return;
        setConnected(false);
        if (useConnectionStore.getState().authError) return;
        const delayMs = Math.min(30_000, 1500 * 2 ** attempt);
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delayMs);
      };
      ws.onerror = () => {
        if (currentWs === ws) {
          ws.close();
        }
      };
      ws.onmessage = (ev) => {
        if (!alive || currentWs !== ws) return;
        try {
          const msg = JSON.parse(ev.data) as WsEventPayload;
          setLastEvent(msg);
          if (msg.type === 'scan_started') {
            setScanning(true, { scanned: 0, total_estimate: 0, current_folder: 'Starting...' });
          } else if (msg.type === 'scan_progress') {
            setScanning(true, msg.data as WsScanProgress);
          } else if (msg.type === 'scan_complete') {
            setScanning(false, null);
            clearStreamSearchCache();
            queryClient.invalidateQueries({ queryKey: ['library'] });
            queryClient.invalidateQueries({ queryKey: ['audit'] });
            queryClient.invalidateQueries({ queryKey: ['catalog'] });
            queryClient.invalidateQueries({ queryKey: ['missing'] });
            queryClient.invalidateQueries({ queryKey: ['radar'] });
            queryClient.invalidateQueries({ queryKey: ['stats'] });
          } else if (msg.type === 'library_updated') {
            clearStreamSearchCache();
            queryClient.invalidateQueries({ queryKey: ['library'] });
            queryClient.invalidateQueries({ queryKey: ['catalog'] });
            queryClient.invalidateQueries({ queryKey: ['missing'] });
            queryClient.invalidateQueries({ queryKey: ['radar'] });
            queryClient.invalidateQueries({ queryKey: ['audit'] });
            queryClient.invalidateQueries({ queryKey: ['stats'] });
          } else if (msg.type === 'transfer_update') {
            const d = msg.data as {
              id?: string;
              status?: DownloadJob['status'];
              progress?: number;
              speed_bps?: number;
              chosen_peer?: string | null;
              error_msg?: string | null;
            };
            let found = false;
            let statusChanged = false;
            if (d?.id) {
              queryClient.setQueryData<DownloadJob[]>(['downloads'], (prev) => {
                if (!prev) return prev;
                return prev.map((j) => {
                  if (j.id !== d.id) return j;
                  found = true;
                  if (d.status && d.status !== j.status) statusChanged = true;
                  return {
                    ...j,
                    ...(d.status ? { status: d.status } : {}),
                    ...(typeof d.progress === 'number' ? { progress: d.progress } : {}),
                    ...(typeof d.speed_bps === 'number' ? { speed_bps: d.speed_bps } : {}),
                    ...(d.chosen_peer !== undefined && d.chosen_peer !== null
                      ? { chosen_peer: d.chosen_peer }
                      : {}),
                    ...(d.error_msg !== undefined ? { error_msg: d.error_msg } : {}),
                  };
                });
              });
            }
            if (!found || statusChanged) {
              queryClient.invalidateQueries({ queryKey: ['downloads'] });
            }
            if (d?.status === 'completed') {
              queryClient.invalidateQueries({ queryKey: ['library'] });
              queryClient.invalidateQueries({ queryKey: ['catalog'] });
              queryClient.invalidateQueries({ queryKey: ['missing'] });
              queryClient.invalidateQueries({ queryKey: ['audit'] });
              queryClient.invalidateQueries({ queryKey: ['stats'] });
            }
          } else if (msg.type === 'job_updated') {
            queryClient.invalidateQueries({ queryKey: ['downloads'] });
          } else if (msg.type === 'import_complete') {
            clearStreamSearchCache();
            const jobId = (msg.data as { id?: string } | undefined)?.id;
            const settings = queryClient.getQueryData<AppSettings>(['settings']);
            const notifLevel = useUiPrefsStore.getState().notificationLevel;
            if (
              !isNativeMobile() &&
              notifLevel === 'all' &&
              settings?.desktop_notifications_on_import &&
              typeof Notification !== 'undefined' &&
              Notification.permission === 'granted'
            ) {
              const jobs = queryClient.getQueryData<DownloadJob[]>(['downloads']);
              const job = jobId ? jobs?.find((j) => j.id === jobId) : undefined;
              if (job) {
                try {
                  new Notification(`Crate · Imported ${job.target_track}`, {
                    body: `${job.target_artist}${job.target_album ? ` — ${job.target_album}` : ''}`,
                  });
                } catch {
                  // ignore notification errors
                }
              }
            }
            queryClient.invalidateQueries({ queryKey: ['downloads'] });
            queryClient.invalidateQueries({ queryKey: ['library'] });
            queryClient.invalidateQueries({ queryKey: ['catalog'] });
            queryClient.invalidateQueries({ queryKey: ['missing'] });
            queryClient.invalidateQueries({ queryKey: ['audit'] });
            queryClient.invalidateQueries({ queryKey: ['stats'] });
          } else if (msg.type === 'slskd_status') {
            queryClient.invalidateQueries({ queryKey: ['slskd'] });
            queryClient.invalidateQueries({ queryKey: ['soulseek-health'] });
          } else if (msg.type === 'integrity_sweep_progress') {
            const sweep = msg.data as IntegritySweepStatus | undefined;
            if (sweep) {
              const prev = useRealtimeStore.getState().integritySweep;
              useRealtimeStore.getState().setIntegritySweep(sweep);
              if (!sweep.running && (prev?.running || sweep.finished_at != null)) {
                queryClient.invalidateQueries({ queryKey: ['audit'] });
                queryClient.invalidateQueries({ queryKey: ['library'] });
                const bad =
                  (sweep.corrupt_count ?? 0) +
                  (sweep.md5_mismatch_count ?? 0) +
                  (sweep.truncated_count ?? 0);
                if (sweep.cancelled) {
                  useDownloadsUiStore.getState().pushToast({
                    title: 'Integrity sweep cancelled',
                    subtitle: `Checked ${sweep.processed.toLocaleString()} of ${sweep.total.toLocaleString()} tracks`,
                    tone: 'default',
                  });
                } else if (bad > 0) {
                  useDownloadsUiStore.getState().pushToast({
                    title: `Found ${bad.toLocaleString()} corrupted track${bad === 1 ? '' : 's'}`,
                    subtitle: `Verified ${sweep.processed.toLocaleString()} lossless tracks`,
                    tone: 'error',
                  });
                } else {
                  useDownloadsUiStore.getState().pushToast({
                    title: `Verified ${sweep.processed.toLocaleString()} lossless tracks · 0 corrupt`,
                    subtitle: 'All checked files passed integrity verification',
                    tone: 'success',
                  });
                }
              }
            }
          } else if (msg.type === 'swap_rolled_back') {
            const d = msg.data as
              | {
                  reason?: string;
                  filename?: string;
                  shadow_banned?: boolean;
                }
              | undefined;
            const detail = d?.reason
              ? `${d.reason}. Moved to .trash/ — original track and lyrics kept safe.`
              : 'Candidate failed verification and was moved to .trash/. Original track and lyrics kept safe.';
            useDownloadsUiStore.getState().pushToast({
              title: 'Downloaded candidate rejected & rolled back',
              subtitle: detail,
              tone: 'default',
            });
            queryClient.invalidateQueries({ queryKey: ['downloads'] });
            queryClient.invalidateQueries({ queryKey: ['audit'] });
            queryClient.invalidateQueries({ queryKey: ['library'] });
            queryClient.invalidateQueries({ queryKey: ['peers'] });
          } else if (msg.type === 'master_ceiling_updated') {
            queryClient.invalidateQueries({ queryKey: ['audit'] });
            queryClient.invalidateQueries({ queryKey: ['library'] });
          } else if (msg.type === 'radar_new_drops') {
            queryClient.invalidateQueries({ queryKey: ['radar'] });
          } else if (msg.type === 'catalog_artist_refreshed') {
            const d = msg.data as
              | {
                  provider?: string;
                  id?: string;
                  artist_name?: string;
                  added_count?: number;
                }
              | undefined;
            const provider = d?.provider?.trim().toLowerCase();
            const id = d?.id?.trim().toLowerCase();
            if (provider && id) {
              void queryClient.invalidateQueries({
                queryKey: ['catalog', 'artist', provider, id],
                refetchType: 'active',
              });
            } else {
              void queryClient.invalidateQueries({
                queryKey: ['catalog', 'artist'],
                refetchType: 'active',
              });
            }
          } else if (msg.type === 'updater_progress') {
            useUpdaterStore.getState().applyProgress((msg.data ?? {}) as UpdaterProgressEvent);
          } else if (msg.type === 'window_state') {
            const max = (msg.data as { maximized?: boolean } | undefined)?.maximized;
            if (typeof max === 'boolean') {
              useRealtimeStore.getState().setWindowMaximized(max);
            }
          } else if (msg.type === 'remote_player_state') {
            useRemotePlayerStore.getState().setRemoteState(msg.data as RemotePlayerState);
          } else if (msg.type === 'remote_player_command') {
            useRemotePlayerStore.getState().receiveCommand(msg.data as RemotePlayerCommandEvent);
          }
        } catch {
          // ignore malformed messages
        }
      };
    };

    connect();
    return () => {
      alive = false;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      const closing = currentWs;
      currentWs = null;
      closing?.close();
    };
  }, [enabled, hydrated, serverBaseUrl, authToken, authError, queryClient]);
}
