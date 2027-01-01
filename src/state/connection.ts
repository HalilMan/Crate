import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { create } from 'zustand';
import { invalidateArtworkColorForAlbum } from '../lib/artworkColor';

const STORAGE_KEY = 'crate.remote.connection.v1';

interface CoverVersionState {
  versions: Record<number, number>;
  bump: (albumId: number) => void;
}

export const useCoverVersionStore = create<CoverVersionState>((set) => ({
  versions: {},
  bump: (albumId) =>
    set((s) => ({
      versions: { ...s.versions, [albumId]: (s.versions[albumId] ?? 0) + 1 },
    })),
}));

export function bumpAlbumCoverVersion(albumId: number): void {
  invalidateArtworkColorForAlbum(albumId);
  useCoverVersionStore.getState().bump(albumId);
}

export function useCoverVersion(albumId: number | null | undefined): number {
  return useCoverVersionStore((s) => (albumId != null ? (s.versions[albumId] ?? 0) : 0));
}

export function albumArtworkUrl(albumId: number, size?: number): string {
  const ver = useCoverVersionStore.getState().versions[albumId] ?? 0;
  const params = new URLSearchParams();
  if (size) params.set('size', String(size));
  if (ver > 0) params.set('v', String(ver));
  const qs = params.toString();
  return mediaUrl(`/api/v1/artwork/album/${albumId}${qs ? `?${qs}` : ''}`) ?? '';
}

export type PcStatus = 'unknown' | 'online' | 'offline';

export function isNativeMobile(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

export function isLocalDesktopHost(): boolean {
  if (isNativeMobile()) return false;
  if (typeof window === 'undefined') return true;
  const host = window.location.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === 'tauri.localhost' || host === '';
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(127\.|10\.|192\.168\.|100\.|localhost\b)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return `https://${trimmed}`;
}

interface PersistedConnection {
  serverBaseUrl: string;
  authToken: string | null;
}

function readLocalStorageConnection(): PersistedConnection {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { serverBaseUrl: '', authToken: null };
    const parsed = JSON.parse(raw) as Partial<PersistedConnection>;
    return {
      serverBaseUrl: typeof parsed.serverBaseUrl === 'string' ? normalizeBaseUrl(parsed.serverBaseUrl) : '',
      authToken: typeof parsed.authToken === 'string' && parsed.authToken.trim() ? parsed.authToken.trim() : null,
    };
  } catch {
    return { serverBaseUrl: '', authToken: null };
  }
}

async function writePersistedConnection(data: PersistedConnection): Promise<void> {
  const json = JSON.stringify(data);
  try {
    localStorage.setItem(STORAGE_KEY, json);
  } catch {
    // ignore web storage quota issues
  }
  if (isNativeMobile()) {
    try {
      await Preferences.set({ key: STORAGE_KEY, value: json });
    } catch {
      // ignore
    }
  }
}

interface ConnectionState {
  hydrated: boolean;
  serverBaseUrl: string;
  authToken: string | null;
  mediaTicket: string | null;
  mediaTicketExpiresAt: number | null;
  pcStatus: PcStatus;
  lastOnlineAt: number | null;
  authError: boolean;
  appVersion: string | null;
  hydrate: () => Promise<void>;
  setConnection: (url: string, token: string | null) => Promise<void>;
  clearConnection: () => Promise<void>;
  refreshMediaTicket: () => Promise<string | null>;
  setAuthError: (v: boolean) => void;
  setPcStatus: (status: PcStatus, appVersion?: string | null) => void;
  checkHealth: () => Promise<boolean>;
}

const initialLocal = readLocalStorageConnection();
const desktopInitial = isLocalDesktopHost();
let inflightMediaTicket: Promise<string | null> | null = null;

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  hydrated: !isNativeMobile(),
  serverBaseUrl: desktopInitial
    ? ''
    : initialLocal.serverBaseUrl || (typeof window !== 'undefined' ? window.location.origin : ''),
  authToken: desktopInitial ? null : initialLocal.authToken,
  mediaTicket: null,
  mediaTicketExpiresAt: null,
  pcStatus: desktopInitial ? 'online' : 'unknown',
  lastOnlineAt: null,
  authError: false,
  appVersion: null,

  hydrate: async () => {
    if (get().hydrated) return;
    if (isNativeMobile()) {
      try {
        const res = await Preferences.get({ key: STORAGE_KEY });
        if (res.value) {
          const parsed = JSON.parse(res.value) as Partial<PersistedConnection>;
          const url = typeof parsed.serverBaseUrl === 'string' ? normalizeBaseUrl(parsed.serverBaseUrl) : '';
          const tok = typeof parsed.authToken === 'string' && parsed.authToken.trim() ? parsed.authToken.trim() : null;
          set({
            hydrated: true,
            serverBaseUrl: url,
            authToken: tok,
            mediaTicket: null,
            mediaTicketExpiresAt: null,
          });
          return;
        }
      } catch {
        // fallback to localStorage below
      }
    }
    const ls = readLocalStorageConnection();
    set({
      hydrated: true,
      serverBaseUrl:
        desktopInitial
          ? ''
          : ls.serverBaseUrl || (!isNativeMobile() && typeof window !== 'undefined' ? window.location.origin : ''),
      authToken: desktopInitial ? null : ls.authToken,
      mediaTicket: null,
      mediaTicketExpiresAt: null,
    });
  },

  setConnection: async (rawUrl, rawToken) => {
    const serverBaseUrl = normalizeBaseUrl(rawUrl);
    const authToken = rawToken && rawToken.trim() ? rawToken.trim() : null;
    await writePersistedConnection({ serverBaseUrl, authToken });
    set({
      hydrated: true,
      serverBaseUrl,
      authToken,
      mediaTicket: null,
      mediaTicketExpiresAt: null,
      authError: false,
      pcStatus: 'unknown',
    });
    if (authToken) {
      void get().refreshMediaTicket();
    }
  },

  clearConnection: async () => {
    await writePersistedConnection({ serverBaseUrl: '', authToken: null });
    set({
      hydrated: true,
      serverBaseUrl: '',
      authToken: null,
      mediaTicket: null,
      mediaTicketExpiresAt: null,
      authError: false,
      pcStatus: 'unknown',
      lastOnlineAt: null,
    });
  },

  refreshMediaTicket: async () => {
    const { serverBaseUrl, authToken } = get();
    if (!authToken) {
      if (get().mediaTicket !== null) {
        set({ mediaTicket: null, mediaTicketExpiresAt: null });
      }
      return null;
    }
    if (inflightMediaTicket) {
      return inflightMediaTicket;
    }
    const task = (async () => {
      const target = serverBaseUrl
        ? `${serverBaseUrl}/api/v1/auth/media-ticket`
        : '/api/v1/auth/media-ticket';
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch(target, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${authToken}`,
            'X-Crate-Client': '1',
            'Content-Type': 'application/json',
          },
          signal: ctrl.signal,
          cache: 'no-store',
        });
        if (res.status === 401) {
          set({ authError: true, mediaTicket: null, mediaTicketExpiresAt: null });
          return null;
        }
        if (!res.ok) {
          return get().mediaTicket;
        }
        const data = (await res.json().catch(() => null)) as {
          ticket?: string;
          expires_in_secs?: number;
        } | null;
        const ticket = typeof data?.ticket === 'string' && data.ticket.trim() ? data.ticket.trim() : null;
        if (!ticket) return get().mediaTicket;
        const ttlMs = Math.max(60, Number(data?.expires_in_secs) || 900) * 1000;
        // Ignore stale response if authToken changed mid-flight
        if (get().authToken !== authToken) return null;
        set({
          mediaTicket: ticket,
          mediaTicketExpiresAt: Date.now() + ttlMs,
        });
        return ticket;
      } catch {
        return get().mediaTicket;
      } finally {
        window.clearTimeout(timer);
        inflightMediaTicket = null;
      }
    })();
    inflightMediaTicket = task;
    return task;
  },

  setAuthError: (authError) => set({ authError }),

  setPcStatus: (pcStatus, appVersion) =>
    set((s) => ({
      pcStatus,
      ...(pcStatus === 'online' ? { lastOnlineAt: Date.now(), authError: false } : {}),
      ...(appVersion !== undefined ? { appVersion } : s.appVersion !== undefined ? {} : {}),
    })),

  checkHealth: async () => {
    const { serverBaseUrl, authToken, mediaTicket, mediaTicketExpiresAt } = get();
    if (isNativeMobile() && !serverBaseUrl) {
      set({ pcStatus: 'offline' });
      return false;
    }
    const target = `${serverBaseUrl}/api/v1/health`;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 4500);
    try {
      const res = await fetch(target, {
        method: 'GET',
        signal: ctrl.signal,
        cache: 'no-store',
      });
      if (!res.ok) {
        set({ pcStatus: 'offline' });
        return false;
      }
      const data = (await res.json().catch(() => null)) as { ok?: boolean; version?: string } | null;
      if (data?.ok) {
        if (
          authToken &&
          (!mediaTicket || !mediaTicketExpiresAt || mediaTicketExpiresAt - Date.now() < 5 * 60 * 1000)
        ) {
          await get().refreshMediaTicket();
        }
        set({
          pcStatus: 'online',
          lastOnlineAt: Date.now(),
          appVersion: data.version ?? null,
        });
        return true;
      }
      set({ pcStatus: 'offline' });
      return false;
    } catch {
      set({ pcStatus: 'offline' });
      return false;
    } finally {
      window.clearTimeout(timer);
    }
  },
}));

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const { serverBaseUrl } = useConnectionStore.getState();
  if (!serverBaseUrl) return path;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${serverBaseUrl}${normalizedPath}`;
}

export function mediaUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  if (
    path.startsWith('http://') ||
    path.startsWith('https://') ||
    path.startsWith('data:') ||
    path.startsWith('blob:')
  ) {
    return path;
  }
  const { serverBaseUrl, authToken, mediaTicket } = useConnectionStore.getState();
  let normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const albumMatch = normalizedPath.match(/^\/api\/v1\/artwork\/album\/(\d+)(?:[?#]|$)/);
  if (albumMatch && !/[?&]v=/.test(normalizedPath)) {
    const albumId = Number.parseInt(albumMatch[1], 10);
    const ver = useCoverVersionStore.getState().versions[albumId] ?? 0;
    if (ver > 0) {
      const vSep = normalizedPath.includes('?') ? '&' : '?';
      normalizedPath = `${normalizedPath}${vSep}v=${ver}`;
    }
  }
  const full = serverBaseUrl ? `${serverBaseUrl}${normalizedPath}` : normalizedPath;
  if (!authToken) return full;
  if (!mediaTicket) {
    void useConnectionStore.getState().refreshMediaTicket();
    return full;
  }
  const sep = full.includes('?') ? '&' : '?';
  return `${full}${sep}ticket=${encodeURIComponent(mediaTicket)}`;
}

export function wsUrl(): string | null {
  const { serverBaseUrl } = useConnectionStore.getState();
  if (isNativeMobile() && !serverBaseUrl) return null;

  let base: string;
  if (serverBaseUrl) {
    if (serverBaseUrl.startsWith('https://')) {
      base = `wss://${serverBaseUrl.slice('https://'.length)}/ws`;
    } else if (serverBaseUrl.startsWith('http://')) {
      base = `ws://${serverBaseUrl.slice('http://'.length)}/ws`;
    } else {
      base = `wss://${serverBaseUrl}/ws`;
    }
  } else {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    base = `${proto}//${window.location.host}/ws`;
  }

  const params = new URLSearchParams();
  params.set('device', isNativeMobile() ? 'mobile' : 'desktop');
  return `${base}?${params.toString()}`;
}

export function wsProtocols(): string[] | undefined {
  const { authToken } = useConnectionStore.getState();
  const trimmed = authToken?.trim();
  if (!trimmed) return undefined;
  return ['crate-auth', trimmed];
}

export function getAuthHeaders(): Record<string, string> {
  const { authToken } = useConnectionStore.getState();
  if (!authToken) return {};
  return { Authorization: `Bearer ${authToken}` };
}
