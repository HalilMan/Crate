import { useCallback, useEffect, useRef, useState } from 'react';
import { useAmbientArtworkColor } from '../lib/artworkColor';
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
  const [queueOpen, setQueueOpen] = useState(true);
  const [hoveredQueueIdx, setHoveredQueueIdx] = useState<number | null>(null);
  const [liveMediaFailed, setLiveMediaFailed] = useState(false);
  const volumeZoneRef = useRef<HTMLDivElement | null>(null);

  const resolvedCover = mediaUrl(current?.coverUrl);
  const ambientRgb = useAmbientArtworkColor(resolvedCover);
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
        else onBack();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxOpen, onBack]);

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

  if (!current) {
    return (
      <div className="flex h-full min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-center">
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

  const showLiveBackdrop = Boolean(liveMedia.active && liveMedia.url && !liveMediaFailed);
  const hasNext = queue.length > 1 && queueIndex >= 0 && queueIndex < queue.length - 1;
  const canOpenAlbum = Boolean(
    onOpenAlbum && (current.localAlbumId || (current.catalogProvider && current.catalogId)),
  );
  const canOpenArtist = Boolean(
    onOpenArtist &&
      (current.localArtistId ||
        (current.catalogArtistProvider && current.catalogArtistId) ||
        current.artist.trim()),
  );
  const localTrackId = extractLocalTrackId(current);
  const canInspectCert = Boolean(localTrackId && !current.isPreview);
  const volPct = muted ? 0 : Math.round(volume * 100);
  const volumeIconName =
    muted || volPct === 0 ? 'volume_off' : volPct < 50 ? 'volume_down' : 'volume_up';
  const albumLabel = current.album?.trim() || '';

  return (
    <div className="relative flex min-h-full w-full flex-col overflow-hidden bg-[var(--pd-surface-0)] text-[var(--pd-ink-1)]">
      {/* Full-bleed live cover video OR blurred album cover ambient backdrop */}
      {showLiveBackdrop && liveMedia.url ? (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
          <LiveMediaSurface
            url={liveMedia.url}
            mediaKind={liveMedia.mediaKind}
            active={showLiveBackdrop}
            poster={resolvedCover}
            onFallback={handleLiveMediaFallback}
            className="h-full w-full"
            mediaClassName="pd-live-video h-full w-full object-cover opacity-35"
            fallback={
              resolvedCover ? (
                <img
                  src={resolvedCover}
                  alt=""
                  className="h-full w-full scale-110 object-cover opacity-30 blur-[48px] saturate-150"
                />
              ) : undefined
            }
          />
          <div
            style={{
              background:
                'linear-gradient(180deg, color-mix(in srgb, var(--pd-surface-0) 44%, transparent) 0%, color-mix(in srgb, var(--pd-surface-0) 86%, transparent) 100%)',
            }}
            className="absolute inset-0"
          />
        </div>
      ) : resolvedCover ? (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
          <img
            src={resolvedCover}
            alt=""
            className="h-full w-full scale-110 object-cover opacity-30 blur-[48px] saturate-150"
          />
          <div
            style={{
              background:
                'linear-gradient(160deg, color-mix(in srgb, var(--pd-surface-0) 52%, transparent) 0%, color-mix(in srgb, var(--pd-surface-0) 90%, transparent) 100%)',
            }}
            className="absolute inset-0"
          />
        </div>
      ) : null}

      {/* Ultra-clean top-right chrome: single Up Next toggle button */}
      <div className="pointer-events-none absolute top-4 right-5 z-20 flex items-center lg:right-6">
        <Button
          size="sm"
          variant={queueOpen ? 'secondary' : 'ghost'}
          icon="queue_music"
          iconFilled={queueOpen}
          onClick={() => setQueueOpen((v) => !v)}
          aria-expanded={queueOpen}
          className="pointer-events-auto"
        >
          Up Next
        </Button>
      </div>

      {/* Main Full-Pane Stage: Center Canvas + Collapsible Right Up Next Panel */}
      <div className="relative z-10 flex min-h-full flex-1 flex-col lg:flex-row">
        {/* Center Stage: Larger Cover + Track Info + Scrub + Mathematically Centered Transport */}
        <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-7 px-6 py-12 lg:px-10">
          <button
            type="button"
            disabled={!resolvedCover}
            onClick={() => resolvedCover && setLightboxOpen(true)}
            data-pd-tooltip={resolvedCover ? 'View full size cover' : undefined}
            aria-label={`View full size cover for ${current.title}`}
            style={{
              borderRadius: 'var(--r-lg)',
              boxShadow: ambientRgb
                ? `0 28px 68px rgba(0, 0, 0, 0.54), 0 12px 36px rgba(${ambientRgb}, 0.24)`
                : '0 28px 68px rgba(0, 0, 0, 0.48)',
            }}
            className="pd-press aspect-square w-[min(410px,46vh,100%)] cursor-zoom-in overflow-hidden bg-[var(--pd-surface-2)] disabled:cursor-default"
          >
            <LiveMediaSurface
              url={liveMedia.url}
              mediaKind={liveMedia.mediaKind}
              active={showLiveBackdrop}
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

          <div className="w-full max-w-[500px] space-y-5">
            {/* Title + Artist · Album */}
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
                {canOpenArtist ? (
                  <button
                    type="button"
                    onClick={() => onOpenArtist!(current)}
                    className="pd-body-md cursor-pointer font-medium text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)] hover:underline"
                  >
                    {current.artist}
                  </button>
                ) : (
                  <span className="pd-body-md font-medium text-[var(--pd-ink-2)]">
                    {current.artist}
                  </span>
                )}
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

        {/* Collapsible Right Up Next Panel */}
        {queueOpen && (
          <aside
            style={{
              borderLeft: '1px solid var(--pd-hairline)',
              backgroundColor: 'color-mix(in srgb, var(--pd-surface-1) 76%, transparent)',
            }}
            className="flex w-full shrink-0 flex-col backdrop-blur-md lg:w-[320px] xl:w-[360px]"
          >
            <div
              style={{ borderBottom: '1px solid var(--pd-hairline)' }}
              className="flex items-center justify-between gap-2 px-5 pt-16 pb-3 lg:pt-16"
            >
              <h2 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">Up Next</h2>
              <span className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                {queue.length} {queue.length === 1 ? 'track' : 'tracks'}
              </span>
            </div>

            <div className="flex-1 overflow-y-auto p-2">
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
          </aside>
        )}
      </div>

      <ArtworkLightbox
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        src={resolvedCover}
        previewSrc={resolvedCover}
        alt={current.title}
        title={current.title}
        subtitle={current.artist}
        shape="square"
      />
    </div>
  );
}
