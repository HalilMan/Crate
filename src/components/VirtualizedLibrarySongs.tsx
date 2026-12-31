import { useEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { api } from '../api/client';
import type { LibraryTrackSort, LocalTrack, SortDirection } from '../api/types';
import { isTrackCorrupted } from '../state/masteringUi';
import { useCertificateModalStore } from './MasteringCertificateModal';
import { useEffectivePlayback, usePlayerStore, type PlayerTrack } from './MiniPlayerBar';
import { isNativeMobile, mediaUrl } from '../state/connection';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { useUiPrefsStore } from '../state/uiPrefs';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  CoverImage,
  EmptyState,
  MarqueeText,
  Skeleton,
  TrackRow,
  copyTextWithToast,
  openCrateContextMenu,
} from '../ui';
import { MobileActionSheet, type MobileActionSheetItem } from '../mobile/MobileSheets';
import { useLongPress } from '../mobile/useLongPress';

function fmtDuration(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '—';
  const totalSec = Math.floor(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function formatTelemetryBadge(tr: LocalTrack): { label: string; tone: 'hires' | 'ok' | 'warn' | 'err' } | null {
  if (isTrackCorrupted(tr)) {
    return { label: 'Corrupted', tone: 'err' };
  }
  if (tr.quality_tier === 'suspect') {
    return { label: 'Suspect', tone: 'warn' };
  }
  if (tr.quality_tier === 'lossy_upgradeable') {
    return { label: 'Upgrade', tone: 'warn' };
  }
  const isHiRes = (tr.bit_depth ?? 0) >= 24 || (tr.sample_rate ?? 0) > 48000;
  if (tr.bit_depth && tr.sample_rate) {
    const khz = Number((tr.sample_rate / 1000).toFixed(1));
    return { label: `${tr.bit_depth}/${khz}`, tone: isHiRes ? 'hires' : 'ok' };
  }
  if (tr.bitrate_kbps) {
    return { label: `${tr.bitrate_kbps}k`, tone: 'ok' };
  }
  return tr.codec ? { label: tr.codec.toUpperCase(), tone: 'ok' } : null;
}

function toPlayerTrack(tr: LocalTrack): PlayerTrack {
  return {
    title: tr.title,
    artist: tr.artist_name,
    album: tr.album_title,
    coverUrl: mediaUrl(`/api/v1/artwork/album/${tr.album_id}?size=320`),
    srcUrl: mediaUrl(`/api/v1/stream/local/${tr.id}`) ?? '',
    localTrackId: tr.id,
    localAlbumId: tr.album_id,
    localArtistId: tr.artist_id,
  };
}

function MobileVirtualSongRow({
  track,
  active,
  playing,
  studioTelemetry,
  onPlay,
  onLongPress,
}: {
  track: LocalTrack;
  active: boolean;
  playing: boolean;
  studioTelemetry: boolean;
  onPlay: () => void;
  onLongPress: () => void;
}) {
  const { pressing, handlers, consumeLongPress } = useLongPress({
    delayMs: 450,
    onLongPress,
  });

  const actionableBadge = isTrackCorrupted(track)
    ? { label: 'Corrupted', tone: 'err' as const }
    : track.quality_tier === 'suspect'
      ? { label: 'Suspect', tone: 'warn' as const }
      : track.quality_tier === 'lossy_upgradeable'
        ? { label: 'Upgrade', tone: 'warn' as const }
        : studioTelemetry
          ? formatTelemetryBadge(track)
          : null;

  return (
    <div
      {...handlers}
      style={{
        backgroundColor: pressing
          ? 'var(--pd-surface-2)'
          : active
            ? 'color-mix(in srgb, var(--pd-accent-soft) 45%, transparent)'
            : 'transparent',
        transition: 'background-color 120ms var(--pd-ease-decel)',
        WebkitTouchCallout: 'none',
      }}
      className="flex min-h-[60px] select-none items-center gap-3 rounded-[8px] px-2"
    >
      <button
        type="button"
        onClick={() => {
          if (consumeLongPress()) return;
          onPlay();
        }}
        className="flex min-h-[60px] min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 text-left focus:outline-none"
      >
        <div
          style={{ borderRadius: 'var(--r-sm)' }}
          className="relative h-11 w-11 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
        >
          <CoverImage
            src={mediaUrl(`/api/v1/artwork/album/${track.album_id}?size=160`)}
            alt={track.album_title}
            radius="sm"
            className="h-full w-full object-cover"
          />
          {active && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/50">
              <span
                className="pd-eq-bars"
                data-playing={playing ? 'true' : 'false'}
                aria-label={playing ? 'Playing' : 'Paused'}
              >
                <span className="pd-eq-bar" />
                <span className="pd-eq-bar" />
                <span className="pd-eq-bar" />
                <span className="pd-eq-bar" />
              </span>
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <MarqueeText
            as="p"
            className={`pd-body-md font-medium ${
              active ? 'text-[var(--pd-accent)]' : 'text-[var(--pd-ink-1)]'
            }`}
          >
            {track.title}
          </MarqueeText>
          <p className="pd-caption truncate text-[var(--pd-ink-2)]">
            {track.artist_name} · {track.album_title}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {actionableBadge && <Badge tone={actionableBadge.tone}>{actionableBadge.label}</Badge>}
          <span className="pd-caption pd-tabular min-w-[38px] text-right text-[var(--pd-ink-3)]">
            {fmtDuration(track.duration_ms)}
          </span>
        </div>
      </button>
    </div>
  );
}

export interface VirtualizedLibrarySongsProps {
  mobile?: boolean;
  scrollRef?: RefObject<HTMLElement | null>;
  sort: LibraryTrackSort;
  dir?: SortDirection;
  searchQuery: string;
  missingCoverOnly?: boolean;
  compact?: boolean;
  selectMode?: boolean;
  selectedTrackIds?: Record<number, boolean>;
  onToggleSelectTrack?: (trackId: number, shiftKey: boolean, orderedIds: number[]) => void;
  onTracksSnapshotChange?: (tracks: LocalTrack[]) => void;
  jumpToIndexRef?: MutableRefObject<((index: number) => void) | null>;
  onOpenLocalAlbum: (id: number) => void;
  onOpenLocalArtist: (id: number) => void;
  onInspectTrackMobile?: (track: LocalTrack) => void;
  onTotalCountChange?: (count: number) => void;
}

const DESKTOP_ROW_HEIGHT = 60;
const DESKTOP_COMPACT_ROW_HEIGHT = 42;
const MOBILE_ROW_HEIGHT = 64;

export function VirtualizedLibrarySongs({
  mobile = false,
  scrollRef,
  sort,
  dir,
  searchQuery,
  missingCoverOnly = false,
  compact = false,
  selectMode = false,
  selectedTrackIds,
  onToggleSelectTrack,
  onTracksSnapshotChange,
  jumpToIndexRef,
  onOpenLocalAlbum,
  onOpenLocalArtist,
  onInspectTrackMobile,
  onTotalCountChange,
}: VirtualizedLibrarySongsProps) {
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const { current: effectiveTrack, playing: effectivePlaying } = useEffectivePlayback({
    tickProgress: false,
  });
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const openForLocalTrack = useCertificateModalStore((s) => s.openForLocalTrack);

  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [mobileActionTrack, setMobileActionTrack] = useState<LocalTrack | null>(null);

  const fallbackScrollRef = useRef<HTMLDivElement | null>(null);
  const listWrapRef = useRef<HTMLDivElement | null>(null);
  const [scrollMargin, setScrollMargin] = useState(0);

  const trimmedQuery = searchQuery.trim();
  const effectiveDir: SortDirection = dir ?? (sort === 'recent' ? 'desc' : 'asc');

  const {
    data,
    isLoading,
    isFetchingNextPage,
    hasNextPage,
    fetchNextPage,
    isError,
    refetch,
  } = useInfiniteQuery({
    queryKey: [
      'library',
      'tracks-page',
      sort,
      effectiveDir,
      trimmedQuery,
      missingCoverOnly ? 'missing-cover' : 'all',
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.getTracksPage({
        sort,
        dir: effectiveDir,
        cursor: pageParam,
        limit: 100,
        q: trimmedQuery || undefined,
        missing_cover: missingCoverOnly || undefined,
      }),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
  });

  const tracks = useMemo(() => {
    const out: LocalTrack[] = [];
    const seen = new Set<number>();
    for (const page of data?.pages ?? []) {
      for (const item of page.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          out.push(item);
        }
      }
    }
    return out;
  }, [data]);

  const totalCount = data?.pages?.[0]?.total_count ?? tracks.length;

  useEffect(() => {
    if (data?.pages?.[0]) {
      onTotalCountChange?.(data.pages[0].total_count);
    }
  }, [data, onTotalCountChange]);

  useEffect(() => {
    onTracksSnapshotChange?.(tracks);
  }, [tracks, onTracksSnapshotChange]);

  const orderedTrackIds = useMemo(() => tracks.map((t) => t.id), [tracks]);

  const useParentScroll = Boolean(scrollRef?.current);

  useEffect(() => {
    if (!useParentScroll) {
      setScrollMargin(0);
      return;
    }
    const updateMargin = () => {
      const parentEl = scrollRef?.current;
      const listEl = listWrapRef.current;
      if (!parentEl || !listEl) return;
      const parentRect = parentEl.getBoundingClientRect();
      const listRect = listEl.getBoundingClientRect();
      const next = Math.max(0, Math.round(listRect.top - parentRect.top + parentEl.scrollTop));
      setScrollMargin(next);
    };
    updateMargin();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateMargin) : null;
    if (ro && scrollRef?.current) ro.observe(scrollRef.current);
    if (ro && listWrapRef.current) ro.observe(listWrapRef.current);
    window.addEventListener('resize', updateMargin);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', updateMargin);
    };
  }, [useParentScroll, scrollRef, tracks.length]);

  const rowHeight = mobile
    ? MOBILE_ROW_HEIGHT
    : compact
      ? DESKTOP_COMPACT_ROW_HEIGHT
      : DESKTOP_ROW_HEIGHT;

  const virtualizer = useVirtualizer({
    count: tracks.length,
    getScrollElement: () => (useParentScroll ? scrollRef?.current ?? null : fallbackScrollRef.current),
    estimateSize: () => rowHeight,
    overscan: 12,
    scrollMargin: useParentScroll ? scrollMargin : 0,
  });

  const virtualItems = virtualizer.getVirtualItems();

  useEffect(() => {
    if (!jumpToIndexRef) return;
    jumpToIndexRef.current = (index: number) => {
      if (index < 0 || index >= tracks.length) return;
      virtualizer.scrollToIndex(index, { align: 'start' });
    };
    return () => {
      jumpToIndexRef.current = null;
    };
  }, [jumpToIndexRef, tracks.length, virtualizer]);

  useEffect(() => {
    const last = virtualItems[virtualItems.length - 1];
    if (!last) return;
    if (last.index >= tracks.length - 18 && hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [virtualItems, tracks.length, hasNextPage, isFetchingNextPage, fetchNextPage]);

  const handlePlayFromIndex = (index: number) => {
    const tr = tracks[index];
    if (!tr) return;
    const windowStart = Math.max(0, index - 10);
    const windowEnd = Math.min(tracks.length, index + 60);
    const queue = tracks.slice(windowStart, windowEnd).map(toPlayerTrack);
    playTrack(toPlayerTrack(tr), queue);
  };

  if (isLoading && tracks.length === 0) {
    return (
      <Card padding="none" className="overflow-hidden p-3 space-y-2">
        {Array.from({ length: 10 }).map((_, idx) => (
          <div key={idx} className="flex items-center gap-3 px-2 py-1.5">
            <Skeleton className="h-10 w-10 shrink-0" radius="sm" />
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-3.5 w-2/5" radius="sm" />
              <Skeleton className="h-3 w-1/4" radius="sm" />
            </div>
            <Skeleton className="h-3 w-10 shrink-0" radius="sm" />
          </div>
        ))}
      </Card>
    );
  }

  if (isError && tracks.length === 0) {
    return (
      <EmptyState
        icon="error_outline"
        title="Could not load songs"
        description="Check your connection to the Crate library server and try again."
        action={
          <Button size={mobile ? 'lg' : 'sm'} variant="secondary" onClick={() => void refetch()}>
            Retry
          </Button>
        }
      />
    );
  }

  if (tracks.length === 0) {
    return (
      <EmptyState
        icon="music_note"
        title="No songs match your filter"
        description={
          trimmedQuery || missingCoverOnly
            ? 'Try clearing your search or missing-cover filter.'
            : 'Scan your library folder to index local songs.'
        }
      />
    );
  }

  const totalSize = virtualizer.getTotalSize();

  const innerList = (
    <div
      ref={listWrapRef}
      style={{
        height: `${totalSize}px`,
        width: '100%',
        position: 'relative',
      }}
    >
      {virtualItems.map((vRow) => {
        const track = tracks[vRow.index];
        if (!track) return null;
        const isActive =
          effectiveTrack?.localTrackId === track.id ||
          (effectiveTrack?.srcUrl != null &&
            effectiveTrack.srcUrl === mediaUrl(`/api/v1/stream/local/${track.id}`));
        const prevTrack = vRow.index > 0 ? tracks[vRow.index - 1] : null;
        const prevActive =
          prevTrack != null &&
          (effectiveTrack?.localTrackId === prevTrack.id ||
            (effectiveTrack?.srcUrl != null &&
              effectiveTrack.srcUrl === mediaUrl(`/api/v1/stream/local/${prevTrack.id}`)));
        const hideTopSeparator =
          vRow.index === 0 ||
          isActive ||
          prevActive ||
          hoveredIdx === vRow.index ||
          hoveredIdx === vRow.index - 1;

        const translateY = vRow.start - (useParentScroll ? virtualizer.options.scrollMargin : 0);

        if (mobile) {
          return (
            <div
              key={track.id}
              data-index={vRow.index}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                height: `${vRow.size}px`,
                transform: `translateY(${translateY}px)`,
              }}
              className="flex flex-col justify-center"
            >
              {!hideTopSeparator && (
                <div
                  aria-hidden="true"
                  style={{ backgroundColor: 'var(--pd-hairline)' }}
                  className="mx-2 h-px shrink-0"
                />
              )}
              <MobileVirtualSongRow
                track={track}
                active={isActive}
                playing={effectivePlaying}
                studioTelemetry={studioTelemetry}
                onPlay={() => handlePlayFromIndex(vRow.index)}
                onLongPress={() => setMobileActionTrack(track)}
              />
            </div>
          );
        }

        const isSelected = Boolean(selectedTrackIds?.[track.id]);
        const prevSelected = prevTrack != null && Boolean(selectedTrackIds?.[prevTrack.id]);
        const hideDesktopTopSeparator =
          hideTopSeparator || isSelected || prevSelected;
        const badge = isTrackCorrupted(track)
          ? { label: 'Corrupted', tone: 'err' as const }
          : track.quality_tier === 'suspect'
            ? { label: 'Suspect', tone: 'warn' as const }
            : track.quality_tier === 'lossy_upgradeable'
              ? { label: 'Upgrade', tone: 'warn' as const }
              : studioTelemetry
                ? formatTelemetryBadge(track)
                : null;

        return (
          <div
            key={track.id}
            data-index={vRow.index}
            onMouseEnter={() => setHoveredIdx(vRow.index)}
            onMouseLeave={() => setHoveredIdx((cur) => (cur === vRow.index ? null : cur))}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              height: `${vRow.size}px`,
              transform: `translateY(${translateY}px)`,
            }}
            className="flex flex-col justify-center"
          >
            {vRow.index > 0 && (
              <div
                aria-hidden="true"
                className={`mx-3 h-px shrink-0 bg-[var(--pd-hairline)] transition-opacity duration-100 ${
                  hideDesktopTopSeparator ? 'opacity-0' : 'opacity-100'
                }`}
              />
            )}
            <TrackRow
              className={`rounded-[8px] ${compact ? '!min-h-[38px] !py-1' : ''}`}
              leading={
                <div className="flex items-center gap-2.5">
                  {selectMode && onToggleSelectTrack && (
                    <span onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        checked={isSelected}
                        aria-label={`Select ${track.title}`}
                        onChange={() => onToggleSelectTrack(track.id, false, orderedTrackIds)}
                      />
                    </span>
                  )}
                  <div
                    style={{ borderRadius: 'var(--r-sm)' }}
                    className={`${compact ? 'h-7 w-7' : 'h-9 w-9'} shrink-0 overflow-hidden bg-[var(--pd-surface-3)]`}
                  >
                    <CoverImage
                      src={mediaUrl(`/api/v1/artwork/album/${track.album_id}?size=128`)}
                      alt={track.album_title}
                      radius="sm"
                      className="h-full w-full object-cover"
                    />
                  </div>
                </div>
              }
              trackNumber={vRow.index + 1}
              title={track.title}
              subtitle={compact ? undefined : `${track.artist_name} · ${track.album_title}`}
              duration={fmtDuration(track.duration_ms)}
              active={isActive || isSelected}
              onPlay={() => handlePlayFromIndex(vRow.index)}
              onClick={(e) => {
                const ctrlOrMeta = Boolean(e?.ctrlKey || e?.metaKey);
                const shift = Boolean(e?.shiftKey);
                if (onToggleSelectTrack && (selectMode || ctrlOrMeta || shift)) {
                  e?.preventDefault();
                  onToggleSelectTrack(track.id, shift, orderedTrackIds);
                } else {
                  handlePlayFromIndex(vRow.index);
                }
              }}
              hasActions={Boolean(badge)}
              actions={badge ? <Badge tone={badge.tone}>{badge.label}</Badge> : undefined}
              onContextMenu={(e) =>
                openCrateContextMenu(
                  e,
                  [
                    {
                      label: 'Play Now',
                      icon: 'play_arrow',
                      onSelect: () => handlePlayFromIndex(vRow.index),
                    },
                    { type: 'separator' },
                    {
                      label: 'Open Album',
                      icon: 'album',
                      onSelect: () => onOpenLocalAlbum(track.album_id),
                    },
                    {
                      label: 'Open Artist',
                      icon: 'person',
                      onSelect: () => onOpenLocalArtist(track.artist_id),
                    },
                    {
                      label: 'Mastering Certificate',
                      icon: 'graphic_eq',
                      onSelect: () =>
                        void openForLocalTrack({
                          localTrackId: track.id,
                          title: track.title,
                          artist: track.artist_name,
                          album: track.album_title,
                          existingAuditJson: track.audit_json,
                          masterCeiling: track.master_ceiling,
                          masterCeilingSource: track.master_ceiling_source,
                        }),
                    },
                    { type: 'separator' },
                    {
                      label: 'Copy Track Info',
                      icon: 'content_copy',
                      onSelect: () =>
                        void copyTextWithToast(
                          `${track.artist_name} — ${track.title}`,
                          'Copied track info',
                        ),
                    },
                    ...(!isNativeMobile()
                      ? [
                          {
                            label: 'Reveal in Explorer',
                            icon: 'folder_open',
                            onSelect: () => {
                              void api.revealInExplorer({ track_id: track.id }).catch((err) =>
                                pushToast({
                                  title: 'Could not open Explorer',
                                  subtitle: (err as Error).message,
                                  tone: 'error',
                                }),
                              );
                            },
                          },
                        ]
                      : []),
                  ],
                  track.title,
                )
              }
            />
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="space-y-3" data-testid="virtualized-songs-list">
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
          Showing {tracks.length.toLocaleString()} of {totalCount.toLocaleString()}{' '}
          {totalCount === 1 ? 'song' : 'songs'}
        </span>
        {isFetchingNextPage && (
          <span className="pd-caption text-[var(--pd-ink-3)]">Loading more…</span>
        )}
      </div>

      {mobile ? (
        useParentScroll ? (
          <div>{innerList}</div>
        ) : (
          <div
            ref={fallbackScrollRef}
            className="overflow-y-auto"
            style={{ height: 'calc(100dvh - 280px)', minHeight: '340px' }}
          >
            {innerList}
          </div>
        )
      ) : (
        <Card padding="none" className="overflow-hidden p-2">
          {useParentScroll ? (
            innerList
          ) : (
            <div
              ref={fallbackScrollRef}
              className="overflow-y-auto"
              style={{ height: 'min(66vh, 680px)' }}
            >
              {innerList}
            </div>
          )}
        </Card>
      )}

      {hasNextPage && !isFetchingNextPage && (
        <div className="flex justify-center pt-1">
          <Button
            size={mobile ? 'lg' : 'sm'}
            variant="ghost"
            onClick={() => void fetchNextPage()}
          >
            Load more ({Math.max(0, totalCount - tracks.length).toLocaleString()} remaining)
          </Button>
        </div>
      )}

      {mobile && (
        <MobileActionSheet
          open={mobileActionTrack !== null}
          onClose={() => setMobileActionTrack(null)}
          title={mobileActionTrack?.title ?? ''}
          subtitle={
            mobileActionTrack
              ? `${mobileActionTrack.artist_name} · ${mobileActionTrack.album_title}`
              : undefined
          }
          coverUrl={
            mobileActionTrack
              ? mediaUrl(`/api/v1/artwork/album/${mobileActionTrack.album_id}?size=160`)
              : undefined
          }
          actions={
            mobileActionTrack
              ? ([
                  {
                    label: 'Play Now',
                    icon: 'play_arrow',
                    onSelect: () => {
                      const idx = tracks.findIndex((t) => t.id === mobileActionTrack.id);
                      if (idx >= 0) handlePlayFromIndex(idx);
                    },
                  },
                  {
                    label: 'Open Album',
                    icon: 'album',
                    onSelect: () => onOpenLocalAlbum(mobileActionTrack.album_id),
                  },
                  {
                    label: 'Open Artist',
                    icon: 'person',
                    onSelect: () => onOpenLocalArtist(mobileActionTrack.artist_id),
                  },
                  ...(onInspectTrackMobile
                    ? [
                        {
                          label: 'Inspect Mastering Certificate',
                          icon: 'graphic_eq',
                          onSelect: () => onInspectTrackMobile(mobileActionTrack),
                        },
                      ]
                    : []),
                ] satisfies MobileActionSheetItem[])
              : []
          }
        />
      )}
    </div>
  );
}
