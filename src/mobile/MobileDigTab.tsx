import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import {
  isValidArtistPortraitUrl,
  resolveArtistPortrait,
} from '../lib/releaseNormalize';
import { useStreamingCatalogSearch } from '../lib/useStreamingCatalogSearch';
import type {
  CatalogAlbumResult,
  CatalogArtistResult,
  CatalogTrackResult,
  DownloadJob,
  PlaylistImportResponse,
  SoulseekCandidate,
  UrlIntentResolution,
} from '../api/types';
import { usePlayerStore } from '../components/MiniPlayerBar';
import { mediaUrl, useConnectionStore } from '../state/connection';
import {
  findJobForTrack,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import { useOfflineQueueStore } from '../state/offlineQueue';
import { useMobileSearchStore } from '../state/mobileSearch';
import { useUiPrefsStore } from '../state/uiPrefs';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  EmptyState,
  Icon,
  IconButton,
  Input,
  OwnedCoverBadge,
  SearchInput,
  Segmented,
} from '../ui';
import { hapticMedium } from './mobileNative';
import { MobileSheet } from './MobileSheet';
import { MobileActionSheet, type MobileActionSheetItem } from './MobileSheets';
import { useElasticRail } from './useElasticRail';
import { useLongPress } from './useLongPress';

function ArtistAvatar({
  src,
  fallbackSrc,
  alt,
  sizeClass = 'w-full',
  fallbackIconSize = 28,
}: {
  src?: string | null;
  fallbackSrc?: string | null;
  alt: string;
  sizeClass?: string;
  fallbackIconSize?: number;
}) {
  return (
    <div
      style={{ borderRadius: 'var(--r-pill)' }}
      className={`relative aspect-square shrink-0 overflow-hidden rounded-full bg-[var(--pd-surface-3)] ${sizeClass}`}
    >
      <CoverImage
        src={src}
        fallbackSrc={fallbackSrc}
        alt={alt}
        radius="pill"
        fallbackIconName="person"
        fallbackIconSize={fallbackIconSize}
        className="aspect-square h-full w-full rounded-full object-cover overflow-hidden"
        fallbackClassName="flex aspect-square h-full w-full items-center justify-center rounded-full overflow-hidden bg-[var(--pd-surface-3)] text-[var(--pd-ink-3)]"
      />
    </div>
  );
}

function useInfiniteBatch(
  totalCount: number,
  initialCount: number,
  step: number,
  enabled: boolean,
  resetKey: string,
) {
  const [visibleCount, setVisibleCount] = useState(initialCount);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setVisibleCount(initialCount);
  }, [resetKey, initialCount]);

  const hasMore = enabled && visibleCount < totalCount;

  useEffect(() => {
    if (!hasMore) return;
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) => Math.min(totalCount, prev + step));
        }
      },
      { rootMargin: '240px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, totalCount, step]);

  return {
    visibleCount: enabled ? Math.min(visibleCount, totalCount) : totalCount,
    hasMore,
    sentinelRef,
  };
}

function DigFilterChip({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      style={{
        borderRadius: 'var(--r-pill)',
        backgroundColor: active ? 'var(--pd-accent-soft)' : 'var(--pd-surface-1)',
        border: active
          ? '1px solid color-mix(in srgb, var(--pd-accent) 40%, transparent)'
          : '1px solid var(--pd-hairline)',
        color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
      }}
      className={`pd-press pd-body-sm inline-flex min-h-[44px] items-center whitespace-nowrap px-3.5 cursor-pointer transition-colors ${
        active ? 'font-semibold' : 'font-medium active:text-[var(--pd-ink-1)]'
      }`}
    >
      {label}
    </button>
  );
}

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

function DigLongPressRow({
  onTap,
  onLongPress,
  className,
  children,
}: {
  onTap?: () => void;
  onLongPress: () => void;
  className: string;
  children: React.ReactNode;
}) {
  const { pressing, handlers, consumeLongPress } = useLongPress({
    delayMs: 450,
    onLongPress,
  });

  return (
    <div
      {...handlers}
      onClick={() => {
        if (consumeLongPress()) return;
        onTap?.();
      }}
      style={{
        backgroundColor: pressing ? 'var(--pd-surface-2)' : 'transparent',
        transition: 'background-color 120ms var(--pd-ease-decel)',
        WebkitTouchCallout: 'none',
      }}
      className={`${className} rounded-[12px] select-none`}
    >
      {children}
    </div>
  );
}

function MobilePlaylistImportSheet({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [url, setUrl] = useState('');
  const [result, setResult] = useState<PlaylistImportResponse | null>(null);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const enqueueMut = useEnqueueDownloads();

  const importMut = useMutation({
    mutationFn: (playlistUrl: string) => api.importPlaylist(playlistUrl),
    onSuccess: (data) => setResult(data),
  });

  const missingTracks = result?.tracks.filter((t) => !t.local_track_id) ?? [];

  const handleGrabMissing = () => {
    if (!missingTracks.length) return;
    hapticMedium();
    enqueueMut.mutate({
      items: missingTracks.map((t) => ({
        target_artist: t.artist_name,
        target_album: t.album_title || result?.playlist_name || 'Playlist Import',
        target_track: t.title,
        target_track_number: t.track_number,
        target_duration_ms: t.duration_ms > 0 ? t.duration_ms : null,
        target_isrc: t.isrc,
        catalog_album_id: t.catalog_album_id,
        catalog_track_id: t.catalog_track_id,
        cover_url: t.cover_url,
      })),
      toastTitle: `Grabbing ${missingTracks.length} tracks`,
      toastSubtitle: result?.playlist_name ?? 'Playlist Import',
    });
    onClose();
  };

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      title="Import Playlist"
      subtitle="Spotify · Apple Music · Deezer"
    >
      <div className="space-y-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (url.trim()) importMut.mutate(url.trim());
          }}
          className="space-y-2.5"
        >
          <Input
            size="lg"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="Paste Spotify, Apple Music, or Deezer URL…"
            autoCapitalize="none"
            autoCorrect="off"
          />
          <Button
            type="submit"
            size="lg"
            variant="primary"
            fullWidth
            loading={importMut.isPending}
            disabled={!url.trim()}
          >
            Analyze Playlist
          </Button>
        </form>

        {importMut.isError && (
          <Card radius="lg" padding="sm" surface="surface-1">
            <p className="selectable pd-body-sm text-[var(--pd-err)]">
              {(importMut.error as Error).message}
            </p>
          </Card>
        )}

        {result && (
          <div className="space-y-3">
            <Card radius="lg" padding="md" surface="surface-1" className="space-y-3">
              <div className="flex items-center gap-3">
                <CoverImage
                  src={result.cover_url}
                  alt={result.playlist_name}
                  radius="sm"
                  className="h-12 w-12 shrink-0"
                />
                <div className="min-w-0 flex-1">
                  <p className="pd-heading-sm truncate text-[var(--pd-ink-1)]">
                    {result.playlist_name}
                  </p>
                  <p className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                    {result.owned_count}/{result.total_tracks} owned · {result.missing_count}{' '}
                    missing
                  </p>
                </div>
              </div>
              {missingTracks.length > 0 ? (
                <Button
                  size="lg"
                  variant="primary"
                  icon="download"
                  fullWidth
                  onClick={handleGrabMissing}
                >
                  Grab Missing ({missingTracks.length})
                </Button>
              ) : (
                <Badge tone="ok" icon="check_circle">
                  Complete in Library
                </Badge>
              )}
            </Card>

            <div className="divide-y divide-[var(--pd-hairline)]">
              {result.tracks.map((tr) => {
                const isLossyOwned =
                  Boolean(tr.local_track_id) &&
                  (tr.local_quality_tier === 'lossy_upgradeable' ||
                    tr.local_codec?.toLowerCase() === 'mp3');
                return (
                  <div key={tr.index} className="flex min-h-[48px] items-center gap-3 py-2">
                    <span className="pd-caption pd-tabular w-6 shrink-0 text-right text-[var(--pd-ink-3)]">
                      {tr.index}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                        {tr.title}
                      </p>
                      <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                        {tr.artist_name}
                      </p>
                    </div>
                    {tr.local_track_id ? (
                      isLossyOwned ? (
                        <Badge tone="warn">Upgrade</Badge>
                      ) : studioTelemetry ? (
                        <Badge tone={tr.local_quality_tier === 'hires_verified' ? 'hires' : 'ok'}>
                          {tr.local_codec?.toUpperCase() || 'FLAC'}
                        </Badge>
                      ) : (
                        <Badge tone="ok">Owned</Badge>
                      )
                    ) : (
                      <Badge tone="accent">Missing</Badge>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </MobileSheet>
  );
}

export function MobileDigTab({
  onOpenCatalogArtist,
  onOpenLocalArtist,
  onOpenCatalogAlbum,
  onOpenLocalAlbum,
  onOpenOfflineAlbum,
  onOpenPicker,
}: {
  onOpenCatalogArtist: (provider: string, id: string, seed?: ArtistDetailSeed) => void;
  onOpenLocalArtist?: (id: number, seed?: ArtistDetailSeed) => void;
  onOpenCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenLocalAlbum?: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenOfflineAlbum: (provider: string, id: string, seed?: AlbumDetailSeed) => void;
  onOpenPicker: (job: DownloadJob) => void;
}) {
  const pcStatus = useConnectionStore((s) => s.pcStatus);
  const isOnline = pcStatus === 'online';
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const enqueueMut = useEnqueueDownloads();
  const enqueueOffline = useOfflineQueueStore((s) => s.enqueueOffline);
  const { data: jobs = [] } = useLiveDownloadJobs();

  const mode = useMobileSearchStore((s) => s.mode);
  const setMode = useMobileSearchStore((s) => s.setMode);
  const input = useMobileSearchStore((s) => s.input);
  const setInput = useMobileSearchStore((s) => s.setInput);
  const submitted = useMobileSearchStore((s) => s.submitted);
  const setSubmitted = useMobileSearchStore((s) => s.setSubmitted);
  const [recentSearches, setRecentSearches] = useState<string[]>(loadRecentSearches);
  const [submitNonce, setSubmitNonce] = useState(0);
  const [playlistOpen, setPlaylistOpen] = useState(false);
  const digLayout = useMobileSearchStore((s) => s.digLayout);
  const setDigLayout = useMobileSearchStore((s) => s.setDigLayout);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const catalogSection = useMobileSearchStore((s) => s.catalogSection);
  const setCatalogSection = useMobileSearchStore((s) => s.setCatalogSection);
  const catalogReleaseType = useMobileSearchStore((s) => s.catalogReleaseType);
  const setCatalogReleaseType = useMobileSearchStore((s) => s.setCatalogReleaseType);
  const catalogSort = useMobileSearchStore((s) => s.catalogSort);
  const setCatalogSort = useMobileSearchStore((s) => s.setCatalogSort);
  const peerCodec = useMobileSearchStore((s) => s.peerCodec);
  const setPeerCodec = useMobileSearchStore((s) => s.setPeerCodec);
  const peerOpenOnly = useMobileSearchStore((s) => s.peerOpenOnly);
  const setPeerOpenOnly = useMobileSearchStore((s) => s.setPeerOpenOnly);
  const peerMinSpeedKbps = useMobileSearchStore((s) => s.peerMinSpeedKbps);
  const setPeerMinSpeedKbps = useMobileSearchStore((s) => s.setPeerMinSpeedKbps);
  const peerFolderMatch = useMobileSearchStore((s) => s.peerFolderMatch);
  const setPeerFolderMatch = useMobileSearchStore((s) => s.setPeerFolderMatch);
  const peerSort = useMobileSearchStore((s) => s.peerSort);
  const setPeerSort = useMobileSearchStore((s) => s.setPeerSort);
  const peerResponse = useMobileSearchStore((s) => s.peerResponse);
  const setPeerResponse = useMobileSearchStore((s) => s.setPeerResponse);
  const [menuTarget, setMenuTarget] = useState<{
    title: string;
    subtitle?: string;
    coverUrl?: string | null;
    actions: MobileActionSheetItem[];
  } | null>(null);

  const artistsRail = useElasticRail({ fadePx: 18 });
  const filterPillsRail = useElasticRail({ fadePx: 18 });

  const effectiveMode = isOnline ? mode : 'catalog';

  const recordRecentSearch = (term: string) => {
    const clean = term.trim();
    if (!clean) return;
    setRecentSearches((prev) => {
      const next = [clean, ...prev.filter((t) => t.toLowerCase() !== clean.toLowerCase())].slice(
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

  const { data: radar } = useQuery({
    queryKey: ['radar', 'new-drops'],
    queryFn: api.getRadarDrops,
    enabled: isOnline,
    staleTime: 1000 * 60 * 5,
  });

  const { data: localArtists = [] } = useQuery({
    queryKey: ['library', 'artists', 'all'],
    queryFn: () => api.getArtists(),
    enabled: isOnline,
    staleTime: 1000 * 60 * 5,
  });

  const topActiveArtists = useMemo(
    () =>
      [...localArtists]
        .sort((a, b) => (b.track_count || 0) - (a.track_count || 0))
        .slice(0, 6),
    [localArtists],
  );
  const radarReleases = radar?.releases ?? [];

  const isOffline = pcStatus === 'offline';
  const catalogStream = useStreamingCatalogSearch({
    query: input,
    enabled: effectiveMode === 'catalog' && (isOnline || isOffline),
    isOffline,
    debounceMs: 150,
    submitNonce,
  });

  const peerSearchMut = useMutation({
    mutationFn: (q: string) => api.searchSoulseekDirect(q),
    onSuccess: (res) => {
      setPeerResponse(res);
    },
  });
  const activePeerData = peerSearchMut.data ?? peerResponse;

  const runSearchTerm = (term: string, targetMode: 'catalog' | 'peers' = effectiveMode) => {
    const trimmed = term.trim();
    if (!trimmed) return;
    setInput(trimmed);
    setSubmitted(trimmed);
    recordRecentSearch(trimmed);
    if (targetMode === 'catalog') {
      setSubmitNonce((n) => n + 1);
    } else {
      peerSearchMut.mutate(trimmed);
    }
  };

  const handleSearch = (e?: React.FormEvent) => {
    e?.preventDefault();
    runSearchTerm(input, effectiveMode);
  };

  const grabTrack = async (tr: CatalogTrackResult, pick = false) => {
    const payload = {
      target_artist: tr.artist_name,
      target_album: tr.album_title,
      target_track: tr.title,
      target_track_number: tr.track_number,
      target_disc_number: tr.disc_number,
      target_duration_ms: tr.duration_ms,
      target_isrc: tr.isrc,
      catalog_album_id: tr.album_id,
      catalog_track_id: tr.id,
      cover_url: tr.cover_url,
      require_selection: pick,
    };
    if (!isOnline) {
      hapticMedium();
      const added = await enqueueOffline([payload]);
      pushToast({
        title: added > 0 ? `Queued offline: ${tr.title}` : 'Already in offline queue',
        subtitle: tr.artist_name,
      });
      return;
    }
    if (!pick) hapticMedium();
    enqueueMut.mutate({ items: [payload], openPickerIfManual: pick });
  };

  const grabPeerCandidate = (c: SoulseekCandidate) => {
    const baseName = (c.filename.split(/[/\\]/).pop() ?? c.filename).replace(/\.[^.]+$/, '');
    const dirName = c.directory.split(/[/\\]/).filter(Boolean).pop() ?? 'Soulseek';
    hapticMedium();
    enqueueMut.mutate({
      items: [
        {
          target_artist: dirName,
          target_album: dirName,
          target_track: baseName,
          target_duration_ms: c.duration_sec ? c.duration_sec * 1000 : null,
          preferred_peer: c.username,
          preferred_remote_path: c.filename,
        },
      ],
      toastTitle: `Grabbing from ${c.username}`,
      toastSubtitle: baseName,
    });
  };

  const openCatalogOrLocalArtist = (ar: CatalogArtistResult) => {
    recordRecentSearch(input);
    const portrait =
      ar.image_url &&
      (ar.image_url.startsWith('/api/v1/artwork/artist/') ||
        isValidArtistPortraitUrl(ar.image_url))
        ? mediaUrl(ar.image_url)
        : null;
    if (ar.provider === 'local' && ar.local_artist_id && onOpenLocalArtist) {
      onOpenLocalArtist(ar.local_artist_id, { name: ar.name, imageUrl: portrait });
      return;
    }
    onOpenCatalogArtist(ar.provider, ar.id, { name: ar.name, imageUrl: portrait });
  };

  const openAlbum = (al: CatalogAlbumResult) => {
    recordRecentSearch(input);
    const seed: AlbumDetailSeed = {
      title: al.title,
      artistName: al.artist_name,
      coverUrl: mediaUrl(al.cover_url),
      year: al.release_date ? al.release_date.slice(0, 4) : null,
      releaseType: al.release_type,
      trackCount: al.track_count,
    };
    if (!isOnline) {
      onOpenOfflineAlbum(al.provider, al.id, seed);
    } else if (al.provider === 'local' && al.local_album_id && onOpenLocalAlbum) {
      onOpenLocalAlbum(al.local_album_id, seed);
    } else {
      onOpenCatalogAlbum(al.provider, al.id, al.local_album_id, seed);
    }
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

  const openArtistFromSearch = (
    provider: string,
    artistId?: string | null,
    artistName?: string | null,
  ) => {
    if (!isOnline) return;
    if (artistId) {
      onOpenCatalogArtist(provider, artistId, artistName ? { name: artistName } : undefined);
      return;
    }
    const clean = (artistName ?? '').trim();
    if (!clean) return;
    void api
      .resolveCatalogArtistByName(clean)
      .then((match) => {
        if (match?.local_artist_id && onOpenLocalArtist) {
          onOpenLocalArtist(match.local_artist_id, { name: match.name || clean });
        } else if (match) {
          onOpenCatalogArtist(match.provider, match.id, {
            name: match.name || clean,
            imageUrl: match.image_url,
          });
        } else {
          pushToast({ title: 'Artist not found', subtitle: clean, tone: 'error' });
        }
      })
      .catch(() => {
        pushToast({ title: 'Could not open artist', subtitle: clean, tone: 'error' });
      });
  };

  const playCatalogTrack = (tr: CatalogTrackResult) => {
    if (tr.local_track_id && isOnline) {
      playTrack({
        title: tr.title,
        artist: tr.artist_name,
        album: tr.album_title,
        coverUrl: tr.cover_url,
        srcUrl: mediaUrl(`/api/v1/stream/local/${tr.local_track_id}`) ?? '',
        localTrackId: tr.local_track_id,
        catalogProvider: tr.provider,
        catalogId: tr.album_id,
        catalogTrackId: tr.id,
      });
    } else if (isOnline || tr.preview_url) {
      playTrack({
        title: tr.title,
        artist: tr.artist_name,
        album: tr.album_title,
        coverUrl: tr.cover_url,
        srcUrl: tr.preview_url?.trim() || `preview://${tr.provider}/${tr.id}`,
        isPreview: true,
        catalogProvider: tr.provider,
        catalogId: tr.album_id,
        catalogTrackId: tr.id,
      });
    }
  };

  const data = catalogStream.data;
  const hasCatalogHits = Boolean(
    data &&
      (data.artists.length > 0 ||
        data.albums.length > 0 ||
        data.tracks.length > 0 ||
        data.url_intent),
  );
  const activeQueryTrimmed = input.trim();

  const filteredAlbums = useMemo(() => {
    const raw = data?.albums ?? [];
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
  }, [data?.albums, catalogReleaseType, catalogSort]);

  const filteredTracks = useMemo(() => {
    const raw = data?.tracks ?? [];
    if (catalogSort !== 'title') return raw;
    return [...raw].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
  }, [data?.tracks, catalogSort]);

  const filteredCandidates = useMemo(() => {
    const raw = activePeerData?.candidates ?? [];
    const folderQ = peerFolderMatch.trim().toLowerCase();
    const minSpeedBps = peerMinSpeedKbps * 1024;
    const kept = raw.filter((c) => {
      if (peerOpenOnly && !c.has_free_slot) return false;
      if (minSpeedBps > 0 && (c.upload_speed_bps ?? 0) < minSpeedBps) return false;
      if (
        folderQ &&
        !`${c.directory ?? ''} ${c.filename ?? ''}`.toLowerCase().includes(folderQ)
      ) {
        return false;
      }
      const codec = c.codec.toLowerCase();
      if (peerCodec === 'flac') {
        return codec === 'flac' || codec === 'alac' || codec === 'wav' || codec === 'aiff';
      }
      if (peerCodec === 'hires') return (c.bit_depth ?? 16) >= 24 || (c.sample_rate ?? 44100) > 48000;
      if (peerCodec === 'lossy') return codec === 'mp3' || codec === 'aac' || codec === 'ogg' || codec === 'm4a';
      return true;
    });
    if (peerSort === 'best') return kept;
    const sorted = [...kept];
    sorted.sort((a, b) => {
      if (peerSort === 'speed') return (b.upload_speed_bps ?? 0) - (a.upload_speed_bps ?? 0);
      return (b.size ?? 0) - (a.size ?? 0);
    });
    return sorted;
  }, [
    activePeerData?.candidates,
    peerCodec,
    peerOpenOnly,
    peerMinSpeedKbps,
    peerFolderMatch,
    peerSort,
  ]);

  const hasActiveFilter =
    effectiveMode === 'catalog'
      ? catalogSection !== 'all' || catalogReleaseType !== 'all' || catalogSort !== 'relevance'
      : peerCodec !== 'all' ||
        peerOpenOnly ||
        peerMinSpeedKbps > 0 ||
        peerFolderMatch.trim().length > 0 ||
        peerSort !== 'best';

  const batchResetKey = `${activeQueryTrimmed.toLowerCase()}|${catalogSection}|${catalogReleaseType}|${catalogSort}|${digLayout}`;
  const peerBatchResetKey = `${submitted.trim().toLowerCase()}|${peerCodec}|${peerOpenOnly}|${peerMinSpeedKbps}|${peerFolderMatch.trim().toLowerCase()}|${peerSort}`;
  const artistsBatch = useInfiniteBatch(
    data?.artists.length ?? 0,
    20,
    20,
    catalogSection === 'artists',
    batchResetKey,
  );
  const albumsBatch = useInfiniteBatch(
    filteredAlbums.length,
    20,
    20,
    catalogSection === 'albums',
    batchResetKey,
  );
  const tracksBatch = useInfiniteBatch(
    filteredTracks.length,
    25,
    25,
    catalogSection === 'tracks',
    batchResetKey,
  );
  const peersBatch = useInfiniteBatch(
    filteredCandidates.length,
    30,
    30,
    effectiveMode === 'peers',
    peerBatchResetKey,
  );

  const resetFilters = () => {
    if (effectiveMode === 'catalog') {
      setCatalogSection('all');
      setCatalogReleaseType('all');
      setCatalogSort('relevance');
    } else {
      setPeerCodec('all');
      setPeerOpenOnly(false);
      setPeerMinSpeedKbps(0);
      setPeerFolderMatch('');
      setPeerSort('best');
    }
  };

  return (
    <div className="space-y-5">
      <form onSubmit={handleSearch} className="space-y-2.5">
        <div className="flex w-full min-w-0 items-center gap-2">
          <SearchInput
            size="lg"
            value={input}
            onValueChange={(v) => {
              setInput(v);
              if (!v) setSubmitted('');
            }}
            placeholder={
              effectiveMode === 'peers'
                ? 'Direct Soulseek file query…'
                : 'Artist, album, track, or URL…'
            }
            wrapperClassName="min-w-0 flex-1"
          />
          <Button type="submit" variant="primary" size="lg" className="shrink-0">
            Go
          </Button>
        </div>

        {/* Row 2: Catalog|Soulseek left, clean 2-button [Playlist | View] pill right */}
        <div className="flex w-full min-w-0 items-center justify-between gap-2">
          {isOnline ? (
            <Segmented<'catalog' | 'peers'>
              size="lg"
              value={mode}
              onChange={setMode}
              options={[
                { value: 'catalog', label: 'Catalog' },
                { value: 'peers', label: 'Soulseek' },
              ]}
            />
          ) : (
            <Badge tone="warn" icon="cloud_off">
              Offline Catalog
            </Badge>
          )}

          <div
            style={{
              height: 'var(--pd-h-lg)',
              borderRadius: 'var(--r-pill)',
              backgroundColor: 'var(--pd-surface-2)',
              boxShadow: 'inset 0 0 0 1px var(--pd-hairline-strong)',
            }}
            className="inline-flex shrink-0 items-center overflow-hidden"
          >
            {isOnline && (
              <>
                <button
                  type="button"
                  aria-label="Import playlist"
                  onClick={() => setPlaylistOpen(true)}
                  className="pd-press inline-flex h-full w-11 items-center justify-center text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)]"
                >
                  <Icon name="queue_music" size={20} />
                </button>
                <span aria-hidden="true" className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]" />
              </>
            )}
            <button
              type="button"
              aria-label={digLayout === 'grid' ? 'Switch to list view' : 'Switch to grid view'}
              aria-pressed={digLayout === 'list'}
              onClick={() => setDigLayout((v) => (v === 'grid' ? 'list' : 'grid'))}
              className="pd-press inline-flex h-full w-11 items-center justify-center text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)]"
            >
              <Icon name={digLayout === 'grid' ? 'view_list' : 'grid_view'} size={20} />
            </button>
          </div>
        </div>

        {/* Artist-page-style sleek compact 32px elastic filter pills (44px touch target via py-1.5) */}
        {(hasActiveFilter ||
          (effectiveMode === 'catalog' && activeQueryTrimmed.length >= 2) ||
          (effectiveMode === 'peers' &&
            Boolean(activePeerData || peerSearchMut.isPending || submitted.trim()))) && (
          <div
            ref={filterPillsRail.railRef}
            {...filterPillsRail.railHandlers}
            style={filterPillsRail.railStyle}
            role="tablist"
            aria-label={
              effectiveMode === 'catalog' ? 'Catalog search filters' : 'Soulseek search filters'
            }
            className="pd-scrollbar-none -mx-4 flex scroll-pl-4 scroll-pr-4 items-center gap-1.5 overflow-x-auto px-4"
          >
            <button
              type="button"
              aria-label="Sort and filter"
              aria-pressed={hasActiveFilter}
              onClick={() => setFilterSheetOpen(true)}
              className="group inline-flex min-w-[44px] shrink-0 cursor-pointer items-center justify-center py-1.5"
            >
              <span
                style={{
                  borderRadius: 'var(--r-pill)',
                  backgroundColor: hasActiveFilter
                    ? 'var(--pd-accent-soft)'
                    : 'var(--pd-surface-2)',
                  border: hasActiveFilter
                    ? '1px solid color-mix(in srgb, var(--pd-accent) 34%, transparent)'
                    : '1px solid var(--pd-hairline-strong)',
                  color: hasActiveFilter ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                }}
                className="pd-press inline-flex h-8 w-8 items-center justify-center transition-colors group-hover:text-[var(--pd-ink-1)]"
              >
                <Icon name="tune" size={16} />
              </span>
            </button>

            {effectiveMode === 'catalog'
              ? (
                  [
                    { value: 'all', label: 'All' },
                    ...(isOnline ? [{ value: 'artists', label: 'Artists' } as const] : []),
                    { value: 'albums', label: 'Releases' },
                    { value: 'tracks', label: 'Tracks' },
                  ] as const
                ).map((item) => {
                  const active = catalogSection === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() =>
                        setCatalogSection((prev) =>
                          item.value === 'all'
                            ? 'all'
                            : prev === item.value
                              ? 'all'
                              : item.value,
                        )
                      }
                      className="group inline-flex min-w-[44px] shrink-0 cursor-pointer items-center justify-center py-1.5"
                    >
                      <span
                        style={{
                          borderRadius: 'var(--r-pill)',
                          backgroundColor: active
                            ? 'var(--pd-accent-soft)'
                            : 'var(--pd-surface-2)',
                          border: active
                            ? '1px solid color-mix(in srgb, var(--pd-accent) 34%, transparent)'
                            : '1px solid var(--pd-hairline)',
                          color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                        }}
                        className={`pd-press inline-flex h-8 items-center whitespace-nowrap px-3 text-[12px] leading-none transition-colors ${
                          active ? 'font-semibold' : 'font-medium'
                        }`}
                      >
                        {item.label}
                      </span>
                    </button>
                  );
                })
              : (
                  [
                    {
                      key: 'all',
                      label: 'All',
                      active: peerCodec === 'all' && !peerOpenOnly,
                      onClick: () => {
                        setPeerCodec('all');
                        setPeerOpenOnly(false);
                      },
                    },
                    {
                      key: 'flac',
                      label: 'FLAC',
                      active: peerCodec === 'flac',
                      onClick: () => setPeerCodec((v) => (v === 'flac' ? 'all' : 'flac')),
                    },
                    {
                      key: 'hires',
                      label: 'Hi-Res',
                      active: peerCodec === 'hires',
                      onClick: () => setPeerCodec((v) => (v === 'hires' ? 'all' : 'hires')),
                    },
                    {
                      key: 'open',
                      label: 'Free Slots',
                      active: peerOpenOnly,
                      onClick: () => setPeerOpenOnly((v) => !v),
                    },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    role="tab"
                    aria-selected={item.active}
                    onClick={item.onClick}
                    className="group inline-flex shrink-0 cursor-pointer items-center py-1.5"
                  >
                    <span
                      style={{
                        borderRadius: 'var(--r-pill)',
                        backgroundColor: item.active
                          ? 'var(--pd-accent-soft)'
                          : 'var(--pd-surface-2)',
                        border: item.active
                          ? '1px solid color-mix(in srgb, var(--pd-accent) 34%, transparent)'
                          : '1px solid var(--pd-hairline)',
                        color: item.active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                      }}
                      className={`pd-press inline-flex h-8 items-center whitespace-nowrap px-3 text-[12px] leading-none transition-colors ${
                        item.active ? 'font-semibold' : 'font-medium'
                      }`}
                    >
                      {item.label}
                    </span>
                  </button>
                ))}
          </div>
        )}
      </form>

      {effectiveMode === 'catalog' && catalogStream.isStreaming && !hasCatalogHits && (
        <div className="flex items-center justify-center gap-2 py-10 text-[var(--pd-ink-2)]">
          <Icon
            name="progress_activity"
            size={20}
            className="animate-spin text-[var(--pd-accent)]"
          />
          <span className="pd-body-sm">
            Searching {isOnline ? 'Crate Catalog' : 'Deezer / iTunes'}…
          </span>
        </div>
      )}

      {effectiveMode === 'catalog' && activeQueryTrimmed.length < 2 && !catalogStream.isStreaming && (
        <div className="space-y-6">
          {recentSearches.length > 0 && (
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">Recent Searches</h3>
                <Button size="lg" variant="ghost" onClick={clearRecentSearches}>
                  Clear
                </Button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {recentSearches.map((term) => (
                  <button
                    key={term}
                    type="button"
                    onClick={() => runSearchTerm(term, 'catalog')}
                    style={{
                      borderRadius: 'var(--r-pill)',
                      color: 'var(--pd-ink-1)',
                    }}
                    className="pd-press pd-body-sm inline-flex min-h-[44px] items-center gap-1.5 bg-[var(--pd-surface-2)] px-4 transition-colors active:bg-[var(--pd-surface-3)]"
                  >
                    <Icon name="history" size={16} className="text-[var(--pd-ink-3)]" />
                    <span>{term}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {isOnline && radarReleases.length > 0 && (
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">New Drops</h3>
                <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
                  {radarReleases.length}
                </span>
              </div>
              <div className={digLayout === 'list' ? 'divide-y divide-[var(--pd-hairline)]' : 'grid grid-cols-2 gap-x-3 gap-y-4'}>
                {radarReleases.slice(0, 6).map((rel) =>
                  digLayout === 'list' ? (
                    <button
                      key={`${rel.provider}-${rel.id}`}
                      type="button"
                      onClick={() =>
                        onOpenCatalogAlbum(rel.provider, rel.id, null, {
                          title: rel.title,
                          artistName: rel.artist_name,
                          coverUrl: rel.cover_url,
                          year: rel.release_date ? rel.release_date.slice(0, 4) : null,
                        })
                      }
                      className="pd-press flex min-h-[58px] w-full items-center gap-3 py-2 text-left"
                    >
                      <CoverImage
                        src={rel.cover_url}
                        alt={rel.title}
                        radius="sm"
                        className="h-11 w-11 shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                          {rel.title}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {rel.artist_name} · {rel.days_ago === 0 ? 'Today' : `${rel.days_ago}d ago`}
                        </p>
                      </div>
                    </button>
                  ) : (
                    <button
                      key={`${rel.provider}-${rel.id}`}
                      type="button"
                      onClick={() =>
                        onOpenCatalogAlbum(rel.provider, rel.id, null, {
                          title: rel.title,
                          artistName: rel.artist_name,
                          coverUrl: rel.cover_url,
                          year: rel.release_date ? rel.release_date.slice(0, 4) : null,
                        })
                      }
                      className="pd-press min-w-0 text-left"
                    >
                      <div className="relative aspect-square w-full">
                        <CoverImage
                          src={rel.cover_url}
                          alt={rel.title}
                          radius="md"
                          className="aspect-square w-full"
                        />
                        <span
                          style={{ borderRadius: 'var(--r-pill)' }}
                          className="pd-micro pd-tabular absolute left-2 top-2 bg-black/75 px-2 py-0.5 text-white"
                        >
                          {rel.days_ago === 0 ? 'Today' : `${rel.days_ago}d ago`}
                        </span>
                      </div>
                      <p className="pd-body-sm mt-2 truncate font-medium text-[var(--pd-ink-1)]">
                        {rel.title}
                      </p>
                      <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                        {rel.artist_name}
                      </p>
                    </button>
                  ),
                )}
              </div>
            </section>
          )}

          {isOnline && topActiveArtists.length > 0 && (
            <section className="space-y-3">
              <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">
                From Your Most Active Artists
              </h3>
              <div className={digLayout === 'list' ? 'divide-y divide-[var(--pd-hairline)]' : 'grid grid-cols-2 gap-x-4 gap-y-5'}>
                {topActiveArtists.map((ar) =>
                  digLayout === 'list' ? (
                    <button
                      key={ar.id}
                      type="button"
                      onClick={() =>
                        onOpenLocalArtist
                          ? onOpenLocalArtist(ar.id)
                          : runSearchTerm(ar.display_name, 'catalog')
                      }
                      className="pd-press flex min-h-[58px] w-full items-center gap-3 py-2 text-left"
                    >
                      {(() => {
                        const portrait = resolveArtistPortrait({
                          localArtistId: ar.id,
                          bannerPath: ar.banner_path,
                          localImageUrl: ar.image_url,
                          size: 320,
                        });
                        return (
                          <ArtistAvatar
                            src={portrait.primary}
                            fallbackSrc={portrait.fallback}
                            alt={ar.display_name}
                            sizeClass="h-11 w-11"
                            fallbackIconSize={20}
                          />
                        );
                      })()}
                      <div className="min-w-0 flex-1">
                        <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                          {ar.display_name}
                        </p>
                        <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                          {ar.album_count} {ar.album_count === 1 ? 'release' : 'releases'} · {ar.track_count} {ar.track_count === 1 ? 'track' : 'tracks'}
                        </p>
                      </div>
                    </button>
                  ) : (
                    <button
                      key={ar.id}
                      type="button"
                      onClick={() =>
                        onOpenLocalArtist
                          ? onOpenLocalArtist(ar.id)
                          : runSearchTerm(ar.display_name, 'catalog')
                      }
                      className="pd-press flex min-w-0 flex-col items-center text-center"
                    >
                      {(() => {
                        const portrait = resolveArtistPortrait({
                          localArtistId: ar.id,
                          bannerPath: ar.banner_path,
                          localImageUrl: ar.image_url,
                          size: 320,
                        });
                        return (
                          <ArtistAvatar
                            src={portrait.primary}
                            fallbackSrc={portrait.fallback}
                            alt={ar.display_name}
                            sizeClass="w-full"
                            fallbackIconSize={32}
                          />
                        );
                      })()}
                      <p className="pd-body-sm mt-2 w-full truncate font-medium text-[var(--pd-ink-1)]">
                        {ar.display_name}
                      </p>
                      <p className="pd-caption pd-tabular w-full truncate text-[var(--pd-ink-2)]">
                        {ar.album_count} {ar.album_count === 1 ? 'release' : 'releases'} · {ar.track_count} {ar.track_count === 1 ? 'track' : 'tracks'}
                      </p>
                    </button>
                  ),
                )}
              </div>
            </section>
          )}

          {recentSearches.length === 0 &&
            radarReleases.length === 0 &&
            topActiveArtists.length === 0 && (
              <EmptyState
                icon="search"
                title="Search the music catalog"
                description="Find artists, albums, or tracks, or paste a playlist link."
                action={
                  isOnline ? (
                    <Button
                      variant="secondary"
                      size="md"
                      icon="playlist_play"
                      onClick={() => setPlaylistOpen(true)}
                    >
                      Import Playlist
                    </Button>
                  ) : undefined
                }
              />
            )}
        </div>
      )}

      {effectiveMode === 'catalog' &&
        activeQueryTrimmed.length >= 2 &&
        !catalogStream.isStreaming &&
        !hasCatalogHits && (
          <EmptyState
            icon="search_off"
            title="No matching music found"
            description="Try a different spelling or paste an Apple Music, Deezer, or Spotify link."
            action={
              isOnline ? (
                <Button
                  variant="secondary"
                  size="lg"
                  icon="hub"
                  onClick={() => {
                    setMode('peers');
                    runSearchTerm(input, 'peers');
                  }}
                >
                  Search Soulseek
                </Button>
              ) : undefined
            }
          />
        )}

      {effectiveMode === 'catalog' && data && hasCatalogHits && (
        <div className="space-y-6">
          {catalogStream.isStreaming && (
            <div className="flex items-center gap-2 text-[var(--pd-ink-2)]">
              <Icon
                name="progress_activity"
                size={16}
                className="animate-spin text-[var(--pd-accent)]"
              />
              <span className="pd-caption">Updating live catalog…</span>
            </div>
          )}

          {data.url_intent && (
            <Card
              radius="lg"
              padding="md"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--pd-accent) 10%, var(--pd-surface-2))',
                border: '1px solid color-mix(in srgb, var(--pd-accent) 26%, transparent)',
              }}
              className="space-y-3"
            >
              <div className="flex items-center gap-3">
                <div
                  className={`h-12 w-12 shrink-0 overflow-hidden bg-[var(--pd-surface-3)] ${
                    data.url_intent.kind === 'artist' ? 'rounded-full' : 'rounded-[8px]'
                  }`}
                >
                  <CoverImage
                    src={data.url_intent.image_url ? mediaUrl(data.url_intent.image_url) : null}
                    alt={data.url_intent.title}
                    radius={data.url_intent.kind === 'artist' ? 'pill' : 'sm'}
                    fallbackIconName={data.url_intent.kind === 'artist' ? 'person' : 'album'}
                    className="h-full w-full object-cover"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <Badge tone="accent" icon="link">
                    {data.url_intent.source === 'apple_music'
                      ? 'Apple Music'
                      : data.url_intent.source === 'spotify'
                        ? 'Spotify'
                        : 'Deezer'}
                  </Badge>
                  <p className="pd-body-md mt-1 truncate font-semibold text-[var(--pd-ink-1)]">
                    {data.url_intent.title}
                  </p>
                  {data.url_intent.subtitle && (
                    <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                      {data.url_intent.subtitle}
                    </p>
                  )}
                </div>
              </div>
              <Button
                variant="primary"
                size="lg"
                fullWidth
                icon="open_in_new"
                onClick={() => openUrlIntent(data.url_intent!)}
              >
                {data.url_intent.kind === 'artist' ? 'Open Artist' : 'Open Release'}
              </Button>
            </Card>
          )}

          {data.corrected_query && (
            <Card
              padding="sm"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--pd-warn) 10%, var(--pd-surface-2))',
              }}
              className="pd-body-sm text-[var(--pd-ink-1)]"
            >
              Showing results for{' '}
              <span className="font-semibold text-[var(--pd-warn)]">{data.corrected_query}</span>
            </Card>
          )}

          {(catalogSection === 'all' || catalogSection === 'artists') &&
            data.artists.length > 0 &&
            isOnline && (
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">Artists</h3>
                  {catalogSection === 'all' && data.artists.length > 3 && (
                    <button
                      type="button"
                      onClick={() => setCatalogSection('artists')}
                      className="pd-press pd-caption inline-flex min-h-[44px] items-center gap-0.5 px-1 font-semibold text-[var(--pd-accent)] cursor-pointer"
                    >
                      <span>Show all Artists</span>
                      <Icon name="chevron_right" size={16} />
                    </button>
                  )}
                </div>

                {catalogSection === 'all' ? (
                  <div
                    ref={artistsRail.railRef}
                    {...artistsRail.railHandlers}
                    style={artistsRail.railStyle}
                    className="pd-scrollbar-none -mx-4 flex scroll-pl-4 scroll-pr-4 gap-4 overflow-x-auto px-4 pb-1"
                  >
                    {data.artists.map((ar) => {
                      const portrait =
                        ar.image_url &&
                        (ar.image_url.startsWith('/api/v1/artwork/artist/') ||
                          isValidArtistPortraitUrl(ar.image_url))
                          ? mediaUrl(ar.image_url)
                          : null;
                      return (
                        <button
                          key={`${ar.provider}-${ar.id}`}
                          type="button"
                          onClick={() => openCatalogOrLocalArtist(ar)}
                          className="pd-press flex w-[116px] shrink-0 flex-col items-center text-center"
                        >
                          <ArtistAvatar
                            src={portrait}
                            alt={ar.name}
                            sizeClass="h-[108px] w-[108px]"
                            fallbackIconSize={32}
                          />
                          <p className="pd-body-sm mt-2 w-full truncate font-medium text-[var(--pd-ink-1)]">
                            {ar.name}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                ) : digLayout === 'list' ? (
                  <>
                    <div className="divide-y divide-[var(--pd-hairline)]">
                      {data.artists.slice(0, artistsBatch.visibleCount).map((ar) => {
                        const portrait =
                          ar.image_url &&
                          (ar.image_url.startsWith('/api/v1/artwork/artist/') ||
                            isValidArtistPortraitUrl(ar.image_url))
                            ? mediaUrl(ar.image_url)
                            : null;
                        return (
                          <button
                            key={`${ar.provider}-${ar.id}`}
                            type="button"
                            onClick={() => openCatalogOrLocalArtist(ar)}
                            className="pd-press flex min-h-[60px] w-full items-center gap-3 py-2.5 text-left"
                          >
                            <ArtistAvatar
                              src={portrait}
                              alt={ar.name}
                              sizeClass="h-12 w-12"
                              fallbackIconSize={22}
                            />
                            <div className="min-w-0 flex-1">
                              <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                                {ar.name}
                              </p>
                              <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                                {ar.in_library ? 'In Library' : 'Artist'}
                              </p>
                            </div>
                            <Icon name="chevron_right" size={18} className="shrink-0 text-[var(--pd-ink-3)]" />
                          </button>
                        );
                      })}
                    </div>
                    {artistsBatch.hasMore && (
                      <div ref={artistsBatch.sentinelRef} className="h-6 w-full" aria-hidden="true" />
                    )}
                  </>
                ) : (
                  <>
                    <div className="grid grid-cols-2 gap-x-4 gap-y-5">
                      {data.artists.slice(0, artistsBatch.visibleCount).map((ar) => {
                        const portrait =
                          ar.image_url &&
                          (ar.image_url.startsWith('/api/v1/artwork/artist/') ||
                            isValidArtistPortraitUrl(ar.image_url))
                            ? mediaUrl(ar.image_url)
                            : null;
                        return (
                          <button
                            key={`${ar.provider}-${ar.id}`}
                            type="button"
                            onClick={() => openCatalogOrLocalArtist(ar)}
                            className="pd-press flex min-w-0 flex-col items-center text-center"
                          >
                            <ArtistAvatar
                              src={portrait}
                              alt={ar.name}
                              sizeClass="w-full"
                              fallbackIconSize={32}
                            />
                            <p className="pd-body-sm mt-2 w-full truncate font-medium text-[var(--pd-ink-1)]">
                              {ar.name}
                            </p>
                          </button>
                        );
                      })}
                    </div>
                    {artistsBatch.hasMore && (
                      <div ref={artistsBatch.sentinelRef} className="h-6 w-full" aria-hidden="true" />
                    )}
                  </>
                )}
              </section>
            )}

          {(catalogSection === 'all' || catalogSection === 'albums') &&
            filteredAlbums.length > 0 &&
            (() => {
              const overviewAlbumLimit = digLayout === 'list' ? 2 : 4;
              const visibleAlbums =
                catalogSection === 'all'
                  ? filteredAlbums.slice(0, overviewAlbumLimit)
                  : filteredAlbums.slice(0, albumsBatch.visibleCount);
              return (
                <section className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">Releases</h3>
                    {catalogSection === 'all' && filteredAlbums.length > overviewAlbumLimit && (
                      <button
                        type="button"
                        onClick={() => setCatalogSection('albums')}
                        className="pd-press pd-caption inline-flex min-h-[44px] items-center gap-0.5 px-1 font-semibold text-[var(--pd-accent)] cursor-pointer"
                      >
                        <span>Show all Releases</span>
                        <Icon name="chevron_right" size={16} />
                      </button>
                    )}
                  </div>
                  {digLayout === 'list' ? (
                    <div className="divide-y divide-[var(--pd-hairline)]">
                      {visibleAlbums.map((al) => {
                        const total = al.track_count ?? 0;
                        const isOwned =
                          (total > 0 && al.owned_tracks >= total) ||
                          (Boolean(al.local_album_id) && al.owned_tracks >= total);
                        return (
                        <DigLongPressRow
                          key={`${al.provider}-${al.id}`}
                          onTap={() => openAlbum(al)}
                          onLongPress={() => {
                            const actions: MobileActionSheetItem[] = [
                              {
                                label: 'Open Album',
                                icon: 'album',
                                onSelect: () => openAlbum(al),
                              },
                            ];
                            if (isOnline && (al.artist_id || al.artist_name)) {
                              actions.push({
                                label: 'Open Artist',
                                icon: 'person',
                                onSelect: () =>
                                  openArtistFromSearch(al.provider, al.artist_id, al.artist_name),
                              });
                            }
                            setMenuTarget({
                              title: al.title,
                              subtitle: al.artist_name,
                              coverUrl: al.cover_url,
                              actions,
                            });
                          }}
                          className="pd-press flex min-h-[60px] w-full cursor-pointer items-center gap-3 py-2.5 text-left"
                        >
                          <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-[8px]">
                            <CoverImage
                              src={mediaUrl(al.cover_url)}
                              alt={al.title}
                              radius="sm"
                              className="h-full w-full"
                            />
                            {isOwned && <OwnedCoverBadge size="sm" />}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                              {al.title}
                            </p>
                            <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                              {[
                                al.artist_name,
                                al.release_date?.slice(0, 4),
                                al.release_type
                                  ? al.release_type.toUpperCase() === 'EP'
                                    ? 'EP'
                                    : al.release_type.charAt(0).toUpperCase() +
                                      al.release_type.slice(1)
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </p>
                          </div>
                          <Icon name="chevron_right" size={18} className="shrink-0 text-[var(--pd-ink-3)]" />
                        </DigLongPressRow>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-x-3 gap-y-4">
                      {visibleAlbums.map((al) => {
                        const total = al.track_count ?? 0;
                        const isOwned =
                          (total > 0 && al.owned_tracks >= total) ||
                          (Boolean(al.local_album_id) && al.owned_tracks >= total);
                        return (
                        <DigLongPressRow
                          key={`${al.provider}-${al.id}`}
                          onTap={() => openAlbum(al)}
                          onLongPress={() => {
                            const actions: MobileActionSheetItem[] = [
                              {
                                label: 'Open Album',
                                icon: 'album',
                                onSelect: () => openAlbum(al),
                              },
                            ];
                            if (isOnline && (al.artist_id || al.artist_name)) {
                              actions.push({
                                label: 'Open Artist',
                                icon: 'person',
                                onSelect: () =>
                                  openArtistFromSearch(al.provider, al.artist_id, al.artist_name),
                              });
                            }
                            setMenuTarget({
                              title: al.title,
                              subtitle: al.artist_name,
                              coverUrl: al.cover_url,
                              actions,
                            });
                          }}
                          className="pd-press min-w-0 cursor-pointer text-left"
                        >
                          <div className="relative aspect-square w-full overflow-hidden rounded-[12px]">
                            <CoverImage
                              src={mediaUrl(al.cover_url)}
                              alt={al.title}
                              radius="md"
                              className="h-full w-full"
                            />
                            {isOwned && <OwnedCoverBadge />}
                          </div>
                          <p className="pd-body-sm mt-2 truncate font-medium text-[var(--pd-ink-1)]">
                            {al.title}
                          </p>
                          <p className="pd-caption truncate text-[var(--pd-ink-2)]">{al.artist_name}</p>
                        </DigLongPressRow>
                        );
                      })}
                    </div>
                  )}
                  {catalogSection === 'albums' && albumsBatch.hasMore && (
                    <div ref={albumsBatch.sentinelRef} className="h-6 w-full" aria-hidden="true" />
                  )}
                </section>
              );
            })()}

          {(catalogSection === 'all' || catalogSection === 'tracks') &&
            filteredTracks.length > 0 &&
            (() => {
              const visibleTracks =
                catalogSection === 'all'
                  ? filteredTracks.slice(0, 5)
                  : filteredTracks.slice(0, tracksBatch.visibleCount);
              return (
                <section className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">Tracks</h3>
                    {catalogSection === 'all' && filteredTracks.length > 5 && (
                      <button
                        type="button"
                        onClick={() => setCatalogSection('tracks')}
                        className="pd-press pd-caption inline-flex min-h-[44px] items-center gap-0.5 px-1 font-semibold text-[var(--pd-accent)] cursor-pointer"
                      >
                        <span>Show all Tracks</span>
                        <Icon name="chevron_right" size={16} />
                      </button>
                    )}
                  </div>
                  <div className="divide-y divide-[var(--pd-hairline)]">
                    {visibleTracks.map((tr) => {
                    const job = isOnline
                      ? findJobForTrack(jobs, {
                          catalogTrackId: tr.id,
                          artist: tr.artist_name,
                          track: tr.title,
                        })
                      : undefined;
                    const active =
                      job &&
                      [
                        'queued',
                        'awaiting_selection',
                        'searching',
                        'downloading',
                        'verifying',
                        'importing',
                      ].includes(job.status);
                    const canPlay = Boolean(isOnline || tr.preview_url);

                    const openRowMenu = () => {
                      const actions: MobileActionSheetItem[] = [];
                      if (canPlay) {
                        actions.push({
                          label: tr.local_track_id ? 'Play Track' : 'Play 30s Preview',
                          icon: 'play_arrow',
                          onSelect: () => playCatalogTrack(tr),
                        });
                      }
                      if (!tr.local_track_id) {
                        actions.push({
                          label: isOnline ? 'Grab Automatically' : 'Queue Offline',
                          icon: 'download',
                          onSelect: () => void grabTrack(tr, false),
                        });
                        if (isOnline) {
                          actions.push({
                            label: 'Pick Soulseek Source',
                            icon: 'tune',
                            onSelect: () => void grabTrack(tr, true),
                          });
                        }
                      }
                      if (tr.album_id) {
                        actions.push({
                          label: 'Open Album',
                          icon: 'album',
                          onSelect: () => {
                            const seed: AlbumDetailSeed = {
                              title: tr.album_title,
                              artistName: tr.artist_name,
                              coverUrl: tr.cover_url,
                            };
                            if (isOnline) {
                              onOpenCatalogAlbum(tr.provider, tr.album_id, null, seed);
                            } else {
                              onOpenOfflineAlbum(tr.provider, tr.album_id, seed);
                            }
                          },
                        });
                      }
                      if (isOnline && tr.artist_name) {
                        actions.push({
                          label: 'Open Artist',
                          icon: 'person',
                          onSelect: () =>
                            openArtistFromSearch(tr.provider, null, tr.artist_name),
                        });
                      }
                      setMenuTarget({
                        title: tr.title,
                        subtitle: `${tr.artist_name} · ${tr.album_title}`,
                        coverUrl: tr.cover_url,
                        actions,
                      });
                    };

                    return (
                      <DigLongPressRow
                        key={`${tr.provider}-${tr.id}`}
                        onTap={canPlay ? () => playCatalogTrack(tr) : undefined}
                        onLongPress={openRowMenu}
                        className={`flex min-h-[58px] items-center gap-2.5 py-2 ${
                          canPlay ? 'cursor-pointer' : ''
                        }`}
                      >
                        <div className="relative h-11 w-11 shrink-0 overflow-hidden rounded-[8px] bg-[var(--pd-surface-3)]">
                          <CoverImage
                            src={mediaUrl(tr.cover_url)}
                            alt={tr.title}
                            radius="sm"
                            fallbackIconName="music_note"
                            fallbackIconSize={20}
                            className="h-full w-full"
                          />
                          {canPlay && (
                            <span className="absolute inset-0 flex items-center justify-center bg-black/35 text-white">
                              <Icon name="play_arrow" size={20} filled />
                            </span>
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                            {tr.title}
                          </p>
                          <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                            {tr.artist_name} · {tr.album_title}
                          </p>
                        </div>

                        {/* Long-press row for overflow options; single calm primary action */}
                        <div
                          data-longpress-ignore="true"
                          onClick={(e) => e.stopPropagation()}
                          className="flex shrink-0 items-center"
                        >
                          {tr.local_track_id && isOnline ? (
                            tr.local_quality_tier === 'lossy_upgradeable' ||
                            tr.local_codec?.toLowerCase() === 'mp3' ? (
                              <button
                                type="button"
                                onClick={() => void grabTrack(tr, false)}
                                className="pd-press inline-flex min-h-[44px] items-center"
                                aria-label={`Upgrade ${tr.title} to lossless`}
                              >
                                <Badge tone="warn">Upgrade</Badge>
                              </button>
                            ) : studioTelemetry ? (
                              <Badge
                                tone={tr.local_quality_tier === 'hires_verified' ? 'hires' : 'ok'}
                              >
                                {tr.local_codec?.toUpperCase() || 'FLAC'}
                              </Badge>
                            ) : (
                              <Badge tone="ok" icon="check_circle">
                                Owned
                              </Badge>
                            )
                          ) : active && job ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              className="min-h-[40px]"
                              onClick={() => onOpenPicker(job)}
                            >
                              {job.status === 'downloading'
                                ? `${Math.max(0, Math.min(100, Math.round(job.progress || 0)))}%`
                                : job.status === 'awaiting_selection'
                                  ? 'Pick'
                                  : 'Active'}
                            </Button>
                          ) : (
                            <IconButton
                              icon="download"
                              size="lg"
                              variant="secondary"
                              pill
                              onClick={() => void grabTrack(tr, false)}
                              label={isOnline ? `Grab ${tr.title}` : `Queue ${tr.title}`}
                            />
                          )}
                        </div>
                      </DigLongPressRow>
                    );
                  })}
                  </div>
                  {catalogSection === 'tracks' && tracksBatch.hasMore && (
                    <div ref={tracksBatch.sentinelRef} className="h-6 w-full" aria-hidden="true" />
                  )}
                </section>
              );
            })()}
        </div>
      )}

      {effectiveMode === 'peers' && (
        <div className="space-y-3">
          {peerSearchMut.isPending && (
            <div className="flex items-center justify-center gap-2 py-10 text-[var(--pd-ink-2)]">
              <Icon
                name="progress_activity"
                size={20}
                className="animate-spin text-[var(--pd-accent)]"
              />
              <span className="pd-body-sm">Querying Soulseek peers…</span>
            </div>
          )}
          {activePeerData && (
            <p className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
              {filteredCandidates.length} ranked results
              {studioTelemetry ? ` · ${activePeerData.swarm_ceiling_label}` : ''}
            </p>
          )}
          <div className="divide-y divide-[var(--pd-hairline)]">
            {filteredCandidates.slice(0, peersBatch.visibleCount).map((c, idx) => {
              const fileName = c.filename.split(/[/\\]/).pop() ?? c.filename;
              const speedLabel =
                c.upload_speed_bps >= 1048576
                  ? `${(c.upload_speed_bps / 1048576).toFixed(1)} MB/s`
                  : `${Math.round(c.upload_speed_bps / 1024)} KB/s`;

              return (
                <DigLongPressRow
                  key={`${c.username}-${c.filename}-${idx}`}
                  onLongPress={() => {
                    setMenuTarget({
                      title: fileName,
                      subtitle: studioTelemetry
                        ? `${c.username} · ${c.codec.toUpperCase()} · ${speedLabel}`
                        : c.has_free_slot
                          ? 'Open slot'
                          : `Queue ${c.queue_length}`,
                      actions: [
                        {
                          label: 'Grab From Peer',
                          icon: 'download',
                          onSelect: () => grabPeerCandidate(c),
                        },
                      ],
                    });
                  }}
                  className="flex min-h-[54px] items-center justify-between gap-2 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                      {fileName}
                    </p>
                    <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                      {studioTelemetry
                        ? `${c.codec.toUpperCase()}${c.bit_depth ? ` ${c.bit_depth}b` : ''}${c.sample_rate ? `/${Math.round(c.sample_rate / 1000)}k` : ''} · ${c.username} · ${c.has_free_slot ? 'Open' : `Q${c.queue_length}`} · ${speedLabel}`
                        : c.has_free_slot
                          ? 'Open slot'
                          : `Queue ${c.queue_length}`}
                    </p>
                  </div>
                  <div
                    data-longpress-ignore="true"
                    onClick={(e) => e.stopPropagation()}
                    className="flex shrink-0 items-center"
                  >
                    <IconButton
                      icon="download"
                      size="lg"
                      variant="secondary"
                      pill
                      onClick={() => grabPeerCandidate(c)}
                      label={`Grab ${fileName}`}
                    />
                  </div>
                </DigLongPressRow>
              );
            })}
          </div>
          {peersBatch.hasMore && (
            <div ref={peersBatch.sentinelRef} className="flex justify-center pt-2">
              <span className="pd-caption text-[var(--pd-ink-3)]">Loading more results…</span>
            </div>
          )}
        </div>
      )}

      <MobilePlaylistImportSheet open={playlistOpen} onClose={() => setPlaylistOpen(false)} />

      <MobileSheet
        open={filterSheetOpen}
        onClose={() => setFilterSheetOpen(false)}
        title="Sort & Filter"
        subtitle={effectiveMode === 'catalog' ? 'Catalog Search' : 'Soulseek Peers'}
      >
        <div className="space-y-5">
          {effectiveMode === 'catalog' ? (
            <>
              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Show</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'all', label: 'All Results' },
                      { value: 'artists', label: 'Artists' },
                      { value: 'albums', label: 'Releases' },
                      { value: 'tracks', label: 'Tracks' },
                    ] as const
                  ).map((opt) => (
                    <DigFilterChip
                      key={opt.value}
                      active={catalogSection === opt.value}
                      label={opt.label}
                      onClick={() => setCatalogSection(opt.value)}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Release Type</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'all', label: 'All Types' },
                      { value: 'album', label: 'Albums' },
                      { value: 'single_ep', label: 'Singles & EPs' },
                    ] as const
                  ).map((opt) => (
                    <DigFilterChip
                      key={opt.value}
                      active={catalogReleaseType === opt.value}
                      label={opt.label}
                      onClick={() => setCatalogReleaseType(opt.value)}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'relevance', label: 'Relevance' },
                      { value: 'newest', label: 'Newest First' },
                      { value: 'title', label: 'Title (A–Z)' },
                    ] as const
                  ).map((opt) => (
                    <DigFilterChip
                      key={opt.value}
                      active={catalogSort === opt.value}
                      label={opt.label}
                      onClick={() => setCatalogSort(opt.value)}
                    />
                  ))}
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Codec</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'all', label: 'All Codecs' },
                      { value: 'flac', label: 'FLAC / Lossless' },
                      { value: 'hires', label: 'Hi-Res (24-bit)' },
                      { value: 'lossy', label: 'MP3 / Lossy' },
                    ] as const
                  ).map((opt) => (
                    <DigFilterChip
                      key={opt.value}
                      active={peerCodec === opt.value}
                      label={opt.label}
                      onClick={() => setPeerCodec(opt.value)}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Availability</p>
                <div className="flex flex-wrap gap-2">
                  <DigFilterChip
                    active={!peerOpenOnly}
                    label="All Peers"
                    onClick={() => setPeerOpenOnly(false)}
                  />
                  <DigFilterChip
                    active={peerOpenOnly}
                    label="Open Slots Only"
                    onClick={() => setPeerOpenOnly(true)}
                  />
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Min Speed</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 0, label: 'Any Speed' },
                      { value: 500, label: '500 KB/s+' },
                      { value: 1000, label: '1 MB/s+' },
                      { value: 5000, label: '5 MB/s+' },
                    ] as const
                  ).map((opt) => (
                    <DigFilterChip
                      key={opt.value}
                      active={peerMinSpeedKbps === opt.value}
                      label={opt.label}
                      onClick={() => setPeerMinSpeedKbps(opt.value)}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Folder Match</p>
                <Input
                  size="lg"
                  value={peerFolderMatch}
                  onChange={(e) => setPeerFolderMatch(e.target.value)}
                  placeholder="Filter folder or filename (e.g. vinyl, 24bit)…"
                  autoCapitalize="none"
                  autoCorrect="off"
                />
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Sort By</p>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { value: 'best', label: 'Best Match' },
                      { value: 'speed', label: 'Fastest Speed' },
                      { value: 'size', label: 'Largest File' },
                    ] as const
                  ).map((opt) => (
                    <DigFilterChip
                      key={opt.value}
                      active={peerSort === opt.value}
                      label={opt.label}
                      onClick={() => setPeerSort(opt.value)}
                    />
                  ))}
                </div>
              </div>
            </>
          )}

          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="grid w-full grid-cols-2 gap-3 pt-3"
          >
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              disabled={!hasActiveFilter}
              onClick={resetFilters}
            >
              Reset
            </Button>
            <Button
              variant="primary"
              size="lg"
              fullWidth
              onClick={() => setFilterSheetOpen(false)}
            >
              Done
            </Button>
          </div>
        </div>
      </MobileSheet>

      <MobileActionSheet
        open={Boolean(menuTarget)}
        onClose={() => setMenuTarget(null)}
        title={menuTarget?.title ?? ''}
        subtitle={menuTarget?.subtitle}
        coverUrl={menuTarget?.coverUrl}
        actions={menuTarget?.actions ?? []}
      />
    </div>
  );
}
