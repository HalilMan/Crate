import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
  Slider,
  usePresence,
} from '../ui';
import { useCertificateModalStore } from './MasteringCertificateModal';
import {
  handoffPlayback,
  useEffectivePlayback,
  usePlayerStore,
  type PlayerTrack,
} from './MiniPlayerBar';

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

export function DesktopPlayerModal({
  open,
  onClose,
  onOpenAlbum,
  onOpenArtist,
}: {
  open: boolean;
  onClose: () => void;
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
  const volume = usePlayerStore((s) => s.volume);
  const muted = usePlayerStore((s) => s.muted);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const remoteState = useRemotePlayerStore((s) => s.remoteState);
  const phoneConnected = Boolean(remoteState?.mobile_connected);
  const openForLocalTrack = useCertificateModalStore((s) => s.openForLocalTrack);

  const lastTrackRef = useRef<PlayerTrack | null>(null);
  if (current) lastTrackRef.current = current;
  const isActive = open && Boolean(current);
  const { mounted, closing } = usePresence(isActive, 180);
  const displayTrack = current ?? lastTrackRef.current;

  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [liveMediaFailed, setLiveMediaFailed] = useState(false);
  const [switchingDevice, setSwitchingDevice] = useState(false);

  const resolvedCover = mediaUrl(displayTrack?.coverUrl);
  const ambientRgb = useAmbientArtworkColor(resolvedCover);
  const liveMedia = useLiveMedia({
    kind: 'album',
    localAlbumId: displayTrack?.localAlbumId ?? null,
    artist: displayTrack?.artist ?? null,
    album: displayTrack?.album ?? null,
    title: displayTrack?.title ?? null,
    enabled: isActive,
  });

  useEffect(() => {
    setLiveMediaFailed(false);
  }, [liveMedia.url]);

  useEffect(() => {
    if (!isActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightboxOpen) setLightboxOpen(false);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, lightboxOpen, onClose]);

  if (!mounted || !displayTrack) return null;

  const showLiveBackdrop = Boolean(liveMedia.active && liveMedia.url && !liveMediaFailed);
  const hasNext = queue.length > 1 && queueIndex >= 0 && queueIndex < queue.length - 1;
  const canOpenAlbum = Boolean(
    onOpenAlbum &&
      (displayTrack.localAlbumId || (displayTrack.catalogProvider && displayTrack.catalogId)),
  );
  const canOpenArtist = Boolean(
    onOpenArtist &&
      (displayTrack.localArtistId ||
        (displayTrack.catalogArtistProvider && displayTrack.catalogArtistId) ||
        displayTrack.artist.trim()),
  );
  const localTrackId = extractLocalTrackId(displayTrack);
  const canInspectCert = Boolean(localTrackId && !displayTrack.isPreview);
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

  const modal = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Now Playing: ${displayTrack.title}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className={`${
        closing ? 'pd-fade-out pointer-events-none' : 'pd-fade-in'
      } fixed inset-0 z-[80] flex items-center justify-center bg-black/65 p-6 backdrop-blur-md`}
    >
      <div
        style={{
          borderRadius: '24px',
          backgroundColor: 'color-mix(in srgb, var(--pd-surface-1) 88%, transparent)',
          border: '1px solid var(--pd-hairline-strong)',
          boxShadow: ambientRgb
            ? `0 28px 80px rgba(0, 0, 0, 0.58), 0 0 90px rgba(${ambientRgb}, 0.22)`
            : '0 28px 80px rgba(0, 0, 0, 0.58)',
        }}
        className={`${
          closing ? 'pd-pop-out' : 'pd-pop-in'
        } pd-glass relative flex w-full max-w-[860px] flex-col overflow-hidden text-[var(--pd-ink-1)]`}
      >
        {/* Full-bleed animated live cover/video OR blurred cover backdrop */}
        {showLiveBackdrop && liveMedia.url ? (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
            {liveMedia.mediaKind === 'gif' ? (
              <img
                src={liveMedia.url}
                alt=""
                onError={() => setLiveMediaFailed(true)}
                className="pd-live-video h-full w-full object-cover opacity-45"
              />
            ) : (
              <video
                key={liveMedia.url}
                src={liveMedia.url}
                autoPlay
                loop
                muted
                playsInline
                disablePictureInPicture
                controls={false}
                preload="auto"
                onCanPlay={(e) => {
                  e.currentTarget.muted = true;
                  void e.currentTarget.play().catch(() => {});
                }}
                onError={() => setLiveMediaFailed(true)}
                className="pd-live-video h-full w-full object-cover opacity-45"
              />
            )}
            <div
              style={{
                background:
                  'linear-gradient(180deg, color-mix(in srgb, var(--pd-surface-0) 45%, transparent) 0%, color-mix(in srgb, var(--pd-surface-0) 86%, transparent) 100%)',
              }}
              className="absolute inset-0"
            />
          </div>
        ) : resolvedCover ? (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
            <img
              src={resolvedCover}
              alt=""
              className="h-full w-full scale-110 object-cover opacity-35 blur-[36px] saturate-150"
            />
            <div
              style={{
                background:
                  'linear-gradient(160deg, color-mix(in srgb, var(--pd-surface-0) 56%, transparent) 0%, color-mix(in srgb, var(--pd-surface-0) 88%, transparent) 100%)',
              }}
              className="absolute inset-0"
            />
          </div>
        ) : null}

        {/* Top Bar */}
        <div
          style={{ borderBottom: '1px solid var(--pd-hairline)' }}
          className="relative z-10 flex items-center justify-between gap-3 px-6 py-4"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon name="graphic_eq" size={20} style={{ color: 'var(--pd-accent)' }} />
            <span className="pd-caption font-semibold text-[var(--pd-ink-2)]">
              {displayTrack.isPreview ? '30s Catalog Preview' : 'Now Playing'}
            </span>
            {displayTrack.album && (
              <>
                <span aria-hidden="true" className="text-[var(--pd-ink-3)]">
                  ·
                </span>
                <span className="pd-caption truncate text-[var(--pd-ink-1)]">
                  {displayTrack.album}
                </span>
              </>
            )}
          </div>
          <IconButton
            size="sm"
            variant="ghost"
            pill
            icon="close_fullscreen"
            label="Collapse Now Playing"
            onClick={onClose}
          />
        </div>

        {/* Main Showcase Content */}
        <div className="relative z-10 grid grid-cols-1 items-center gap-8 p-6 md:grid-cols-[280px_1fr] md:p-8">
          {/* Large Cover Art (click to open ArtworkLightbox square) */}
          <div className="flex justify-center">
            <button
              type="button"
              disabled={!resolvedCover}
              onClick={() => resolvedCover && setLightboxOpen(true)}
              data-pd-tooltip={resolvedCover ? 'View full size cover' : undefined}
              aria-label={`View full size cover for ${displayTrack.title}`}
              style={{
                borderRadius: 'var(--r-lg)',
                boxShadow: ambientRgb
                  ? `0 20px 48px rgba(0, 0, 0, 0.52), 0 8px 28px rgba(${ambientRgb}, 0.25)`
                  : '0 20px 48px rgba(0, 0, 0, 0.48)',
              }}
              className="pd-press aspect-square w-60 cursor-zoom-in overflow-hidden bg-[var(--pd-surface-2)] disabled:cursor-default md:w-[280px]"
            >
              {showLiveBackdrop && liveMedia.url ? (
                liveMedia.mediaKind === 'gif' ? (
                  <img
                    src={liveMedia.url}
                    alt={displayTrack.title}
                    onError={() => setLiveMediaFailed(true)}
                    className="pd-live-video h-full w-full object-cover"
                  />
                ) : (
                  <video
                    key={`card-${liveMedia.url}`}
                    src={liveMedia.url}
                    autoPlay
                    loop
                    muted
                    playsInline
                    disablePictureInPicture
                    controls={false}
                    preload="auto"
                    onCanPlay={(e) => {
                      e.currentTarget.muted = true;
                      void e.currentTarget.play().catch(() => {});
                    }}
                    onError={() => setLiveMediaFailed(true)}
                    className="pd-live-video h-full w-full object-cover"
                  />
                )
              ) : (
                <CoverImage
                  src={resolvedCover}
                  alt={displayTrack.title}
                  radius="lg"
                  loading="eager"
                  fallbackIconName="album"
                  fallbackIconSize={56}
                  className="h-full w-full object-cover"
                />
              )}
            </button>
          </div>

          {/* Track Meta, Scrub, Transport, Connect & Quick Links */}
          <div className="min-w-0 space-y-5">
            <div className="space-y-1">
              <h2 className="pd-display-md selectable line-clamp-2 text-[var(--pd-ink-1)]">
                {displayTrack.title}
              </h2>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                {canOpenArtist ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenArtist!(displayTrack);
                    }}
                    className="pd-body-md cursor-pointer font-semibold text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)] hover:underline"
                  >
                    {displayTrack.artist}
                  </button>
                ) : (
                  <span className="pd-body-md font-semibold text-[var(--pd-ink-2)]">
                    {displayTrack.artist}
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
                    onClose();
                  }}
                />
              </div>

              <div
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

            {/* Output Device Connect Switcher + Quick Links */}
            <div
              style={{ borderTop: '1px solid var(--pd-hairline)' }}
              className="flex flex-wrap items-center justify-between gap-3 pt-4"
            >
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

              <div className="flex flex-wrap items-center gap-2">
                {canOpenAlbum && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="album"
                    onClick={() => {
                      onClose();
                      onOpenAlbum!(displayTrack);
                    }}
                  >
                    Open Album
                  </Button>
                )}
                {canInspectCert && localTrackId && (
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="graphic_eq"
                    onClick={() => {
                      onClose();
                      openForLocalTrack({
                        localTrackId,
                        title: displayTrack.title,
                        artist: displayTrack.artist,
                        album: displayTrack.album,
                      });
                    }}
                  >
                    Mastering Certificate
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      <ArtworkLightbox
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        src={resolvedCover}
        previewSrc={resolvedCover}
        alt={displayTrack.title}
        title={displayTrack.title}
        subtitle={displayTrack.artist}
        shape="square"
      />
    </div>
  );

  if (typeof document === 'undefined') return modal;
  return createPortal(modal, document.body);
}
