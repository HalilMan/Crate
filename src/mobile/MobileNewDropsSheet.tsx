import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { RadarRelease } from '../api/types';
import type { AlbumDetailSeed } from '../lib/detailSeed';
import { useConnectionStore } from '../state/connection';
import { useDownloadsUiStore, useEnqueueDownloads } from '../state/downloadsUi';
import { Button, CoverImage, EmptyState, IconButton, Skeleton } from '../ui';
import { hapticMedium } from './mobileNative';
import { MobileSheet } from './MobileSheet';

export function MobileNewDropsSheet({
  open,
  onClose,
  onOpenCatalogAlbum,
}: {
  open: boolean;
  onClose: () => void;
  onOpenCatalogAlbum: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
}) {
  const qc = useQueryClient();
  const isOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const enqueueMut = useEnqueueDownloads();
  const [grabbingId, setGrabbingId] = useState<string | null>(null);

  const { data: radar, isLoading } = useQuery({
    queryKey: ['radar', 'new-drops'],
    queryFn: api.getRadarDrops,
    enabled: isOnline && open,
  });

  const refreshMut = useMutation({
    mutationFn: api.refreshRadarDrops,
    onSuccess: (res) => {
      qc.setQueryData(['radar', 'new-drops'], res);
    },
    onError: (err: Error) => {
      pushToast({
        title: 'Could not refresh drops',
        subtitle: err.message,
        tone: 'error',
      });
    },
  });

  const dismissMut = useMutation({
    mutationFn: api.dismissRadarDrop,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['radar', 'new-drops'] }),
  });

  const grabDrop = async (rel: RadarRelease) => {
    if (grabbingId === rel.id) return;
    setGrabbingId(rel.id);
    try {
      const detail = await api.getCatalogAlbum(rel.provider, rel.id);
      const missingTracks = detail.tracks.filter((t) => !t.local_track_id);
      const targets = missingTracks.length > 0 ? missingTracks : detail.tracks;
      if (!targets.length) {
        pushToast({ title: 'No tracks found for this release', tone: 'error' });
        return;
      }
      hapticMedium();
      enqueueMut.mutate({
        items: targets.map((t) => ({
          target_artist: t.artist_name || rel.artist_name,
          target_album: detail.album.title,
          target_track: t.title,
          target_track_number: t.track_number,
          target_disc_number: t.disc_number,
          target_duration_ms: t.duration_ms,
          target_isrc: t.isrc,
          catalog_album_id: detail.album.id,
          catalog_track_id: t.id,
          cover_url: detail.album.cover_url ?? rel.cover_url,
        })),
        toastTitle: `Grabbing ${targets.length} tracks`,
        toastSubtitle: `${rel.artist_name} · ${rel.title}`,
      });
    } catch (err) {
      pushToast({
        title: 'Could not grab release',
        subtitle: (err as Error).message || 'Network or catalog error',
        tone: 'error',
      });
    } finally {
      setGrabbingId(null);
    }
  };

  const releases = radar?.releases ?? [];

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      title="New Drops"
      subtitle="New music from your favorite artists"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
            {releases.length > 0
              ? `${releases.length} new ${releases.length === 1 ? 'release' : 'releases'}`
              : 'All caught up'}
          </span>
          <Button
            variant="secondary"
            size="lg"
            icon="refresh"
            loading={refreshMut.isPending}
            disabled={!isOnline}
            onClick={() => refreshMut.mutate()}
            className="shrink-0 whitespace-nowrap"
          >
            Refresh
          </Button>
        </div>

        {!isOnline ? (
          <EmptyState
            icon="cloud_off"
            title="PC is offline"
            description="Reconnect your PC to check for new drops from followed artists."
          />
        ) : isLoading && releases.length === 0 ? (
          <div className="space-y-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 py-1">
                <Skeleton className="h-12 w-12 shrink-0" radius="sm" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <Skeleton className="h-4 w-3/4" radius="sm" />
                  <Skeleton className="h-3 w-1/2" radius="sm" />
                </div>
              </div>
            ))}
          </div>
        ) : releases.length === 0 ? (
          <EmptyState
            icon="notifications_none"
            title={
              (radar?.followed_artists ?? 0) > 0
                ? 'All caught up on new drops'
                : 'No recent drops yet'
            }
            description="Follow artists in your library to catch their newest releases here."
          />
        ) : (
          <div>
            {releases.map((rel, idx) => {
              const isBusy = grabbingId === rel.id;
              return (
                <div key={`${rel.provider}-${rel.id}`}>
                  {idx > 0 && (
                    <div
                      aria-hidden="true"
                      style={{ backgroundColor: 'var(--pd-hairline)' }}
                      className="h-px"
                    />
                  )}
                  <div className="flex min-h-[64px] items-center gap-2.5 py-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenCatalogAlbum(rel.provider, rel.id, null, {
                          title: rel.title,
                          artistName: rel.artist_name,
                          coverUrl: rel.cover_url,
                          releaseType: rel.release_type,
                          trackCount: rel.track_count,
                        });
                      }}
                      className="pd-press flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <CoverImage
                        src={rel.cover_url}
                        alt={rel.title}
                        radius="sm"
                        className="aspect-square h-12 w-12 shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                          {rel.title}
                        </p>
                        <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                          {rel.artist_name}
                        </p>
                        <p className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                          {rel.days_ago === 0 ? 'Out today' : `${rel.days_ago}d ago`}
                          {rel.release_type ? ` · ${rel.release_type}` : ''}
                        </p>
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      <IconButton
                        icon={isBusy ? 'progress_activity' : 'download'}
                        iconClassName={isBusy ? 'animate-spin' : undefined}
                        size="lg"
                        variant="secondary"
                        pill
                        disabled={isBusy}
                        label={`Grab ${rel.title}`}
                        onClick={() => void grabDrop(rel)}
                      />
                      <IconButton
                        icon="close"
                        size="lg"
                        variant="ghost"
                        pill
                        disabled={dismissMut.isPending}
                        label={`Dismiss ${rel.title}`}
                        onClick={() => dismissMut.mutate(rel.id)}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </MobileSheet>
  );
}
