import { useCallback, useEffect, useRef, useState } from 'react';
import { useAmbientArtworkColor } from '../lib/artworkColor';
import { useLiveMedia } from '../lib/liveMedia';
import { mediaUrl } from '../state/connection';
import { useRemotePlayerStore } from '../state/remotePlayer';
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
  handoffPlayback,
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
    activeDevice,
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
  const remoteState = useRemotePlayerStore((s) => s.remoteState);
  const phoneConnected = Boolean(remoteState?.mobile_connected);
  const openForLocalTrack = useCertificateModalStore((s) => s.openForLocalTrack);

  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [hoveredQueueIdx, setHoveredQueueIdx] = useState<number | null>(null);
  const [liveMediaFailed, setLiveMediaFailed] = useState(false);
  const [switchingDevice, setSwitchingDevice] = useState(false);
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
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 text-center">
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

  const handleSwitchOutput = async (target: 'desktop' | 'mobile') => {
    if (switchingDevice) return;
    if (target === 'mobile' && activeDevice !== 'mobile' && !phoneConnected) return;
    if (target === activeDevice) return;
    setSwitchingDevice(true);
    try {
      await handoffPlayback(target);
    } finally {
      setSwitchingDevice(false);
    }
  };

  return (
    <div
      style={{
        borderRadius: 'var(--r-xl)',
        backgroundColor: 'var(--pd-surface-1)',
        border: '1px solid var(--pd-hairline)',
      }}
      className="relative flex min-h-[calc(100vh-112px)] flex-col overflow-hidden text-[var(--pd-ink-1)]"
    >
      {/* Full-bleed live cover video OR blurred album cover backdrop */}
      {showLiveBackdrop && liveMedia.url ? (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
          <LiveMediaSurface
            url={liveMedia.url}
            mediaKind={liveMedia.mediaKind}
            active={showLiveBackdrop}
            poster={resolvedCover}
            onFallback={handleLiveMediaFallback}
            className="h-full w-full"
            mediaClassName="pd-live-video h-full w-full object-cover opacity-40"
            fallback={
              resolvedCover ? (
                <img
                  src={resolvedCover}
                  alt=""
                  className="h-full w-full scale-110 object-cover opacity-35 blur-[42px] saturate-150"
                />
              ) : undefined
            }
          />
          <div
            style={{
              background:
                'linear-gradient(180deg, color-mix(in srgb, var(--pd-surface-0) 42%, transparent) 0%, color-mix(in srgb, var(--pd-surface-0) 86%, transparent) 100%)',
            }}
            className="absolute inset-0"
          />
        </div>
      ) : resolvedCover ? (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
          <img
            src={resolvedCover}
            alt=""
            className="h-full w-full scale-110 object-cover opacity-35 blur-[42px] saturate-150"
          />
          <div
            style={{
              background:
                'linear-gradient(160deg, color-mix(in srgb, var(--pd-surface-0) 52%, transparent) 0%, color-mix(in srgb, var(--pd-surface-0) 88%, transparent) 100%)',
            }}
            className="absolute inset-0"
          />
        </div>
      ) : null}

      {/* Top Navigation & Quick Actions */}
      <div
        style={{ borderBottom: '1px solid var(--pd-hairline)' }}
        className="relative z-10 flex flex-wrap items-center justify-between gap-3 px-6 py-4"
      >
        <div className="flex min-w-0 items-center gap-3">
          <Button size="sm" variant="ghost" icon="arrow_back" onClick={onBack}>
            Back
          </Button>
          <span
            aria-hidden="true"
            style={{ backgroundColor: 'var(--pd-hairline-strong)' }}
            className="h-4 w-px shrink-0"
          />
          <div className="flex min-w-0 items-center gap-2">
            <Icon name="graphic_eq" size={18} style={{ color: 'var(--pd-accent)' }} />
            <span className="pd-caption shrink-0 font-semibold text-[var(--pd-ink-2)]">
              {current.isPreview ? '30s Catalog Preview' : 'Now Playing'}
            </span>
            {current.album && (
              <>
                <span aria-hidden="true" className="text-[var(--pd-ink-3)]">
                  ·
                </span>
                {canOpenAlbum ? (
                  <button
                    type="button"
                    onClick={() => onOpenAlbum!(current)}
                    className="pd-caption truncate text-[var(--pd-ink-1)] hover:underline cursor-pointer"
                  >
                    {current.album}
                  </button>
                ) : (
                  <span className="pd-caption truncate text-[var(--pd-ink-1)]">
                    {current.album}
                  </span>
                )}
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={switchingDevice}
              onClick={() => void handleSwitchOutput('desktop')}
              style={{
                borderRadius: 'var(--r-pill)',
                backgroundColor:
                  activeDevice === 'desktop' ? 'var(--pd-accent-soft)' : 'var(--pd-surface-2)',
                border:
                  activeDevice === 'desktop'
                    ? '1px solid color-mix(in srgb, var(--pd-accent) 40%, transparent)'
                    : '1px solid var(--pd-hairline)',
                color: activeDevice === 'desktop' ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
              }}
              className="pd-press pd-caption inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 font-medium transition-colors"
            >
              <Icon name="computer" size={16} filled={activeDevice === 'desktop'} />
              <span>PC</span>
            </button>
            <button
              type="button"
              disabled={switchingDevice || (activeDevice !== 'mobile' && !phoneConnected)}
              onClick={() => void handleSwitchOutput('mobile')}
              style={{
                borderRadius: 'var(--r-pill)',
                backgroundColor:
                  activeDevice === 'mobile' ? 'var(--pd-accent-soft)' : 'var(--pd-surface-2)',
                border:
                  activeDevice === 'mobile'
                    ? '1px solid color-mix(in srgb, var(--pd-accent) 40%, transparent)'
                    : '1px solid var(--pd-hairline)',
                color: activeDevice === 'mobile' ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
              }}
              className="pd-press pd-caption inline-flex h-8 cursor-pointer items-center gap-1.5 px-3 font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Icon name="smartphone" size={16} filled={activeDevice === 'mobile'} />
              <span>{phoneConnected || activeDevice === 'mobile' ? 'Phone' : 'Phone Offline'}</span>
            </button>
          </div>

          {canOpenAlbum && (
            <Button size="sm" variant="secondary" icon="album" onClick={() => onOpenAlbum!(current)}>
              Open Album
            </Button>
          )}
          {canInspectCert && localTrackId && (
            <Button
              size="sm"
              variant="secondary"
              icon="graphic_eq"
              onClick={() =>
                openForLocalTrack({
                  localTrackId,
                  title: current.title,
                  artist: current.artist,
                  album: current.album,
                })
              }
            >
              Mastering Certificate
            </Button>
          )}
        </div>
      </div>

      {/* Main Two-Column Showcase: Left Cover + Controls | Right Up Next / Queue */}
      <div className="relative z-10 grid flex-1 grid-cols-1 gap-8 p-6 lg:grid-cols-[minmax(0,1fr)_360px] lg:p-10">
        {/* Left Column: Crisp Square Cover + Track Info + Scrub + Transport */}
        <div className="flex flex-col items-center justify-center gap-6">
          <button
            type="button"
            disabled={!resolvedCover}
            onClick={() => resolvedCover && setLightboxOpen(true)}
            data-pd-tooltip={resolvedCover ? 'View full size cover' : undefined}
            aria-label={`View full size cover for ${current.title}`}
            style={{
              borderRadius: 'var(--r-lg)',
              boxShadow: ambientRgb
                ? `0 24px 60px rgba(0, 0, 0, 0.54), 0 10px 32px rgba(${ambientRgb}, 0.24)`
                : '0 24px 60px rgba(0, 0, 0, 0.48)',
            }}
            className="pd-press aspect-square w-[min(340px,100%)] cursor-zoom-in overflow-hidden bg-[var(--pd-surface-2)] disabled:cursor-default"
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
                  fallbackIconSize={64}
                  className="h-full w-full object-cover"
                />
              }
            />
          </button>

          <div className="w-full max-w-[460px] space-y-5">
            <div className="space-y-1 text-center">
              <h1 className="pd-display-md selectable line-clamp-2 text-[var(--pd-ink-1)]">
                {current.title}
              </h1>
              <div className="flex items-center justify-center">
                {canOpenArtist ? (
                  <button
                    type="button"
                    onClick={() => onOpenArtist!(current)}
                    className="pd-body-md cursor-pointer font-semibold text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)] hover:underline"
                  >
                    {current.artist}
                  </button>
                ) : (
                  <span className="pd-body-md font-semibold text-[var(--pd-ink-2)]">
                    {current.artist}
                  </span>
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

            {/* Transport + Volume */}
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-1.5">
                <IconButton
                  size="md"
                  variant="ghost"
                  pill
                  icon="skip_previous"
                  filled
                  label="Previous track"
                  onClick={prevTrack}
                />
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
                className={`flex items-center gap-2 ${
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
                  className="w-24"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Right Column: Up Next / Queue */}
        <div
          style={{
            borderRadius: 'var(--r-lg)',
            backgroundColor: 'color-mix(in srgb, var(--pd-surface-2) 72%, transparent)',
            border: '1px solid var(--pd-hairline)',
          }}
          className="flex min-h-[280px] max-h-[calc(100vh-220px)] flex-col overflow-hidden"
        >
          <div
            style={{ borderBottom: '1px solid var(--pd-hairline)' }}
            className="flex items-center justify-between gap-2 px-4 py-3"
          >
            <h2 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">Up Next</h2>
            <span className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
              {queue.length} {queue.length === 1 ? 'track' : 'tracks'}
            </span>
          </div>

          <div className="flex-1 overflow-y-auto p-1.5">
            {queue.length === 0 ? (
              <div className="flex h-full items-center justify-center p-6 text-center">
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
                      {isCurrent && (
                        <Icon
                          name={playing ? 'graphic_eq' : 'pause'}
                          size={18}
                          className="shrink-0 text-[var(--pd-accent)]"
                        />
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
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
