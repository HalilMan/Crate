import { useState, type RefObject } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import type { ExploreArtistItem, HomeRecommendationItem } from '../api/types';
import { useOwnedAlbumMatcher } from '../lib/ownedAlbums';
import { useConnectionStore } from '../state/connection';
import {
  albumOptimisticKey,
  findJobsForAlbum,
  useDownloadsUiStore,
  useEnqueueDownloads,
  useLiveDownloadJobs,
} from '../state/downloadsUi';
import { Button, CoverImage, EmptyState, Icon, OwnedCoverBadge, Skeleton } from '../ui';
import { hapticMedium } from './mobileNative';
import { useElasticRail } from './useElasticRail';
import { PullToRefreshIndicator } from './PullToRefreshIndicator';
import { usePullToRefresh } from './usePullToRefresh';

export function MobileExploreView({
  scrollRef,
  onOpenCatalogAlbum,
  onOpenCatalogArtist,
  onOpenLocalArtist,
  onOpenSearch,
  onOpenDownloads,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  onOpenCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenCatalogArtist: (provider: string, id: string, seed?: ArtistDetailSeed) => void;
  onOpenLocalArtist: (id: number, seed?: ArtistDetailSeed) => void;
  onOpenSearch: () => void;
  onOpenDownloads?: () => void;
}) {
  const qc = useQueryClient();
  const isOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const optimisticKeys = useDownloadsUiStore((s) => s.optimisticKeys);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const { data: jobs = [] } = useLiveDownloadJobs();
  const enqueueMut = useEnqueueDownloads();
  const [grabbingId, setGrabbingId] = useState<string | null>(null);
  const isAlbumOwned = useOwnedAlbumMatcher(isOnline);

  const artistsRail = useElasticRail();
  const heavyRail = useElasticRail();

  const {
    data: explore,
    isLoading,
    isError,
  } = useQuery({
    queryKey: ['catalog', 'explore'],
    queryFn: () => api.getCatalogExplore(false),
    enabled: isOnline,
    staleTime: 1000 * 60 * 15,
    retry: false,
  });

  const refreshMut = useMutation({
    mutationFn: () => api.getCatalogExplore(true),
    onSuccess: (res) => {
      qc.setQueryData(['catalog', 'explore'], res);
      qc.invalidateQueries({ queryKey: ['catalog', 'recommendations'] });
    },
    onError: (err: Error) => {
      pushToast({
        title: 'Refresh failed',
        subtitle: err.message,
        tone: 'error',
      });
    },
  });

  const ptr = usePullToRefresh(scrollRef, async () => {
    await refreshMut.mutateAsync();
  });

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
      hapticMedium();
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

  const renderAlbumCard = (item: HomeRecommendationItem, compactWidth = false) => {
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
        className={compactWidth ? 'w-[144px] shrink-0' : 'min-w-0'}
      >
        <div className="relative">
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
            className="pd-press block w-full text-left"
          >
            <CoverImage
              src={item.cover_url}
              alt={item.title}
              radius="sm"
              className="aspect-square w-full"
            />
          </button>
          {isAlbumOwned(item) && <OwnedCoverBadge />}
          <button
            type="button"
            aria-label={isQueued ? `View ${item.title} in Downloads` : `Grab ${item.title}`}
            disabled={isGrabbing}
            onClick={() => {
              if (isQueued && onOpenDownloads) {
                onOpenDownloads();
              } else if (!isQueued) {
                void grabRelease(item);
              }
            }}
            className="pd-press absolute bottom-1 right-1 z-10 flex h-11 w-11 items-end justify-end p-1"
          >
            <span
              style={
                isQueued
                  ? { backgroundColor: 'var(--pd-accent)', color: 'var(--pd-accent-ink)' }
                  : undefined
              }
              className={`flex h-9 w-9 items-center justify-center rounded-full backdrop-blur-xs ring-1 ring-white/15 ${
                isQueued ? '' : 'bg-black/70 text-white'
              }`}
            >
              <Icon
                name={isGrabbing ? 'progress_activity' : isQueued ? 'downloading' : 'download'}
                size={19}
                className={isGrabbing ? 'animate-spin' : ''}
              />
            </span>
          </button>
        </div>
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
          className="mt-2 block w-full text-left"
        >
          <p className="pd-body-sm w-full truncate font-medium text-[var(--pd-ink-1)]">
            {item.title}
          </p>
          <p className="pd-caption w-full truncate text-[var(--pd-ink-2)]">
            {item.artist_name}
            {item.release_date ? ` · ${item.release_date.slice(0, 4)}` : ''}
          </p>
          <p className="pd-micro mt-0.5 w-full truncate text-[var(--pd-ink-3)]">{item.reason}</p>
        </button>
      </div>
    );
  };

  const hasAnyContent = Boolean(
    explore &&
      (explore.albums_for_you.length > 0 ||
        explore.artists_to_explore.length > 0 ||
        explore.new_releases.length > 0 ||
        explore.heavy_rotation.length > 0),
  );

  return (
    <div {...ptr.handlers}>
      <PullToRefreshIndicator state={ptr} />
      <div className="space-y-7 pb-4">

      {/* Subtitle + Refresh strip */}
      <div className="flex items-center justify-between gap-2">
        <p className="pd-caption min-w-0 flex-1 text-[var(--pd-ink-2)]">
          {explore && explore.seed_artists.length > 0
            ? `Based on ${explore.seed_artists.slice(0, 3).join(', ')}`
            : 'Personalized picks from your library & listening'}
        </p>
        <Button
          variant="ghost"
          size="sm"
          icon="refresh"
          className="-mr-2 min-h-[44px] shrink-0"
          loading={refreshMut.isPending}
          onClick={() => refreshMut.mutate()}
        >
          Refresh
        </Button>
      </div>

      {isLoading ? (
        <div className="grid grid-cols-2 gap-x-3 gap-y-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="space-y-2">
              <Skeleton className="aspect-square w-full" radius="sm" />
              <Skeleton className="h-3.5 w-3/4" radius="sm" />
              <Skeleton className="h-3 w-1/2" radius="sm" />
            </div>
          ))}
        </div>
      ) : isError || !hasAnyContent ? (
        <EmptyState
          icon="explore"
          title="Nothing to explore yet"
          description="Play a few tracks or scan your library so Crate can surface personalized picks."
          action={
            <Button variant="primary" size="lg" icon="search" onClick={onOpenSearch}>
              Search Catalog
            </Button>
          }
        />
      ) : (
        <>
          {/* 1. Albums For You */}
          {explore!.albums_for_you.length > 0 && (
            <section className="space-y-3">
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Albums For You</h2>
              <div className="grid grid-cols-2 gap-x-3 gap-y-4">
                {explore!.albums_for_you.slice(0, 10).map((item) => renderAlbumCard(item, false))}
              </div>
            </section>
          )}

          {/* 2. Artists To Explore */}
          {explore!.artists_to_explore.length > 0 && (
            <section className="space-y-3">
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Artists To Explore</h2>
              <div
                ref={artistsRail.railRef}
                {...artistsRail.railHandlers}
                style={artistsRail.railStyle}
                className="pd-scrollbar-none -mx-4 flex scroll-pl-4 gap-3.5 overflow-x-auto px-4 pb-1"
              >
                {explore!.artists_to_explore.slice(0, 12).map((artist) => (
                  <button
                    key={`${artist.provider}-${artist.id}`}
                    type="button"
                    onClick={() => openArtist(artist)}
                    className="pd-press flex w-[104px] shrink-0 flex-col items-center text-center"
                  >
                    <CoverImage
                      src={artist.image_url}
                      alt={artist.name}
                      radius="pill"
                      fallbackIconName="person"
                      fallbackIconSize={26}
                      className="h-[104px] w-[104px]"
                    />
                    <p className="pd-body-sm mt-2 w-full truncate font-medium text-[var(--pd-ink-1)]">
                      {artist.name}
                    </p>
                    <p className="pd-micro w-full truncate text-[var(--pd-ink-3)]">
                      {artist.reason}
                    </p>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* 3. Based On Your Heavy Rotation */}
          {explore!.heavy_rotation.length > 0 && (
            <section className="space-y-3">
              <div className="flex items-center gap-1.5">
                <Icon
                  name="local_fire_department"
                  size={20}
                  filled
                  className="text-[var(--pd-accent)]"
                />
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                  Based On Your Heavy Rotation
                </h2>
              </div>
              <div
                ref={heavyRail.railRef}
                {...heavyRail.railHandlers}
                style={heavyRail.railStyle}
                className="pd-scrollbar-none -mx-4 flex scroll-pl-4 gap-3 overflow-x-auto px-4 pb-1"
              >
                {explore!.heavy_rotation.slice(0, 10).map((item) => renderAlbumCard(item, true))}
              </div>
            </section>
          )}

          {/* 4. New Releases */}
          {explore!.new_releases.length > 0 && (
            <section className="space-y-3">
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">New Releases</h2>
              <div className="grid grid-cols-2 gap-x-3 gap-y-4">
                {explore!.new_releases.slice(0, 8).map((item) => renderAlbumCard(item, false))}
              </div>
            </section>
          )}
        </>
      )}
      </div>
    </div>
  );
}
