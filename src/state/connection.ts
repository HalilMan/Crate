import { Capacitor, registerPlugin } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { create } from 'zustand';
import { invalidateArtworkColorForAlbum } from '../lib/artworkColor';
import {
  isLocalOrPrivateHost,
  normalizeBaseUrl,
  PUBLIC_HTTP_ERROR,
  validateServerBaseUrl,
  type ServerUrlValidationResult,
} from '../lib/connectionSecurity';

export {
  isLocalOrPrivateHost,
  normalizeBaseUrl,
  PUBLIC_HTTP_ERROR,
  validateServerBaseUrl,
  type ServerUrlValidationResult,
};

const STORAGE_KEY = 'crate.remote.connection.v1';
const SECURE_TOKEN_KEY = 'crate.remote.auth_token.v1';

interface SecureTokenNativePlugin {
  get(options: { key: string }): Promise<{ value: string | null }>;
  set(options: { key: string; value: string }): Promise<void>;
  remove(options: { key: string }): Promise<void>;
}

const SecureToken = registerPlugin<SecureTokenNativePlugin>('SecureToken');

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

interface PersistedConnection {
  serverBaseUrl: string;
  authToken?: string | null;
}

function readLocalStorageConnection(): { serverBaseUrl: string; authToken: string | null } {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { serverBaseUrl: '', authToken: null };
    const parsed = JSON.parse(raw) as Partial<PersistedConnection>;
    return {
      serverBaseUrl:
        typeof parsed.serverBaseUrl === 'string' ? normalizeBaseUrl(parsed.serverBaseUrl) : '',
      authToken:
        typeof parsed.authToken === 'string' && parsed.authToken.trim()
          ? parsed.authToken.trim()
          : null,
    };
  } catch {
    return { serverBaseUrl: '', authToken: null };
  }
}

async function readNativeSecureToken(): Promise<string | null> {
  if (!isNativeMobile()) return null;
  try {
    const res = await SecureToken.get({ key: SECURE_TOKEN_KEY });
    return typeof res?.value === 'string' && res.value.trim() ? res.value.trim() : null;
  } catch {
    return null;
  }
}

async function writeNativeSecureToken(token: string | null): Promise<boolean> {
  if (!isNativeMobile()) return false;
  try {
    if (token) {
      await SecureToken.set({ key: SECURE_TOKEN_KEY, value: token });
    } else {
      await SecureToken.remove({ key: SECURE_TOKEN_KEY });
    }
    return true;
  } catch {
    return false;
  }
}

async function writePersistedConnection(data: {
  serverBaseUrl: string;
  authToken: string | null;
}): Promise<void> {
  if (isNativeMobile()) {
    await writeNativeSecureToken(data.authToken);
    // Keep non-secret serverBaseUrl in localStorage & Preferences; never persist Bearer token in plaintext on native Android.
    const nonSecretJson = JSON.stringify({ serverBaseUrl: data.serverBaseUrl });
    try {
      localStorage.setItem(STORAGE_KEY, nonSecretJson);
    } catch {
      // ignore web storage quota issues
    }
    try {
      await Preferences.set({ key: STORAGE_KEY, value: nonSecretJson });
    } catch {
      // ignore
    }
    return;
  }

  const json = JSON.stringify(data);
  try {
    localStorage.setItem(STORAGE_KEY, json);
  } catch {
    // ignore web storage quota issues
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
const nativeInitial = isNativeMobile();
let inflightMediaTicket: Promise<string | null> | null = null;
let inflightHydrate: Promise<void> | null = null;

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  hydrated: !nativeInitial,
  serverBaseUrl: desktopInitial
    ? ''
    : initialLocal.serverBaseUrl || (!nativeInitial && typeof window !== 'undefined' ? window.location.origin : ''),
  authToken: desktopInitial || nativeInitial ? null : initialLocal.authToken,
  mediaTicket: null,
  mediaTicketExpiresAt: null,
  pcStatus: desktopInitial ? 'online' : 'unknown',
  lastOnlineAt: null,
  authError: false,
  appVersion: null,

  hydrate: async () => {
    if (get().hydrated) return;
    if (inflightHydrate) return inflightHydrate;
    const task = (async () => {
      const ls = readLocalStorageConnection();
      if (isNativeMobile()) {
        let prefUrl = '';
        let prefLegacyToken: string | null = null;
        try {
          const res = await Preferences.get({ key: STORAGE_KEY });
          if (res.value) {
            const parsed = JSON.parse(res.value) as Partial<PersistedConnection>;
            prefUrl =
              typeof parsed.serverBaseUrl === 'string' ? normalizeBaseUrl(parsed.serverBaseUrl) : '';
            prefLegacyToken =
              typeof parsed.authToken === 'string' && parsed.authToken.trim()
                ? parsed.authToken.trim()
                : null;
          }
        } catch {
          // ignore preferences read errors
        }

        const resolvedUrl = prefUrl || ls.serverBaseUrl || '';
        const legacyToken = prefLegacyToken || ls.authToken || null;
        let secureToken = await readNativeSecureToken();

        // One-time seamless migration from legacy plaintext storage into AndroidKeyStore
        if (!secureToken && legacyToken) {
          const migrated = await writeNativeSecureToken(legacyToken);
          secureToken = legacyToken;
          if (migrated) {
            const nonSecretJson = JSON.stringify({ serverBaseUrl: resolvedUrl });
            try {
              localStorage.setItem(STORAGE_KEY, nonSecretJson);
            } catch {
              // ignore
            }
            try {
              await Preferences.set({ key: STORAGE_KEY, value: nonSecretJson });
            } catch {
              // ignore
            }
          }
        } else if (secureToken && (ls.authToken || prefLegacyToken)) {
          // Scrub any lingering legacy plaintext token once Keystore holds it
          const nonSecretJson = JSON.stringify({ serverBaseUrl: resolvedUrl });
          try {
            localStorage.setItem(STORAGE_KEY, nonSecretJson);
          } catch {
            // ignore
          }
          try {
            await Preferences.set({ key: STORAGE_KEY, value: nonSecretJson });
          } catch {
            // ignore
          }
        }

        set({
          hydrated: true,
          serverBaseUrl: resolvedUrl,
          authToken: secureToken,
          mediaTicket: null,
          mediaTicketExpiresAt: null,
          authError: false,
        });
        return;
      }

      set({
        hydrated: true,
        serverBaseUrl:
          desktopInitial
            ? ''
            : ls.serverBaseUrl || (typeof window !== 'undefined' ? window.location.origin : ''),
        authToken: desktopInitial ? null : ls.authToken,
        mediaTicket: null,
        mediaTicketExpiresAt: null,
      });
    })();
    inflightHydrate = task;
    try {
      await task;
    } finally {
      inflightHydrate = null;
    }
  },

  setConnection: async (rawUrl, rawToken) => {
    const trimmedUrl = rawUrl.trim();
    let serverBaseUrl = '';
    if (trimmedUrl) {
      const validated = validateServerBaseUrl(trimmedUrl);
      if (!validated.ok) {
        throw new Error(validated.error);
      }
      serverBaseUrl = validated.url;
    }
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
