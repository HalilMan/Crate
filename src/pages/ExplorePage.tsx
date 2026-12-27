import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import type { ExploreArtistItem, HomeRecommendationItem } from '../api/types';
import { useOwnedAlbumMatcher } from '../lib/ownedAlbums';
import { useArtistPrefetch } from '../lib/useArtistPrefetch';
import {
  albumOptimisticKey,
  findJobsForAlbum,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import {
  Button,
  CoverImage,
  EmptyState,
  Icon,
  OwnedCoverBadge,
  Skeleton,
  copyTextWithToast,
  openCrateContextMenu,
} from '../ui';

export function ExplorePage({
  onOpenDig,
  onOpenDownloads,
  onOpenCatalogAlbum,
  onOpenCatalogArtist,
  onOpenLocalArtist,
}: {
  onOpenDig: () => void;
  onOpenDownloads?: () => void;
  onOpenCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenCatalogArtist: (provider: string, id: string, seed?: ArtistDetailSeed) => void;
  onOpenLocalArtist: (id: number, seed?: ArtistDetailSeed) => void;
}) {
  const qc = useQueryClient();
  const { getHoverHandlers: getArtistHoverHandlers } = useArtistPrefetch();
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const { data: jobs = [] } = useLiveDownloadJobs();
  const enqueueMut = useEnqueueDownloads();
  const [grabbingId, setGrabbingId] = useState<string | null>(null);
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  const lastShownAlbumKeysRef = useRef<Set<string>>(new Set());
  const isAlbumOwned = useOwnedAlbumMatcher();

  const {
    data: explore,
    isLoading,
    isError,
  } = useQuery({
    queryKey: ['catalog', 'explore'],
    queryFn: () => api.getCatalogExplore(false),
    staleTime: 1000 * 60 * 15,
    retry: false,
  });

  const refreshMut = useMutation({
    mutationFn: () => api.getCatalogExplore(true),
    onSuccess: (res) => {
      qc.setQueryData(['catalog', 'explore'], res);
      qc.invalidateQueries({ queryKey: ['catalog', 'recommendations'] });
      setRefreshEpoch((n) => n + 1);
    },
    onError: (err: Error) => {
      pushToast({
        title: 'Could not refresh recommendations',
        subtitle: err.message,
        tone: 'error',
      });
    },
  });

  const albumsForYou = useMemo(() => {
    const raw = explore?.albums_for_you ?? [];
    if (refreshEpoch > 0 && raw.length > 5 && lastShownAlbumKeysRef.current.size > 0) {
      const prev = lastShownAlbumKeysRef.current;
      const fresh = raw.filter((item) => !prev.has(`${item.provider}:${item.id}`));
      const earlier = raw.filter((item) => prev.has(`${item.provider}:${item.id}`));
      const ordered = [...fresh, ...earlier];
      lastShownAlbumKeysRef.current = new Set(
        ordered.slice(0, 5).map((item) => `${item.provider}:${item.id}`),
      );
      return ordered;
    }
    lastShownAlbumKeysRef.current = new Set(
      raw.slice(0, 5).map((item) => `${item.provider}:${item.id}`),
    );
    return raw;
  }, [explore?.albums_for_you, refreshEpoch]);

  const grabRelease = async (item: HomeRecommendationItem) => {
    if (grabbingId === item.id) return;
    setGrabbingId(item.id);
    try {
      const detail = await api.getCatalogAlbum(item.provider, item.id);
      const missingTracks = detail.tracks.filter((t) => !t.local_track_id);
      if (missingTracks.length === 0) {
        pushToast({
          title: 'Already in library',
          subtitle: `${item.artist_name} — ${item.title}`,
          tone: 'default',
        });
        return;
      }
      const albKey = albumOptimisticKey({
        catalogAlbumId: item.id,
        artist: item.artist_name,
        album: item.title,
      });
      enqueueMut.mutate({
        items: missingTracks.map((t) => ({
          target_artist: t.artist_name || detail.album.artist_name,
          target_album: detail.album.title,
          target_track: t.title,
          target_track_number: t.track_number,
          target_disc_number: t.disc_number,
          target_duration_ms: t.duration_ms,
          target_isrc: t.isrc,
          catalog_album_id: detail.album.id,
          catalog_track_id: t.id,
          cover_url: t.cover_url ?? detail.album.cover_url,
        })),
        albumKey: albKey,
        toastTitle: `Grabbing ${missingTracks.length} track${missingTracks.length === 1 ? '' : 's'}`,
        toastSubtitle: `${item.artist_name} · ${item.title}`,
      });
    } catch (err) {
      pushToast({
        title: 'Could not queue release',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    } finally {
      setGrabbingId(null);
    }
  };

  const renderAlbumGrid = (items: HomeRecommendationItem[], emptyHint?: string) => {
    if (items.length === 0) {
      return emptyHint ? (
        <p className="pd-caption text-[var(--pd-ink-3)]">{emptyHint}</p>
      ) : null;
    }
    return (
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5">
        {items.map((item) => {
          const albumJobs = findJobsForAlbum(jobs, {
            catalogAlbumId: item.id,
            artist: item.artist_name,
            album: item.title,
          });
          const albKey = albumOptimisticKey({
            catalogAlbumId: item.id,
            artist: item.artist_name,
            album: item.title,
          });
          const isQueued =
            Boolean(optimisticKeys[albKey]) ||
            albumJobs.some(
              (j) =>
                j.status === 'queued' ||
                j.status === 'searching' ||
                j.status === 'downloading' ||
                j.status === 'verifying' ||
                j.status === 'importing',
            );
          const isGrabbing = grabbingId === item.id;

          return (
            <div
              key={`${item.provider}-${item.id}`}
              style={{ borderRadius: 'var(--r-xl)' }}
              onContextMenu={(e) =>
                openCrateContextMenu(
                  e,
                  [
                    {
                      label: 'Open Release',
                      icon: 'album',
                      onSelect: () => onOpenCatalogAlbum(item.provider, item.id),
                    },
                    ...(item.artist_id
                      ? [
                          {
                            label: 'Open Artist',
                            icon: 'person',
                            onSelect: () => onOpenCatalogArtist(item.provider, item.artist_id),
                          },
                        ]
                      : []),
                    {
                      label: 'Grab Release',
                      icon: 'download',
                      onSelect: () => void grabRelease(item),
                    },
                    { type: 'separator' },
                    {
                      label: 'Copy Album Title',
                      icon: 'content_copy',
                      onSelect: () =>
                        void copyTextWithToast(
                          `${item.artist_name} — ${item.title}`,
                          'Copied album title',
                        ),
                    },
                  ],
                  item.title,
                )
              }
              className="group flex min-w-0 flex-col justify-between gap-2.5 overflow-hidden p-2 transition-colors hover:bg-[var(--pd-surface-2)]"
            >
              <button
                type="button"
                onClick={() =>
                  onOpenCatalogAlbum(item.provider, item.id, null, {
                    title: item.title,
                    artistName: item.artist_name,
                    coverUrl: item.cover_url,
                    year: item.release_date ? item.release_date.slice(0, 4) : null,
                    releaseType: item.release_type,
                    trackCount: item.track_count,
                  })
                }
                className="flex min-w-0 cursor-pointer flex-col text-left"
              >
                <div
                  style={{ borderRadius: 'var(--r-md)' }}
                  className="relative aspect-square w-full overflow-hidden bg-[var(--pd-surface-2)]"
                >
                  <CoverImage
                    src={item.cover_url}
                    alt={item.title}
                    radius="md"
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                  />
                  {isAlbumOwned(item) && <OwnedCoverBadge />}
                </div>
                <p className="pd-body-md mt-2.5 w-full truncate font-medium text-[var(--pd-ink-1)]">
                  {item.title}
                </p>
                <p className="pd-caption w-full truncate text-[var(--pd-ink-2)]">
                  {item.artist_name}
                  {item.release_date ? ` · ${item.release_date.slice(0, 4)}` : ''}
                </p>
                <p className="pd-micro mt-1 w-full truncate text-[var(--pd-ink-3)]">
                  {item.reason}
                </p>
              </button>

              <Button
                size="sm"
                variant="secondary"
                fullWidth
                loading={isGrabbing}
                icon={isQueued ? 'downloading' : 'download'}
                style={{ borderRadius: 'var(--r-md)' }}
                onClick={() => {
                  if (isQueued) {
                    onOpenDownloads?.();
                  } else {
                    void grabRelease(item);
                  }
                }}
              >
                {isQueued ? 'Hunting…' : 'Grab'}
              </Button>
            </div>
          );
        })}
      </div>
    );
  };

  const openArtist = (artist: ExploreArtistItem) => {
    const seed: ArtistDetailSeed = {
      name: artist.name,
      imageUrl: artist.image_url,
    };
    if (artist.in_library && artist.local_artist_id) {
      onOpenLocalArtist(artist.local_artist_id, seed);
    } else {
      onOpenCatalogArtist(artist.provider, artist.id, seed);
    }
  };

  const hasAnyContent = Boolean(
    explore &&
      (explore.albums_for_you.length > 0 ||
        explore.artists_to_explore.length > 0 ||
        explore.new_releases.length > 0 ||
        explore.heavy_rotation.length > 0),
  );

  return (
    <div className="space-y-9">
      {/* Header (no redundant inner Back button — global topbar handles back navigation) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="pd-display-md truncate text-[var(--pd-ink-1)]">Explore</h1>
          <p className="pd-body-sm truncate text-[var(--pd-ink-2)]">
            {explore && explore.seed_artists.length > 0
              ? `Tuned to ${explore.seed_artists.slice(0, 3).join(', ')} and your listening rotation.`
              : 'Personalized discovery from your listening history and collection.'}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            icon="refresh"
            loading={refreshMut.isPending}
            onClick={() => refreshMut.mutate()}
          >
            Refresh
          </Button>
          <Button variant="ghost" size="sm" icon="search" onClick={onOpenDig}>
            Search Catalog
          </Button>
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-8">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5">
            {Array.from({ length: 10 }).map((_, i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="aspect-square w-full" radius="md" />
                <Skeleton className="h-3.5 w-3/4" radius="sm" />
                <Skeleton className="h-3 w-1/2" radius="sm" />
              </div>
            ))}
          </div>
        </div>
      ) : isError || !hasAnyContent ? (
        <EmptyState
          icon="explore"
          title="Nothing to explore yet"
          description="Play a few tracks or scan your library so Crate can learn your taste and surface fresh records."
          action={
            <Button variant="primary" size="md" icon="search" onClick={onOpenDig}>
              Search Catalog
            </Button>
          }
        />
      ) : (
        <>
          {/* 1. Albums For You */}
          {explore!.albums_for_you.length > 0 && (
            <section className="space-y-4">
              <div>
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Albums For You</h2>
                <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                  Unowned records matched to your listening rotation and library depth.
                </p>
              </div>
              {renderAlbumGrid(albumsForYou.slice(0, 15))}
            </section>
          )}

          {/* 2. Artists To Explore */}
          {explore!.artists_to_explore.length > 0 && (
            <section className="space-y-4">
              <div>
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Artists To Explore</h2>
                <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                  Related artists worth digging into next.
                </p>
              </div>
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
                {explore!.artists_to_explore.slice(0, 12).map((artist) => (
                  <button
                    key={`${artist.provider}-${artist.id}`}
                    type="button"
                    {...getArtistHoverHandlers({
                      provider: artist.provider,
                      catalogId: artist.id,
                      localArtistId: artist.local_artist_id,
                      artistName: artist.name,
                    })}
                    onClick={() => openArtist(artist)}
                    style={{ borderRadius: 'var(--r-xl)' }}
                    className="pd-press group flex min-w-0 cursor-pointer flex-col items-center p-3 text-center transition-colors hover:bg-[var(--pd-surface-2)]"
                  >
                    <div className="relative aspect-square w-full max-w-[136px] overflow-hidden rounded-full bg-[var(--pd-surface-2)]">
                      <CoverImage
                        src={artist.image_url}
                        alt={artist.name}
                        radius="pill"
                        fallbackIconName="person"
                        fallbackIconSize={32}
                        className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04]"
                      />
                    </div>
                    <p className="pd-body-md mt-3 w-full truncate font-medium text-[var(--pd-ink-1)]">
                      {artist.name}
                    </p>
                    <p className="pd-micro mt-0.5 w-full truncate text-[var(--pd-ink-3)]">
                      {artist.reason}
                    </p>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* 3. Based On Your Heavy Rotation */}
          {explore!.heavy_rotation.length > 0 && (
            <section className="space-y-4">
              <div className="flex items-center gap-2">
                <Icon name="local_fire_department" size={20} filled className="text-[var(--pd-accent)]" />
                <div>
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                    Based On Your Heavy Rotation
                  </h2>
                  <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                    Inspired by the artists you play most often.
                  </p>
                </div>
              </div>
              {renderAlbumGrid(explore!.heavy_rotation.slice(0, 10))}
            </section>
          )}

          {/* 4. New Releases */}
          {explore!.new_releases.length > 0 && (
            <section className="space-y-4">
              <div>
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">New Releases</h2>
                <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                  Recent albums and EPs from artists in your orbit.
                </p>
              </div>
              {renderAlbumGrid(explore!.new_releases.slice(0, 10))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
