import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import {
  buildHighlightCardGradient,
  useAmbientArtworkColor,
} from '../lib/artworkColor';
import {
  classifyReleaseBucket,
  isDirectSearchUrl,
  isValidArtistPortraitUrl,
  resolveArtistPortrait,
} from '../lib/releaseNormalize';
import {
  rankAllSearchResults,
  normalizeSearchText,
  shouldSwapTopResult,
  type TopResultCandidate,
} from '../lib/searchRanking';
import { useArtistPrefetch } from '../lib/useArtistPrefetch';
import { useStreamingCatalogSearch } from '../lib/useStreamingCatalogSearch';
import type {
  CatalogAlbumResult,
  CatalogArtistResult,
  CatalogTrackResult,
  SoulseekCandidate,
  SoulseekSearchResponse,
  UrlIntentResolution,
} from '../api/types';
import type { DigPreset } from '../App';
import { InlineAlbumAction, InlineTrackAction } from '../components/InlineDownloadControl';
import { useCertificateModalStore } from '../components/MasteringCertificateModal';
import { isSamePlayerTrack, usePlayerStore } from '../components/MiniPlayerBar';
import { PlaylistImportModal } from '../components/PlaylistImportModal';
import { MicroEqualizer, SearchHighlightText } from '../components/SearchHighlightText';
import { isNativeMobile, mediaUrl } from '../state/connection';
import {
  useDesktopSearchStore,
  type DesktopCatalogSectionFilter,
  type DesktopCatalogSort,
} from '../state/desktopSearch';
import {
  albumOptimisticKey,
  findJobForTrack,
  findJobsForAlbum,
  trackOptimisticKey,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import { gridColsForCardSize, useUiPrefsStore } from '../state/uiPrefs';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  EmptyState,
  HorizontalRail,
  Icon,
  Input,
  OwnedCoverBadge,
  SearchInput,
  Segmented,
  Select,
  Skeleton,
  ToggleRow,
  TrackRow,
  copyTextWithToast,
  openCrateContextMenu,
} from '../ui';

type MusicLinkPlatform = 'spotify' | 'apple_music' | 'deezer';

const PLATFORM_META: Record<MusicLinkPlatform, { label: string; color: string }> = {
  spotify: { label: 'Spotify', color: '#1DB954' },
  apple_music: { label: 'Apple Music', color: '#FA243C' },
  deezer: { label: 'Deezer', color: '#A238FF' },
};

function detectSearchLinkPlatform(raw: string): MusicLinkPlatform | null {
  if (!isDirectSearchUrl(raw)) return null;
  const s = raw.trim().toLowerCase();
  if (s.startsWith('spotify:') || s.includes('open.spotify.com')) return 'spotify';
  if (s.includes('music.apple.com')) return 'apple_music';
  if (s.includes('deezer.com')) return 'deezer';
  return null;
}

function PlatformAppIcon({
  source,
  size = 18,
}: {
  source: MusicLinkPlatform;
  size?: number;
}) {
  const { label, color } = PLATFORM_META[source];
  if (source === 'spotify') {
    return (
      <span
        data-platform-icon="spotify"
        data-pd-tooltip={label}
        aria-label={label}
        style={{ width: size, height: size, color }}
        className="inline-flex shrink-0 items-center justify-center"
      >
        <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
          <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm4.58 14.42c-.18.3-.56.39-.86.21-2.36-1.44-5.33-1.77-8.83-.97-.34.08-.68-.13-.76-.47-.08-.34.13-.68.47-.76 3.83-.87 7.11-.5 9.77 1.13.3.18.39.56.21.86zm1.22-2.72c-.23.37-.71.49-1.08.26-2.7-1.66-6.82-2.14-10.01-1.17-.42.13-.86-.11-.99-.52-.13-.42.11-.86.52-.99 3.65-1.11 8.19-.57 11.3 1.34.37.23.49.71.26 1.08zm.11-2.83C14.67 8.95 9.33 8.77 6.24 9.71c-.5.15-1.03-.13-1.18-.63-.15-.5.13-1.03.63-1.18 3.55-1.08 9.45-.87 13.19 1.35.45.27.6.85.33 1.3-.26.44-.85.59-1.3.32z" />
        </svg>
      </span>
    );
  }
  if (source === 'apple_music') {
    return (
      <span
        data-platform-icon="apple_music"
        data-pd-tooltip={label}
        aria-label={label}
        style={{ width: size, height: size, color }}
        className="inline-flex shrink-0 items-center justify-center"
      >
        <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
          <path d="M18.75 3.22c-.18-.15-.43-.2-.66-.14l-8.5 2.04a.75.75 0 0 0-.59.73v9.62a3.25 3.25 0 1 0 1.5 2.74V10.1l7-1.68v5.55a3.25 3.25 0 1 0 1.5 2.74V3.8c0-.23-.1-.44-.25-.58z" />
        </svg>
      </span>
    );
  }
  return (
    <span
      data-platform-icon="deezer"
      data-pd-tooltip={label}
      aria-label={label}
      style={{ width: size, height: size, color }}
      className="inline-flex shrink-0 items-center justify-center"
    >
      <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
        <path d="M12 20.6c-.45 0-.88-.18-1.2-.5C6.1 15.6 3 12.6 3 8.95 3 6.08 5.2 4 7.95 4c1.65 0 3.18.83 4.05 2.13C12.87 4.83 14.4 4 16.05 4 18.8 4 21 6.08 21 8.95c0 3.65-3.1 6.65-7.8 11.15-.32.32-.75.5-1.2.5z" />
      </svg>
    </span>
  );
}

function fmtMs(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${(s % 60).toString().padStart(2, '0')}`;
}

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / 1024).toFixed(0)} KB`;
}

function fmtSpeed(bps: number): string {
  const kbps = bps / 1024;
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)} MB/s`;
  return `${kbps.toFixed(0)} KB/s`;
}

type CodecFilter = 'all' | 'lossless' | 'flac' | 'wav' | 'lossy';
type BitDepthFilter = 'any' | '24' | '16';
type MinSpeedFilter = '0' | '100' | '500' | '1024' | '2048';
type CatalogSectionFilter = DesktopCatalogSectionFilter;
type CatalogSort = DesktopCatalogSort;
type PeerSort = 'best' | 'speed' | 'size';

const QUICK_DIG_SUGGESTIONS = [
  'Playboi Carti',
  'In Rainbows',
  'Laced max',
  'Daft Punk',
  'Tame Impala',
] as const;

const RECENT_SEARCHES_KEY = 'crate.recentSearches.v1';
const MAX_RECENT_SEARCHES = 10;

function isRawUrlSearchTerm(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  return (
    /^https?:\/\//i.test(s) ||
    /^spotify:(?:artist|album|track|playlist):/i.test(s) ||
    /(?:^https?:\/\/)?(?:www\.)?(?:open\.spotify\.com|music\.apple\.com|deezer\.com)\//i.test(s)
  );
}

function loadRecentSearches(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter(
      (x): x is string =>
        typeof x === 'string' && x.trim().length > 0 && !isRawUrlSearchTerm(x),
    );
    if (valid.length !== parsed.length) {
      saveRecentSearches(valid);
    }
    return valid.slice(0, MAX_RECENT_SEARCHES);
  } catch {
    return [];
  }
}

function saveRecentSearches(items: string[]) {
  try {
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(items.slice(0, MAX_RECENT_SEARCHES)));
  } catch {
    // ignore storage errors
  }
}

export function DigPage({
  focusNonce,
  preset,
  sourceMode: controlledSourceMode,
  initialQuery = '',
  onChangeSourceMode,
  onChangeQuery,
  onOpenCatalogArtist,
  onOpenLocalArtist,
  onOpenCatalogAlbum,
  onOpenLocalAlbum,
}: {
  focusNonce: number;
  preset?: DigPreset | null;
  sourceMode?: 'catalog' | 'peers';
  initialQuery?: string;
  onChangeSourceMode?: (mode: 'catalog' | 'peers') => void;
  onChangeQuery?: (query: string, mode: 'catalog' | 'peers') => void;
  onOpenCatalogArtist: (provider: string, id: string, seed?: ArtistDetailSeed) => void;
  onOpenLocalArtist?: (id: number, seed?: ArtistDetailSeed) => void;
  onOpenCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenLocalAlbum?: (id: number, seed?: AlbumDetailSeed) => void;
}) {
  const [localSourceMode, setLocalSourceMode] = useState<'catalog' | 'peers'>(
    controlledSourceMode ?? 'catalog',
  );
  const sourceMode = controlledSourceMode ?? localSourceMode;
  const setSourceMode = (next: 'catalog' | 'peers') => {
    setLocalSourceMode(next);
    onChangeSourceMode?.(next);
  };
  const [input, setInput] = useState(initialQuery);
  const [submitNonce, setSubmitNonce] = useState(0);
  const [peerResult, setPeerResult] = useState<SoulseekSearchResponse | null>(null);
  const [peerVisibleCount, setPeerVisibleCount] = useState(80);
  const [playlistOpen, setPlaylistOpen] = useState(false);
  const [recentSearches, setRecentSearches] = useState<string[]>(loadRecentSearches);

  const recordRecentSearch = (term: string) => {
    const clean = term.trim();
    if (clean.length < 2 || isRawUrlSearchTerm(clean)) return;
    setRecentSearches((prev) => {
      const next = [clean, ...prev.filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(
        0,
        MAX_RECENT_SEARCHES,
      );
      saveRecentSearches(next);
      return next;
    });
  };

  const clearRecentSearches = () => {
    setRecentSearches([]);
    saveRecentSearches([]);
  };

  // Catalog Filters (persisted across back navigation)
  const catalogSection = useDesktopSearchStore((s) => s.catalogSection);
  const setCatalogSection = useDesktopSearchStore((s) => s.setCatalogSection);
  const catalogSort = useDesktopSearchStore((s) => s.catalogSort);
  const setCatalogSort = useDesktopSearchStore((s) => s.setCatalogSort);
  const setSavedScrollTop = useDesktopSearchStore((s) => s.setScrollTop);
  const [topResultInteracting, setTopResultInteracting] = useState(false);
  const [stableTopResult, setStableTopResult] = useState<TopResultCandidate | null>(null);
  const stableQueryKeyRef = useRef('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const restoredScrollRef = useRef(false);

  // Soulseek Pro Filters
  const [proFiltersOpen, setProFiltersOpen] = useState(false);
  const [codecFilter, setCodecFilter] = useState<CodecFilter>('all');
  const [bitDepthFilter, setBitDepthFilter] = useState<BitDepthFilter>('any');
  const [minSpeedFilter, setMinSpeedFilter] = useState<MinSpeedFilter>('0');
  const [freeSlotsOnly, setFreeSlotsOnly] = useState(false);
  const [folderMatch, setFolderMatch] = useState('');
  const [peerSort, setPeerSort] = useState<PeerSort>('best');

  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setInput(initialQuery);
  }, [initialQuery, sourceMode]);

  const playTrack = usePlayerStore((s) => s.playTrack);
  const currentTrack = usePlayerStore((s) => s.current);
  const isPlayerPlaying = usePlayerStore((s) => s.playing);
  const openForLocalTrack = useCertificateModalStore((s) => s.openForLocalTrack);
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const cardSize = useUiPrefsStore((s) => s.cardSize);
  const theme = useUiPrefsStore((s) => s.theme);
  const isLightTheme = theme === 'linen';
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const { data: jobs = [] } = useLiveDownloadJobs();
  const enqueueMut = useEnqueueDownloads();
  const { getHoverHandlers: getArtistHoverHandlers } = useArtistPrefetch();

  // Restore and track scroll position on the nearest scrollable <main>
  useEffect(() => {
    const mainEl = rootRef.current?.closest('main') ?? null;
    if (!mainEl) return;
    if (!restoredScrollRef.current) {
      restoredScrollRef.current = true;
      const initialScrollTop = useDesktopSearchStore.getState().scrollTop;
      if (initialScrollTop > 0) {
        requestAnimationFrame(() => {
          mainEl.scrollTop = initialScrollTop;
        });
      }
    }
    let latestScrollTop = mainEl.scrollTop;
    let rafId: number | null = null;
    const onScroll = () => {
      latestScrollTop = mainEl.scrollTop;
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        setSavedScrollTop(latestScrollTop);
      });
    };
    mainEl.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      mainEl.removeEventListener('scroll', onScroll);
      if (rafId !== null) cancelAnimationFrame(rafId);
      setSavedScrollTop(latestScrollTop);
    };
  }, [setSavedScrollTop]);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusNonce]);

  // Discovery data for the empty state (reuses cached queries when available)
  const { data: radar } = useQuery({
    queryKey: ['radar', 'new-drops'],
    queryFn: api.getRadarDrops,
    staleTime: 1000 * 60 * 5,
  });
  const { data: localArtists = [] } = useQuery({
    queryKey: ['library', 'artists', ''],
    queryFn: () => api.getArtists(),
    staleTime: 1000 * 60 * 2,
  });
  const { data: recentLocalAlbums = [] } = useQuery({
    queryKey: ['library', 'albums', 'recent', 8],
    queryFn: () => api.getAlbums({ sort: 'recent', limit: 8 }),
    staleTime: 1000 * 60 * 2,
  });
  const localHour = useMemo(() => new Date().getHours(), []);
  const { data: quickDig } = useQuery({
    queryKey: ['stats', 'quick-dig', localHour],
    queryFn: () => api.getStatsQuickDig(localHour),
    staleTime: 1000 * 60 * 5,
    retry: false,
  });
  const { data: searchAffinity } = useQuery({
    queryKey: ['catalog', 'search-affinity'],
    queryFn: () => api.getSearchAffinity(),
    staleTime: 1000 * 60 * 5,
    retry: false,
  });
  const quickDigItems = useMemo(() => {
    const items: Array<{ key: string; label: string; query: string; icon: string }> = [];
    const seen = new Set<string>();
    const pushUnique = (entry: { key: string; label: string; query: string; icon: string }) => {
      const norm = entry.query.trim().toLowerCase();
      if (!norm || seen.has(norm) || items.length >= 6) return;
      seen.add(norm);
      items.push(entry);
    };

    const topAffinity = searchAffinity?.top_artists ?? [];
    if (searchAffinity?.active_source === 'noctis' && topAffinity.length > 0) {
      for (const a of topAffinity.slice(0, 3)) {
        pushUnique({
          key: `affinity-${a.artist_key}`,
          label: a.artist_name,
          query: a.artist_name,
          icon: 'graphic_eq',
        });
      }
    }

    const dynamic = quickDig?.suggestions ?? [];
    for (const s of dynamic) {
      pushUnique({
        key: `${s.kind}-${s.query}`,
        label: s.title,
        query: s.query,
        icon:
          s.kind === 'rising_obsession'
            ? 'trending_up'
            : s.kind === 'time_of_day'
              ? 'schedule'
              : 'search',
      });
    }

    for (const a of topAffinity) {
      if (items.length >= 6) break;
      pushUnique({
        key: `affinity-${a.artist_key}`,
        label: a.artist_name,
        query: a.artist_name,
        icon: 'graphic_eq',
      });
    }

    if (items.length > 0) {
      return items;
    }
    return QUICK_DIG_SUGGESTIONS.map((term) => ({
      key: term,
      label: term,
      query: term,
      icon: 'search',
    }));
  }, [quickDig, searchAffinity]);

  const radarReleases = radar?.releases ?? [];
  const topActiveArtists = useMemo(
    () =>
      [...localArtists]
        .filter((a) => !a.is_local_only && a.track_count > 0)
        .sort((a, b) => b.track_count - a.track_count)
        .slice(0, 8),
    [localArtists],
  );

  const {
    data: catalogData,
    isStreaming: catalogFetching,
    error: catalogError,
  } = useStreamingCatalogSearch({
    query: input,
    enabled: sourceMode === 'catalog',
    submitNonce,
  });

  const hasCatalogHits = Boolean(
    catalogData &&
      (catalogData.artists.length > 0 ||
        catalogData.albums.length > 0 ||
        catalogData.tracks.length > 0 ||
        catalogData.url_intent),
  );

  const [hoveredHeroSongIdx, setHoveredHeroSongIdx] = useState<number | null>(null);
  const [hoveredAllSongIdx, setHoveredAllSongIdx] = useState<number | null>(null);

  const peerSeqRef = useRef(0);
  const peerSearchMut = useMutation({
    mutationFn: async (q: string) => {
      const seq = ++peerSeqRef.current;
      const res = await api.searchSoulseekDirect(q);
      return { seq, res };
    },
    onSuccess: ({ seq, res }) => {
      if (seq !== peerSeqRef.current) return;
      setPeerVisibleCount(80);
      setPeerResult(res);
    },
  });

  const lastPresetNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!preset || preset.nonce === lastPresetNonce.current) return;
    lastPresetNonce.current = preset.nonce;
    const q = preset.query.trim();
    if (q.length < 2) return;
    setLocalSourceMode(preset.mode);
    setInput(q);
    recordRecentSearch(q);
    onChangeQuery?.(q, preset.mode);
    if (preset.mode === 'catalog') {
      setSubmitNonce((n) => n + 1);
    } else {
      peerSearchMut.mutate(q);
    }
  }, [preset, peerSearchMut, onChangeQuery]);

  const enqueueTrack = (t: CatalogTrackResult, choose = false) => {
    const manual = Boolean(choose);
    enqueueMut.mutate({
      items: [
        {
          target_artist: t.artist_name,
          target_album: t.album_title,
          target_track: t.title,
          target_track_number: t.track_number,
          target_disc_number: t.disc_number,
          target_duration_ms: t.duration_ms,
          target_isrc: t.isrc,
          catalog_album_id: t.album_id,
          catalog_track_id: t.id,
          cover_url: t.cover_url,
          require_selection: manual,
        },
      ],
      openPickerIfManual: true,
    });
  };

  const grabbingAlbumIdRef = useRef<string | null>(null);
  const grabAlbumMissing = async (alb: CatalogAlbumResult) => {
    const lockKey = `${alb.provider}:${alb.id}`;
    if (grabbingAlbumIdRef.current === lockKey) return;
    grabbingAlbumIdRef.current = lockKey;
    try {
      const albKey = albumOptimisticKey({
        catalogAlbumId: alb.id,
        artist: alb.artist_name,
        album: alb.title,
      });
      const detail = await api.getCatalogAlbum(alb.provider, alb.id, alb.local_album_id);
      const missing = detail.tracks.filter((t) => !t.local_track_id);
      if (missing.length === 0) return;
      enqueueMut.mutate({
        items: missing.map((t) => ({
          target_artist: t.artist_name,
          target_album: detail.album.title,
          target_track: t.title,
          target_track_number: t.track_number,
          target_disc_number: t.disc_number,
          target_duration_ms: t.duration_ms,
          target_isrc: t.isrc,
          catalog_album_id: detail.album.id,
          catalog_track_id: t.id,
          cover_url: detail.album.cover_url,
        })),
        albumKey: albKey,
        toastTitle: `Hunting ${missing.length}-track pack`,
        toastSubtitle: `${detail.album.artist_name} · ${detail.album.title}`,
      });
    } catch (err) {
      pushToast({
        title: 'Could not load album tracks',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    } finally {
      if (grabbingAlbumIdRef.current === lockKey) {
        grabbingAlbumIdRef.current = null;
      }
    }
  };

  const grabDirectCandidate = (c: SoulseekCandidate) => {
    const base = c.filename.split(/[\\/]/).pop() ?? c.filename;
    const cleanName = base.replace(/\.[^.]+$/, '');
    const albumName = c.directory.split(/[\\/]/).pop() || 'Singles';
    enqueueMut.mutate({
      items: [
        {
          target_artist: 'Soulseek Direct',
          target_album: albumName,
          target_track: cleanName,
          target_duration_ms: c.duration_sec ? c.duration_sec * 1000 : null,
          preferred_peer: c.username,
          preferred_remote_path: c.filename,
        },
      ],
    });
  };

  const runQuery = (raw: string, modeOverride?: 'catalog' | 'peers') => {
    const q = raw.trim();
    if (q.length < 2) return;
    const mode = modeOverride ?? sourceMode;
    setInput(q);
    recordRecentSearch(q);
    onChangeQuery?.(q, mode);
    if (mode === 'catalog') {
      setSubmitNonce((n) => n + 1);
    } else {
      peerSearchMut.mutate(q);
    }
  };

  const openCatalogOrLocalArtist = (art: CatalogArtistResult) => {
    recordRecentSearch(input);
    const portrait =
      art.image_url &&
      (art.image_url.startsWith('/api/v1/artwork/artist/') ||
        isValidArtistPortraitUrl(art.image_url))
        ? mediaUrl(art.image_url)
        : null;
    if (art.provider === 'local' && art.local_artist_id && onOpenLocalArtist) {
      onOpenLocalArtist(art.local_artist_id, { name: art.name, imageUrl: portrait });
      return;
    }
    onOpenCatalogArtist(art.provider, art.id, { name: art.name, imageUrl: portrait });
  };

  const openCatalogOrLocalAlbum = (alb: CatalogAlbumResult) => {
    recordRecentSearch(input);
    const seed: AlbumDetailSeed = {
      title: alb.title,
      artistName: alb.artist_name,
      coverUrl: mediaUrl(alb.cover_url),
      year: alb.release_date ? alb.release_date.slice(0, 4) : null,
      releaseType: alb.release_type,
      trackCount: alb.track_count,
    };
    if (alb.provider === 'local' && alb.local_album_id && onOpenLocalAlbum) {
      onOpenLocalAlbum(alb.local_album_id, seed);
      return;
    }
    onOpenCatalogAlbum(alb.provider, alb.id, alb.local_album_id, seed);
  };

  const openUrlIntent = (intent: UrlIntentResolution) => {
    if (intent.title?.trim()) {
      recordRecentSearch(intent.title);
    }
    if (intent.kind === 'artist') {
      onOpenCatalogArtist(intent.provider, intent.id, {
        name: intent.title,
        imageUrl: intent.image_url ? mediaUrl(intent.image_url) : null,
      });
      return;
    }
    const targetAlbumId = intent.album_id ?? intent.id;
    onOpenCatalogAlbum(intent.provider, targetAlbumId, intent.local_id ?? null, {
      title: intent.title,
      artistName: intent.subtitle ?? undefined,
      coverUrl: intent.image_url ? mediaUrl(intent.image_url) : null,
    });
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    runQuery(input);
  };

  const openArtistFromSearch = (
    provider: string,
    artistId?: string | null,
    artistName?: string | null,
  ) => {
    if (artistId) {
      onOpenCatalogArtist(provider, artistId);
      return;
    }
    const clean = (artistName ?? '').trim();
    if (!clean) return;
    void api
      .resolveCatalogArtistByName(clean)
      .then((match) => {
        if (match?.local_artist_id && onOpenLocalArtist) {
          onOpenLocalArtist(match.local_artist_id);
        } else if (match) {
          onOpenCatalogArtist(match.provider, match.id);
        } else {
          pushToast({ title: 'Artist not found', subtitle: clean, tone: 'error' });
        }
      })
      .catch(() => {
        pushToast({ title: 'Could not open artist', subtitle: clean, tone: 'error' });
      });
  };

  const rankedCatalog = useMemo(() => {
    if (!catalogData) return null;
    return rankAllSearchResults({
      query: input,
      artists: catalogData.artists,
      albums: catalogData.albums,
      tracks: catalogData.tracks,
      correctedQuery: catalogData.corrected_query,
      affinity: searchAffinity
        ? {
            artistScores: searchAffinity.artist_scores,
            albumScores: searchAffinity.album_scores,
          }
        : null,
    });
  }, [catalogData, input, searchAffinity]);

  // CLS / Top Result stabilization: keep current Top Result if user hovers/interacts or new chunk isn't strictly better
  useEffect(() => {
    const incoming = rankedCatalog?.topResult ?? null;
    const queryKey = normalizeSearchText(input);
    const queryChanged = stableQueryKeyRef.current !== queryKey;
    stableQueryKeyRef.current = queryKey;
    if (!incoming || input.trim().length < 2) {
      setStableTopResult(null);
      return;
    }
    setStableTopResult((prev) => {
      if (!prev || queryChanged) return incoming;
      if (shouldSwapTopResult(prev, incoming, topResultInteracting)) return incoming;
      return prev;
    });
  }, [rankedCatalog?.topResult, topResultInteracting, input]);

  const urlIntentTopResult = useMemo<TopResultCandidate | null>(() => {
    const intent = catalogData?.url_intent;
    if (!intent || !catalogData) return null;
    if (intent.kind === 'artist') {
      const matched =
        catalogData.artists.find((a) => a.id === intent.id) ?? catalogData.artists[0];
      if (matched) {
        return {
          kind: 'artist',
          item: matched,
          score: 10000,
          rrfScore: 1,
          matchTier: 5,
          popularityScore: 1,
          ownedBoost: 0,
          originalIndex: 0,
        };
      }
    } else if (intent.kind === 'album') {
      const matched =
        catalogData.albums.find((a) => a.id === (intent.album_id ?? intent.id)) ??
        catalogData.albums[0];
      if (matched) {
        return {
          kind: 'album',
          item: matched,
          score: 10000,
          rrfScore: 1,
          matchTier: 5,
          popularityScore: 1,
          ownedBoost: 0,
          isDerivative: false,
          originalIndex: 0,
        };
      }
    } else if (intent.kind === 'track') {
      const matched =
        catalogData.tracks.find((t) => t.id === intent.id) ?? catalogData.tracks[0];
      if (matched) {
        return {
          kind: 'track',
          item: matched,
          score: 10000,
          rrfScore: 1,
          matchTier: 5,
          popularityScore: 1,
          ownedBoost: 0,
          isDerivative: false,
          isClone: false,
          canonicalKey: matched.id,
          originalIndex: 0,
        };
      }
    }
    return null;
  }, [catalogData]);

  const sameQueryStable =
    stableQueryKeyRef.current === normalizeSearchText(input) ? stableTopResult : null;
  const activeTopResult = urlIntentTopResult ?? sameQueryStable ?? rankedCatalog?.topResult ?? null;
  const pastedLinkPlatform = useMemo(
    () => (sourceMode === 'catalog' ? detectSearchLinkPlatform(input) : null),
    [input, sourceMode],
  );
  const topResultArtworkUrl = useMemo(() => {
    if (!activeTopResult) return null;
    if (activeTopResult.kind === 'artist') {
      const url = activeTopResult.item.image_url;
      return url &&
        (url.startsWith('/api/v1/artwork/artist/') || isValidArtistPortraitUrl(url))
        ? mediaUrl(url)
        : null;
    }
    return mediaUrl(activeTopResult.item.cover_url);
  }, [activeTopResult]);
  const topResultAmbientRgb = useAmbientArtworkColor(topResultArtworkUrl);

  const rankedArtists = useMemo(
    () => (rankedCatalog?.artists ?? []).map((r) => r.item),
    [rankedCatalog],
  );

  const sortAlbumsList = (items: CatalogAlbumResult[]) => {
    if (catalogSort === 'relevance') return items;
    const sorted = [...items];
    sorted.sort((a, b) => {
      if (catalogSort === 'title') {
        return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
      }
      const ya = Number.parseInt(a.release_date?.slice(0, 4) ?? '0', 10) || 0;
      const yb = Number.parseInt(b.release_date?.slice(0, 4) ?? '0', 10) || 0;
      if (yb !== ya) return yb - ya;
      return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });
    });
    return sorted;
  };

  const rankedAllAlbums = useMemo(
    () => (rankedCatalog?.albums ?? []).map((r) => r.item),
    [rankedCatalog],
  );

  const rankedStudioAlbums = useMemo(
    () =>
      sortAlbumsList(
        rankedAllAlbums.filter(
          (al) => classifyReleaseBucket(al.release_type, al.title, al.track_count) === 'album',
        ),
      ),
    [rankedAllAlbums, catalogSort],
  );

  const rankedSinglesEps = useMemo(
    () =>
      sortAlbumsList(
        rankedAllAlbums.filter(
          (al) => classifyReleaseBucket(al.release_type, al.title, al.track_count) === 'single_ep',
        ),
      ),
    [rankedAllAlbums, catalogSort],
  );

  const filteredCatalogAlbums = useMemo(() => {
    if (catalogSection === 'singles_eps') return rankedSinglesEps;
    if (catalogSection === 'albums') return rankedStudioAlbums;
    return sortAlbumsList(rankedAllAlbums);
  }, [catalogSection, rankedAllAlbums, rankedStudioAlbums, rankedSinglesEps, catalogSort]);

  const filteredCatalogTracks = useMemo(() => {
    const raw = (rankedCatalog?.tracks ?? []).map((r) => r.item);
    if (catalogSort !== 'title') return raw;
    return [...raw].sort((a, b) =>
      a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }),
    );
  }, [rankedCatalog?.tracks, catalogSort]);

  const topHeroTracks = useMemo(
    () => (rankedCatalog?.topTracks ?? []).map((r) => r.item),
    [rankedCatalog],
  );

  const [clipboardLinkHint, setClipboardLinkHint] = useState<string | null>(null);
  const dismissedClipboardLinkRef = useRef<string | null>(null);

  const checkClipboardOnFocus = async () => {
    if (input.trim().length > 0) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) return;
    try {
      if (navigator.permissions?.query) {
        const perm = await navigator.permissions.query({
          name: 'clipboard-read' as PermissionName,
        });
        if (perm.state !== 'granted') return;
      } else {
        return;
      }
      const clip = (await navigator.clipboard.readText()).trim();
      if (clip && isDirectSearchUrl(clip) && clip !== dismissedClipboardLinkRef.current) {
        setClipboardLinkHint(clip);
      } else {
        setClipboardLinkHint(null);
      }
    } catch {
      // Never nag or block typing if clipboard inspection is unavailable
    }
  };

  const handlePasteLink = async () => {
    try {
      const text = await navigator.clipboard?.readText?.();
      const clean = (text ?? '').trim();
      if (!clean) {
        pushToast({ title: 'Clipboard is empty', tone: 'default' });
        return;
      }
      runQuery(clean, 'catalog');
    } catch {
      pushToast({ title: 'Clipboard access blocked', subtitle: 'Paste directly into the search bar', tone: 'error' });
    }
  };

  const playCatalogTrackNow = (tr: CatalogTrackResult) => {
    if (tr.local_track_id) {
      playTrack({
        title: tr.title,
        artist: tr.artist_name,
        album: tr.album_title,
        coverUrl: tr.cover_url,
        srcUrl: mediaUrl(`/api/v1/stream/local/${tr.local_track_id}`) ?? '',
        localTrackId: tr.local_track_id,
        catalogProvider: tr.provider ?? null,
        catalogId: tr.album_id ?? null,
        catalogTrackId: tr.id,
      });
    } else {
      playTrack({
        title: tr.title,
        artist: tr.artist_name,
        album: tr.album_title,
        coverUrl: tr.cover_url,
        srcUrl: tr.preview_url?.trim() || `preview://${tr.provider}/${tr.id}`,
        isPreview: true,
        catalogProvider: tr.provider ?? null,
        catalogId: tr.album_id ?? null,
        catalogTrackId: tr.id,
      });
    }
  };

  const activeProFilterCount =
    (codecFilter !== 'all' ? 1 : 0) +
    (bitDepthFilter !== 'any' ? 1 : 0) +
    (minSpeedFilter !== '0' ? 1 : 0) +
    (freeSlotsOnly ? 1 : 0) +
    (folderMatch.trim() ? 1 : 0) +
    (peerSort !== 'best' ? 1 : 0);

  const filteredCandidates = useMemo(() => {
    if (!peerResult) return [];
    const folderQ = folderMatch.trim().toLowerCase();
    const minSpeedBps = Number(minSpeedFilter) * 1024;
    const kept = peerResult.candidates.filter((c) => {
      const codec = c.codec.toLowerCase();
      if (codecFilter === 'lossless' && codec !== 'flac' && codec !== 'wav' && codec !== 'aiff') {
        return false;
      }
      if (codecFilter === 'flac' && codec !== 'flac') return false;
      if (codecFilter === 'wav' && codec !== 'wav') return false;
      if (codecFilter === 'lossy' && (codec === 'flac' || codec === 'wav' || codec === 'aiff')) {
        return false;
      }
      if (bitDepthFilter === '24' && (c.bit_depth ?? 0) < 24) return false;
      if (bitDepthFilter === '16' && (c.bit_depth ?? 16) !== 16) return false;
      if (minSpeedBps > 0 && c.upload_speed_bps < minSpeedBps) return false;
      if (freeSlotsOnly && !c.has_free_slot) return false;
      if (folderQ && !c.directory.toLowerCase().includes(folderQ) && !c.filename.toLowerCase().includes(folderQ)) {
        return false;
      }
      return true;
    });
    if (peerSort === 'best') return kept;
    const sorted = [...kept];
    sorted.sort((a, b) => {
      if (peerSort === 'speed') return (b.upload_speed_bps ?? 0) - (a.upload_speed_bps ?? 0);
      return (b.size ?? 0) - (a.size ?? 0);
    });
    return sorted;
  }, [peerResult, codecFilter, bitDepthFilter, minSpeedFilter, freeSlotsOnly, folderMatch, peerSort]);

  const resetProFilters = () => {
    setCodecFilter('all');
    setBitDepthFilter('any');
    setMinSpeedFilter('0');
    setFreeSlotsOnly(false);
    setFolderMatch('');
    setPeerSort('best');
  };

  const isBusy = sourceMode === 'catalog' ? catalogFetching : peerSearchMut.isPending;
  const gridClass = gridColsForCardSize(cardSize);

  return (
    <div ref={rootRef} className="space-y-6">
      {/* Header + Uniform 38px Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="pd-display-md text-[var(--pd-ink-1)]">Search</h1>
          <p className="pd-body-sm mt-0.5 text-[var(--pd-ink-2)]">
            Catalog discovery, playlist import, and direct Soulseek peer search.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="md"
            icon="playlist_add"
            onClick={() => setPlaylistOpen(true)}
          >
            Import Playlist
          </Button>
          <Segmented<'catalog' | 'peers'>
            size="md"
            value={sourceMode}
            onChange={setSourceMode}
            options={[
              { value: 'catalog', label: 'Catalog', icon: 'album' },
              { value: 'peers', label: 'Soulseek Peers', icon: 'hub' },
            ]}
          />
        </div>
      </div>

      {/* Primary Search Bar (Uniform 44px lg height, full width, zero placeholder clipping) */}
      <div className="space-y-1.5">
        <form onSubmit={submit} className="flex w-full items-center gap-2">
          <div className="min-w-0 flex-1">
            <SearchInput
              ref={inputRef}
              size="lg"
              wrapperClassName="w-full"
              data-crate-search="true"
              data-pasted-link={pastedLinkPlatform ?? undefined}
              value={input}
              linkAccentColor={pastedLinkPlatform ? PLATFORM_META[pastedLinkPlatform].color : null}
              leading={
                pastedLinkPlatform ? (
                  <PlatformAppIcon source={pastedLinkPlatform} size={18} />
                ) : undefined
              }
              onValueChange={(next) => {
                setInput(next);
                if (next.trim().length > 0 && clipboardLinkHint) {
                  setClipboardLinkHint(null);
                }
              }}
              onFocus={() => void checkClipboardOnFocus()}
              extraTrailing={
                sourceMode === 'catalog' &&
                typeof navigator !== 'undefined' &&
                Boolean(navigator.clipboard?.readText) ? (
                  <button
                    type="button"
                    aria-label="Paste music link from clipboard"
                    data-pd-tooltip="Paste Apple Music, Deezer, or Spotify link"
                    onClick={() => void handlePasteLink()}
                    className="pd-press inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full text-[var(--pd-ink-3)] transition-colors hover:bg-[var(--pd-surface-3)] hover:text-[var(--pd-accent)]"
                  >
                    <Icon name="content_paste" size={18} />
                  </button>
                ) : undefined
              }
              placeholder={
                sourceMode === 'catalog'
                  ? 'Search artists, albums, tracks, or paste Apple Music / Deezer / Spotify URL…'
                  : 'Search raw Soulseek network peers…'
              }
            />
          </div>
          {sourceMode === 'peers' && (
            <Button
              variant={proFiltersOpen || activeProFilterCount > 0 ? 'secondary' : 'ghost'}
              size="lg"
              icon="tune"
              aria-expanded={proFiltersOpen}
              onClick={() => setProFiltersOpen((v) => !v)}
            >
              <span className="inline-flex items-center gap-1">
                <span>Filters{activeProFilterCount > 0 ? ` (${activeProFilterCount})` : ''}</span>
                <Icon
                  name="expand_more"
                  size={18}
                  className={`transition-transform duration-200 ${
                    proFiltersOpen ? 'rotate-180' : 'rotate-0'
                  }`}
                />
              </span>
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            size="lg"
            icon="search"
            loading={isBusy}
            disabled={input.trim().length < 2}
          >
            {sourceMode === 'catalog' ? 'Search' : 'Hunt Peers'}
          </Button>
        </form>
        {clipboardLinkHint && input.trim().length === 0 && sourceMode === 'catalog' && (
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                const url = clipboardLinkHint;
                setClipboardLinkHint(null);
                runQuery(url, 'catalog');
              }}
              style={{
                height: 'var(--pd-h-sm)',
                borderRadius: 'var(--r-pill)',
                backgroundColor: 'var(--pd-accent-soft)',
                color: 'var(--pd-accent)',
                border: '1px solid color-mix(in srgb, var(--pd-accent) 34%, transparent)',
              }}
              className="pd-press pd-caption inline-flex max-w-full cursor-pointer items-center gap-1.5 px-3 font-medium"
            >
              <Icon name="link" size={15} className="shrink-0" />
              <span className="truncate">Link in clipboard · Open now</span>
            </button>
            <button
              type="button"
              aria-label="Dismiss clipboard link suggestion"
              onClick={() => {
                dismissedClipboardLinkRef.current = clipboardLinkHint;
                setClipboardLinkHint(null);
              }}
              className="pd-press pd-micro-action"
            >
              <Icon name="close" size={15} />
            </button>
          </div>
        )}
        {input.trim().length < 2 && (
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <p className="pd-caption text-[var(--pd-ink-3)]">
              Type 2+ characters, or try <span className="text-[var(--pd-ink-2)]">in:library</span>, <span className="text-[var(--pd-ink-2)]">artist:</span>, <span className="text-[var(--pd-ink-2)]">year:</span>
            </p>
          </div>
        )}
      </div>

      {/* Soulseek Pro Filters Panel (smooth Grid Row Accordion) */}
      {sourceMode === 'peers' && (
        <div
          style={{
            transition: 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
          }}
          className={`grid ${proFiltersOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
        >
          <div className="overflow-hidden">
            <Card padding="md" className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Icon name="tune" size={18} style={{ color: 'var(--pd-accent)' }} />
                  <span className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                    Soulseek Pro Filters
                  </span>
                </div>
                {activeProFilterCount > 0 && (
                  <Button size="sm" variant="ghost" icon="restart_alt" onClick={resetProFilters}>
                    Reset
                  </Button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <Select<CodecFilter>
                  size="sm"
                  value={codecFilter}
                  onChange={setCodecFilter}
                  options={[
                    { value: 'all', label: 'Any Codec' },
                    { value: 'lossless', label: 'Lossless (FLAC / WAV)' },
                    { value: 'flac', label: 'FLAC only' },
                    { value: 'wav', label: 'WAV only' },
                    { value: 'lossy', label: 'Lossy (MP3 / AAC)' },
                  ]}
                />
                <Select<BitDepthFilter>
                  size="sm"
                  value={bitDepthFilter}
                  onChange={setBitDepthFilter}
                  options={[
                    { value: 'any', label: 'Any Bit Depth' },
                    { value: '24', label: '24-bit Hi-Res' },
                    { value: '16', label: '16-bit CD' },
                  ]}
                />
                <Select<MinSpeedFilter>
                  size="sm"
                  value={minSpeedFilter}
                  onChange={setMinSpeedFilter}
                  options={[
                    { value: '0', label: 'Any Speed' },
                    { value: '100', label: '100+ KB/s' },
                    { value: '500', label: '500+ KB/s' },
                    { value: '1024', label: '1+ MB/s' },
                    { value: '2048', label: '2+ MB/s' },
                  ]}
                />
                <Select<PeerSort>
                  size="sm"
                  value={peerSort}
                  onChange={setPeerSort}
                  aria-label="Sort Soulseek peers"
                  options={[
                    { value: 'best', label: 'Best Match' },
                    { value: 'speed', label: 'Fastest Speed' },
                    { value: 'size', label: 'Largest File' },
                  ]}
                />
                <div className="min-w-[180px] flex-1">
                  <Input
                    size="sm"
                    icon="folder"
                    value={folderMatch}
                    onChange={(e) => setFolderMatch(e.target.value)}
                    placeholder="Match folder or filename…"
                  />
                </div>
              </div>

              <ToggleRow
                title="Free slots only"
                description="Hide peers with full upload queues so downloads start immediately."
                checked={freeSlotsOnly}
                onChange={setFreeSlotsOnly}
              />
            </Card>
          </div>
        </div>
      )}

      {/* Mode Content (Catalog / Soulseek Peers) */}
      <div key={sourceMode} className="pd-view-enter space-y-6">
      {/* Catalog Mode */}
      {sourceMode === 'catalog' && (
        <>
          {catalogError && (
            <Card
              padding="md"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--pd-err) 12%, var(--pd-surface-2))',
                color: 'var(--pd-err)',
              }}
              className="pd-body-sm"
            >
              Catalog error: {(catalogError as Error).message}
            </Card>
          )}

          {catalogFetching && !hasCatalogHits && (
            <div className="space-y-6">
              <div className={`grid gap-4 ${gridClass}`}>
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="space-y-2">
                    <Skeleton className="aspect-square w-full" radius="sm" />
                    <Skeleton className="h-3.5 w-3/4" radius="sm" />
                    <Skeleton className="h-3 w-1/2" radius="sm" />
                  </div>
                ))}
              </div>
            </div>
          )}

          {!hasCatalogHits && !catalogFetching && input.trim().length < 2 && (
            <div className="space-y-5">
              {/* Recent Searches */}
              {recentSearches.length > 0 && (
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Recent Searches</h2>
                    <Button size="sm" variant="ghost" onClick={clearRecentSearches}>
                      Clear
                    </Button>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {recentSearches.map((term) => (
                      <button
                        key={term}
                        type="button"
                        onClick={() => runQuery(term, 'catalog')}
                        style={{
                          height: 'var(--pd-h-sm)',
                          borderRadius: 'var(--r-pill)',
                          color: 'var(--pd-ink-1)',
                        }}
                        className="pd-press pd-body-sm inline-flex items-center gap-1.5 bg-[var(--pd-surface-2)] px-3.5 cursor-pointer transition-colors hover:bg-[var(--pd-surface-3)]"
                      >
                        <Icon name="history" size={16} className="text-[var(--pd-ink-3)]" />
                        <span>{term}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Quick Dig Suggestions */}
              <section className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Quick Dig</h2>
                  <span className="pd-caption text-[var(--pd-ink-3)]">
                    {quickDig?.suggestions?.length
                      ? quickDig.vibe_label
                      : 'One-click catalog lookup'}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {quickDigItems.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => runQuery(item.query, 'catalog')}
                      style={{
                        height: 'var(--pd-h-sm)',
                        borderRadius: 'var(--r-pill)',
                        color: 'var(--pd-ink-1)',
                      }}
                      className="pd-press pd-body-sm inline-flex items-center gap-1.5 bg-[var(--pd-surface-2)] px-3.5 cursor-pointer transition-colors hover:bg-[var(--pd-surface-3)]"
                    >
                      <Icon name={item.icon} size={15} className="text-[var(--pd-accent)]" />
                      <span>{item.label}</span>
                    </button>
                  ))}
                </div>
              </section>

              {/* New Drops from Followed Artists */}
              {radarReleases.length > 0 && (
                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                      New Drops from Followed Artists
                    </h2>
                    <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
                      {radarReleases.length} {radarReleases.length === 1 ? 'release' : 'releases'}
                    </span>
                  </div>
                  <div className={`grid gap-4 ${gridClass}`}>
                    {radarReleases.slice(0, 6).map((rel) => (
                      <button
                        key={`${rel.provider}-${rel.id}`}
                        type="button"
                        onClick={() => onOpenCatalogAlbum(rel.provider, rel.id)}
                        style={{ borderRadius: 'var(--r-lg)' }}
                        className="pd-press group flex flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)] cursor-pointer"
                      >
                        <div
                          style={{ borderRadius: 'var(--r-sm)' }}
                          className="relative aspect-square w-full overflow-hidden bg-[var(--pd-surface-2)]"
                        >
                          <CoverImage
                            src={rel.cover_url}
                            alt={rel.title}
                            radius="sm"
                            className="pd-cover-zoom h-full w-full object-cover"
                          />
                        </div>
                        <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                          {rel.title}
                        </p>
                        <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                          {rel.artist_name} · {rel.days_ago === 0 ? 'Today' : `${rel.days_ago}d ago`}
                        </p>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* From Your Most Downloaded / Active Artists */}
              {topActiveArtists.length > 0 && (
                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                      From Your Most Active Artists
                    </h2>
                    <span className="pd-caption text-[var(--pd-ink-3)]">
                      Open artist profile
                    </span>
                  </div>
                  <div className={`grid gap-4 ${gridClass}`}>
                    {topActiveArtists.map((ar) => (
                      <button
                        key={ar.id}
                        type="button"
                        {...getArtistHoverHandlers({
                          localArtistId: ar.id,
                          artistName: ar.display_name,
                          provider: ar.deezer_id ? 'deezer' : ar.itunes_id ? 'itunes' : null,
                          catalogId: ar.deezer_id ?? ar.itunes_id,
                        })}
                        onClick={() =>
                          onOpenLocalArtist
                            ? onOpenLocalArtist(ar.id)
                            : runQuery(ar.display_name, 'catalog')
                        }
                        style={{ borderRadius: 'var(--r-lg)' }}
                        className="pd-press group flex flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)] cursor-pointer"
                      >
                        <div className="aspect-square w-full overflow-hidden rounded-full bg-[var(--pd-surface-2)]">
                          {(() => {
                            const portrait = resolveArtistPortrait({
                              localArtistId: ar.id,
                              bannerPath: ar.banner_path,
                              localImageUrl: ar.image_url,
                              size: 320,
                            });
                            return (
                              <CoverImage
                                src={portrait.primary}
                                fallbackSrc={portrait.fallback}
                                alt={ar.display_name}
                                radius="pill"
                                fallbackIconName="person"
                                className="pd-cover-zoom h-full w-full object-cover"
                              />
                            );
                          })()}
                        </div>
                        <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                          {ar.display_name}
                        </p>
                        <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                          {ar.album_count} {ar.album_count === 1 ? 'release' : 'releases'} ·{' '}
                          {ar.track_count} {ar.track_count === 1 ? 'track' : 'tracks'}
                        </p>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Recently Added Local Albums fallback if no active artists yet */}
              {topActiveArtists.length === 0 && recentLocalAlbums.length > 0 && (
                <section className="space-y-3">
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">From Your Library</h2>
                  <div className={`grid gap-4 ${gridClass}`}>
                    {recentLocalAlbums.slice(0, 6).map((alb) => (
                      <button
                        key={alb.id}
                        type="button"
                        onClick={() =>
                          onOpenLocalAlbum
                            ? onOpenLocalAlbum(alb.id)
                            : runQuery(`${alb.artist_name} ${alb.title}`, 'catalog')
                        }
                        style={{ borderRadius: 'var(--r-lg)' }}
                        className="pd-press group flex flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)] cursor-pointer"
                      >
                        <div
                          style={{ borderRadius: 'var(--r-sm)' }}
                          className="aspect-square w-full overflow-hidden bg-[var(--pd-surface-2)]"
                        >
                          <CoverImage
                            src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`)}
                            alt={alb.title}
                            radius="sm"
                            className="pd-cover-zoom h-full w-full object-cover"
                          />
                        </div>
                        <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                          {alb.title}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {alb.artist_name}
                        </p>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Fallback EmptyState only if nothing is in library or history yet */}
              {recentSearches.length === 0 &&
                radarReleases.length === 0 &&
                topActiveArtists.length === 0 &&
                recentLocalAlbums.length === 0 && (
                  <EmptyState
                    icon="search"
                    title="Search the music catalog"
                    description="Cross-references Deezer & MusicBrainz against your local library in real time, or paste a Spotify, Apple Music, or Deezer playlist URL."
                    action={
                      <Button
                        variant="secondary"
                        size="md"
                        icon="playlist_add"
                        onClick={() => setPlaylistOpen(true)}
                      >
                        Import Playlist
                      </Button>
                    }
                  />
                )}
            </div>
          )}

          {!hasCatalogHits && !catalogFetching && input.trim().length >= 2 && (
            <EmptyState
              icon="search_off"
              title={`No catalog matches for "${input.trim()}"`}
              description="Try a different spelling, paste an Apple Music, Deezer, or Spotify link, or search directly across Soulseek peers."
              action={
                <Button
                  variant="primary"
                  size="md"
                  icon="hub"
                  onClick={() => {
                    setSourceMode('peers');
                    runQuery(input, 'peers');
                  }}
                >
                  Search Soulseek Network
                </Button>
              }
            />
          )}

          {catalogData && hasCatalogHits && (
            <div className="space-y-6">
              {rankedCatalog?.typoNotice &&
                !catalogData.url_intent &&
                !isDirectSearchUrl(input) && (
                <Card
                  padding="sm"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--pd-warn) 10%, var(--pd-surface-2))',
                  }}
                  className="pd-body-sm flex items-center gap-2 px-4 py-2.5 text-[var(--pd-ink-1)]"
                >
                  <Icon name="spellcheck" size={18} style={{ color: 'var(--pd-warn)' }} />
                  <span>
                    Showing results for{' '}
                    <span className="font-semibold text-[var(--pd-warn)]">
                      {rankedCatalog.typoNotice}
                    </span>
                  </span>
                </Card>
              )}

              {/* Catalog section tabs (zero redundant release-type dropdown on All tab) */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <Segmented<CatalogSectionFilter>
                    size="md"
                    value={catalogSection}
                    onChange={setCatalogSection}
                    aria-label="Filter catalog section"
                    options={[
                      { value: 'all', label: 'All' },
                      { value: 'artists', label: 'Artists', badge: rankedArtists.length },
                      { value: 'albums', label: 'Albums', badge: rankedStudioAlbums.length },
                      { value: 'singles_eps', label: 'Singles & EPs', badge: rankedSinglesEps.length },
                      { value: 'tracks', label: 'Songs', badge: filteredCatalogTracks.length },
                    ]}
                  />
                  {catalogFetching && (
                    <span className="pd-caption inline-flex items-center gap-1.5 text-[var(--pd-ink-2)]">
                      <Icon
                        name="progress_activity"
                        size={16}
                        className="animate-spin text-[var(--pd-accent)]"
                      />
                      <span>Updating catalog…</span>
                    </span>
                  )}
                </div>
                {catalogSection !== 'all' && catalogSection !== 'artists' && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Select<CatalogSort>
                      size="md"
                      value={catalogSort}
                      onChange={setCatalogSort}
                      aria-label="Sort catalog results"
                      options={[
                        { value: 'relevance', label: 'Relevance' },
                        { value: 'newest', label: 'Newest' },
                        { value: 'title', label: 'Title (A–Z)' },
                      ]}
                    />
                  </div>
                )}
              </div>

              {/* ALL TAB: Split 40/60 Hero (Wide >= 1024px) / Compact Horizontal Banner (< 1024px) */}
              {catalogSection === 'all' && activeTopResult && (() => {
                const top = activeTopResult;
                const isArtist = top.kind === 'artist';
                const isAlbum = top.kind === 'album';
                const isTrack = top.kind === 'track';
                const title = isArtist ? top.item.name : top.item.title;
                const topScrimRgb = isLightTheme ? '244,242,237' : '12,12,16';
                const topInLibrary = isArtist
                  ? Boolean(top.item.in_library || top.item.local_artist_id)
                  : isAlbum
                    ? Boolean(top.item.local_album_id || top.item.owned_tracks > 0)
                    : Boolean(top.item.local_track_id);
                const topEyebrow = isArtist
                  ? 'Artist'
                  : isAlbum
                    ? (() => {
                        const rt = (top.item.release_type ?? 'album').toLowerCase();
                        return rt === 'ep' ? 'EP' : rt === 'single' ? 'Single' : 'Album';
                      })()
                    : 'Song';
                const isTrackPlaying =
                  isTrack &&
                  isPlayerPlaying &&
                  isSamePlayerTrack(currentTrack, {
                    localTrackId: top.item.local_track_id ?? null,
                    catalogTrackId: top.item.id,
                    srcUrl: top.item.preview_url ?? '',
                  });
                const activeUrlIntent = catalogData.url_intent ?? null;
                const topGradient = buildHighlightCardGradient(
                  topResultAmbientRgb,
                  isLightTheme,
                  'var(--pd-accent)',
                );
                const topJob = isTrack
                  ? findJobForTrack(jobs, {
                      catalogTrackId: top.item.id,
                      artist: top.item.artist_name,
                      track: top.item.title,
                    })
                  : undefined;
                const topTrackKey = isTrack
                  ? trackOptimisticKey({
                      catalogTrackId: top.item.id,
                      artist: top.item.artist_name,
                      track: top.item.title,
                    })
                  : '';

                const openTopPrimary = () => {
                  if (isArtist) openCatalogOrLocalArtist(top.item);
                  else if (isAlbum) openCatalogOrLocalAlbum(top.item);
                  else playCatalogTrackNow(top.item);
                };

                const albumTotal = isAlbum ? (top.item.track_count ?? 0) : 0;
                const albumComplete = isAlbum && albumTotal > 0 && top.item.owned_tracks >= albumTotal;

                return (
                  <div
                    data-search-bento="true"
                    className={`grid items-stretch gap-4 ${
                      topHeroTracks.length > 0
                        ? 'grid-cols-1 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]'
                        : 'grid-cols-1'
                    }`}
                  >
                    {/* Left: Top Result */}
                    <section className="flex min-w-0 flex-col gap-2.5">
                      <div className="flex min-h-[32px] items-center justify-between gap-2">
                        <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Top Result</h2>
                      </div>
                      <div
                        role="button"
                        tabIndex={0}
                        data-search-top-result-card="true"
                        onClick={openTopPrimary}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openTopPrimary();
                          }
                        }}
                        onMouseEnter={() => setTopResultInteracting(true)}
                        onMouseLeave={() => setTopResultInteracting(false)}
                        onFocus={() => setTopResultInteracting(true)}
                        onBlur={() => setTopResultInteracting(false)}
                        style={{
                          borderRadius: 'var(--r-lg)',
                          background: topGradient,
                        }}
                        data-top-variant={isArtist ? 'artist' : isAlbum ? 'album' : 'track'}
                        className="group/top relative flex min-h-[176px] flex-1 basis-0 cursor-pointer flex-col justify-end gap-3 overflow-hidden p-5 transition-transform duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-accent)] lg:min-h-[200px]"
                      >
                        {/* Variant 1: Artist editorial banner (full-bleed photo + directional scrim) */}
                        {isArtist && (
                          <>
                            <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0">
                              <CoverImage
                                src={topResultArtworkUrl}
                                alt=""
                                radius="none"
                                ratio="none"
                                fallbackIconName="person"
                                className="h-full w-full object-cover object-[50%_22%] transition-transform duration-500 group-hover/top:scale-105"
                              />
                            </div>
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-0 z-[1]"
                              style={{
                                background: `linear-gradient(90deg, rgba(${topScrimRgb},0.96) 0%, rgba(${topScrimRgb},0.78) 40%, rgba(${topScrimRgb},0.14) 100%), linear-gradient(0deg, rgba(${topScrimRgb},0.86) 0%, rgba(${topScrimRgb},0) 58%)`,
                              }}
                            />
                          </>
                        )}
                        {/* Variant 2: Album / EP / Single (atmospheric cover wash + distinct sleeve) */}
                        {isAlbum && (
                          <>
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-0 z-0 opacity-70"
                            >
                              <CoverImage
                                src={topResultArtworkUrl}
                                alt=""
                                radius="none"
                                ratio="none"
                                fallbackIconName="album"
                                className="h-full w-full scale-125 object-cover blur-[28px] saturate-150"
                              />
                            </div>
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-0 z-[1]"
                              style={{
                                background: `linear-gradient(90deg, rgba(${topScrimRgb},0.94) 0%, rgba(${topScrimRgb},0.7) 52%, rgba(${topScrimRgb},0.3) 100%)`,
                              }}
                            />
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute right-5 top-1/2 z-[2] h-[120px] w-[120px] -translate-y-1/2 overflow-hidden rounded-[8px] ring-1 ring-black/10 transition-transform duration-300 group-hover/top:scale-[1.03]"
                              style={{ boxShadow: 'var(--pd-shadow-lg)' }}
                            >
                              <CoverImage
                                src={topResultArtworkUrl}
                                alt=""
                                radius="sm"
                                fallbackIconName="album"
                                className="h-full w-full object-cover"
                              />
                            </div>
                          </>
                        )}
                        {/* Variant 3: Song / pasted link (cover-extracted ambient gradient + compact art) */}
                        {isTrack && (
                          <>
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute -right-10 -top-12 z-0 h-56 w-56 rounded-full blur-[44px]"
                              style={{
                                background: topResultAmbientRgb
                                  ? `rgba(${topResultAmbientRgb}, ${isLightTheme ? 0.42 : 0.6})`
                                  : 'color-mix(in oklch, var(--pd-accent) 40%, transparent)',
                              }}
                            />
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-0 z-[1]"
                              style={{
                                background: `linear-gradient(180deg, rgba(${topScrimRgb},0) 0%, rgba(${topScrimRgb},0.55) 100%)`,
                              }}
                            />
                            <div
                              aria-hidden="true"
                              className="pointer-events-none absolute right-5 top-5 z-[2] h-[72px] w-[72px] overflow-hidden rounded-[8px]"
                              style={{ boxShadow: 'var(--pd-shadow-md)' }}
                            >
                              <CoverImage
                                src={topResultArtworkUrl}
                                alt=""
                                radius="sm"
                                fallbackIconName="music_note"
                                className="h-full w-full object-cover"
                              />
                            </div>
                          </>
                        )}
                        <div
                          className={`relative z-10 min-w-0 ${isAlbum ? 'max-w-[calc(100%-136px)]' : isTrack ? 'max-w-[calc(100%-96px)]' : 'max-w-full'}`}
                        >
                          <p className="pd-caption flex items-center gap-1.5 font-semibold uppercase tracking-wide text-[var(--pd-ink-2)]">
                            <span>{topEyebrow}</span>
                            {topInLibrary && (
                              <span className="inline-flex items-center gap-1 normal-case tracking-normal text-[var(--pd-hires)]">
                                <Icon name="check_circle" size={14} />
                                In Library
                              </span>
                            )}
                          </p>
                          <p className="pd-display-sm mt-1 truncate text-[26px] font-bold leading-tight text-[var(--pd-ink-1)]">
                            <SearchHighlightText text={title} query={input} />
                          </p>
                          {!isArtist && (
                            <p className="pd-body-sm mt-0.5 truncate text-[var(--pd-ink-2)]">
                              {top.item.artist_name}
                            </p>
                          )}
                        </div>

                        <div
                          onClick={(e) => e.stopPropagation()}
                          className="relative z-10 flex shrink-0 flex-wrap items-center gap-2"
                        >
                          {isTrack && (
                            <Button
                              variant="primary"
                              size="md"
                              icon={isTrackPlaying ? 'pause' : 'play_arrow'}
                              onClick={() => playCatalogTrackNow(top.item)}
                            >
                              {isTrackPlaying
                                ? 'Pause'
                                : top.item.local_track_id
                                  ? 'Play'
                                  : 'Preview'}
                            </Button>
                          )}
                          {isTrack && activeUrlIntent && (
                            <Button
                              variant="secondary"
                              size="md"
                              icon="album"
                              onClick={() => openUrlIntent(activeUrlIntent)}
                            >
                              Open Release
                            </Button>
                          )}
                          {isAlbum && (
                            <Button
                              variant="primary"
                              size="md"
                              icon="album"
                              onClick={() =>
                                activeUrlIntent
                                  ? openUrlIntent(activeUrlIntent)
                                  : openCatalogOrLocalAlbum(top.item)
                              }
                            >
                              {activeUrlIntent ? 'Open Release' : 'Open'}
                            </Button>
                          )}
                          {isArtist && (
                            <Button
                              variant="primary"
                              size="md"
                              icon="person"
                              onClick={() =>
                                activeUrlIntent
                                  ? openUrlIntent(activeUrlIntent)
                                  : openCatalogOrLocalArtist(top.item)
                              }
                            >
                              {activeUrlIntent ? 'Open Artist' : 'Open'}
                            </Button>
                          )}
                          {activeUrlIntent && (
                            <PlatformAppIcon source={activeUrlIntent.source} size={20} />
                          )}
                          {isTrack && !top.item.local_track_id && (
                            <Button
                              variant="secondary"
                              size="md"
                              icon="download"
                              onClick={() => enqueueTrack(top.item)}
                              disabled={Boolean(topJob || optimisticKeys[topTrackKey])}
                            >
                              {topJob || optimisticKeys[topTrackKey] ? 'Queued' : 'Grab'}
                            </Button>
                          )}
                          {isAlbum && !albumComplete && (
                            <Button
                              variant="secondary"
                              size="md"
                              icon="download"
                              onClick={() => void grabAlbumMissing(top.item)}
                            >
                              Grab
                            </Button>
                          )}
                          {isTrack && (
                            <span
                              className={`ml-auto transition-opacity ${
                                isTrackPlaying
                                  ? 'opacity-100'
                                  : 'opacity-0 group-hover/top:opacity-100 group-focus-within/top:opacity-100'
                              }`}
                            >
                              <MicroEqualizer active={isTrackPlaying} />
                            </span>
                          )}
                        </div>
                      </div>
                    </section>

                    {/* Right: Top Songs (4 compact rows, tight symmetric padding, exact equal height with Top Result) */}
                    {topHeroTracks.length > 0 && (
                      <section className="flex min-w-0 flex-col gap-2.5">
                        <div className="flex min-h-[32px] items-center justify-between gap-2">
                          <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Songs</h2>
                          {filteredCatalogTracks.length > topHeroTracks.length && (
                            <Button
                              variant="ghost"
                              size="sm"
                              iconRight="arrow_forward"
                              onClick={() => setCatalogSection('tracks')}
                            >
                              See all
                            </Button>
                          )}
                        </div>
                        <Card
                          padding="none"
                          data-search-songs-card="true"
                          className="flex h-full flex-1 flex-col justify-start overflow-hidden p-2"
                        >
                          {topHeroTracks.map((tr: CatalogTrackResult, idx: number) => {
                            const job = findJobForTrack(jobs, {
                              catalogTrackId: tr.id,
                              artist: tr.artist_name,
                              track: tr.title,
                            });
                            const tKey = trackOptimisticKey({
                              catalogTrackId: tr.id,
                              artist: tr.artist_name,
                              track: tr.title,
                            });
                            const isLossyOwned =
                              Boolean(tr.local_track_id) &&
                              (tr.local_quality_tier === 'lossy_upgradeable' ||
                                tr.local_codec?.toLowerCase() === 'mp3');
                            const rowActive = isSamePlayerTrack(currentTrack, {
                              localTrackId: tr.local_track_id ?? null,
                              catalogTrackId: tr.id,
                              srcUrl: tr.preview_url ?? '',
                            });
                            const rowPlaying = rowActive && isPlayerPlaying;
                            const prevTr = idx > 0 ? topHeroTracks[idx - 1] : null;
                            const prevActive =
                              prevTr != null &&
                              isSamePlayerTrack(currentTrack, {
                                localTrackId: prevTr.local_track_id ?? null,
                                catalogTrackId: prevTr.id,
                                srcUrl: prevTr.preview_url ?? '',
                              });
                            const hideHeroSep =
                              rowActive ||
                              prevActive ||
                              hoveredHeroSongIdx === idx ||
                              hoveredHeroSongIdx === idx - 1;

                            return (
                              <div
                                key={`${tr.provider}-${tr.id}`}
                                onMouseEnter={() => setHoveredHeroSongIdx(idx)}
                                onMouseLeave={() =>
                                  setHoveredHeroSongIdx((cur) => (cur === idx ? null : cur))
                                }
                                className="flex flex-col"
                              >
                                {idx > 0 && (
                                  <div
                                    aria-hidden="true"
                                    className={`mx-3 h-px shrink-0 bg-[var(--pd-hairline)] transition-opacity duration-100 ${
                                      hideHeroSep ? 'opacity-0' : 'opacity-100'
                                    }`}
                                  />
                                )}
                                <TrackRow
                                  active={rowActive}
                                  playing={rowPlaying}
                                  className="rounded-[8px] py-2"
                                  leading={
                                    <button
                                      type="button"
                                      onClick={() => playCatalogTrackNow(tr)}
                                      style={{ borderRadius: 'var(--r-sm)' }}
                                      className="pd-press group/art relative h-10 w-10 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
                                      aria-label={
                                        rowPlaying
                                          ? `Pause ${tr.title}`
                                          : tr.local_track_id
                                            ? `Play ${tr.title}`
                                            : `Play 30s preview of ${tr.title}`
                                      }
                                      data-pd-tooltip={
                                        rowPlaying
                                          ? 'Pause'
                                          : tr.local_track_id
                                            ? 'Play local file'
                                            : 'Play 30s preview'
                                      }
                                    >
                                      <CoverImage
                                        src={mediaUrl(tr.cover_url)}
                                        alt={tr.title}
                                        radius="sm"
                                        fallbackIconSize={18}
                                      />
                                      <div
                                        data-search-play-overlay="true"
                                        className="absolute inset-0 flex items-center justify-center bg-black/55 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible/art:opacity-100"
                                      >
                                        <Icon
                                          name={rowPlaying ? 'pause' : 'play_arrow'}
                                          size={18}
                                          filled
                                          className="text-white"
                                        />
                                      </div>
                                    </button>
                                  }
                                  title={<SearchHighlightText text={tr.title} query={input} />}
                                  subtitle={
                                    <SearchHighlightText
                                      text={tr.artist_name}
                                      query={input}
                                    />
                                  }
                                  duration={fmtMs(tr.duration_ms)}
                                  actions={
                                    <InlineTrackAction
                                      compact
                                      owned={!!tr.local_track_id}
                                      ownedSlot={
                                        tr.local_track_id ? (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              openForLocalTrack({
                                                localTrackId: tr.local_track_id!,
                                                title: tr.title,
                                                artist: tr.artist_name,
                                                album: tr.album_title,
                                              })
                                            }
                                            className="pd-press cursor-pointer"
                                            data-pd-tooltip="Open Mastering Details"
                                          >
                                            {isLossyOwned ? (
                                              <Badge tone="warn" icon="upgrade">
                                                Upgrade
                                              </Badge>
                                            ) : studioTelemetry ? (
                                              <Badge
                                                tone={
                                                  tr.local_quality_tier === 'hires_verified'
                                                    ? 'hires'
                                                    : 'ok'
                                                }
                                                icon="verified"
                                              >
                                                {tr.local_codec?.toUpperCase() || 'FLAC'}
                                              </Badge>
                                            ) : (
                                              <Badge tone="ok" icon="check_circle">
                                                Owned
                                              </Badge>
                                            )}
                                          </button>
                                        ) : undefined
                                      }
                                      job={job}
                                      optimisticQueued={!!optimisticKeys[tKey]}
                                      onDownload={() => enqueueTrack(tr)}
                                    />
                                  }
                                />
                              </div>
                            );
                          })}
                        </Card>
                      </section>
                    )}
                  </div>
                );
              })()}

              {/* ALL TAB: Albums & Releases horizontal shelf (or full grid on Albums / Singles & EPs tabs) */}
              {(catalogSection === 'all' ||
                catalogSection === 'albums' ||
                catalogSection === 'singles_eps') &&
                filteredCatalogAlbums.length > 0 && (
                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                      {catalogSection === 'singles_eps' ? 'Singles & EPs' : 'Albums & Releases'}
                    </h2>
                    {catalogSection === 'all' && filteredCatalogAlbums.length > 4 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        iconRight="arrow_forward"
                        onClick={() => setCatalogSection('albums')}
                      >
                        See all
                      </Button>
                    )}
                  </div>
                  {(() => {
                    const displayAlbums =
                      catalogSection === 'all'
                        ? filteredCatalogAlbums.slice(0, 10)
                        : filteredCatalogAlbums;
                    const renderAlbumCard = (alb: CatalogAlbumResult) => {
                      const total = alb.track_count ?? 0;
                      const complete = total > 0 && alb.owned_tracks >= total;
                      const isOwnedComplete =
                        complete || (Boolean(alb.local_album_id) && alb.owned_tracks >= total);
                      const albumJobs = findJobsForAlbum(jobs, {
                        catalogAlbumId: alb.id,
                        artist: alb.artist_name,
                        album: alb.title,
                      });
                      const albKey = albumOptimisticKey({
                        catalogAlbumId: alb.id,
                        artist: alb.artist_name,
                        album: alb.title,
                      });
                      const rt = (alb.release_type ?? '').trim().toLowerCase();
                      const releaseTypeLabel =
                        rt === 'ep'
                          ? 'EP'
                          : rt === 'album'
                            ? 'Album'
                            : rt === 'single'
                              ? 'Single'
                              : rt === 'compilation'
                                ? 'Compilation'
                                : '';
                      const yearLabel = alb.release_date ? alb.release_date.slice(0, 4) : '';
                      const metaSubtitle = [releaseTypeLabel, yearLabel].filter(Boolean).join(' · ');
                      const showBottomAction =
                        !isOwnedComplete || albumJobs.length > 0 || Boolean(optimisticKeys[albKey]);

                      return (
                        <div
                          key={`${alb.provider}-${alb.id}`}
                          style={{ borderRadius: 'var(--r-lg)' }}
                          className={`group flex min-w-0 flex-col overflow-hidden p-2 transition-colors hover:bg-[var(--pd-surface-2)] ${
                            catalogSection === 'all' ? 'w-[172px] shrink-0' : ''
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => openCatalogOrLocalAlbum(alb)}
                            onContextMenu={(e) =>
                              openCrateContextMenu(
                                e,
                                [
                                  {
                                    label: 'Open Release',
                                    icon: 'album',
                                    onSelect: () => openCatalogOrLocalAlbum(alb),
                                  },
                                  ...(alb.artist_id || alb.artist_name
                                    ? [
                                        {
                                          label: 'Open Artist',
                                          icon: 'person',
                                          onSelect: () =>
                                            openArtistFromSearch(
                                              alb.provider,
                                              alb.artist_id,
                                              alb.artist_name,
                                            ),
                                        },
                                      ]
                                    : []),
                                  ...(!complete
                                    ? [
                                        {
                                          label: 'Grab Missing Tracks',
                                          icon: 'download',
                                          onSelect: () => void grabAlbumMissing(alb),
                                        },
                                      ]
                                    : []),
                                  { type: 'separator' },
                                  {
                                    label: 'Copy Release Title',
                                    icon: 'content_copy',
                                    onSelect: () =>
                                      void copyTextWithToast(
                                        `${alb.artist_name} - ${alb.title}`,
                                        'Copied release title',
                                      ),
                                  },
                                  ...(alb.local_album_id && !isNativeMobile()
                                    ? [
                                        { type: 'separator' as const },
                                        {
                                          label: 'Reveal in Explorer',
                                          icon: 'folder_open',
                                          onSelect: () => {
                                            void api
                                              .revealInExplorer({ album_id: alb.local_album_id! })
                                              .catch(() => {});
                                          },
                                        },
                                      ]
                                    : []),
                                ],
                                alb.title,
                              )
                            }
                            className="pd-press text-left"
                          >
                            <div
                              style={{ borderRadius: 'var(--r-sm)' }}
                              className="relative aspect-square overflow-hidden bg-[var(--pd-surface-2)]"
                            >
                              <CoverImage
                                src={mediaUrl(alb.cover_url)}
                                alt={alb.title}
                                radius="sm"
                                className="pd-cover-zoom h-full w-full object-cover"
                              />
                              {isOwnedComplete && <OwnedCoverBadge />}
                            </div>
                            <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                              <SearchHighlightText text={alb.title} query={input} />
                            </p>
                            <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                              {alb.artist_name}
                            </p>
                            {metaSubtitle && (
                              <p className="pd-micro pd-tabular mt-0.5 truncate text-[var(--pd-ink-3)]">
                                {metaSubtitle}
                              </p>
                            )}
                          </button>

                          {showBottomAction && (
                            <div className="mt-auto pt-2.5">
                              <InlineAlbumAction
                                complete={complete}
                                ownedTracks={alb.owned_tracks}
                                totalTracks={total}
                                albumJobs={albumJobs}
                                optimisticQueued={!!optimisticKeys[albKey]}
                                variant="card"
                                onGrabMissing={() => grabAlbumMissing(alb)}
                              />
                            </div>
                          )}
                        </div>
                      );
                    };

                    return catalogSection === 'all' ? (
                      <HorizontalRail itemCount={displayAlbums.length}>
                        {displayAlbums.map(renderAlbumCard)}
                      </HorizontalRail>
                    ) : (
                      <div className={`grid gap-4 ${gridClass}`}>
                        {displayAlbums.map(renderAlbumCard)}
                      </div>
                    );
                  })()}
                </section>
              )}

              {/* ALL TAB: Artists horizontal shelf (or full grid on Artists tab) */}
              {(catalogSection === 'all' || catalogSection === 'artists') &&
                rankedArtists.length > 0 && (
                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Artists</h2>
                    {catalogSection === 'all' && rankedArtists.length > 4 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        iconRight="arrow_forward"
                        onClick={() => setCatalogSection('artists')}
                      >
                        See all
                      </Button>
                    )}
                  </div>
                  {(() => {
                    const displayArtists =
                      catalogSection === 'all' ? rankedArtists.slice(0, 10) : rankedArtists;
                    const renderArtistCard = (art: CatalogArtistResult) => (
                      <button
                        key={`${art.provider}-${art.id}`}
                        type="button"
                        {...getArtistHoverHandlers({
                          provider: art.provider,
                          catalogId: art.id,
                          localArtistId: art.local_artist_id,
                          artistName: art.name,
                        })}
                        onClick={() => openCatalogOrLocalArtist(art)}
                        onContextMenu={(e) =>
                          openCrateContextMenu(
                            e,
                            [
                              {
                                label: 'Open Artist',
                                icon: 'person',
                                onSelect: () => openCatalogOrLocalArtist(art),
                              },
                              {
                                label: 'Copy Artist Name',
                                icon: 'content_copy',
                                onSelect: () =>
                                  void copyTextWithToast(art.name, 'Copied artist name'),
                              },
                            ],
                            art.name,
                          )
                        }
                        style={{ borderRadius: 'var(--r-lg)' }}
                        className={`pd-press group flex flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)] ${
                          catalogSection === 'all' ? 'w-[152px] shrink-0' : ''
                        }`}
                      >
                        <div className="aspect-square w-full overflow-hidden rounded-full bg-[var(--pd-surface-2)]">
                          <CoverImage
                            src={
                              art.image_url &&
                              (art.image_url.startsWith('/api/v1/artwork/artist/') ||
                                isValidArtistPortraitUrl(art.image_url))
                                ? mediaUrl(art.image_url)
                                : null
                            }
                            alt={art.name}
                            radius="pill"
                            fallbackIconName="person"
                            className="pd-cover-zoom h-full w-full object-cover"
                          />
                        </div>
                        <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                          <SearchHighlightText text={art.name} query={input} />
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {art.in_library ? 'In Library' : 'Artist'}
                        </p>
                      </button>
                    );

                    return catalogSection === 'all' ? (
                      <HorizontalRail itemCount={displayArtists.length}>
                        {displayArtists.map(renderArtistCard)}
                      </HorizontalRail>
                    ) : (
                      <div className={`grid gap-4 ${gridClass}`}>
                        {displayArtists.map(renderArtistCard)}
                      </div>
                    );
                  })()}
                </section>
              )}

              {/* SONGS TAB: Full ranked track list with standalone 1px dividers */}
              {catalogSection === 'tracks' && filteredCatalogTracks.length > 0 && (
                <section className="space-y-3">
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Songs</h2>
                  <Card padding="none" className="overflow-hidden p-2">
                    {filteredCatalogTracks.map((tr: CatalogTrackResult, idx: number) => {
                      const job = findJobForTrack(jobs, {
                        catalogTrackId: tr.id,
                        artist: tr.artist_name,
                        track: tr.title,
                      });
                      const tKey = trackOptimisticKey({
                        catalogTrackId: tr.id,
                        artist: tr.artist_name,
                        track: tr.title,
                      });
                      const isLossyOwned =
                        Boolean(tr.local_track_id) &&
                        (tr.local_quality_tier === 'lossy_upgradeable' ||
                          tr.local_codec?.toLowerCase() === 'mp3');
                      const rowActive = isSamePlayerTrack(currentTrack, {
                        localTrackId: tr.local_track_id ?? null,
                        catalogTrackId: tr.id,
                        srcUrl: tr.preview_url ?? '',
                      });
                      const rowPlaying = rowActive && isPlayerPlaying;
                      const prevTr = idx > 0 ? filteredCatalogTracks[idx - 1] : null;
                      const prevActive =
                        prevTr != null &&
                        isSamePlayerTrack(currentTrack, {
                          localTrackId: prevTr.local_track_id ?? null,
                          catalogTrackId: prevTr.id,
                          srcUrl: prevTr.preview_url ?? '',
                        });
                      const hideSongSep =
                        rowActive ||
                        prevActive ||
                        hoveredAllSongIdx === idx ||
                        hoveredAllSongIdx === idx - 1;

                      return (
                        <div
                          key={`${tr.provider}-${tr.id}`}
                          onMouseEnter={() => setHoveredAllSongIdx(idx)}
                          onMouseLeave={() =>
                            setHoveredAllSongIdx((cur) => (cur === idx ? null : cur))
                          }
                        >
                          {idx > 0 && (
                            <div
                              aria-hidden="true"
                              className={`mx-3 h-px bg-[var(--pd-hairline)] transition-opacity duration-100 ${
                                hideSongSep ? 'opacity-0' : 'opacity-100'
                              }`}
                            />
                          )}
                          <TrackRow
                            active={rowActive}
                            playing={rowPlaying}
                            className="rounded-[8px]"
                            onContextMenu={(e) =>
                              openCrateContextMenu(
                                e,
                                [
                                  {
                                    label: tr.local_track_id
                                      ? 'Play Track'
                                      : 'Play 30s Preview',
                                    icon: 'play_arrow',
                                    onSelect: () => playCatalogTrackNow(tr),
                                  },
                                  ...(tr.local_track_id
                                    ? [
                                        {
                                          label: 'Mastering Details',
                                          icon: 'graphic_eq',
                                          onSelect: () =>
                                            openForLocalTrack({
                                              localTrackId: tr.local_track_id!,
                                              title: tr.title,
                                              artist: tr.artist_name,
                                              album: tr.album_title,
                                            }),
                                        },
                                      ]
                                    : [
                                        {
                                          label: 'Grab Track',
                                          icon: 'download',
                                          onSelect: () => enqueueTrack(tr),
                                        },
                                        {
                                          label: 'Choose Source…',
                                          icon: 'tune',
                                          onSelect: () => enqueueTrack(tr, true),
                                        },
                                      ]),
                                  ...(tr.album_id
                                    ? [
                                        {
                                          label: 'Open Album',
                                          icon: 'album',
                                          onSelect: () =>
                                            onOpenCatalogAlbum(tr.provider, tr.album_id),
                                        },
                                      ]
                                    : []),
                                  ...(tr.artist_name
                                    ? [
                                        {
                                          label: 'Open Artist',
                                          icon: 'person',
                                          onSelect: () =>
                                            openArtistFromSearch(tr.provider, null, tr.artist_name),
                                        },
                                      ]
                                    : []),
                                  { type: 'separator' },
                                  {
                                    label: 'Copy Track Title',
                                    icon: 'content_copy',
                                    onSelect: () =>
                                      void copyTextWithToast(
                                        `${tr.artist_name} — ${tr.title}`,
                                        'Copied track',
                                      ),
                                  },
                                  ...(tr.local_track_id && !isNativeMobile()
                                    ? [
                                        { type: 'separator' as const },
                                        {
                                          label: 'Reveal in Explorer',
                                          icon: 'folder_open',
                                          onSelect: () => {
                                            void api
                                              .revealInExplorer({ track_id: tr.local_track_id! })
                                              .catch(() => {});
                                          },
                                        },
                                      ]
                                    : []),
                                ],
                                tr.title,
                              )
                            }
                            leading={
                              <button
                                type="button"
                                onClick={() => playCatalogTrackNow(tr)}
                                style={{ borderRadius: 'var(--r-sm)' }}
                                className="pd-press group/art relative h-10 w-10 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
                                aria-label={
                                  rowPlaying
                                    ? `Pause ${tr.title}`
                                    : tr.local_track_id
                                      ? `Play ${tr.title}`
                                      : `Play 30s preview of ${tr.title}`
                                }
                                data-pd-tooltip={
                                  rowPlaying
                                    ? 'Pause'
                                    : tr.local_track_id
                                      ? 'Play local file'
                                      : 'Play 30s preview'
                                }
                              >
                                <CoverImage
                                  src={mediaUrl(tr.cover_url)}
                                  alt={tr.title}
                                  radius="sm"
                                  fallbackIconSize={18}
                                />
                                <div
                                  data-search-play-overlay="true"
                                  className="absolute inset-0 flex items-center justify-center bg-black/55 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible/art:opacity-100"
                                >
                                  <Icon
                                    name={rowPlaying ? 'pause' : 'play_arrow'}
                                    size={18}
                                    filled
                                    className="text-white"
                                  />
                                </div>
                              </button>
                            }
                            title={<SearchHighlightText text={tr.title} query={input} />}
                            subtitle={
                              <SearchHighlightText
                                text={`${tr.artist_name} · ${tr.album_title}`}
                                query={input}
                              />
                            }
                            duration={fmtMs(tr.duration_ms)}
                            actions={
                              <InlineTrackAction
                                compact
                                owned={!!tr.local_track_id}
                                ownedSlot={
                                  tr.local_track_id ? (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        openForLocalTrack({
                                          localTrackId: tr.local_track_id!,
                                          title: tr.title,
                                          artist: tr.artist_name,
                                          album: tr.album_title,
                                        })
                                      }
                                      className="pd-press cursor-pointer"
                                      data-pd-tooltip="Open Mastering Details"
                                    >
                                      {isLossyOwned ? (
                                        <Badge tone="warn" icon="upgrade">
                                          Upgrade
                                        </Badge>
                                      ) : studioTelemetry ? (
                                        <Badge
                                          tone={
                                            tr.local_quality_tier === 'hires_verified'
                                              ? 'hires'
                                              : 'ok'
                                          }
                                          icon="verified"
                                        >
                                          {tr.local_codec?.toUpperCase() || 'FLAC'}
                                        </Badge>
                                      ) : (
                                        <Badge tone="ok" icon="check_circle">
                                          Owned
                                        </Badge>
                                      )}
                                    </button>
                                  ) : undefined
                                }
                                job={job}
                                optimisticQueued={!!optimisticKeys[tKey]}
                                onDownload={() => enqueueTrack(tr)}
                                onChooseSource={() => enqueueTrack(tr, true)}
                              />
                            }
                          />
                        </div>
                      );
                    })}
                  </Card>
                </section>
              )}
            </div>
          )}
        </>
      )}

      {/* Raw Manual Soulseek Peers Mode */}
      {sourceMode === 'peers' && (
        <>
          {peerSearchMut.error && (() => {
            const raw = (peerSearchMut.error as Error)?.message || '';
            let friendly = 'Could not reach the Soulseek peer network. Check your connection and try again.';
            if (raw && !raw.trim().startsWith('{') && !/unmocked|not found|404/i.test(raw)) {
              friendly = raw;
            } else if (/404|unmocked|unavailable|503/i.test(raw)) {
              friendly = 'Soulseek peer search is temporarily unavailable. Please try again in a moment.';
            }
            return (
              <Card
                padding="md"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--pd-err) 12%, var(--pd-surface-2))',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Icon name="error_outline" size={18} className="shrink-0 text-[var(--pd-err)]" />
                    <p className="pd-body-sm text-[var(--pd-ink-1)]">{friendly}</p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="refresh"
                    loading={peerSearchMut.isPending}
                    onClick={() => {
                      const q = input.trim();
                      if (q) peerSearchMut.mutate(q);
                    }}
                  >
                    Retry
                  </Button>
                </div>
              </Card>
            );
          })()}

          {!peerResult && !peerSearchMut.isPending && (
            <EmptyState
              icon="hub"
              title="Direct Soulseek peer search"
              description="Query peers unfiltered and rank by verified quality tier, free slots, and upload speed. Open Filters to narrow by codec, bit depth, speed, or folder."
              action={
                <Button
                  variant="secondary"
                  size="md"
                  icon="tune"
                  onClick={() => setProFiltersOpen(true)}
                >
                  Open Pro Filters
                </Button>
              }
            />
          )}

          {peerResult && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {studioTelemetry && (
                    <Badge tone="hires" icon="graphic_eq">
                      Ceiling: {peerResult.swarm_ceiling_label}
                    </Badge>
                  )}
                  <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                    Showing {filteredCandidates.length} of {peerResult.total_results} results
                  </span>
                </div>
                {activeProFilterCount > 0 && (
                  <Button size="sm" variant="ghost" onClick={resetProFilters}>
                    Clear Filters
                  </Button>
                )}
              </div>

              {filteredCandidates.length === 0 ? (
                <EmptyState
                  icon="filter_alt_off"
                  title="No peers match your filters"
                  description="Try relaxing your codec, bit depth, or minimum speed filters."
                  action={
                    <Button variant="secondary" size="sm" onClick={resetProFilters}>
                      Reset Filters
                    </Button>
                  }
                />
              ) : (
                <Card padding="none" className="overflow-hidden py-1">
                  {filteredCandidates.slice(0, peerVisibleCount).map((c, idx) => {
                      const base = c.filename.split(/[\\/]/).pop() ?? c.filename;
                      const cleanName = base.replace(/\.[^.]+$/, '');
                      const job = findJobForTrack(jobs, {
                        artist: 'Soulseek Direct',
                        track: cleanName,
                      });
                      const tKey = trackOptimisticKey({
                        artist: 'Soulseek Direct',
                        track: cleanName,
                      });

                      return (
                        <div key={`${c.username}-${c.filename}-${idx}`}>
                          {idx > 0 && (
                            <div
                              aria-hidden="true"
                              className="mx-4 h-px bg-[var(--pd-hairline)]"
                            />
                          )}
                          <div
                          onContextMenu={(e) =>
                            openCrateContextMenu(
                              e,
                              [
                                {
                                  label: 'Grab File',
                                  icon: 'download',
                                  onSelect: () => grabDirectCandidate(c),
                                },
                                { type: 'separator' },
                                {
                                  label: 'Copy Filename',
                                  icon: 'content_copy',
                                  onSelect: () => void copyTextWithToast(base, 'Copied filename'),
                                },
                                {
                                  label: 'Copy Peer Name',
                                  icon: 'person',
                                  onSelect: () =>
                                    void copyTextWithToast(c.username, 'Copied peer name'),
                                },
                              ],
                              base,
                            )
                          }
                          className="flex min-h-[54px] items-center gap-3 px-4 py-2 transition-colors hover:bg-[var(--pd-surface-3)]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                                {base}
                              </p>
                              {c.is_outlier_suspect && (
                                <Badge tone="warn" icon="warning">
                                  Outlier
                                </Badge>
                              )}
                            </div>
                            <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                              <span className="selectable">{c.username}</span> ·{' '}
                              {c.codec.toUpperCase()}
                              {studioTelemetry && c.bit_depth ? ` ${c.bit_depth}-bit` : ''}
                              {studioTelemetry && c.sample_rate
                                ? ` / ${(c.sample_rate / 1000).toFixed(1)} kHz`
                                : ''}
                              {studioTelemetry && c.bitrate_kbps ? ` ${c.bitrate_kbps} kbps` : ''}
                              {studioTelemetry ? ` · ${fmtBytes(c.size)}` : ''} ·{' '}
                              <span
                                style={{
                                  color: c.has_free_slot ? 'var(--pd-ok-ink)' : 'var(--pd-warn-ink)',
                                }}
                              >
                                {c.has_free_slot ? 'Free slot' : `Queue ${c.queue_length}`}
                              </span>
                              {studioTelemetry ? ` · ${fmtSpeed(c.upload_speed_bps)}` : ''}
                            </p>
                          </div>
                          <InlineTrackAction
                            compact
                            job={job}
                            optimisticQueued={!!optimisticKeys[tKey]}
                            idleLabel="Grab"
                            onDownload={() => grabDirectCandidate(c)}
                          />
                        </div>
                        </div>
                      );
                    })}
                  {filteredCandidates.length > peerVisibleCount && (
                    <div
                      style={{ borderTop: '1px solid var(--pd-hairline)' }}
                      className="flex items-center justify-center px-4 py-3"
                    >
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="expand_more"
                        onClick={() => setPeerVisibleCount((n) => n + 80)}
                      >
                        Show more ({filteredCandidates.length - peerVisibleCount} remaining)
                      </Button>
                    </div>
                  )}
                </Card>
              )}
            </div>
          )}
        </>
      )}
      </div>

      <PlaylistImportModal open={playlistOpen} onClose={() => setPlaylistOpen(false)} />
    </div>
  );
}
