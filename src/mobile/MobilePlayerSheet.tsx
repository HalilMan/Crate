import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api/client';
import {
  handoffPlayback,
  useEffectivePlayback,
  type PlayerTrack,
} from '../components/MiniPlayerBar';
import { useAmbientArtworkColor } from '../lib/artworkColor';
import { useLiveMedia } from '../lib/liveMedia';
import { mediaUrl, useConnectionStore } from '../state/connection';
import { useDownloadsUiStore } from '../state/downloadsUi';
import {
  ArtworkLightbox,
  CoverImage,
  Icon,
  IconButton,
  LiveMediaSurface,
  MarqueeText,
  Slider,
  copyTextWithToast,
  usePresence,
} from '../ui';
import { MobileSheet } from './MobileSheet';
import {
  MobileActionSheet,
  type MobileActionSheetItem,
  type MobileCertPayload,
} from './MobileSheets';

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

export function MobilePlayerSheet({
  open,
  onClose,
  onOpenAlbum,
  onOpenArtist,
  onOpenCert,
}: {
  open: boolean;
  onClose: () => void;
  onOpenAlbum: (track: PlayerTrack) => void;
  onOpenArtist: (track: PlayerTrack) => void;
  onOpenCert: (cert: MobileCertPayload) => void;
}) {
  const {
    current,
    queue,
    queueIndex,
    playing,
    progress,
    duration,
    activeDevice,
    togglePlay,
    nextTrack,
    prevTrack,
    seek,
    stop,
  } = useEffectivePlayback();
  const isOnline = useConnectionStore((s) => s.pcStatus === 'online');
  const pushToast = useDownloadsUiStore((s) => s.pushToast);

  const lastTrackRef = useRef<PlayerTrack | null>(null);
  if (current) lastTrackRef.current = current;
  const isActive = open && Boolean(current);
  const { mounted, closing } = usePresence(isActive, 200);
  const displayTrack = current ?? lastTrackRef.current;

  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [deviceSheetOpen, setDeviceSheetOpen] = useState(false);
  const [switchingDevice, setSwitchingDevice] = useState(false);
  const [auditing, setAuditing] = useState(false);
  const [dragY, setDragY] = useState(0);
  const dragYRef = useRef(0);
  const [dragging, setDragging] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const touchRef = useRef<{
    startY: number;
    startTime: number;
    active: boolean;
  } | null>(null);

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
  const [liveMediaFailed, setLiveMediaFailed] = useState(false);

  useEffect(() => {
    setLiveMediaFailed(false);
  }, [liveMedia.url]);
  const handleLiveMediaFallback = useCallback(() => setLiveMediaFailed(true), []);

  const showFullBleedLive = Boolean(liveMedia.active && liveMedia.url && !liveMediaFailed);

  useEffect(() => {
    if (!isActive) {
      dragYRef.current = 0;
      setDragY(0);
      setDragging(false);
      touchRef.current = null;
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (lightboxOpen) {
          setLightboxOpen(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isActive, lightboxOpen, onClose]);

  const handleOpenCert = useCallback(async () => {
    if (!displayTrack || auditing) return;
    const localTrackId = extractLocalTrackId(displayTrack);
    if (!localTrackId || !isOnline) return;
    setAuditing(true);
    try {
      const res = await api.auditLocalTrack(localTrackId);
      onOpenCert({
        title: displayTrack.title,
        artist: displayTrack.artist,
        album: displayTrack.album,
        report: res.report,
      });
    } catch (err) {
      pushToast({
        title: 'Mastering audit failed',
        subtitle: (err as Error).message || 'Could not inspect audio file',
        tone: 'error',
      });
    } finally {
      setAuditing(false);
    }
  }, [displayTrack, auditing, isOnline, onOpenCert, pushToast]);

  if (!mounted || !displayTrack) return null;

  const hasNext = queue.length > 1 && queueIndex >= 0 && queueIndex < queue.length - 1;

  const canOpenAlbum = Boolean(
    displayTrack.localAlbumId || (displayTrack.catalogProvider && displayTrack.catalogId),
  );
  const canOpenArtist = Boolean(
    displayTrack.localArtistId ||
      (displayTrack.catalogArtistProvider && displayTrack.catalogArtistId) ||
      displayTrack.artist.trim(),
  );
  const localTrackId = extractLocalTrackId(displayTrack);
  const canInspectCert = Boolean(localTrackId && isOnline && !displayTrack.isPreview);

  const handlePrev = () => {
    prevTrack();
  };

  const handleStop = () => {
    stop();
    onClose();
  };

  const handleSwitchOutput = async (target: 'desktop' | 'mobile') => {
    if (switchingDevice) return;
    if (target === 'desktop' && !isOnline) return;
    if (target === activeDevice) {
      setDeviceSheetOpen(false);
      return;
    }
    setSwitchingDevice(true);
    try {
      await handoffPlayback(target);
      setDeviceSheetOpen(false);
    } finally {
      setSwitchingDevice(false);
    }
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest('input[type="range"]')) {
      touchRef.current = null;
      return;
    }
    const atTop = (scrollRef.current?.scrollTop ?? 0) <= 0;
    if (!atTop) {
      touchRef.current = null;
      return;
    }
    const y = e.touches[0]?.clientY ?? 0;
    touchRef.current = { startY: y, startTime: performance.now(), active: false };
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const cur = touchRef.current;
    if (!cur) return;
    const rawDy = (e.touches[0]?.clientY ?? 0) - cur.startY;
    if (!cur.active) {
      const atTop = (scrollRef.current?.scrollTop ?? 0) <= 0;
      if (atTop && rawDy > 8) {
        cur.active = true;
        cur.startY = e.touches[0]?.clientY ?? cur.startY;
        cur.startTime = performance.now();
        setDragging(true);
      } else if (rawDy < -8) {
        touchRef.current = null;
        return;
      } else {
        return;
      }
    }
    const dy = (e.touches[0]?.clientY ?? 0) - cur.startY;
    const nextDragY = dy < 0 ? dy * 0.18 : dy;
    dragYRef.current = nextDragY;
    setDragY(nextDragY);
  };

  const handleTouchEnd = () => {
    const cur = touchRef.current;
    if (!cur) return;
    const wasActive = cur.active;
    const finalDragY = dragYRef.current;
    const elapsed = Math.max(1, performance.now() - cur.startTime);
    const velocity = finalDragY / elapsed;
    const shouldDismiss = wasActive && (finalDragY > 110 || (finalDragY > 40 && velocity > 0.55));
    touchRef.current = null;
    dragYRef.current = 0;
    setDragging(false);
    setDragY(0);
    if (shouldDismiss) {
      onClose();
    }
  };

  const overflowActions: MobileActionSheetItem[] = [
    ...(canOpenAlbum
      ? [
          {
            label: 'Open Album',
            icon: 'album',
            onSelect: () => {
              onClose();
              onOpenAlbum(displayTrack);
            },
          },
        ]
      : []),
    ...(canOpenArtist
      ? [
          {
            label: 'Open Artist',
            icon: 'person',
            onSelect: () => {
              onClose();
              onOpenArtist(displayTrack);
            },
          },
        ]
      : []),
    ...(canInspectCert
      ? [
          {
            label: 'Mastering Certificate',
            icon: 'graphic_eq',
            onSelect: () => void handleOpenCert(),
          },
        ]
      : []),
    {
      label: 'Copy Title',
      icon: 'content_copy',
      onSelect: () =>
        void copyTextWithToast(`${displayTrack.artist} — ${displayTrack.title}`, 'Copied track'),
    },
  ];

  const sheetOpacity = Math.max(0.45, 1 - Math.max(0, dragY) / 540);

  const sheet = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Now Playing: ${displayTrack.title}`}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      style={{
        backgroundColor: 'var(--pd-surface-0)',
        backgroundImage: !resolvedCover
          ? ambientRgb
            ? `radial-gradient(ellipse 110% 60% at 50% 0%, rgba(${ambientRgb}, 0.34), transparent 72%)`
            : `radial-gradient(ellipse 110% 60% at 50% 0%, var(--pd-accent-soft), transparent 72%)`
          : undefined,
        transform: dragY !== 0 ? `translate3d(0, ${dragY.toFixed(1)}px, 0)` : undefined,
        opacity: dragY > 0 ? sheetOpacity : undefined,
        transition: dragging
          ? 'none'
          : 'transform 220ms var(--pd-ease-decel), opacity 180ms ease',
      }}
      className={`${
        closing ? 'pd-sheet-out-bottom pointer-events-none' : dragY === 0 && !dragging ? 'pd-sheet-in-bottom' : ''
      } fixed inset-0 z-[90] flex h-[100dvh] w-full flex-col overflow-hidden text-[var(--pd-ink-1)]`}
    >
      {/* Full-bleed live cover video OR blurred album cover backdrop */}
      {showFullBleedLive && liveMedia.url ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
        >
          <LiveMediaSurface
            url={liveMedia.url}
            mediaKind={liveMedia.mediaKind}
            active={showFullBleedLive}
            poster={resolvedCover}
            onFallback={handleLiveMediaFallback}
            className="h-full w-full"
            mediaClassName="pd-live-video h-full w-full object-cover"
            fallback={
              resolvedCover ? (
                <img
                  src={resolvedCover}
                  alt=""
                  className="p1a-player-backdrop-img absolute -inset-16 h-[calc(100%+8rem)] w-[calc(100%+8rem)] max-w-none object-cover"
                />
              ) : undefined
            }
          />
          <div className="p1a-live-cover-scrim absolute inset-0" />
        </div>
      ) : (
        resolvedCover && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
          >
            <img
              src={resolvedCover}
              alt=""
              className="p1a-player-backdrop-img absolute -inset-16 h-[calc(100%+8rem)] w-[calc(100%+8rem)] max-w-none object-cover"
            />
            <div className="p1a-player-backdrop-scrim absolute inset-0" />
          </div>
        )
      )}

      {/* Top Drag Handle & Header Bar */}
      <div
        style={{
          paddingTop: 'calc(var(--p1a-safe-top, env(safe-area-inset-top, 0px)) + 4px)',
          paddingLeft: 'var(--p1a-gutter, 16px)',
          paddingRight: 'var(--p1a-gutter, 16px)',
        }}
        className="relative z-10 mx-auto w-full max-w-lg shrink-0"
      >
        <div className="flex justify-center pb-0.5">
          <span className="h-1 w-9 rounded-full bg-[var(--pd-ink-3)]/45" />
        </div>
        <div className="flex min-h-[44px] items-center justify-between gap-2">
          <IconButton
            icon="keyboard_arrow_down"
            size="lg"
            variant="ghost"
            pill
            onClick={onClose}
            label="Dismiss Now Playing"
            className="-ml-2"
          />

          <div className="min-w-0 flex-1 text-center">
            {displayTrack.album && canOpenAlbum ? (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenAlbum(displayTrack);
                }}
                className="mx-auto flex min-h-[44px] max-w-full flex-col items-center justify-center px-2 cursor-pointer text-[var(--pd-ink-1)]/85 transition-opacity active:opacity-70"
              >
                <span className="pd-micro block max-w-full truncate text-[var(--pd-ink-2)]">
                  {displayTrack.isPreview ? '30s Catalog Preview' : 'Now Playing'}
                </span>
                <MarqueeText as="span" className="pd-caption max-w-full">
                  {displayTrack.album}
                </MarqueeText>
              </button>
            ) : (
              <div className="flex min-h-[44px] flex-col items-center justify-center">
                <p className="pd-micro truncate text-[var(--pd-ink-2)]">
                  {displayTrack.isPreview ? '30s Catalog Preview' : 'Now Playing'}
                </p>
                {displayTrack.album && (
                  <MarqueeText as="p" className="pd-caption text-[var(--pd-ink-2)]">
                    {displayTrack.album}
                  </MarqueeText>
                )}
              </div>
            )}
          </div>

          <IconButton
            icon="more_vert"
            size="lg"
            variant="ghost"
            pill
            onClick={() => setOverflowOpen(true)}
            label="More playback options"
            className="-mr-2 shrink-0"
          />
        </div>
      </div>

      {/* Main Content — Apple Music style: full-bleed live cover pushes controls cleanly down, or square cover with natural shadow clearance */}
      <div
        ref={scrollRef}
        style={{
          paddingLeft: 'var(--p1a-gutter, 16px)',
          paddingRight: 'var(--p1a-gutter, 16px)',
          paddingBottom: 'calc(var(--p1a-safe-bottom, env(safe-area-inset-bottom, 0px)) + 20px)',
        }}
        className={`pd-scrollbar-none relative z-10 mx-auto flex min-h-0 w-full max-w-lg flex-1 flex-col gap-5 overflow-y-auto pt-6 ${
          showFullBleedLive ? 'justify-end' : 'justify-start'
        }`}
      >
        {/* Artwork: hidden in full-bleed live cover mode so the full-screen motion artwork breathes */}
        {showFullBleedLive ? (
          <div aria-hidden="true" className="min-h-[34dvh] flex-1" />
        ) : (
          <div className="flex w-full items-center justify-center">
            <button
              type="button"
              disabled={!resolvedCover}
              onClick={() => resolvedCover && setLightboxOpen(true)}
              aria-label={`View full size cover for ${displayTrack.title}`}
              style={{
                width: 'min(100%, 44dvh)',
                borderRadius: 'var(--r-md)',
                boxShadow: ambientRgb
                  ? `0 22px 44px -6px rgba(0, 0, 0, 0.52), 0 8px 24px -4px rgba(${ambientRgb}, 0.24)`
                  : '0 22px 44px -6px rgba(0, 0, 0, 0.48)',
              }}
              className="pd-press aspect-square w-full cursor-zoom-in overflow-hidden bg-[var(--pd-surface-2)] disabled:cursor-default"
            >
              <CoverImage
                src={resolvedCover}
                alt={displayTrack.title}
                radius="md"
                loading="eager"
                fallbackIconName="album"
                fallbackIconSize={56}
                className="h-full w-full object-cover"
              />
            </button>
          </div>
        )}

        {/* Track Title + Clickable Artist ONLY (album name stays cleanly at the top header) */}
        <div className="space-y-0.5 text-left">
          <MarqueeText as="h1" className="pd-display-md selectable text-[var(--pd-ink-1)]">
            {displayTrack.title}
          </MarqueeText>

          <div className="-my-1.5 flex items-center">
            {canOpenArtist ? (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenArtist(displayTrack);
                }}
                className="pd-body-md inline-flex min-h-[44px] max-w-full items-center text-left font-medium text-[var(--pd-ink-2)] transition-colors active:text-[var(--pd-ink-1)] cursor-pointer"
              >
                <span className="truncate">{displayTrack.artist}</span>
              </button>
            ) : (
              <span className="pd-body-md inline-flex min-h-[44px] items-center truncate font-medium text-[var(--pd-ink-2)]">
                {displayTrack.artist}
              </span>
            )}
          </div>
        </div>

        {/* Scrub Bar + 100% Symmetrical 5-Button Transport Cluster */}
        <div className="space-y-3">
          <div className="-mt-2 space-y-0">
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
              className="pd-range-touch w-full"
            />
            <div className="pd-micro pd-tabular -mt-2 flex items-center justify-between text-[var(--pd-ink-2)]">
              <span>{fmtSec(progress)}</span>
              <span className="text-[var(--pd-ink-3)]">{fmtSec(duration)}</span>
            </div>
          </div>

          <div className="flex w-full items-center justify-between">
            <button
              type="button"
              aria-label="Mastering Certificate"
              disabled={!canInspectCert || auditing}
              onClick={() => void handleOpenCert()}
              className={`pd-press inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-transparent transition-colors ${
                canInspectCert
                  ? 'text-[var(--pd-ink-2)] active:bg-[var(--pd-surface-2)]/60 active:text-[var(--pd-ink-1)] cursor-pointer'
                  : 'text-[var(--pd-ink-3)] opacity-35'
              }`}
            >
              <Icon
                name={auditing ? 'progress_activity' : 'graphic_eq'}
                size={28}
                className={auditing ? 'animate-spin text-[var(--pd-accent)]' : ''}
              />
            </button>

            <button
              type="button"
              aria-label="Previous track"
              onClick={handlePrev}
              className="pd-press inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-transparent text-[var(--pd-ink-1)] transition-colors active:bg-[var(--pd-surface-2)]/60 cursor-pointer"
            >
              <Icon name="skip_previous" size={28} filled />
            </button>

            <button
              type="button"
              aria-label={playing ? 'Pause' : 'Play'}
              onClick={togglePlay}
              style={{
                backgroundColor: 'var(--pd-accent)',
                color: 'var(--pd-accent-ink)',
                boxShadow: '0 8px 24px var(--pd-accent-glow)',
              }}
              className="pd-press inline-flex h-16 w-16 shrink-0 items-center justify-center rounded-full cursor-pointer active:brightness-95"
            >
              <Icon name={playing ? 'pause' : 'play_arrow'} size={36} filled />
            </button>

            <button
              type="button"
              aria-label="Next track"
              disabled={!hasNext}
              onClick={nextTrack}
              className={`pd-press inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-transparent transition-colors ${
                hasNext
                  ? 'text-[var(--pd-ink-1)] active:bg-[var(--pd-surface-2)]/60 cursor-pointer'
                  : 'text-[var(--pd-ink-3)] opacity-35'
              }`}
            >
              <Icon name="skip_next" size={28} filled />
            </button>

            <button
              type="button"
              aria-label="Stop playback"
              onClick={handleStop}
              className="pd-press inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-transparent text-[var(--pd-ink-2)] transition-colors active:bg-[var(--pd-surface-2)]/60 active:text-[var(--pd-ink-1)] cursor-pointer"
            >
              <Icon name="stop" size={28} filled />
            </button>
          </div>
        </div>

        {/* Bottom-Anchored Output Device Pill Button (Connect: This Phone <-> PC Desktop) */}
        <div className="mt-auto flex justify-center pt-2">
          <button
            type="button"
            onClick={() => setDeviceSheetOpen(true)}
            aria-label={`Output Device: ${activeDevice === 'desktop' ? 'PC (Desktop)' : 'This Phone'}`}
            className="pd-press inline-flex min-h-[44px] items-center justify-center cursor-pointer"
          >
            <span
              style={{
                borderRadius: 'var(--r-pill)',
                backgroundColor:
                  activeDevice === 'desktop'
                    ? 'var(--pd-accent-soft)'
                    : 'color-mix(in srgb, var(--pd-surface-2) 76%, transparent)',
                border:
                  activeDevice === 'desktop'
                    ? '1px solid color-mix(in srgb, var(--pd-accent) 36%, transparent)'
                    : '1px solid var(--pd-hairline-strong)',
                color:
                  activeDevice === 'desktop' ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
              }}
              className="pd-caption inline-flex h-9 items-center gap-2 px-3.5 font-medium"
            >
              <Icon
                name="devices"
                size={18}
                filled={activeDevice === 'desktop'}
              />
              <span>{activeDevice === 'desktop' ? 'PC (Desktop)' : 'This Phone'}</span>
            </span>
          </button>
        </div>
      </div>

      <MobileSheet
        open={deviceSheetOpen}
        onClose={() => setDeviceSheetOpen(false)}
        title="Output Device"
        subtitle="Transfer playback between your phone and PC"
      >
        <div className="space-y-2 pb-2">
          <button
            type="button"
            disabled={switchingDevice}
            onClick={() => void handleSwitchOutput('mobile')}
            style={{
              borderRadius: 'var(--r-lg)',
              backgroundColor:
                activeDevice === 'mobile' ? 'var(--pd-accent-soft)' : 'var(--pd-surface-3)',
              border:
                activeDevice === 'mobile'
                  ? '1px solid color-mix(in srgb, var(--pd-accent) 40%, transparent)'
                  : '1px solid transparent',
            }}
            className="pd-press flex min-h-[60px] w-full items-center gap-3.5 px-4 py-3 text-left transition-colors cursor-pointer disabled:opacity-60"
          >
            <Icon
              name="smartphone"
              size={24}
              filled={activeDevice === 'mobile'}
              className={
                activeDevice === 'mobile'
                  ? 'text-[var(--pd-accent)]'
                  : 'text-[var(--pd-ink-2)]'
              }
            />
            <div className="min-w-0 flex-1">
              <p className="pd-body-md font-semibold text-[var(--pd-ink-1)]">This Phone</p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                {activeDevice === 'mobile'
                  ? playing
                    ? 'Playing on this phone'
                    : 'Active · Paused'
                  : 'Resume playback on this phone'}
              </p>
            </div>
            {activeDevice === 'mobile' && (
              <Icon name="check_circle" size={22} filled className="shrink-0 text-[var(--pd-accent)]" />
            )}
          </button>

          <button
            type="button"
            disabled={!isOnline || switchingDevice}
            onClick={() => void handleSwitchOutput('desktop')}
            style={{
              borderRadius: 'var(--r-lg)',
              backgroundColor:
                activeDevice === 'desktop' ? 'var(--pd-accent-soft)' : 'var(--pd-surface-3)',
              border:
                activeDevice === 'desktop'
                  ? '1px solid color-mix(in srgb, var(--pd-accent) 40%, transparent)'
                  : '1px solid transparent',
            }}
            className={`pd-press flex min-h-[60px] w-full items-center gap-3.5 px-4 py-3 text-left transition-colors ${
              isOnline ? 'cursor-pointer' : 'opacity-50'
            }`}
          >
            <Icon
              name="computer"
              size={24}
              filled={activeDevice === 'desktop'}
              className={
                activeDevice === 'desktop'
                  ? 'text-[var(--pd-accent)]'
                  : 'text-[var(--pd-ink-2)]'
              }
            />
            <div className="min-w-0 flex-1">
              <p className="pd-body-md font-semibold text-[var(--pd-ink-1)]">PC (Desktop)</p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                {!isOnline
                  ? 'PC Offline'
                  : activeDevice === 'desktop'
                    ? playing
                      ? 'Playing on PC'
                      : 'Active on PC · Paused'
                    : 'Online · Hand off to PC'}
              </p>
            </div>
            {activeDevice === 'desktop' ? (
              <Icon name="check_circle" size={22} filled className="shrink-0 text-[var(--pd-accent)]" />
            ) : isOnline ? (
              <span
                aria-hidden="true"
                style={{ backgroundColor: 'var(--pd-ok)' }}
                className="h-2 w-2 shrink-0 rounded-full"
              />
            ) : null}
          </button>
        </div>
      </MobileSheet>

      <MobileActionSheet
        open={overflowOpen}
        onClose={() => setOverflowOpen(false)}
        title={displayTrack.title}
        subtitle={displayTrack.artist}
        coverUrl={resolvedCover}
        actions={overflowActions}
      />

      <ArtworkLightbox
        open={lightboxOpen}
        onClose={() => setLightboxOpen(false)}
        src={resolvedCover}
        previewSrc={resolvedCover}
        alt={displayTrack.title}
        title={displayTrack.title}
        subtitle={displayTrack.artist}
        shape="square"
        liveMediaUrl={liveMedia.url}
        liveMediaKind={liveMedia.mediaKind}
        liveMediaActive={showFullBleedLive}
      />
    </div>
  );

  if (typeof document === 'undefined') return sheet;
  return createPortal(sheet, document.body);
}
