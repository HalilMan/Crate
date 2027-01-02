import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import type { AppSettings } from '../../api/types';
import { formatMediaCacheBytes } from '../../lib/liveMedia';
import { useDownloadsUiStore } from '../../state/downloadsUi';
import {
  CURATED_ACCENT_SWATCHES,
  DEFAULT_PREFS,
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  UI_ZOOM_STEPS,
  useUiPrefsStore,
  type CardSize,
  type MobileLiveCoversPolicy,
  type NotificationLevel,
  type PdDynamicColorMode,
  type ShelfViewMode,
  type SurfaceTheme,
  type UiZoom,
} from '../../state/uiPrefs';
import {
  Badge,
  Button,
  Card,
  Icon,
  RowList,
  Segmented,
  Select,
  Slider,
  ToggleRow,
} from '../../ui';
import { AppearancePreviewCard } from '../AppearancePreviewCard';
import { getInitialCustomTitlebar, isTauriDesktop } from '../Titlebar';
import {
  APP_ICON_OPTIONS,
  AdvancedAccordion,
  ModifiedDot,
  type PatchSettingsFn,
} from './shared';

export function AppearanceSection({
  isOpen,
  settings,
  appIcon,
  setAppIcon,
  effectiveReduceMotion,
  patchSettings,
}: {
  isOpen: boolean;
  settings: AppSettings | undefined;
  appIcon: string;
  setAppIcon: (icon: string) => void;
  effectiveReduceMotion: boolean;
  patchSettings: PatchSettingsFn;
}) {
  const qc = useQueryClient();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);

  const theme = useUiPrefsStore((s) => s.theme);
  const setTheme = useUiPrefsStore((s) => s.setTheme);
  const uiZoom = useUiPrefsStore((s) => s.uiZoom);
  const setUiZoom = useUiPrefsStore((s) => s.setUiZoom);
  const defaultShelfView = useUiPrefsStore((s) => s.defaultShelfView);
  const setDefaultShelfView = useUiPrefsStore((s) => s.setDefaultShelfView);
  const cardSize = useUiPrefsStore((s) => s.cardSize);
  const setCardSize = useUiPrefsStore((s) => s.setCardSize);
  const reduceMotion = useUiPrefsStore((s) => s.reduceMotion);
  const setReduceMotion = useUiPrefsStore((s) => s.setReduceMotion);
  const liveCoversInPlayer = useUiPrefsStore((s) => s.liveCoversInPlayer);
  const setLiveCoversInPlayer = useUiPrefsStore((s) => s.setLiveCoversInPlayer);
  const liveCoversOnCards = useUiPrefsStore((s) => s.liveCoversOnCards);
  const setLiveCoversOnCards = useUiPrefsStore((s) => s.setLiveCoversOnCards);
  const animatedArtistBanners = useUiPrefsStore((s) => s.animatedArtistBanners);
  const setAnimatedArtistBanners = useUiPrefsStore((s) => s.setAnimatedArtistBanners);
  const dynamicColorMode = useUiPrefsStore((s) => s.dynamicColorMode);
  const setDynamicColorMode = useUiPrefsStore((s) => s.setDynamicColorMode);
  const accentSwatch = useUiPrefsStore((s) => s.accentSwatch);
  const setAccentSwatch = useUiPrefsStore((s) => s.setAccentSwatch);
  const fontScale = useUiPrefsStore((s) => s.fontScale);
  const setFontScale = useUiPrefsStore((s) => s.setFontScale);
  const contrastBoost = useUiPrefsStore((s) => s.contrastBoost);
  const setContrastBoost = useUiPrefsStore((s) => s.setContrastBoost);
  const mobileLiveCoversPolicy = useUiPrefsStore((s) => s.mobileLiveCoversPolicy);
  const setMobileLiveCoversPolicy = useUiPrefsStore((s) => s.setMobileLiveCoversPolicy);
  const notificationLevel = useUiPrefsStore((s) => s.notificationLevel);
  const setNotificationLevel = useUiPrefsStore((s) => s.setNotificationLevel);
  const resetAppearancePrefs = useUiPrefsStore((s) => s.resetAppearancePrefs);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);
  const setStudioTelemetry = useUiPrefsStore((s) => s.setStudioTelemetry);

  const [customTitlebar, setCustomTitlebar] = useState(getInitialCustomTitlebar);
  const [liveMediaLocal, setLiveMediaLocal] = useState(true);
  const [liveMediaApple, setLiveMediaApple] = useState(true);
  const [liveMediaYtdlp, setLiveMediaYtdlp] = useState(false);
  const [mediaCacheNotice, setMediaCacheNotice] = useState<string | null>(null);
  const mediaCacheNoticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (mediaCacheNoticeTimerRef.current !== null) {
        window.clearTimeout(mediaCacheNoticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!settings) return;
    setCustomTitlebar(settings.custom_titlebar ?? true);
    setLiveMediaLocal(settings.live_media_local_enabled ?? true);
    setLiveMediaApple(settings.live_media_apple_enabled ?? true);
    setLiveMediaYtdlp(settings.live_media_ytdlp_enabled ?? false);
  }, [settings]);

  const { data: mediaCacheStats, refetch: refetchMediaCacheStats } = useQuery({
    queryKey: ['media-cache-stats'],
    queryFn: api.getMediaCacheStats,
    enabled: isOpen,
  });

  const clearMediaCacheMut = useMutation({
    mutationFn: api.clearMediaCache,
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['media-cache-stats'] });
      qc.invalidateQueries({ queryKey: ['live-media'] });
      void refetchMediaCacheStats();
      setMediaCacheNotice(
        `Cleared ${res.removed_files} cached item(s), freed ${formatMediaCacheBytes(res.freed_bytes)}`,
      );
      if (mediaCacheNoticeTimerRef.current !== null) {
        window.clearTimeout(mediaCacheNoticeTimerRef.current);
      }
      mediaCacheNoticeTimerRef.current = window.setTimeout(() => {
        mediaCacheNoticeTimerRef.current = null;
        setMediaCacheNotice(null);
      }, 4000);
    },
  });

  const appearanceModifiedCount =
    Number(theme !== DEFAULT_PREFS.theme) +
    Number(dynamicColorMode !== DEFAULT_PREFS.dynamicColorMode) +
    Number(accentSwatch !== DEFAULT_PREFS.accentSwatch) +
    Number(fontScale !== DEFAULT_PREFS.fontScale) +
    Number(contrastBoost !== DEFAULT_PREFS.contrastBoost) +
    Number(mobileLiveCoversPolicy !== DEFAULT_PREFS.mobileLiveCoversPolicy) +
    Number(notificationLevel !== DEFAULT_PREFS.notificationLevel) +
    Number(uiZoom !== DEFAULT_PREFS.uiZoom) +
    Number(cardSize !== DEFAULT_PREFS.cardSize) +
    Number(defaultShelfView !== DEFAULT_PREFS.defaultShelfView) +
    Number(reduceMotion !== DEFAULT_PREFS.reduceMotion) +
    Number(liveCoversInPlayer !== DEFAULT_PREFS.liveCoversInPlayer) +
    Number(liveCoversOnCards !== DEFAULT_PREFS.liveCoversOnCards) +
    Number(animatedArtistBanners !== DEFAULT_PREFS.animatedArtistBanners);

  const appearanceAdvancedModifiedCount =
    Number(uiZoom !== DEFAULT_PREFS.uiZoom) +
    Number(cardSize !== DEFAULT_PREFS.cardSize) +
    Number(defaultShelfView !== DEFAULT_PREFS.defaultShelfView) +
    Number(reduceMotion !== DEFAULT_PREFS.reduceMotion) +
    Number(studioTelemetry !== DEFAULT_PREFS.studioTelemetry) +
    Number(liveCoversInPlayer !== DEFAULT_PREFS.liveCoversInPlayer) +
    Number(liveCoversOnCards !== DEFAULT_PREFS.liveCoversOnCards) +
    Number(animatedArtistBanners !== DEFAULT_PREFS.animatedArtistBanners);

  return (
    <>
      <Card padding="lg" className="space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Theme &amp; Dynamic Color</h2>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Choose your base surface and optional album-art color harmonization.
            </p>
          </div>
          {appearanceModifiedCount > 0 && (
            <Button
              size="sm"
              variant="ghost"
              icon="restart_alt"
              onClick={() => {
                resetAppearancePrefs();
                pushToast({
                  title: 'Appearance reset to default',
                  subtitle: 'Restored Obsidian theme, Cabinet + Rethink fonts, and 100% scale',
                });
              }}
            >
              Reset to Default
            </Button>
          )}
        </div>

        <RowList bare>
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3.5">
            <div>
              <div className="flex items-center gap-2">
                <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">Theme</p>
                <ModifiedDot modified={theme !== DEFAULT_PREFS.theme} />
              </div>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                Switch between Obsidian dark and warm Paper light surfaces.
              </p>
            </div>
            <Segmented<SurfaceTheme>
              size="md"
              value={theme}
              onChange={setTheme}
              aria-label="Theme"
              options={[
                { value: 'obsidian', label: 'Dark', icon: 'dark_mode' },
                { value: 'linen', label: 'Light', icon: 'light_mode' },
              ]}
            />
          </div>

          <div className="pt-3.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">Dynamic Color</p>
                  <ModifiedDot
                    modified={
                      dynamicColorMode !== DEFAULT_PREFS.dynamicColorMode ||
                      accentSwatch !== DEFAULT_PREFS.accentSwatch
                    }
                  />
                </div>
                <p className="pd-caption text-[var(--pd-ink-2)]">
                  Harmonize accents or subtly tint surfaces from active album artwork.
                </p>
              </div>
              <Segmented<PdDynamicColorMode>
                size="md"
                value={dynamicColorMode}
                onChange={setDynamicColorMode}
                options={[
                  { value: 'off', label: 'Off' },
                  { value: 'accent', label: 'Accent Only' },
                  { value: 'full-tint', label: 'Full Tint' },
                ]}
              />
            </div>

            {/* Curated PD1 Accent Swatches (smoothly revealed when Dynamic Color is Off) */}
            <div
              style={{
                transition: effectiveReduceMotion
                  ? 'none'
                  : 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
              }}
              className={`grid ${dynamicColorMode === 'off' ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
            >
              <div className="overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
                  <div>
                    <p className="pd-body-sm font-medium text-[var(--pd-ink-1)]">
                      Accent Color
                    </p>
                    <p className="pd-caption text-[var(--pd-ink-2)]">
                      Curated PD1 swatches, contrast-clamped for legibility.
                    </p>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label="Accent color"
                    className="flex items-center gap-2.5 p-1.5"
                  >
                    {CURATED_ACCENT_SWATCHES.map((swatch) => {
                      const selected = accentSwatch === swatch.id;
                      return (
                        <button
                          key={swatch.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          aria-label={swatch.label}
                          data-pd-tooltip={swatch.label}
                          onClick={() => setAccentSwatch(swatch.id)}
                          style={{
                            backgroundColor: swatch.hex,
                            boxShadow: selected
                              ? '0 0 0 2px var(--pd-surface-2), 0 0 0 4px var(--pd-accent)'
                              : 'inset 0 0 0 1px var(--pd-hairline-strong)',
                          }}
                          className="pd-press flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-white"
                        >
                          <Icon
                            name="check"
                            size={15}
                            filled
                            style={{
                              opacity: selected ? 1 : 0,
                              transform: selected ? 'scale(1)' : 'scale(0.5)',
                              transition:
                                'opacity 140ms var(--pd-ease-decel), transform 180ms var(--pd-ease-spring)',
                            }}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </RowList>
      </Card>

      {/* Live Appearance Preview Card */}
      <Card padding="lg" className="space-y-4">
        <div>
          <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Live Preview</h2>
          <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
            Cabinet Grotesk display &amp; Rethink Sans UI update instantaneously with your theme, OLED boost, and font scale.
          </p>
        </div>

        <AppearancePreviewCard
          fontScale={fontScale}
          contrastBoost={contrastBoost}
        />
      </Card>

      {/* Accessibility, Display, Bandwidth & Notifications */}
      <Card padding="lg" className="space-y-4">
        <div>
          <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
            Display, Bandwidth &amp; Notifications
          </h2>
          <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
            OLED contrast boost, global font scale, mobile artwork policy, and toast verbosity.
          </p>
        </div>

        <RowList bare>
          <div className="py-2">
            <ToggleRow
              title="OLED True-Black Contrast Boost"
              description={
                <span className="inline-flex items-center gap-1.5">
                  <span>
                    Deepen Obsidian dark mode to pure #000000 black and sharpen Paper light hairlines.
                  </span>
                  <ModifiedDot modified={contrastBoost !== DEFAULT_PREFS.contrastBoost} />
                </span>
              }
              checked={contrastBoost}
              onChange={setContrastBoost}
            />
          </div>

          <div className="space-y-3 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">Font Scale</p>
                  <ModifiedDot modified={fontScale !== DEFAULT_PREFS.fontScale} />
                </div>
                <p className="pd-caption text-[var(--pd-ink-2)]">
                  Scale typography cleanly from 85% to 125% across Desktop and Mobile.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Badge tone={fontScale !== 1 ? 'accent' : 'neutral'}>
                  {Math.round(fontScale * 100)}%
                </Badge>
                {fontScale !== 1 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setFontScale(1)}
                  >
                    100%
                  </Button>
                )}
              </div>
            </div>
            <div className="flex items-center gap-3 px-1">
              <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">85%</span>
              <Slider
                aria-label="Font Scale"
                min={FONT_SCALE_MIN}
                max={FONT_SCALE_MAX}
                step={0.05}
                wheelStep={0.05}
                value={fontScale}
                onChange={setFontScale}
                className="flex-1"
              />
              <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">125%</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 py-3.5">
            <div>
              <div className="flex items-center gap-2">
                <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">
                  Live Covers (Mobile Bandwidth)
                </p>
                <ModifiedDot
                  modified={mobileLiveCoversPolicy !== DEFAULT_PREFS.mobileLiveCoversPolicy}
                />
              </div>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                Control when looping album artwork streams over mobile data.
              </p>
            </div>
            <Segmented<MobileLiveCoversPolicy>
              size="md"
              value={mobileLiveCoversPolicy}
              onChange={setMobileLiveCoversPolicy}
              aria-label="Live Covers policy"
              options={[
                { value: 'wifi', label: 'Wi-Fi Only' },
                { value: 'always', label: 'Always' },
                { value: 'never', label: 'Never' },
              ]}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-3.5">
            <div>
              <div className="flex items-center gap-2">
                <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">Notifications</p>
                <ModifiedDot
                  modified={notificationLevel !== DEFAULT_PREFS.notificationLevel}
                />
              </div>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                Choose which in-app and OS alerts appear while Crate runs.
              </p>
            </div>
            <Segmented<NotificationLevel>
              size="md"
              value={notificationLevel}
              onChange={setNotificationLevel}
              aria-label="Notification level"
              options={[
                { value: 'all', label: 'All' },
                { value: 'errors', label: 'Errors Only' },
                { value: 'silent', label: 'Silent' },
              ]}
            />
          </div>
        </RowList>
      </Card>

      <Card padding="lg" className="space-y-5">
        <div>
          <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">App Icon</h2>
          <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
            Updates the desktop window, taskbar, tray, and Windows Start Menu shortcut live.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {APP_ICON_OPTIONS.map((opt) => {
            const selected = appIcon === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setAppIcon(opt.id);
                  patchSettings({ app_icon: opt.id, _section: 'appearance' });
                }}
                style={{
                  borderRadius: 'var(--r-lg)',
                  backgroundColor: 'var(--pd-surface-3)',
                  boxShadow: selected
                    ? 'inset 0 0 0 2px var(--pd-accent)'
                    : 'inset 0 0 0 1px var(--pd-hairline)',
                }}
                className="pd-press flex flex-col items-center gap-2.5 p-3.5 text-center cursor-pointer"
              >
                <span className="block h-12 w-12 overflow-hidden rounded-[22%] shadow-sm">
                  <img
                    src={opt.src}
                    alt={opt.label}
                    className="h-full w-full object-cover"
                  />
                </span>
                <span className="pd-caption font-medium text-[var(--pd-ink-1)]">
                  {opt.label}
                </span>
              </button>
            );
          })}
        </div>
      </Card>

      {/* Collapsible 16px Advanced Accordion (Appearance) */}
      <AdvancedAccordion
        title="Advanced"
        description="Interface zoom, telemetry, motion, live media sources, and local artwork cache"
        modifiedCount={appearanceAdvancedModifiedCount}
        reduceMotion={effectiveReduceMotion}
      >
        <div className="space-y-4">
          <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
            Interface &amp; Motion
          </h3>

          <RowList bare>
            {isTauriDesktop() && (
              <div className="py-2">
                <ToggleRow
                  title="Custom Titlebar"
                  description="Use Crate's integrated top strip and window controls instead of the OS frame."
                  checked={customTitlebar}
                  onChange={(v) => {
                    setCustomTitlebar(v);
                    patchSettings({ custom_titlebar: v, _section: 'appearance' });
                  }}
                />
              </div>
            )}
            <div className="py-2">
              <ToggleRow
                title="Studio Telemetry"
                description={
                  <span className="inline-flex items-center gap-1.5">
                    <span>
                      Reveal inline audio specs (24/96, 320k), peer usernames, and live sidebar speeds. Shortcut: Shift+I.
                    </span>
                    <ModifiedDot modified={studioTelemetry !== DEFAULT_PREFS.studioTelemetry} />
                  </span>
                }
                checked={studioTelemetry}
                onChange={setStudioTelemetry}
              />
            </div>
            <div className="py-2">
              <ToggleRow
                title="Reduce Motion"
                description={
                  <span className="inline-flex items-center gap-1.5">
                    <span>Replace spring transitions with subtle opacity fades.</span>
                    <ModifiedDot modified={reduceMotion !== DEFAULT_PREFS.reduceMotion} />
                  </span>
                }
                checked={reduceMotion}
                onChange={setReduceMotion}
              />
            </div>
          </RowList>

          <div className="grid grid-cols-1 gap-4 pt-1 sm:grid-cols-3">
            <div className="min-w-0">
              <p className="pd-caption mb-1.5 flex items-center gap-1.5 text-[var(--pd-ink-2)]">
                <span>Interface Zoom</span>
                <ModifiedDot modified={uiZoom !== DEFAULT_PREFS.uiZoom} />
              </p>
              <Select
                size="md"
                className="w-full"
                value={String(uiZoom)}
                onChange={(v) => setUiZoom(Number(v) as UiZoom)}
                options={UI_ZOOM_STEPS.map((z) => ({ value: String(z), label: `${z}%` }))}
              />
            </div>
            <div className="min-w-0">
              <p className="pd-caption mb-1.5 flex items-center gap-1.5 text-[var(--pd-ink-2)]">
                <span>Album Grid Density</span>
                <ModifiedDot modified={cardSize !== DEFAULT_PREFS.cardSize} />
              </p>
              <Select
                size="md"
                className="w-full"
                value={cardSize}
                onChange={(v) => setCardSize(v as CardSize)}
                options={[
                  { value: 'compact', label: 'Compact' },
                  { value: 'comfortable', label: 'Comfortable' },
                  { value: 'large', label: 'Large' },
                ]}
              />
            </div>
            <div className="min-w-0">
              <p className="pd-caption mb-1.5 flex items-center gap-1.5 text-[var(--pd-ink-2)]">
                <span>Default Library View</span>
                <ModifiedDot modified={defaultShelfView !== DEFAULT_PREFS.defaultShelfView} />
              </p>
              <Select
                size="md"
                className="w-full"
                value={defaultShelfView}
                onChange={(v) => setDefaultShelfView(v as ShelfViewMode)}
                options={[
                  { value: 'albums', label: 'Albums' },
                  { value: 'artists', label: 'Artists' },
                ]}
              />
            </div>
          </div>
        </div>

        <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
                Live Artwork &amp; Video Backdrops
              </h3>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Looping album covers, artist hero banners, and local media caching.
              </p>
            </div>
            {effectiveReduceMotion && (
              <Badge tone="warn">Paused by Reduce Motion</Badge>
            )}
          </div>

          <RowList bare>
            <div className="py-2">
              <ToggleRow
                title="Live Covers & Videos in Player"
                description="Show looping animated covers or video backdrops during playback. Automatically paused when Reduce Motion is enabled."
                checked={liveCoversInPlayer}
                onChange={setLiveCoversInPlayer}
              />
            </div>
            <div className="py-2">
              <ToggleRow
                title="Live Covers on Home & Library"
                description="Enable subtle animated covers on Home and Library album cards in addition to Album Detail and Now Playing. Off by default."
                checked={liveCoversOnCards}
                onChange={setLiveCoversOnCards}
              />
            </div>
            <div className="py-2">
              <ToggleRow
                title="Animated Artist Banners"
                description="Play subtle looping video banners behind Artist Detail headers. Automatically paused when Reduce Motion is enabled."
                checked={animatedArtistBanners}
                onChange={setAnimatedArtistBanners}
              />
            </div>
          </RowList>

          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="space-y-2 pt-3"
          >
            <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Media Sources</p>
            <RowList bare>
              <div className="py-2">
                <ToggleRow
                  title="Local Library Media"
                  description="Detect cover.mp4/.webm/.gif and banner.mp4/artist.mp4 inside album and artist folders without modifying library files."
                  checked={liveMediaLocal}
                  onChange={(v) => {
                    setLiveMediaLocal(v);
                    patchSettings({ live_media_local_enabled: v, _section: 'appearance' });
                  }}
                />
              </div>
              <div className="py-2">
                <ToggleRow
                  title="Apple Music Animated Artwork"
                  description="Look up public animated editorial album and artist loops and cache them locally."
                  checked={liveMediaApple}
                  onChange={(v) => {
                    setLiveMediaApple(v);
                    patchSettings({ live_media_apple_enabled: v, _section: 'appearance' });
                  }}
                />
              </div>
              <div className="py-2">
                <ToggleRow
                  title="Music Video Backdrops (yt-dlp)"
                  description={
                    mediaCacheStats
                      ? mediaCacheStats.ytdlp_available
                        ? 'Fetch short muted video backdrops via local yt-dlp (detected on PATH).'
                        : 'Optional provider via local yt-dlp (not currently installed; safely skipped).'
                      : 'Optional provider via local yt-dlp if installed on this PC.'
                  }
                  checked={liveMediaYtdlp}
                  onChange={(v) => {
                    setLiveMediaYtdlp(v);
                    patchSettings({ live_media_ytdlp_enabled: v, _section: 'appearance' });
                  }}
                />
              </div>
            </RowList>
          </div>

          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="flex flex-wrap items-center justify-between gap-3 pt-3"
          >
            <div className="min-w-0">
              <p className="pd-body-sm pd-tabular font-medium text-[var(--pd-ink-1)]">
                Local Media Cache{' '}
                <span className="font-normal text-[var(--pd-ink-2)]">
                  ·{' '}
                  {mediaCacheNotice ??
                    (mediaCacheStats
                      ? mediaCacheStats.file_count > 0
                        ? `${formatMediaCacheBytes(mediaCacheStats.total_bytes)} (${mediaCacheStats.file_count} ${mediaCacheStats.file_count === 1 ? 'file' : 'files'})`
                        : 'Empty'
                      : 'Checking…')}
                </span>
              </p>
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon="delete_sweep"
              style={{ borderRadius: 'var(--r-pill)' }}
              loading={clearMediaCacheMut.isPending}
              onClick={() => clearMediaCacheMut.mutate()}
            >
              Clear
            </Button>
          </div>
        </div>
      </AdvancedAccordion>
    </>
  );
}
