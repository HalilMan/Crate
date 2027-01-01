import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseTrackArtistCredits } from '../lib/artistCredits';
import { useThemedAmbientArtworkColor } from '../lib/artworkColor';
import { useLiveMedia } from '../lib/liveMedia';
import { mediaUrl } from '../state/connection';
import {
  ArtworkLightbox,
  Button,
  CoverImage,
  Icon,
  IconButton,
  LiveMediaSurface,
  Slider,
} from '../ui';
import { useCertificateModalStore } from '../components/MasteringCertificateModal';
import {
  OutputDeviceSwitcher,
  useEffectivePlayback,
  usePlayerStore,
  type PlayerTrack,
} from '../components/MiniPlayerBar';

function fmtSec(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

function extractLocalTrackId(track: PlayerTrack | null): number | null {
  if (!track) return null;
  if (typeof track.localTrackId === 'number' && Number.isFinite(track.localTrackId)) {
    return track.localTrackId;
  }
  const match = track.srcUrl.match(/\/api\/v1\/stream\/local\/(\d+)/i);
  if (match && match[1]) {
    const parsed = Number.parseInt(match[1], 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function NowPlayingPage({
  onBack,
  onOpenAlbum,
  onOpenArtist,
}: {
  onBack: () => void;
  onOpenAlbum?: (track: PlayerTrack) => void;
  onOpenArtist?: (track: PlayerTrack) => void;
}) {
  const {
    current,
    queue,
    queueIndex,
    playing,
    progress,
    duration,
    isRemoteControl,
    togglePlay,
    nextTrack,
    prevTrack,
    seek,
    stop,
  } = useEffectivePlayback();
  const playTrack = usePlayerStore((s) => s.playTrack);
  const volume = usePlayerStore((s) => s.volume);
  const muted = usePlayerStore((s) => s.muted);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const openForLocalTrack = useCertificateModalStore((s) => s.openForLocalTrack);

  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 900 : false,
  );
  const [queueOpen, setQueueOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 900 : true,
  );
  const [hoveredQueueIdx, setHoveredQueueIdx] = useState<number | null>(null);
  const [liveMediaFailed, setLiveMediaFailed] = useState(false);
  const volumeZoneRef = useRef<HTMLDivElement | null>(null);

  const prevNarrowRef = useRef<boolean>(
    typeof window !== 'undefined' ? window.innerWidth < 900 : false,
  );

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 899px)');
    const sync = () => {
      const nextNarrow = window.innerWidth < 900 || mq.matches;
      setIsNarrow(nextNarrow);
      if (prevNarrowRef.current && !nextNarrow) {
        setQueueOpen(true);
      }
      prevNarrowRef.current = nextNarrow;
    };
    sync();
    mq.addEventListener('change', sync);
    window.addEventListener('resize', sync);
    return () => {
      mq.removeEventListener('change', sync);
      window.removeEventListener('resize', sync);
    };
  }, []);

  const resolvedCover = mediaUrl(current?.coverUrl);
  const ambientRgb = useThemedAmbientArtworkColor(resolvedCover);
  const liveMedia = useLiveMedia({
    kind: 'album',
    localAlbumId: current?.localAlbumId ?? null,
    artist: current?.artist ?? null,
    album: current?.album ?? null,
    title: current?.title ?? null,
    enabled: Boolean(current),
  });

  useEffect(() => {
    setLiveMediaFailed(false);
  }, [liveMedia.url]);
  const handleLiveMediaFallback = useCallback(() => setLiveMediaFailed(true), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightboxOpen) setLightboxOpen(false);
        else if (isNarrow && queueOpen) setQueueOpen(false);
        else onBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxOpen, isNarrow, queueOpen, onBack]);

  useEffect(() => {
    const el = volumeZoneRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (isRemoteControl) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.05 : -0.05;
      const cur = usePlayerStore.getState();
      const next = Math.min(1, Math.max(0, (cur.muted ? 0 : cur.volume) + delta));
      cur.setVolume(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isRemoteControl]);

  const artistCredits = useMemo(
    () =>
      parseTrackArtistCredits({
        artist: current?.artist,
        title: current?.title,
        artists: current?.artists,
      }),
    [current?.artist, current?.title, current?.artists],
  );

  if (!current) {
    return (
      <div
        style={{
          borderRadius: 'var(--r-lg)',
          backgroundColor: 'var(--pd-surface-1)',
        }}
        className="flex h-full w-full flex-col items-center justify-center gap-4 px-6 text-center"
      >
        <Icon name="graphic_eq" size={44} className="text-[var(--pd-ink-3)]" />
        <div>
          <h1 className="pd-heading-sm text-[var(--pd-ink-1)]">Nothing playing right now</h1>
          <p className="pd-body-sm mt-1 text-[var(--pd-ink-2)]">
            Start a track from your library or catalog to open Now Playing.
          </p>
        </div>
        <Button size="md" variant="secondary" icon="arrow_back" onClick={onBack}>
          Back
        </Button>
      </div>
    );
  }

  const showLiveCover = Boolean(liveMedia.active && liveMedia.url && !liveMediaFailed);
  const hasNext = queue.length > 1 && queueIndex >= 0 && queueIndex < queue.length - 1;
  const canOpenAlbum = Boolean(
    onOpenAlbum && (current.localAlbumId || (current.catalogProvider && current.catalogId)),
  );
  const canOpenArtist = Boolean(
    onOpenArtist &&
      (current.localArtistId ||
        (current.catalogArtistProvider && current.catalogArtistId) ||
        artistCredits.all.length > 0),
  );
  const localTrackId = extractLocalTrackId(current);
  const canInspectCert = Boolean(localTrackId && !current.isPreview);
  const volPct = muted ? 0 : Math.round(volume * 100);
  const volumeIconName =
    muted || volPct === 0 ? 'volume_off' : volPct < 50 ? 'volume_down' : 'volume_up';
  const albumLabel = current.album?.trim() || '';

  const renderUpNextContent = () => (
    <>
      {/* Single-Row Up Next Header: Title + Track Count + Close Toggle */}
      <div
        style={{ borderBottom: '1px solid var(--pd-hairline)' }}
        className="flex h-12 shrink-0 items-center justify-between gap-2 px-4"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="queue_music" size={18} filled className="text-[var(--pd-accent)]" />
          <h2 className="pd-body-sm truncate font-semibold text-[var(--pd-ink-1)]">Up Next</h2>
          <span className="pd-micro pd-tabular shrink-0 text-[var(--pd-ink-3)]">
            {queue.length} {queue.length === 1 ? 'track' : 'tracks'}
          </span>
        </div>
        <IconButton
          size="sm"
          variant="ghost"
          pill
          icon="close"
          label="Close Up Next"
          onClick={() => setQueueOpen(false)}
        />
      </div>

      {/* Independent Scrollable Queue List (Standalone 1px Row Dividers) */}
      <div
        className="min-h-0 flex-1 overflow-y-auto p-2"
        onMouseLeave={() => setHoveredQueueIdx(null)}
      >
        {queue.length === 0 ? (
          <div className="flex h-full min-h-[180px] items-center justify-center p-6 text-center">
            <p className="pd-caption text-[var(--pd-ink-3)]">Queue is empty.</p>
          </div>
        ) : (
          queue.map((item, idx) => {
            const isCurrent = idx === queueIndex;
            const hideTopSeparator =
              isCurrent ||
              idx - 1 === queueIndex ||
              hoveredQueueIdx === idx ||
              hoveredQueueIdx === idx - 1;
            return (
              <div key={`${item.srcUrl}-${idx}`}>
                {idx > 0 && (
                  <div
                    aria-hidden="true"
                    style={{
                      backgroundColor: 'var(--pd-hairline)',
                      opacity: hideTopSeparator ? 0 : 1,
                    }}
                    className="mx-2.5 h-px transition-opacity"
                  />
                )}
                <button
                  type="button"
                  onClick={() => playTrack(item, queue)}
                  onMouseEnter={() => setHoveredQueueIdx(idx)}
                  onMouseLeave={() => setHoveredQueueIdx((cur) => (cur === idx ? null : cur))}
                  style={{
                    borderRadius: 'var(--r-sm)',
                    backgroundColor: isCurrent ? 'var(--pd-accent-soft)' : undefined,
                  }}
                  className="pd-press flex w-full cursor-pointer items-center gap-3 px-2.5 py-2 text-left transition-colors hover:bg-[var(--pd-surface-3)]/70"
                >
                  <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-[8px] bg-[var(--pd-surface-3)]">
                    <CoverImage
                      src={mediaUrl(item.coverUrl)}
                      alt={item.title}
                      radius="sm"
                      fallbackIconSize={16}
                      className="h-full w-full object-cover"
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p
                      className={`pd-body-sm truncate font-medium ${
                        isCurrent ? 'text-[var(--pd-accent)]' : 'text-[var(--pd-ink-1)]'
                      }`}
                    >
                      {item.title}
                    </p>
                    <p className="pd-micro truncate text-[var(--pd-ink-2)]">{item.artist}</p>
                  </div>
                  {isCurrent && playing && (
                    <span
                      className="pd-eq-bars shrink-0 pr-1"
                      data-playing="true"
                      aria-label="Playing"
                    >
                      <span className="pd-eq-bar" />
                      <span className="pd-eq-bar" />
                      <span className="pd-eq-bar" />
                      <span className="pd-eq-bar" />
                      <span className="pd-eq-bar" />
                    </span>
                  )}
                </button>
              </div>
            );
          })
        )}
      </div>
    </>
  );

  return (
    <div className="flex h-full w-full gap-2 overflow-hidden text-[var(--pd-ink-1)]">
      {/* Main Now Playing Stage Panel (16px Rounded Surface) */}
      <div
        style={{
          borderRadius: 'var(--r-lg)',
          backgroundColor: 'var(--pd-surface-1)',
        }}
        className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        {/* Layered atmospheric ambient backdrop (rich even on monochrome/white covers; honors Reduce Motion; zero stretched video) */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
          {resolvedCover && (
            <>
              <img
                src={resolvedCover}
                alt=""
                className="pd-ambient-mesh-a absolute -inset-12 h-[calc(100%+6rem)] w-[calc(100%+6rem)] max-w-none object-cover opacity-[0.38] blur-[72px] saturate-[1.75]"
              />
              <img
                src={resolvedCover}
                alt=""
                className="pd-ambient-mesh-b absolute -inset-16 h-[calc(100%+8rem)] w-[calc(100%+8rem)] max-w-none object-cover opacity-[0.26] blur-[96px] saturate-[1.95]"
              />
            </>
          )}
          <div className="pd-now-playing-glow absolute inset-0" />
          {ambientRgb && (
            <div
              style={{
                background: `radial-gradient(circle at 38% 34%, rgba(${ambientRgb}, 0.28) 0%, transparent 58%), radial-gradient(circle at 68% 66%, rgba(${ambientRgb}, 0.16) 0%, transparent 56%)`,
              }}
              className="absolute inset-0"
            />
          )}
          <div className="pd-now-playing-vignette absolute inset-0" />
        </div>

        {/* Quiet Floating Up Next Toggle (Rendered ONLY when Up Next is closed) */}
        {!queueOpen && (
          <div className="pointer-events-none absolute top-4 right-4 z-20 flex items-center">
            <Button
              size="sm"
              variant="ghost"
              icon="queue_music"
              onClick={() => setQueueOpen(true)}
              aria-expanded={false}
              className="pointer-events-auto"
            >
              Up Next
            </Button>
          </div>
        )}

        {/* Center Stage: Cover + Track Info + Scrub + Mathematically Centered Transport */}
        <div className="relative z-10 flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-5 px-6 py-6 lg:px-10">
          <button
            type="button"
            disabled={!resolvedCover}
            onClick={() => resolvedCover && setLightboxOpen(true)}
            data-pd-tooltip={resolvedCover ? 'View full size cover' : undefined}
            aria-label={`View full size cover for ${current.title}`}
            style={{
              borderRadius: 'var(--r-lg)',
              boxShadow: ambientRgb
                ? `var(--pd-cover-shadow), 0 14px 40px rgba(${ambientRgb}, 0.24), 0 0 0 1px color-mix(in srgb, var(--pd-ink-1) 8%, transparent)`
                : 'var(--pd-cover-shadow), 0 0 0 1px color-mix(in srgb, var(--pd-ink-1) 8%, transparent)',
            }}
            className="pd-press aspect-square w-[min(480px,54vh,100%)] shrink-0 cursor-zoom-in overflow-hidden bg-[var(--pd-surface-2)] disabled:cursor-default"
          >
            <LiveMediaSurface
              url={liveMedia.url}
              mediaKind={liveMedia.mediaKind}
              active={showLiveCover}
              poster={resolvedCover}
              alt={current.title}
              onFallback={handleLiveMediaFallback}
              className="h-full w-full"
              mediaClassName="pd-live-video h-full w-full object-cover"
              fallback={
                <CoverImage
                  src={resolvedCover}
                  alt={current.title}
                  radius="lg"
                  loading="eager"
                  fallbackIconName="album"
                  fallbackIconSize={72}
                  className="h-full w-full object-cover"
                />
              }
            />
          </button>

          <div className="w-full max-w-[500px] shrink-0 space-y-5">
            {/* Title + Multi-Artist Credits · Album */}
            <div className="space-y-1.5 text-center">
              <div className="flex items-center justify-center gap-2.5">
                {playing && (
                  <span
                    className="pd-eq-bars shrink-0"
                    data-playing="true"
                    aria-label="Playing"
                  >
                    <span className="pd-eq-bar" />
                    <span className="pd-eq-bar" />
                    <span className="pd-eq-bar" />
                    <span className="pd-eq-bar" />
                    <span className="pd-eq-bar" />
                  </span>
                )}
                <h1 className="pd-display-md selectable line-clamp-2 text-[var(--pd-ink-1)]">
                  {current.title}
                </h1>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-[var(--pd-ink-2)]">
                {artistCredits.all.map((credit, idx) => (
                  <Fragment key={`${credit}-${idx}`}>
                    {idx > 0 && (
                      <span aria-hidden="true" className="-ml-1 text-[var(--pd-ink-3)]">
                        ,
                      </span>
                    )}
                    {canOpenArtist ? (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenArtist!(
                            idx === 0
                              ? current
                              : {
                                  ...current,
                                  artist: credit,
                                  localArtistId: null,
                                  catalogArtistProvider: null,
                                  catalogArtistId: null,
                                },
                          )
                        }
                        className="pd-body-md cursor-pointer font-medium text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)] hover:underline"
                      >
                        {credit}
                      </button>
                    ) : (
                      <span className="pd-body-md font-medium text-[var(--pd-ink-2)]">
                        {credit}
                      </span>
                    )}
                  </Fragment>
                ))}
                {albumLabel && (
                  <>
                    <span aria-hidden="true" className="text-[var(--pd-ink-3)]">
                      ·
                    </span>
                    {canOpenAlbum ? (
                      <button
                        type="button"
                        onClick={() => onOpenAlbum!(current)}
                        className="pd-body-md max-w-[260px] truncate cursor-pointer text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)] hover:underline"
                      >
                        {albumLabel}
                      </button>
                    ) : (
                      <span className="pd-body-md max-w-[260px] truncate text-[var(--pd-ink-2)]">
                        {albumLabel}
                      </span>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* Scrub Bar */}
            <div className="space-y-1.5">
              <Slider
                aria-label="Seek playback position"
                min={0}
                max={duration > 0 ? duration : 100}
                step={0.1}
                value={duration > 0 ? Math.min(duration, progress) : 0}
                onChange={(val) => {
                  if (duration <= 0) return;
                  seek(val);
                }}
                className="w-full"
              />
              <div className="pd-micro pd-tabular flex items-center justify-between text-[var(--pd-ink-2)]">
                <span>{fmtSec(progress)}</span>
                <span className="text-[var(--pd-ink-3)]">{fmtSec(duration)}</span>
              </div>
            </div>

            {/* Mathematically Centered Transport: Play/Pause dead-center under cover */}
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
              {/* Left Balanced Wing: Device Switcher (+ optional Cert) on far-left, Prev adjacent to center */}
              <div className="flex items-center justify-between gap-1">
                <div className="flex items-center gap-1">
                  <OutputDeviceSwitcher
                    popoverDirection="up"
                    popoverAlign="left"
                    buttonSize="md"
                  />
                  {canInspectCert && localTrackId && (
                    <IconButton
                      size="md"
                      variant="ghost"
                      pill
                      icon="verified"
                      label="Mastering Certificate"
                      onClick={() =>
                        openForLocalTrack({
                          localTrackId,
                          title: current.title,
                          artist: current.artist,
                          album: current.album,
                        })
                      }
                    />
                  )}
                </div>

                <IconButton
                  size="md"
                  variant="ghost"
                  pill
                  icon="skip_previous"
                  filled
                  label="Previous track"
                  onClick={prevTrack}
                />
              </div>

              {/* Dead-Center Circular Play/Pause */}
              <button
                type="button"
                aria-label={playing ? 'Pause' : 'Play'}
                onClick={togglePlay}
                style={{
                  backgroundColor: 'var(--pd-accent)',
                  color: 'var(--pd-accent-ink)',
                  boxShadow: '0 8px 24px var(--pd-accent-glow)',
                }}
                className="pd-press inline-flex h-12 w-12 shrink-0 cursor-pointer items-center justify-center rounded-full hover:brightness-110"
              >
                <Icon name={playing ? 'pause' : 'play_arrow'} size={28} filled />
              </button>

              {/* Right Balanced Wing: Next + Stop adjacent to center, Volume on far-right */}
              <div className="flex items-center justify-between gap-1">
                <div className="flex items-center gap-0.5">
                  <IconButton
                    size="md"
                    variant="ghost"
                    pill
                    icon="skip_next"
                    filled
                    label="Next track"
                    disabled={!hasNext}
                    onClick={nextTrack}
                  />
                  <IconButton
                    size="md"
                    variant="ghost"
                    pill
                    icon="stop"
                    filled
                    label="Stop playback"
                    onClick={() => {
                      stop();
                      onBack();
                    }}
                  />
                </div>

                <div
                  ref={volumeZoneRef}
                  data-pd-tooltip={
                    isRemoteControl
                      ? 'Volume is controlled on Phone'
                      : `Volume ${volPct}% — scroll mouse wheel to adjust`
                  }
                  className={`flex items-center gap-1.5 ${
                    isRemoteControl ? 'cursor-not-allowed opacity-45' : ''
                  }`}
                >
                  <IconButton
                    size="sm"
                    variant="ghost"
                    pill
                    icon={volumeIconName}
                    label={muted ? 'Unmute' : 'Mute'}
                    disabled={isRemoteControl}
                    onClick={toggleMute}
                  />
                  <Slider
                    aria-label="Volume"
                    min={0}
                    max={100}
                    step={1}
                    value={volPct}
                    disabled={isRemoteControl}
                    onChange={(v) => setVolume(v / 100)}
                    className="hidden w-16 sm:block xl:w-20"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Narrow (< 900px): Floating .pd-glass Slide-Over Up Next Drawer */}
        {isNarrow && queueOpen && (
          <>
            <div
              aria-hidden="true"
              onClick={() => setQueueOpen(false)}
              className="pd-backdrop-in absolute inset-0 z-20 bg-black/35"
            />
            <aside
              aria-label="Up Next"
              style={{ borderRadius: 'var(--r-lg)' }}
              className="pd-glass-strong pd-sheet-in-right absolute top-3 right-3 bottom-3 z-30 flex w-[min(340px,42vw)] max-w-[calc(100%-24px)] flex-col overflow-hidden"
            >
              {renderUpNextContent()}
            </aside>
          </>
        )}
      </div>

      {/* Wide (>= 900px): Peer 16px Rounded Up Next Panel (Separated by 8px Gutter) */}
      {!isNarrow && queueOpen && (
        <aside
          aria-label="Up Next"
          style={{
            borderRadius: 'var(--r-lg)',
            backgroundColor: 'var(--pd-surface-1)',
          }}
          className="flex h-full min-h-0 w-[290px] shrink-0 flex-col overflow-hidden lg:w-[320px] xl:w-[360px]"
        >
          {renderUpNextContent()}
        </aside>
      )}

      <ArtworkLightbox
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        src={resolvedCover}
        previewSrc={resolvedCover}
        alt={current.title}
        title={current.title}
        subtitle={artistCredits.all.join(', ') || current.artist}
        shape="square"
        liveMediaUrl={liveMedia.url}
        liveMediaKind={liveMedia.mediaKind}
        liveMediaActive={showLiveCover}
      />
    </div>
  );
}
