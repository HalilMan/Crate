import { Fragment, useEffect, useRef, useState } from 'react';
import { parseTrackArtistCredits } from '../lib/artistCredits';
import { fmtSec, useEffectivePlayback } from '../lib/playerConnect';
import { mediaUrl } from '../state/connection';
import { usePlayerStore, type PlayerTrack } from '../state/playerStore';
import { useUiPrefsStore } from '../state/uiPrefs';
import {
  CoverImage,
  Icon,
  MarqueeText,
  Slider,
  copyTextWithToast,
  openCrateContextMenu,
} from '../ui';
import { OutputDeviceSwitcher } from './OutputDeviceSwitcher';

export function DesktopMiniPlayer({
  displayTrack,
  closing,
  onOpenAlbum,
  onOpenArtist,
  onExpand,
}: {
  displayTrack: PlayerTrack;
  closing: boolean;
  onOpenAlbum?: (track: PlayerTrack) => void;
  onOpenArtist?: (track: PlayerTrack) => void;
  onExpand?: () => void;
}) {
  const volumeZoneRef = useRef<HTMLDivElement | null>(null);
  const [volumePopoverOpen, setVolumePopoverOpen] = useState(false);

  const volume = usePlayerStore((s) => s.volume);
  const muted = usePlayerStore((s) => s.muted);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const toggleMute = usePlayerStore((s) => s.toggleMute);
  const incognitoListening = useUiPrefsStore((s) => s.incognitoListening);

  const {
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

  const resolvedCover = mediaUrl(displayTrack.coverUrl);

  // Close narrow-width volume popover on outside click or Escape
  useEffect(() => {
    if (!volumePopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (volumeZoneRef.current && !volumeZoneRef.current.contains(e.target as Node)) {
        setVolumePopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setVolumePopoverOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [volumePopoverOpen]);

  // Wheel-scrollable volume zone (±5% steps anywhere over Mute + Slider)
  useEffect(() => {
    const el = volumeZoneRef.current;
    if (!el || isRemoteControl) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const state = usePlayerStore.getState();
      const base = state.muted ? 0 : state.volume;
      const delta = e.deltaY < 0 ? 0.05 : -0.05;
      state.setVolume(Math.min(1, Math.max(0, base + delta)));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [isRemoteControl]);

  const effectiveVol = muted ? 0 : volume;
  const volPct = Math.round(effectiveVol * 100);
  const hasNext = queue.length > 1 && queueIndex >= 0 && queueIndex < queue.length - 1;
  const volumeIconName =
    effectiveVol === 0 ? 'volume_off' : effectiveVol < 0.5 ? 'volume_down' : 'volume_up';

  const canOpenAlbum = Boolean(
    onOpenAlbum &&
      (displayTrack.localAlbumId ||
        (displayTrack.catalogProvider && displayTrack.catalogId)),
  );
  const canOpenArtist = Boolean(onOpenArtist && displayTrack.artist.trim());
  const albumTitle = displayTrack.album?.trim() || displayTrack.title.trim();
  const albumTooltip = canOpenAlbum && albumTitle ? `Open album: ${albumTitle}` : undefined;
  const artistTooltip = canOpenArtist
    ? `Open artist: ${displayTrack.artist.trim()}`
    : undefined;

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-5 z-30 flex justify-center">
      <div
        style={{
          height: '56px',
          maxWidth: '820px',
          width: 'min(820px, calc(100% - 48px))',
          borderRadius: 'var(--r-pill)',
          boxShadow: incognitoListening
            ? 'inset 0 0 0 1px rgba(148, 163, 184, 0.36), var(--pd-glass-shadow)'
            : undefined,
        }}
        className={`pd-glass ${
          closing ? 'pd-mini-out pointer-events-none' : 'pd-pop-in pointer-events-auto'
        } flex items-center gap-2.5 px-[9px]`}
      >
        {/* 38x38 Cover Art + Separate Clickable Title (Album) & Artist (Artist Detail) */}
        <div
          onContextMenu={(e) =>
            openCrateContextMenu(
              e,
              [
                ...(canOpenAlbum
                  ? [
                      {
                        label: 'Open Album',
                        icon: 'album',
                        onSelect: () => onOpenAlbum!(displayTrack),
                      },
                    ]
                  : []),
                ...(canOpenArtist
                  ? [
                      {
                        label: 'Open Artist',
                        icon: 'person',
                        onSelect: () => onOpenArtist!(displayTrack),
                      },
                    ]
                  : []),
                ...(canOpenAlbum || canOpenArtist ? [{ type: 'separator' as const }] : []),
                {
                  label: 'Copy Track & Artist',
                  icon: 'content_copy',
                  onSelect: () =>
                    void copyTextWithToast(
                      `${displayTrack.artist} - ${displayTrack.title}`,
                      'Copied track',
                    ),
                },
                ...(displayTrack.album
                  ? [
                      {
                        label: 'Copy Album Title',
                        icon: 'album',
                        onSelect: () =>
                          void copyTextWithToast(displayTrack.album!, 'Copied album'),
                      },
                    ]
                  : []),
              ],
              displayTrack.title,
            )
          }
          className="flex min-w-0 max-w-[196px] shrink items-center gap-2.5"
        >
          <button
            type="button"
            disabled={!onExpand && !canOpenAlbum}
            onClick={() => {
              if (onExpand) onExpand();
              else if (canOpenAlbum) onOpenAlbum!(displayTrack);
            }}
            data-pd-tooltip={onExpand ? 'Open Now Playing' : albumTooltip}
            aria-label={
              onExpand
                ? `Open Now Playing: ${displayTrack.title}`
                : (albumTooltip ?? displayTrack.title)
            }
            style={{
              width: '38px',
              height: '38px',
              borderRadius: 'var(--r-pill)',
            }}
            className={`shrink-0 overflow-hidden bg-[var(--pd-surface-3)] transition-[filter,transform] ${
              onExpand || canOpenAlbum
                ? 'pd-press cursor-pointer hover:brightness-110'
                : 'cursor-default'
            }`}
          >
            <CoverImage
              src={resolvedCover}
              alt={displayTrack.title}
              radius="pill"
              loading="eager"
              fallbackIconName="album"
              fallbackIconSize={18}
              className="h-full w-full object-cover"
            />
          </button>

          <div className="min-w-0 flex-1">
            {canOpenAlbum ? (
              <button
                type="button"
                onClick={() => onOpenAlbum!(displayTrack)}
                data-pd-tooltip={albumTooltip}
                className="selectable pd-body-sm block w-full min-w-0 text-left font-semibold leading-tight text-[var(--pd-ink-1)] transition-[color,filter] hover:underline hover:brightness-110 cursor-pointer"
              >
                <MarqueeText as="span" className="block w-full">
                  {displayTrack.title}
                </MarqueeText>
              </button>
            ) : (
              <MarqueeText
                as="p"
                className="selectable pd-body-sm font-semibold leading-tight text-[var(--pd-ink-1)]"
              >
                {displayTrack.title}
              </MarqueeText>
            )}
            {(() => {
              const credits = parseTrackArtistCredits({
                artist: displayTrack.artist,
                title: displayTrack.title,
                artists: displayTrack.artists,
              });
              if (!credits.hasMultiple) {
                return canOpenArtist ? (
                  <button
                    type="button"
                    onClick={() => onOpenArtist!(displayTrack)}
                    data-pd-tooltip={artistTooltip}
                    className="pd-micro mt-0.5 block max-w-full truncate text-left leading-tight text-[var(--pd-ink-2)] transition-colors hover:text-[var(--pd-ink-1)] hover:underline cursor-pointer"
                  >
                    {displayTrack.artist}
                  </button>
                ) : (
                  <p className="pd-micro mt-0.5 truncate leading-tight text-[var(--pd-ink-2)]">
                    {displayTrack.artist}
                  </p>
                );
              }
              return (
                <p className="pd-micro mt-0.5 truncate leading-tight text-[var(--pd-ink-2)]">
                  {credits.all.map((credit, idx) => (
                    <Fragment key={`${credit}-${idx}`}>
                      {idx > 0 && <span className="text-[var(--pd-ink-3)]">, </span>}
                      {canOpenArtist ? (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenArtist!(
                              idx === 0
                                ? displayTrack
                                : {
                                    ...displayTrack,
                                    artist: credit,
                                    localArtistId: null,
                                    catalogArtistProvider: null,
                                    catalogArtistId: null,
                                  },
                            )
                          }
                          data-pd-tooltip={`Open artist: ${credit}`}
                          className="cursor-pointer transition-colors hover:text-[var(--pd-ink-1)] hover:underline"
                        >
                          {credit}
                        </button>
                      ) : (
                        <span>{credit}</span>
                      )}
                    </Fragment>
                  ))}
                </p>
              );
            })()}
          </div>
        </div>

        {/* Full Transport Cluster: Output Device / Previous / Play-Pause / Next / Stop */}
        <div className="flex shrink-0 items-center gap-0.5">
          <OutputDeviceSwitcher popoverDirection="up" popoverAlign="left" buttonSize="sm" />

          <button
            type="button"
            aria-label="Previous track"
            data-pd-tooltip="Previous"
            onClick={prevTrack}
            className="pd-press pd-glass-row inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)] cursor-pointer transition-colors"
          >
            <Icon name="skip_previous" size={20} filled />
          </button>

          <button
            type="button"
            aria-label={playing ? 'Pause' : 'Play'}
            data-pd-tooltip={playing ? 'Pause (Space)' : 'Play (Space)'}
            onClick={togglePlay}
            style={{
              width: '38px',
              height: '38px',
              borderRadius: 'var(--r-pill)',
              backgroundColor: 'var(--pd-accent)',
              color: 'var(--pd-accent-ink)',
            }}
            className="pd-press mx-0.5 inline-flex shrink-0 items-center justify-center cursor-pointer hover:brightness-110"
          >
            <Icon name={playing ? 'pause' : 'play_arrow'} size={22} filled />
          </button>

          <button
            type="button"
            aria-label="Next track"
            data-pd-tooltip="Next"
            disabled={!hasNext}
            onClick={nextTrack}
            className={`pd-press inline-flex h-8 w-8 items-center justify-center rounded-full transition-colors ${
              hasNext
                ? 'pd-glass-row text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)] cursor-pointer'
                : 'cursor-not-allowed text-[var(--pd-ink-3)] opacity-40'
            }`}
          >
            <Icon name="skip_next" size={20} filled />
          </button>

          <button
            type="button"
            aria-label="Stop playback"
            data-pd-tooltip="Stop"
            onClick={stop}
            className="pd-press pd-glass-row inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)] cursor-pointer transition-colors"
          >
            <Icon name="stop" size={20} filled />
          </button>
        </div>

        {/* Wide Spotify-style Scrub Timeline */}
        <div className="flex min-w-0 flex-1 items-center gap-2.5 px-1">
          <span className="pd-micro pd-tabular w-9 shrink-0 text-right text-[var(--pd-ink-2)]">
            {fmtSec(progress)}
          </span>
          <Slider
            aria-label="Seek"
            min={0}
            max={duration > 0 ? duration : 100}
            step={0.1}
            value={duration > 0 ? Math.min(duration, progress) : 0}
            onChange={(val) => {
              if (duration <= 0) return;
              seek(val);
            }}
            className="min-w-[80px] flex-1"
          />
          <span className="pd-micro pd-tabular w-9 shrink-0 text-[var(--pd-ink-3)]">
            {fmtSec(duration)}
          </span>
        </div>

        {incognitoListening && (
          <span
            role="status"
            aria-label="Incognito Listening active"
            data-pd-tooltip="Incognito Listening active"
            style={{
              borderRadius: 'var(--r-pill)',
              backgroundColor: 'color-mix(in srgb, var(--pd-ink-2) 16%, transparent)',
              border: '1px solid color-mix(in srgb, var(--pd-ink-2) 32%, transparent)',
              color: 'var(--pd-ink-2)',
            }}
            className="pd-incognito-pulse inline-flex h-7 w-7 shrink-0 items-center justify-center"
          >
            <Icon name="visibility_off" size={16} filled />
          </span>
        )}

        {/* Connected Hover-Only Borderless Volume Pill (symmetric 9px right margin matching left cover; wheel anywhere adjusts ±5%) */}
        <div
          ref={volumeZoneRef}
          data-disabled={isRemoteControl ? 'true' : undefined}
          data-pd-tooltip={
            isRemoteControl
              ? 'Volume is controlled on Phone'
              : `Volume ${volPct}% (scroll mouse wheel to adjust)`
          }
          style={{
            height: '38px',
            borderRadius: 'var(--r-pill)',
          }}
          className={`pd-volume-pill relative flex shrink-0 items-center gap-1.5 pl-1 pr-1 lg:pr-3 transition-colors ${
            isRemoteControl ? 'opacity-40 cursor-not-allowed' : ''
          }`}
        >
          <button
            type="button"
            disabled={isRemoteControl}
            aria-label={isRemoteControl ? 'Volume controlled on Phone' : muted ? 'Unmute' : 'Mute'}
            aria-expanded={volumePopoverOpen || undefined}
            data-pd-tooltip={
              isRemoteControl ? 'Volume is controlled on Phone' : muted ? 'Unmute' : 'Mute'
            }
            onClick={() => {
              if (typeof window !== 'undefined' && window.innerWidth < 1024) {
                setVolumePopoverOpen((v) => !v);
              } else {
                toggleMute();
              }
            }}
            className={`inline-flex h-8 w-8 items-center justify-center rounded-full text-[var(--pd-ink-2)] transition-colors ${
              isRemoteControl
                ? 'cursor-not-allowed'
                : 'pd-press hover:text-[var(--pd-ink-1)] cursor-pointer'
            }`}
          >
            <Icon name={volumeIconName} size={18} />
          </button>
          <Slider
            aria-label="Volume"
            min={0}
            max={100}
            step={1}
            value={volPct}
            disabled={isRemoteControl}
            onChange={(v) => setVolume(v / 100)}
            className="hidden w-20 lg:block"
          />
          {volumePopoverOpen && !isRemoteControl && (
            <div
              role="dialog"
              aria-label="Volume controls"
              style={{ borderRadius: 'var(--r-pill)' }}
              className="pd-glass-strong pd-pop-in absolute right-0 bottom-[calc(100%+12px)] z-50 flex items-center gap-2 px-3 py-2 lg:hidden"
            >
              <button
                type="button"
                aria-label={muted ? 'Unmute' : 'Mute'}
                onClick={toggleMute}
                className="pd-press inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--pd-ink-2)] hover:text-[var(--pd-ink-1)]"
              >
                <Icon name={volumeIconName} size={18} />
              </button>
              <Slider
                aria-label="Volume"
                min={0}
                max={100}
                step={1}
                value={volPct}
                onChange={(v) => setVolume(v / 100)}
                className="w-28"
              />
              <span className="pd-micro pd-tabular w-8 text-right text-[var(--pd-ink-2)]">
                {volPct}%
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
