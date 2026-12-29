import type { LibraryShelvesResponse, RecentlyForgottenItem } from '../api/types';
import type { AlbumDetailSeed } from '../lib/detailSeed';
import { usePlayerStore } from './MiniPlayerBar';
import { mediaUrl } from '../state/connection';
import { CoverImage, Icon, IconButton } from '../ui';

export interface LibraryDynamicShelvesProps {
  shelves?: LibraryShelvesResponse | null;
  mobile?: boolean;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
}

/**
 * Calm horizontal shelves (`On This Day`, `Recently Forgotten`) shown at the top of
 * Desktop & Mobile Library ONLY when populated (zero empty-state clutter).
 *
 * Geometry strictly obeys P1D / P1A concentric tokens:
 * - Card radius: `--r-lg` (16px) with `8px` (`p-2`) padding
 * - Cover radius: `--r-sm` (8px) (`outer = inner + pad`)
 * - ZERO floating year pills over covers
 */
export function LibraryDynamicShelves({
  shelves,
  mobile = false,
  onOpenLocalAlbum,
}: LibraryDynamicShelvesProps) {
  const playTrack = usePlayerStore((s) => s.playTrack);

  const onThisDay = shelves?.on_this_day ?? [];
  const recentlyForgotten = shelves?.recently_forgotten ?? [];

  if (onThisDay.length === 0 && recentlyForgotten.length === 0) {
    return null;
  }

  const playForgottenSample = (item: RecentlyForgottenItem) => {
    if (!item.sample_track_id) {
      onOpenLocalAlbum(item.album_id, {
        title: item.title,
        artistName: item.artist_name,
        coverUrl: mediaUrl(`/api/v1/artwork/album/${item.album_id}?size=320`) ?? item.cover_url,
        year: item.release_year ? String(item.release_year) : null,
      });
      return;
    }
    const srcUrl = mediaUrl(`/api/v1/stream/local/${item.sample_track_id}`);
    if (!srcUrl) return;
    playTrack({
      title: item.sample_track_title || item.title,
      artist: item.artist_name,
      album: item.title,
      coverUrl: mediaUrl(`/api/v1/artwork/album/${item.album_id}?size=320`) ?? item.cover_url,
      srcUrl,
      localTrackId: item.sample_track_id,
      localAlbumId: item.album_id,
      localArtistId: item.artist_id,
    });
  };

  return (
    <div className={mobile ? 'space-y-4' : 'space-y-5'} data-testid="library-dynamic-shelves">
      {onThisDay.length > 0 && (
        <section aria-label="On This Day" className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Icon name="cake" size={18} className="text-[var(--pd-accent)]" />
              <h2 className={mobile ? 'pd-title-sm text-[var(--pd-ink-1)]' : 'pd-title-md text-[var(--pd-ink-1)]'}>
                On This Day
              </h2>
            </div>
            <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
              {onThisDay.length} {onThisDay.length === 1 ? 'anniversary' : 'anniversaries'}
            </span>
          </div>

          <div
            className={`flex gap-3 overflow-x-auto pb-1 ${
              mobile ? '-mx-4 px-4' : ''
            } [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`}
          >
            {onThisDay.map((item) => {
              const coverSrc = mediaUrl(`/api/v1/artwork/album/${item.album_id}?size=320`);
              const anniversaryText = `${item.years_ago} ${item.years_ago === 1 ? 'year' : 'years'} ago · ${item.release_year}`;

              return (
                <button
                  key={`otd-${item.album_id}`}
                  type="button"
                  onClick={() =>
                    onOpenLocalAlbum(item.album_id, {
                      title: item.title,
                      artistName: item.artist_name,
                      coverUrl: coverSrc ?? item.cover_url,
                      year: String(item.release_year),
                      trackCount: item.owned_tracks,
                    })
                  }
                  style={{
                    borderRadius: 'var(--r-lg)',
                    backgroundColor: 'var(--pd-surface-2)',
                    border: '1px solid var(--pd-hairline)',
                  }}
                  className={`pd-press group flex shrink-0 cursor-pointer items-center gap-3 p-2 text-left transition-colors hover:bg-[var(--pd-surface-3)] ${
                    mobile ? 'w-[244px]' : 'w-[268px]'
                  }`}
                >
                  <div
                    style={{ borderRadius: 'var(--r-sm)' }}
                    className="h-14 w-14 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
                  >
                    <CoverImage
                      src={coverSrc}
                      fallbackSrc={item.cover_url}
                      alt={item.title}
                      radius="sm"
                      className="h-full w-full object-cover"
                    />
                  </div>
                  <div className="min-w-0 flex-1 pr-1">
                    <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                      {item.title}
                    </p>
                    <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                      {item.artist_name}
                    </p>
                    <p
                      className={`pd-micro pd-tabular mt-0.5 truncate ${
                        item.is_milestone
                          ? 'font-semibold text-[var(--pd-accent)]'
                          : 'text-[var(--pd-ink-3)]'
                      }`}
                    >
                      {anniversaryText}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {recentlyForgotten.length > 0 && (
        <section aria-label="Recently Forgotten" className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Icon name="history" size={18} className="text-[var(--pd-ink-2)]" />
              <h2 className={mobile ? 'pd-title-sm text-[var(--pd-ink-1)]' : 'pd-title-md text-[var(--pd-ink-1)]'}>
                Recently Forgotten
              </h2>
            </div>
            <span className="pd-caption text-[var(--pd-ink-3)]">Unplayed 6+ months</span>
          </div>

          <div
            className={`flex gap-3 overflow-x-auto pb-1 ${
              mobile ? '-mx-4 px-4' : ''
            } [scrollbar-width:none] [&::-webkit-scrollbar]:hidden`}
          >
            {recentlyForgotten.map((item) => {
              const coverSrc = mediaUrl(`/api/v1/artwork/album/${item.album_id}?size=320`);
              const monthsAgo = Math.max(6, Math.round(item.days_since_played / 30));

              return (
                <div
                  key={`rf-${item.album_id}`}
                  style={{
                    borderRadius: 'var(--r-lg)',
                    backgroundColor: 'var(--pd-surface-2)',
                    border: '1px solid var(--pd-hairline)',
                  }}
                  className={`group flex shrink-0 items-center gap-2.5 p-2 transition-colors hover:bg-[var(--pd-surface-3)] ${
                    mobile ? 'w-[264px]' : 'w-[288px]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() =>
                      onOpenLocalAlbum(item.album_id, {
                        title: item.title,
                        artistName: item.artist_name,
                        coverUrl: coverSrc ?? item.cover_url,
                        year: item.release_year ? String(item.release_year) : null,
                      })
                    }
                    className="pd-press flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
                  >
                    <div
                      style={{ borderRadius: 'var(--r-sm)' }}
                      className="h-14 w-14 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
                    >
                      <CoverImage
                        src={coverSrc}
                        fallbackSrc={item.cover_url}
                        alt={item.title}
                        radius="sm"
                        className="h-full w-full object-cover"
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                        {item.title}
                      </p>
                      <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                        {item.artist_name}
                      </p>
                      <p className="pd-micro pd-tabular mt-0.5 truncate text-[var(--pd-ink-3)]">
                        {monthsAgo}mo ago · {item.play_count}{' '}
                        {item.play_count === 1 ? 'play' : 'plays'}
                      </p>
                    </div>
                  </button>
                  <IconButton
                    size={mobile ? 'lg' : 'sm'}
                    variant="secondary"
                    pill
                    icon="play_arrow"
                    filled
                    label={`Play ${item.sample_track_title || item.title}`}
                    onClick={() => playForgottenSample(item)}
                    className="shrink-0"
                  />
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
