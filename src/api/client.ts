import {
  apiUrl,
  getAuthHeaders,
  useConnectionStore,
  validateServerBaseUrl,
} from '../state/connection';
import type {
  AlbumPairsResponse,
  AppSettings,
  ArtistStreamChunk,
  AuditSummary,
  BatchTagsResponse,
  BatchTrashResponse,
  ByokListResponse,
  ByokProviderId,
  ByokProviderStatus,
  ByokTestResult,
  CatalogAlbumDetail,
  CatalogArtistDetail,
  CatalogArtistResult,
  CatalogOverrideRequest,
  CatalogOverrideResponse,
  CatalogSearchResponse,
  ClearMediaCacheResult,
  EmptyTrashResponse,
  TrashStatsResponse,
  DeleteCatalogOverrideResponse,
  DiagnosticReportResponse,
  DownloadJob,
  DuplicateResolutionItem,
  DuplicateResolveResult,
  DuplicateScanStatus,
  DuplicatesResponse,
  ExploreResponse,
  ForensicsReport,
  GenreAliasEntry,
  HomeRecommendationsResponse,
  IntegritySweepStatus,
  JobCandidatesResponse,
  LibraryShelvesResponse,
  LibraryStats,
  LibraryTrackSort,
  LocalAlbum,
  LocalAlbumSummary,
  LocalArtist,
  LocalTrack,
  MediaCacheStats,
  MissingDiagnosticsResponse,
  MissingScanResponse,
  OnboardingDetectResponse,
  PeerReputationItem,
  PlayEventPayload,
  QuickDigResponse,
  RemotePlayerCommandPayload,
  RemotePlayerReportPayload,
  RemotePlayerState,
  ResolvedCatalogPreview,
  ResolvedLiveMedia,
  RestoreBackupResponse,
  PlaylistImportResponse,
  RadarResponse,
  RemotePairingInfo,
  SearchAffinityResponse,
  SearchStreamChunk,
  ShareHealthResponse,
  SlskdStatus,
  SortDirection,
  SoulseekSearchResponse,
  StatsExportFormat,
  StatsOverviewResponse,
  StatsRange,
  TrackPageResponse,
  UndoResult,
  UpdaterCheckResponse,
} from './types';

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(path), {
    ...init,
    headers: {
      ...getAuthHeaders(),
      'X-Crate-Client': '1',
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 401 && useConnectionStore.getState().hydrated) {
    useConnectionStore.getState().setAuthError(true);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(text || `HTTP ${res.status}`);
  }
  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

export async function testRemoteConnection(
  rawUrl: string,
  rawToken: string,
): Promise<{ ok: boolean; version?: string; error?: string }> {
  const validated = validateServerBaseUrl(rawUrl);
  if (!validated.ok) return { ok: false, error: validated.error };
  const base = validated.url;
  const token = rawToken.trim();
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 7000);
  try {
    const healthRes = await fetch(`${base}/api/v1/health`, {
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!healthRes.ok) {
      return { ok: false, error: `PC unreachable (HTTP ${healthRes.status})` };
    }
    const healthJson = (await healthRes.json().catch(() => null)) as {
      ok?: boolean;
      version?: string;
    } | null;
    if (!healthJson?.ok) {
      return { ok: false, error: 'Unexpected response from /api/v1/health' };
    }

    const authRes = await fetch(`${base}/api/v1/settings`, {
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'X-Crate-Client': '1',
        'Content-Type': 'application/json',
      },
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (authRes.status === 401) {
      return { ok: false, error: 'Invalid access token (401 Unauthorized)' };
    }
    if (authRes.status === 403) {
      return { ok: false, error: 'Remote access is disabled on Crate desktop' };
    }
    if (!authRes.ok) {
      return { ok: false, error: `Auth check failed (HTTP ${authRes.status})` };
    }
    return { ok: true, version: healthJson.version };
  } catch (err) {
    const msg = (err as Error).name === 'AbortError'
      ? 'Connection timed out (is PC awake & Caddy running?)'
      : (err as Error).message || 'Network error';
    return { ok: false, error: msg };
  } finally {
    window.clearTimeout(timer);
  }
}

export interface EnqueueTrackInput {
  target_artist: string;
  target_album: string;
  target_track: string;
  target_track_number?: number | null;
  target_disc_number?: number | null;
  target_duration_ms?: number | null;
  target_isrc?: string | null;
  catalog_album_id?: string | null;
  catalog_track_id?: string | null;
  cover_url?: string | null;
  replace_local_track_id?: number | null;
  preferred_peer?: string | null;
  preferred_remote_path?: string | null;
  require_selection?: boolean;
}

const GENERIC_ARTIST_NAMES = new Set([
  'various artists',
  'various',
  'va',
  'unknown artist',
  'unknown',
  'soundtrack',
  'original soundtrack',
  'ost',
  'artist',
  'none',
  'untitled',
]);

export function normalizeArtistMatchName(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function stripLeadingThe(norm: string): string {
  return norm.startsWith('the ') ? norm.slice(4).trim() : norm;
}

export function pickMatchingCatalogArtist(
  queryName: string,
  candidates: CatalogArtistResult[],
  localArtistId?: number | null,
): CatalogArtistResult | null {
  const trimmed = queryName.trim();
  const normQuery = normalizeArtistMatchName(trimmed);
  if (!normQuery || normQuery.length < 2 || GENERIC_ARTIST_NAMES.has(normQuery)) {
    return null;
  }

  // 1. Direct local_artist_id link returned by backend
  if (localArtistId != null) {
    const linked = candidates.find((c) => c.local_artist_id === localArtistId);
    if (linked) return linked;
  }

  const preferProvider = (matches: CatalogArtistResult[]): CatalogArtistResult =>
    matches.find((m) => m.provider === 'deezer') ?? matches[0]!;

  // 2. Exact case-insensitive match
  const lowerQuery = trimmed.toLowerCase();
  const exactRaw = candidates.filter((c) => c.name.trim().toLowerCase() === lowerQuery);
  if (exactRaw.length > 0) return preferProvider(exactRaw);

  // 3. Exact normalized match (diacritics, punctuation, & vs and)
  const exactNorm = candidates.filter(
    (c) => normalizeArtistMatchName(c.name) === normQuery,
  );
  if (exactNorm.length > 0) return preferProvider(exactNorm);

  // 4. Leading "The " difference on sufficiently specific names (>= 4 chars core)
  const coreQuery = stripLeadingThe(normQuery);
  if (coreQuery.length >= 4 && !GENERIC_ARTIST_NAMES.has(coreQuery)) {
    const exactCore = candidates.filter((c) => {
      const cNorm = normalizeArtistMatchName(c.name);
      return cNorm.length > 0 && stripLeadingThe(cNorm) === coreQuery;
    });
    if (exactCore.length > 0) return preferProvider(exactCore);
  }

  return null;
}

export const api = {
  // Library
  getLibraryStats: () => apiFetch<LibraryStats>('/api/v1/library/stats'),
  triggerLibraryScan: () => apiFetch<{ started: boolean }>('/api/v1/library/scan', { method: 'POST' }),
  getArtists: (q?: string) =>
    apiFetch<LocalArtist[]>(`/api/v1/library/artists${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  getAlbums: (opts?: {
    q?: string;
    sort?: 'recent' | 'alpha' | 'year' | 'incomplete';
    limit?: number;
  }) => {
    const params = new URLSearchParams();
    if (opts?.q && opts.q.trim()) params.set('q', opts.q.trim());
    if (opts?.sort) params.set('sort', opts.sort);
    if (opts?.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return apiFetch<LocalAlbumSummary[]>(`/api/v1/library/albums${qs ? `?${qs}` : ''}`);
  },
  getArtistDetail: (id: number) =>
    apiFetch<{ artist: LocalArtist; albums: LocalAlbum[] }>(`/api/v1/library/artists/${id}`),
  patchArtist: (id: number, body: { track_discography?: boolean; is_local_only?: boolean }) =>
    apiFetch<LocalArtist>(`/api/v1/library/artists/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  followCatalogArtist: (body: {
    provider: string;
    catalog_id: string;
    name: string;
    image_url?: string | null;
    track_discography: boolean;
  }) =>
    apiFetch<LocalArtist>('/api/v1/library/artists/follow', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getAlbumDetail: (id: number) =>
    apiFetch<{ album: LocalAlbum; tracks: LocalTrack[] }>(`/api/v1/library/albums/${id}`),
  getAlbumPairs: (id: number) =>
    apiFetch<AlbumPairsResponse>(`/api/v1/library/albums/${id}/pairs`),
  addAlbumPair: (id: number, pairedAlbumId: number) =>
    apiFetch<AlbumPairsResponse>(`/api/v1/library/albums/${id}/pairs`, {
      method: 'POST',
      body: JSON.stringify({ paired_album_id: pairedAlbumId }),
    }),
  removeAlbumPair: (id: number, otherId: number) =>
    apiFetch<AlbumPairsResponse>(`/api/v1/library/albums/${id}/pairs/${otherId}`, {
      method: 'DELETE',
    }),
  searchLocalTracks: (q: string) =>
    apiFetch<LocalTrack[]>(`/api/v1/library/tracks?q=${encodeURIComponent(q)}`),
  getTracksPage: (opts?: {
    sort?: LibraryTrackSort;
    dir?: SortDirection;
    cursor?: string | null;
    limit?: number;
    q?: string;
    missing_cover?: boolean;
    year_min?: number;
    year_max?: number;
  }) => {
    const params = new URLSearchParams();
    if (opts?.sort) params.set('sort', opts.sort);
    if (opts?.dir) params.set('dir', opts.dir);
    if (opts?.cursor) params.set('cursor', opts.cursor);
    if (opts?.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    if (opts?.q && opts.q.trim()) params.set('q', opts.q.trim());
    if (opts?.missing_cover) params.set('missing_cover', 'true');
    if (opts?.year_min != null) params.set('year_min', String(opts.year_min));
    if (opts?.year_max != null) params.set('year_max', String(opts.year_max));
    const qs = params.toString();
    return apiFetch<TrackPageResponse>(`/api/v1/library/tracks/page${qs ? `?${qs}` : ''}`);
  },
  getLibraryShelves: () => apiFetch<LibraryShelvesResponse>('/api/v1/library/shelves'),
  startDuplicatesScan: () =>
    apiFetch<{ started: boolean; already_running: boolean; status: DuplicateScanStatus }>(
      '/api/v1/library/duplicates/scan',
      { method: 'POST' },
    ),
  getDuplicates: () => apiFetch<DuplicatesResponse>('/api/v1/library/duplicates'),
  resolveDuplicates: (body: { resolutions: DuplicateResolutionItem[]; dry_run?: boolean }) =>
    apiFetch<DuplicateResolveResult>('/api/v1/library/duplicates/resolve', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  undoLibraryAction: (undoId?: string | null) =>
    apiFetch<UndoResult>('/api/v1/library/undo', {
      method: 'POST',
      body: JSON.stringify({ undo_id: undoId ?? null }),
    }),
  batchTrashLibrary: (body: {
    track_ids?: number[];
    album_ids?: number[];
    dry_run?: boolean;
  }) =>
    apiFetch<BatchTrashResponse>('/api/v1/library/batch/trash', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  batchEditTags: (body: {
    track_ids?: number[];
    album_ids?: number[];
    genre?: string | null;
    year?: number | null;
    album_artist?: string | null;
    dry_run?: boolean;
  }) =>
    apiFetch<BatchTagsResponse>('/api/v1/library/batch/tags', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  revealInExplorer: (body: { album_id?: number; track_id?: number }) =>
    apiFetch<{ ok: boolean; path?: string }>('/api/v1/library/reveal', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  openExternalUrl: (url: string) =>
    apiFetch<{ ok: boolean; url: string }>('/api/v1/system/open-url', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  fixAlbumCover: (albumId: number) =>
    apiFetch<{ ok: boolean; cover_path: string; cover_url: string }>(
      `/api/v1/library/albums/${albumId}/fix-cover`,
      { method: 'POST' },
    ),

  // Catalog ("what he meant to write")
  searchCatalog: (q: string, refresh = false) =>
    apiFetch<CatalogSearchResponse>(
      `/api/v1/catalog/search?q=${encodeURIComponent(q)}${refresh ? '&refresh=true' : ''}`,
    ),
  getSearchAffinity: () =>
    apiFetch<SearchAffinityResponse>('/api/v1/catalog/search-affinity'),
  streamCatalogSearch: async (
    q: string,
    onChunk: (chunk: SearchStreamChunk) => void,
    opts?: { signal?: AbortSignal; refresh?: boolean; localOnly?: boolean },
  ): Promise<CatalogSearchResponse | null> => {
    const path = `/api/v1/catalog/search/stream?q=${encodeURIComponent(q)}${opts?.refresh ? '&refresh=true' : ''}${opts?.localOnly ? '&local_only=true' : ''}`;
    const res = await fetch(apiUrl(path), {
      headers: {
        ...getAuthHeaders(),
        Accept: 'application/x-ndjson',
      },
      signal: opts?.signal,
      cache: 'no-store',
    });
    if (res.status === 401) {
      useConnectionStore.getState().setAuthError(true);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(text || `HTTP ${res.status}`);
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('ndjson') && !contentType.includes('json')) {
      const fallback = await api.searchCatalog(q, opts?.refresh ?? false);
      onChunk({
        stage: 'deezer',
        query: fallback.query,
        corrected_query: fallback.corrected_query,
        artists: fallback.artists,
        albums: fallback.albums,
        tracks: fallback.tracks,
        url_intent: fallback.url_intent ?? null,
        done: true,
        elapsed_ms: 0,
      });
      return fallback;
    }

    let latest: CatalogSearchResponse | null = null;
    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const chunk = JSON.parse(trimmed) as SearchStreamChunk;
        latest = {
          query: chunk.query ?? q,
          corrected_query: chunk.corrected_query ?? null,
          artists: Array.isArray(chunk.artists) ? chunk.artists : [],
          albums: Array.isArray(chunk.albums) ? chunk.albums : [],
          tracks: Array.isArray(chunk.tracks) ? chunk.tracks : [],
          url_intent: chunk.url_intent ?? null,
        };
        onChunk(chunk);
      } catch {
        // ignore malformed partial line
      }
    };

    if (!res.body) {
      const text = await res.text();
      for (const line of text.split('\n')) {
        processLine(line);
      }
      return latest;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          processLine(line);
          nl = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        processLine(buffer);
      }
    } finally {
      reader.releaseLock();
    }
    return latest;
  },
  resolveCatalogArtistByName: async (
    artistName: string,
    localArtistId?: number | null,
    refresh = false,
  ): Promise<CatalogArtistResult | null> => {
    const trimmed = artistName.trim();
    const norm = normalizeArtistMatchName(trimmed);
    if (!norm || norm.length < 2 || GENERIC_ARTIST_NAMES.has(norm)) {
      return null;
    }
    const artists = await apiFetch<CatalogArtistResult[]>(
      `/api/v1/catalog/artist/resolve?name=${encodeURIComponent(trimmed)}${refresh ? '&refresh=true' : ''}`,
    );
    return pickMatchingCatalogArtist(trimmed, artists ?? [], localArtistId);
  },
  getCatalogArtist: (provider: string, id: string, includeExtras = false, refresh = false) =>
    apiFetch<CatalogArtistDetail>(
      `/api/v1/catalog/artist/${encodeURIComponent(provider)}/${encodeURIComponent(id)}?include_extras=${includeExtras}${refresh ? '&refresh=true' : ''}`,
    ),
  streamCatalogArtist: async (
    provider: string,
    id: string,
    onChunk: (chunk: ArtistStreamChunk) => void,
    opts?: { signal?: AbortSignal; refresh?: boolean },
  ): Promise<CatalogArtistDetail> => {
    const path = `/api/v1/catalog/artist/${encodeURIComponent(provider)}/${encodeURIComponent(id)}/stream${opts?.refresh ? '?refresh=true' : ''}`;
    let res: Response;
    try {
      res = await fetch(apiUrl(path), {
        headers: {
          ...getAuthHeaders(),
          Accept: 'application/x-ndjson',
        },
        signal: opts?.signal,
        cache: 'no-store',
      });
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      return api.getCatalogArtist(provider, id, true, opts?.refresh ?? false);
    }

    if (res.status === 401) {
      useConnectionStore.getState().setAuthError(true);
    }
    if (!res.ok) {
      if (opts?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return api.getCatalogArtist(provider, id, true, opts?.refresh ?? false);
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('ndjson') && !contentType.includes('json')) {
      const fallback = await api.getCatalogArtist(provider, id, true, opts?.refresh ?? false);
      onChunk({ stage: 'merged', detail: fallback, done: true, elapsed_ms: 0 });
      return fallback;
    }

    let latest: CatalogArtistDetail | null = null;
    let streamError: string | null = null;
    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const chunk = JSON.parse(trimmed) as ArtistStreamChunk;
        if (chunk.detail) {
          latest = chunk.detail;
        }
        if (chunk.error) {
          streamError = chunk.error;
        }
        onChunk(chunk);
      } catch {
        // ignore malformed partial line
      }
    };

    if (!res.body) {
      const text = await res.text();
      for (const line of text.split('\n')) {
        processLine(line);
      }
    } else {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let nl = buffer.indexOf('\n');
          while (nl !== -1) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            processLine(line);
            nl = buffer.indexOf('\n');
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          processLine(buffer);
        }
      } finally {
        reader.releaseLock();
      }
    }

    if (latest) return latest;
    if (streamError) throw new Error(streamError);
    if (opts?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    return api.getCatalogArtist(provider, id, true, opts?.refresh ?? false);
  },
  getCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    refresh = false,
  ) => {
    const params = new URLSearchParams();
    if (localAlbumId) params.set('local_album_id', String(localAlbumId));
    if (refresh) params.set('refresh', 'true');
    const qs = params.toString();
    return apiFetch<CatalogAlbumDetail>(
      `/api/v1/catalog/album/${encodeURIComponent(provider)}/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`,
    );
  },
  importPlaylist: (url: string) =>
    apiFetch<PlaylistImportResponse>('/api/v1/catalog/import-playlist', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  saveCatalogOverride: (body: CatalogOverrideRequest) =>
    apiFetch<CatalogOverrideResponse>('/api/v1/catalog/override', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteCatalogOverride: (params: {
    kind: 'artist' | 'album';
    artist: string;
    album?: string | null;
  }) => {
    const qs = new URLSearchParams();
    qs.set('kind', params.kind);
    qs.set('artist', params.artist);
    if (params.album && params.album.trim()) {
      qs.set('album', params.album.trim());
    }
    return apiFetch<DeleteCatalogOverrideResponse>(`/api/v1/catalog/override?${qs.toString()}`, {
      method: 'DELETE',
    });
  },
  getHomeRecommendations: (refresh = false) =>
    apiFetch<HomeRecommendationsResponse>(
      `/api/v1/catalog/recommendations${refresh ? '?refresh=true' : ''}`,
    ),
  getCatalogExplore: (refresh = false) =>
    apiFetch<ExploreResponse>(
      `/api/v1/catalog/explore${refresh ? '?refresh=true' : ''}`,
    ),
  resolveCatalogPreview: (params: {
    provider?: string | null;
    track_id?: string | null;
    artist: string;
    title: string;
    album?: string | null;
    cached_url?: string | null;
    force_refresh?: boolean;
  }) => {
    const qs = new URLSearchParams();
    if (params.provider) qs.set('provider', params.provider);
    if (params.track_id) qs.set('track_id', params.track_id);
    if (params.artist) qs.set('artist', params.artist);
    if (params.title) qs.set('title', params.title);
    if (params.album) qs.set('album', params.album);
    if (params.cached_url) qs.set('cached_url', params.cached_url);
    if (params.force_refresh) qs.set('force_refresh', 'true');
    return apiFetch<ResolvedCatalogPreview>(`/api/v1/catalog/preview?${qs.toString()}`);
  },
  recordPlayEvent: (payload: PlayEventPayload) =>
    apiFetch<{ ok: boolean; id: number | null }>('/api/v1/telemetry/play', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Remote Player Connect
  getRemotePlayer: () => apiFetch<RemotePlayerState>('/api/v1/player/remote'),
  reportRemotePlayer: (payload: RemotePlayerReportPayload) =>
    apiFetch<RemotePlayerState>('/api/v1/player/remote/report', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  sendRemotePlayerCommand: (payload: RemotePlayerCommandPayload) =>
    apiFetch<{ ok: boolean; state: RemotePlayerState }>('/api/v1/player/remote/command', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // Missing & New Releases Radar
  scanMissing: (forceRefresh = false) =>
    apiFetch<MissingScanResponse>(`/api/v1/missing/scan?refresh=${forceRefresh}`, { method: 'POST' }),
  getMissingSummary: () => apiFetch<MissingScanResponse>('/api/v1/missing/summary'),
  getMissingDiagnostics: (refresh = false) =>
    apiFetch<MissingDiagnosticsResponse>(`/api/v1/missing/diagnostics?refresh=${refresh}`),
  getRadarDrops: () => apiFetch<RadarResponse>('/api/v1/radar/new-drops'),
  refreshRadarDrops: () => apiFetch<RadarResponse>('/api/v1/radar/refresh', { method: 'POST' }),
  dismissRadarDrop: (releaseId: string) =>
    apiFetch<{ ok: boolean }>('/api/v1/radar/dismiss', {
      method: 'POST',
      body: JSON.stringify({ release_id: releaseId }),
    }),

  // Downloads & Soulseek
  getJobs: () => apiFetch<DownloadJob[]>('/api/v1/downloads'),
  enqueueDownloads: (items: EnqueueTrackInput[]) =>
    apiFetch<{ queued: number; jobs: DownloadJob[] }>('/api/v1/downloads/enqueue', {
      method: 'POST',
      body: JSON.stringify({ items }),
    }),
  cancelJob: (id: string) => apiFetch<void>(`/api/v1/downloads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  retryJob: (id: string) => apiFetch<DownloadJob>(`/api/v1/downloads/${encodeURIComponent(id)}/retry`, { method: 'POST' }),
  retryFailedJobs: () =>
    apiFetch<{ retried: number }>('/api/v1/downloads/retry-failed', { method: 'POST' }),
  approveSuspectJob: (id: string) =>
    apiFetch<DownloadJob>(`/api/v1/downloads/${encodeURIComponent(id)}/approve`, { method: 'POST' }),
  approveAllSuspectJobs: () =>
    apiFetch<{ approved: number; failed: string[] }>('/api/v1/downloads/approve-all-suspect', {
      method: 'POST',
    }),
  trashAndRepickJob: (id: string) =>
    apiFetch<DownloadJob>(`/api/v1/downloads/${encodeURIComponent(id)}/trash-and-repick`, {
      method: 'POST',
    }),
  getJobCandidates: (id: string, opts?: { q?: string; refresh?: boolean }) => {
    const params = new URLSearchParams();
    if (opts?.q && opts.q.trim()) params.set('q', opts.q.trim());
    if (opts?.refresh) params.set('refresh', 'true');
    const qs = params.toString();
    return apiFetch<JobCandidatesResponse>(
      `/api/v1/downloads/${encodeURIComponent(id)}/candidates${qs ? `?${qs}` : ''}`,
    );
  },
  selectJobCandidate: (
    id: string,
    body: { username?: string; filename?: string; size?: number; next_best?: boolean },
  ) =>
    apiFetch<DownloadJob>(`/api/v1/downloads/${encodeURIComponent(id)}/select-candidate`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  clearCompletedJobs: () => apiFetch<void>('/api/v1/downloads/clear-completed', { method: 'POST' }),
  clearFailedJobs: () => apiFetch<void>('/api/v1/downloads/clear-failed', { method: 'POST' }),
  getPeerReputations: () => apiFetch<PeerReputationItem[]>('/api/v1/downloads/peers'),
  resetPeerReputation: (username: string) =>
    apiFetch<{ ok: boolean }>(`/api/v1/downloads/peers/${encodeURIComponent(username)}`, {
      method: 'DELETE',
    }),
  resetAllPeerReputations: (scope?: 'cooldown' | 'all') =>
    apiFetch<{ ok: boolean; removed: number }>(
      `/api/v1/downloads/peers${scope === 'cooldown' ? '?scope=cooldown' : ''}`,
      { method: 'DELETE' },
    ),

  // Direct Soulseek
  searchSoulseekDirect: (q: string) =>
    apiFetch<SoulseekSearchResponse>(`/api/v1/soulseek/search?q=${encodeURIComponent(q)}`, { method: 'POST' }),
  getSlskdStatus: () => apiFetch<SlskdStatus>('/api/v1/slskd/status'),
  getSoulseekHealth: () => apiFetch<ShareHealthResponse>('/api/v1/soulseek/health'),
  pauseSlskd: () => apiFetch<SlskdStatus>('/api/v1/slskd/pause', { method: 'POST' }),
  resumeSlskd: () => apiFetch<SlskdStatus>('/api/v1/slskd/resume', { method: 'POST' }),

  // Audit
  getAuditSummary: () => apiFetch<AuditSummary>('/api/v1/audit/summary'),
  auditLocalTrack: (trackId: number, force = false) =>
    apiFetch<{ track: LocalTrack; report: ForensicsReport; skipped?: boolean }>(
      `/api/v1/audit/track/${trackId}${force ? '?force=true' : ''}`,
      {
        method: 'POST',
      },
    ),
  auditBatchFlacs: (limit = 25, force = false) =>
    apiFetch<{ audited: number; skipped?: number }>(
      `/api/v1/audit/batch?limit=${limit}${force ? '&force=true' : ''}`,
      { method: 'POST' },
    ),
  getIntegritySweepStatus: () =>
    apiFetch<IntegritySweepStatus>('/api/v1/audit/integrity-sweep'),
  startIntegritySweep: (force = false) =>
    apiFetch<{ started: boolean; already_running: boolean; status: IntegritySweepStatus }>(
      '/api/v1/audit/integrity-sweep',
      {
        method: 'POST',
        body: JSON.stringify({ force }),
      },
    ),
  cancelIntegritySweep: () =>
    apiFetch<{ cancelling: boolean; status: IntegritySweepStatus }>(
      '/api/v1/audit/integrity-sweep/cancel',
      { method: 'POST' },
    ),
  lockTrackBestAvailable: (
    trackId: number,
    ceiling: 'confirmed_best' | 'lossy_best' | 'cd_16' = 'confirmed_best',
  ) =>
    apiFetch<{ track: LocalTrack; master_ceiling: string; master_ceiling_source: string }>(
      `/api/v1/audit/track/${trackId}/best-available`,
      {
        method: 'POST',
        body: JSON.stringify({ ceiling }),
      },
    ),
  unlockTrackBestAvailable: (trackId: number) =>
    apiFetch<{ track: LocalTrack; master_ceiling: null; master_ceiling_source: null }>(
      `/api/v1/audit/track/${trackId}/best-available`,
      { method: 'DELETE' },
    ),

  // Settings, Remote Pairing & UI
  getRemotePairing: () => apiFetch<RemotePairingInfo>('/api/v1/remote/pairing'),
  regenerateRemoteToken: () =>
    apiFetch<RemotePairingInfo>('/api/v1/remote/regenerate-token', { method: 'POST' }),
  getSettings: () => apiFetch<AppSettings>('/api/v1/settings'),
  updateSettings: (patch: Partial<AppSettings> & { soulseek_password?: string }) =>
    apiFetch<AppSettings>('/api/v1/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  setNativeZoom: (zoom: number) =>
    apiFetch<{ applied_native: boolean; zoom: number }>('/api/v1/ui/zoom', {
      method: 'POST',
      body: JSON.stringify({ zoom }),
    }),
  getWindowState: () => apiFetch<{ maximized: boolean }>('/api/v1/ui/window/state'),
  windowAction: (action: 'minimize' | 'toggle_maximize' | 'close' | 'start_dragging') =>
    apiFetch<{ ok: boolean; maximized: boolean }>('/api/v1/ui/window/action', {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  pickLibraryFolder: () => apiFetch<{ path: string | null }>('/api/v1/system/pick-folder', { method: 'POST' }),
  cleanupStaging: () =>
    apiFetch<{ removed_files: number; freed_bytes: number }>('/api/v1/system/cleanup-staging', {
      method: 'POST',
    }),
  getTrashStats: () => apiFetch<TrashStatsResponse>('/api/v1/system/trash-stats'),
  emptyTrash: (includeLegacy = false) =>
    apiFetch<EmptyTrashResponse>('/api/v1/system/empty-trash', {
      method: 'POST',
      body: JSON.stringify({ include_legacy: includeLegacy }),
    }),
  resolveLiveMedia: (params: {
    kind: 'album' | 'artist';
    local_album_id?: number;
    local_artist_id?: number;
    artist?: string;
    album?: string;
    title?: string;
  }) => {
    const qs = new URLSearchParams();
    qs.set('kind', params.kind);
    if (params.local_album_id != null) qs.set('local_album_id', String(params.local_album_id));
    if (params.local_artist_id != null) qs.set('local_artist_id', String(params.local_artist_id));
    if (params.artist) qs.set('artist', params.artist);
    if (params.album) qs.set('album', params.album);
    if (params.title) qs.set('title', params.title);
    return apiFetch<ResolvedLiveMedia>(`/api/v1/media/resolve?${qs.toString()}`);
  },
  getMediaCacheStats: () => apiFetch<MediaCacheStats>('/api/v1/media/cache/stats'),
  clearMediaCache: () =>
    apiFetch<ClearMediaCacheResult>('/api/v1/media/cache/clear', { method: 'POST' }),
  checkDesktopUpdate: () => apiFetch<UpdaterCheckResponse>('/api/v1/updater/check'),
  installDesktopUpdate: () =>
    apiFetch<{ started: boolean }>('/api/v1/updater/install', { method: 'POST' }),

  // Collector's Stats, Quick Dig, Genre Aliases & Export
  getStatsOverview: (range: StatsRange = 'all') =>
    apiFetch<StatsOverviewResponse>(`/api/v1/stats/overview?range=${encodeURIComponent(range)}`),
  getStatsQuickDig: (hour?: number) => {
    const qs = typeof hour === 'number' && Number.isFinite(hour) ? `?hour=${Math.floor(hour) % 24}` : '';
    return apiFetch<QuickDigResponse>(`/api/v1/stats/quick-dig${qs}`);
  },
  getGenreAliases: () => apiFetch<GenreAliasEntry[]>('/api/v1/stats/genre-aliases'),
  saveGenreAlias: (raw: string, canonical: string) =>
    apiFetch<{ ok: boolean; raw_genre: string; canonical_genre: string }>(
      '/api/v1/stats/genre-aliases',
      {
        method: 'POST',
        body: JSON.stringify({ raw_genre: raw, canonical_genre: canonical }),
      },
    ),
  deleteGenreAlias: (raw: string) =>
    apiFetch<{ ok: boolean; deleted: boolean; raw_genre: string }>(
      `/api/v1/stats/genre-aliases/${encodeURIComponent(raw)}`,
      { method: 'DELETE' },
    ),
  exportStats: async (
    format: StatsExportFormat,
  ): Promise<{ blob: Blob; filename: string; contentType: string }> => {
    const res = await fetch(
      apiUrl(`/api/v1/stats/export?format=${encodeURIComponent(format)}`),
      { headers: { ...getAuthHeaders() } },
    );
    if (res.status === 401) {
      useConnectionStore.getState().setAuthError(true);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(text || `HTTP ${res.status}`);
    }
    const contentType =
      res.headers.get('content-type') ||
      (format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8');
    const disposition = res.headers.get('content-disposition') || '';
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const filename =
      match?.[1] ||
      (format === 'csv' ? 'crate-listening-history.csv' : 'crate-listenbrainz-export.json');
    const blob = await res.blob();
    return { blob, filename, contentType };
  },

  // OS-Native BYOK Integrations (Loopback-only)
  listByokProviders: () => apiFetch<ByokListResponse>('/api/v1/integrations/byok'),
  updateByokProvider: (
    provider: ByokProviderId,
    patch: { enabled?: boolean; api_key?: string },
  ) =>
    apiFetch<ByokProviderStatus>(`/api/v1/integrations/byok/${encodeURIComponent(provider)}`, {
      method: 'POST',
      body: JSON.stringify(patch),
    }),
  deleteByokProvider: (provider: ByokProviderId) =>
    apiFetch<ByokProviderStatus>(`/api/v1/integrations/byok/${encodeURIComponent(provider)}`, {
      method: 'DELETE',
    }),
  testByokProvider: (provider: ByokProviderId, apiKey?: string) =>
    apiFetch<ByokTestResult>(`/api/v1/integrations/byok/${encodeURIComponent(provider)}/test`, {
      method: 'POST',
      body: JSON.stringify(apiKey ? { api_key: apiKey } : {}),
    }),

  // Sanitized Diagnostics, Portable `.cratebak` Backup/Restore & Onboarding Auto-Detect
  getSystemDiagnostics: () => apiFetch<DiagnosticReportResponse>('/api/v1/system/diagnostics'),
  getOnboardingDetect: () => apiFetch<OnboardingDetectResponse>('/api/v1/system/onboarding-detect'),
  exportSystemBackup: async (): Promise<{ blob: Blob; filename: string }> => {
    const res = await fetch(apiUrl('/api/v1/system/backup/export'), {
      method: 'POST',
      headers: {
        ...getAuthHeaders(),
        'X-Crate-Client': '1',
      },
    });
    if (res.status === 401) {
      useConnectionStore.getState().setAuthError(true);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(text || `HTTP ${res.status}`);
    }
    const disposition = res.headers.get('content-disposition') || '';
    const match = disposition.match(/filename="?([^";]+)"?/i);
    const filename = match?.[1] || 'crate-backup.cratebak';
    const blob = await res.blob();
    return { blob, filename };
  },
  restoreSystemBackup: async (archive: Blob | ArrayBuffer): Promise<RestoreBackupResponse> => {
    const res = await fetch(apiUrl('/api/v1/system/backup/restore'), {
      method: 'POST',
      headers: {
        ...getAuthHeaders(),
        'X-Crate-Client': '1',
        'Content-Type': 'application/octet-stream',
      },
      body: archive,
    });
    if (res.status === 401) {
      useConnectionStore.getState().setAuthError(true);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(text || `HTTP ${res.status}`);
    }
    return (await res.json()) as RestoreBackupResponse;
  },
};
