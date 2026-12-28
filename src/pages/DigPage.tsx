import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import {
  isValidArtistPortraitUrl,
  resolveArtistPortrait,
} from '../lib/releaseNormalize';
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
import { usePlayerStore } from '../components/MiniPlayerBar';
import { PlaylistImportModal } from '../components/PlaylistImportModal';
import { isNativeMobile, mediaUrl } from '../state/connection';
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
type CatalogSectionFilter = 'all' | 'artists' | 'albums' | 'tracks';
type CatalogReleaseFilter = 'all' | 'album' | 'single_ep';
type CatalogSort = 'relevance' | 'newest' | 'title';
type PeerSort = 'best' | 'speed' | 'size';

const RECENT_SEARCHES_KEY = 'crate.recentSearches.v1';
const MAX_RECENT_SEARCHES = 10;

function loadRecentSearches(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_RECENT_SEARCHES)
      : [];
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
    if (clean.length < 2) return;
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

  // Catalog Filters
  const [catalogSection, setCatalogSection] = useState<CatalogSectionFilter>('all');
  const [catalogReleaseType, setCatalogReleaseType] = useState<CatalogReleaseFilter>('all');
  const [catalogSort, setCatalogSort] = useState<CatalogSort>('relevance');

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
  const openForLocalTrack = useCertificateModalStore((s) => s.openForLocalTrack);
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const cardSize = useUiPrefsStore((s) => s.cardSize);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const { data: jobs = [] } = useLiveDownloadJobs();
  const enqueueMut = useEnqueueDownloads();
  const { getHoverHandlers: getArtistHoverHandlers } = useArtistPrefetch();

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusNonce]);

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
  });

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
    debounceMs: 150,
    submitNonce,
  });

  const hasCatalogHits = Boolean(
    catalogData &&
      (catalogData.artists.length > 0 ||
        catalogData.albums.length > 0 ||
        catalogData.tracks.length > 0 ||
        catalogData.url_intent),
  );

  const peerSearchMut = useMutation({
    mutationFn: (q: string) => api.searchSoulseekDirect(q),
    onSuccess: (res) => {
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

  const enqueueTrack = (t: CatalogTrackResult, choose?: boolean) => {
    const manual = choose ?? settings?.manual_source_selection ?? false;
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

  const grabAlbumMissing = async (alb: CatalogAlbumResult) => {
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

  const filteredCatalogAlbums = useMemo(() => {
    const raw = catalogData?.albums ?? [];
    const byType = raw.filter((al) => {
      if (catalogReleaseType === 'all') return true;
      const rt = (al.release_type ?? '').toLowerCase();
      if (catalogReleaseType === 'single_ep') return rt === 'single' || rt === 'ep';
      return rt !== 'single' && rt !== 'ep';
    });
    if (catalogSort === 'relevance') return byType;
    const sorted = [...byType];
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
  }, [catalogData?.albums, catalogReleaseType, catalogSort]);

  const filteredCatalogTracks = useMemo(() => {
    const raw = catalogData?.tracks ?? [];
    if (catalogSort !== 'title') return raw;
    return [...raw].sort((a, b) =>
      a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }),
    );
  }, [catalogData?.tracks, catalogSort]);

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
    <div className="space-y-6">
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
              value={input}
              onValueChange={setInput}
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
        {input.trim().length < 2 && (
          <p className="pd-caption text-[var(--pd-ink-3)]">Type 2+ characters to search</p>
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
            <Card radius="xl" padding="md" className="space-y-3">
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
              radius="lg"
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
                    <Skeleton className="aspect-square w-full" radius="md" />
                    <Skeleton className="h-3.5 w-3/4" radius="sm" />
                    <Skeleton className="h-3 w-1/2" radius="sm" />
                  </div>
                ))}
              </div>
            </div>
          )}

          {!hasCatalogHits && !catalogFetching && input.trim().length < 2 && (
            <div className="space-y-8">
              {/* Recent Searches */}
              {recentSearches.length > 0 && (
                <section className="space-y-3">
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
                        style={{ borderRadius: 'var(--r-xl)' }}
                        className="pd-press group flex flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)] cursor-pointer"
                      >
                        <div
                          style={{ borderRadius: 'var(--r-md)' }}
                          className="relative aspect-square w-full overflow-hidden bg-[var(--pd-surface-2)]"
                        >
                          <CoverImage
                            src={rel.cover_url}
                            alt={rel.title}
                            radius="md"
                            className="pd-cover-zoom h-full w-full object-cover"
                          />
                          <span
                            style={{ borderRadius: 'var(--r-pill)' }}
                            className="pd-micro pd-tabular absolute left-2 top-2 bg-black/75 px-2 py-0.5 text-white"
                          >
                            {rel.days_ago === 0 ? 'Today' : `${rel.days_ago}d ago`}
                          </span>
                        </div>
                        <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                          {rel.title}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {rel.artist_name}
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
                        style={{ borderRadius: 'var(--r-xl)' }}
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
                        style={{ borderRadius: 'var(--r-xl)' }}
                        className="pd-press group flex flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)] cursor-pointer"
                      >
                        <div
                          style={{ borderRadius: 'var(--r-md)' }}
                          className="aspect-square w-full overflow-hidden bg-[var(--pd-surface-2)]"
                        >
                          <CoverImage
                            src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`)}
                            alt={alb.title}
                            radius="md"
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
              title="No matching music found"
              description="Try a different spelling, switch to Soulseek Peers, or paste an Apple Music, Deezer, or Spotify link."
              action={
                <Button
                  variant="secondary"
                  size="md"
                  icon="hub"
                  onClick={() => runQuery(input, 'peers')}
                >
                  Search Soulseek Peers
                </Button>
              }
            />
          )}

          {catalogData && hasCatalogHits && (
            <div className="space-y-6">
              {catalogData.url_intent && (
                <Card
                  radius="lg"
                  padding="md"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--pd-accent) 10%, var(--pd-surface-2))',
                    border: '1px solid color-mix(in srgb, var(--pd-accent) 26%, transparent)',
                  }}
                  className="flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <div
                      className={`h-12 w-12 shrink-0 overflow-hidden bg-[var(--pd-surface-3)] ${
                        catalogData.url_intent.kind === 'artist' ? 'rounded-full' : 'rounded-[8px]'
                      }`}
                    >
                      <CoverImage
                        src={catalogData.url_intent.image_url ? mediaUrl(catalogData.url_intent.image_url) : null}
                        alt={catalogData.url_intent.title}
                        radius={catalogData.url_intent.kind === 'artist' ? 'pill' : 'sm'}
                        fallbackIconName={catalogData.url_intent.kind === 'artist' ? 'person' : 'album'}
                        className="h-full w-full object-cover"
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <Badge tone="accent" icon="link">
                          {catalogData.url_intent.source === 'apple_music'
                            ? 'Apple Music'
                            : catalogData.url_intent.source === 'spotify'
                              ? 'Spotify'
                              : 'Deezer'}
                        </Badge>
                        <p className="pd-body-md truncate font-semibold text-[var(--pd-ink-1)]">
                          {catalogData.url_intent.title}
                        </p>
                      </div>
                      {catalogData.url_intent.subtitle && (
                        <p className="pd-caption mt-0.5 truncate text-[var(--pd-ink-2)]">
                          {catalogData.url_intent.subtitle}
                        </p>
                      )}
                    </div>
                  </div>
                  <Button
                    variant="primary"
                    size="md"
                    icon="open_in_new"
                    onClick={() => openUrlIntent(catalogData.url_intent!)}
                  >
                    {catalogData.url_intent.kind === 'artist' ? 'Open Artist' : 'Open Release'}
                  </Button>
                </Card>
              )}

              {catalogData.corrected_query && (
                <Card
                  radius="lg"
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
                      {catalogData.corrected_query}
                    </span>
                  </span>
                </Card>
              )}

              {/* Catalog section, release-type, and sort filters (aligned with Artist Detail tabs) */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-3">
                  <Segmented<CatalogSectionFilter>
                    size="md"
                    value={catalogSection}
                    onChange={setCatalogSection}
                    aria-label="Filter catalog section"
                    options={[
                      { value: 'all', label: 'All' },
                      { value: 'artists', label: 'Artists', badge: catalogData.artists.length },
                      { value: 'albums', label: 'Albums', badge: filteredCatalogAlbums.length },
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
                <div className="flex flex-wrap items-center gap-2">
                  {(catalogSection === 'all' || catalogSection === 'albums') && (
                    <Select<CatalogReleaseFilter>
                      size="md"
                      value={catalogReleaseType}
                      onChange={setCatalogReleaseType}
                      aria-label="Filter release type"
                      options={[
                        { value: 'all', label: 'All Releases' },
                        { value: 'album', label: 'Albums' },
                        { value: 'single_ep', label: 'Singles & EPs' },
                      ]}
                    />
                  )}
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
              </div>

              {(catalogSection === 'all' || catalogSection === 'artists') &&
                catalogData.artists.length > 0 && (
                <section className="space-y-3">
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Artists</h2>
                  <div className={`grid gap-4 ${gridClass}`}>
                    {catalogData.artists.map((art: CatalogArtistResult) => (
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
                        style={{ borderRadius: 'var(--r-xl)' }}
                        className="pd-press group flex flex-col p-2 text-left transition-colors hover:bg-[var(--pd-surface-2)]"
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
                          {art.name}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {art.in_library ? 'In Library' : 'Artist'}
                        </p>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {(catalogSection === 'all' || catalogSection === 'albums') &&
                filteredCatalogAlbums.length > 0 && (
                <section className="space-y-3">
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Albums &amp; Releases</h2>
                  <div className={`grid gap-4 ${gridClass}`}>
                    {filteredCatalogAlbums.map((alb: CatalogAlbumResult) => {
                      const total = alb.track_count ?? 0;
                      const complete = total > 0 && alb.owned_tracks >= total;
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

                      return (
                        <div
                          key={`${alb.provider}-${alb.id}`}
                          style={{ borderRadius: 'var(--r-xl)' }}
                          className="group flex min-w-0 flex-col overflow-hidden p-2 transition-colors hover:bg-[var(--pd-surface-2)]"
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
                                        `${alb.artist_name} — ${alb.title}`,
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
                              style={{ borderRadius: 'var(--r-md)' }}
                              className="relative aspect-square overflow-hidden bg-[var(--pd-surface-2)]"
                            >
                              <CoverImage
                                src={mediaUrl(alb.cover_url)}
                                alt={alb.title}
                                radius="md"
                                className="pd-cover-zoom h-full w-full object-cover"
                              />
                              {(complete || (Boolean(alb.local_album_id) && alb.owned_tracks >= total)) && (
                                <OwnedCoverBadge />
                              )}
                              {(() => {
                                const rt = (alb.release_type ?? '').trim().toLowerCase();
                                const label =
                                  rt === 'ep'
                                    ? 'EP'
                                    : rt === 'album'
                                      ? 'Album'
                                      : rt === 'single'
                                        ? 'Single'
                                        : rt === 'compilation'
                                          ? 'Compilation'
                                          : '';
                                if (!label) return null;
                                return (
                                  <span
                                    style={{ borderRadius: 'var(--r-pill)' }}
                                    className="pd-micro absolute left-2 top-2 bg-black/75 px-2 py-0.5 text-white"
                                  >
                                    {label}
                                  </span>
                                );
                              })()}
                            </div>
                            <p className="pd-body-md mt-2.5 truncate font-medium text-[var(--pd-ink-1)]">
                              {alb.title}
                            </p>
                            <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                              {alb.artist_name}
                              {alb.release_date ? ` · ${alb.release_date.slice(0, 4)}` : ''}
                            </p>
                          </button>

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
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {(catalogSection === 'all' || catalogSection === 'tracks') &&
                filteredCatalogTracks.length > 0 && (
                <section className="space-y-3">
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Tracks</h2>
                  <Card radius="xl" padding="none" className="overflow-hidden">
                    <div className="divide-y divide-[var(--pd-hairline)]">
                      {filteredCatalogTracks.map((tr: CatalogTrackResult) => {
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

                        return (
                          <TrackRow
                            key={`${tr.provider}-${tr.id}`}
                            onContextMenu={(e) =>
                              openCrateContextMenu(
                                e,
                                [
                                  {
                                    label: tr.local_track_id
                                      ? 'Play Track'
                                      : 'Play 30s Preview',
                                    icon: 'play_arrow',
                                    onSelect: () => {
                                      if (tr.local_track_id) {
                                        playTrack({
                                          title: tr.title,
                                          artist: tr.artist_name,
                                          album: tr.album_title,
                                          coverUrl: tr.cover_url,
                                          srcUrl:
                                            mediaUrl(
                                              `/api/v1/stream/local/${tr.local_track_id}`,
                                            ) ?? '',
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
                                          srcUrl:
                                            tr.preview_url?.trim() ||
                                            `preview://${tr.provider}/${tr.id}`,
                                          isPreview: true,
                                          catalogProvider: tr.provider ?? null,
                                          catalogId: tr.album_id ?? null,
                                          catalogTrackId: tr.id,
                                        });
                                      }
                                    },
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
                                onClick={() => {
                                  if (tr.local_track_id) {
                                    playTrack({
                                      title: tr.title,
                                      artist: tr.artist_name,
                                      album: tr.album_title,
                                      coverUrl: tr.cover_url,
                                      srcUrl:
                                        mediaUrl(`/api/v1/stream/local/${tr.local_track_id}`) ?? '',
                                      localTrackId: tr.local_track_id,
                                      catalogProvider: tr.provider ?? null,
                                      catalogId: tr.album_id ?? null,
                                    });
                                  } else {
                                    playTrack({
                                      title: tr.title,
                                      artist: tr.artist_name,
                                      album: tr.album_title,
                                      coverUrl: tr.cover_url,
                                      srcUrl:
                                        tr.preview_url?.trim() ||
                                        `preview://${tr.provider}/${tr.id}`,
                                      isPreview: true,
                                      catalogProvider: tr.provider ?? null,
                                      catalogId: tr.album_id ?? null,
                                      catalogTrackId: tr.id,
                                    });
                                  }
                                }}
                                style={{ borderRadius: 'var(--r-sm)' }}
                                className="pd-press group/art relative h-10 w-10 shrink-0 overflow-hidden bg-[var(--pd-surface-3)] disabled:opacity-40"
                                aria-label={
                                  tr.local_track_id
                                    ? `Play ${tr.title}`
                                    : `Play 30s preview of ${tr.title}`
                                }
                                data-pd-tooltip={
                                  tr.local_track_id ? 'Play local file' : 'Play 30s preview'
                                }
                              >
                                <CoverImage
                                  src={mediaUrl(tr.cover_url)}
                                  alt={tr.title}
                                  radius="sm"
                                  fallbackIconSize={18}
                                />
                                <div className="absolute inset-0 flex items-center justify-center bg-black/55 opacity-0 transition-opacity group-hover/art:opacity-100">
                                  <Icon name="play_arrow" size={18} filled className="text-white" />
                                </div>
                              </button>
                            }
                            title={tr.title}
                            subtitle={`${tr.artist_name} · ${tr.album_title}`}
                            duration={fmtMs(tr.duration_ms)}
                            actions={
                              <InlineTrackAction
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
                        );
                      })}
                    </div>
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
          {peerSearchMut.error && (
            <Card
              radius="lg"
              padding="md"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--pd-err) 12%, var(--pd-surface-2))',
                color: 'var(--pd-err)',
              }}
              className="pd-body-sm"
            >
              {(peerSearchMut.error as Error).message}
            </Card>
          )}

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
                <Card radius="xl" padding="none" className="overflow-hidden">
                  <div className="divide-y divide-[var(--pd-hairline)]">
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
                        <div
                          key={`${c.username}-${c.filename}-${idx}`}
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
                                  color: c.has_free_slot ? 'var(--pd-ok)' : 'var(--pd-warn)',
                                }}
                              >
                                {c.has_free_slot ? 'Free slot' : `Queue ${c.queue_length}`}
                              </span>
                              {studioTelemetry ? ` · ${fmtSpeed(c.upload_speed_bps)}` : ''}
                            </p>
                          </div>
                          <InlineTrackAction
                            job={job}
                            optimisticQueued={!!optimisticKeys[tKey]}
                            idleLabel="Grab"
                            onDownload={() => grabDirectCandidate(c)}
                          />
                        </div>
                      );
                    })}
                  </div>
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
