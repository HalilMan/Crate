import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useDownloadsUiStore } from '../state/downloadsUi';
import {
  CURATED_ACCENT_SWATCHES,
  DISPLAY_FONT_PRESETS,
  useUiPrefsStore,
  type SurfaceTheme,
} from '../state/uiPrefs';
import { Badge, Button, Card, Icon, Input, Modal, Segmented } from '../ui';
import { AppearancePreviewCard } from './AppearancePreviewCard';
import { TOUR_SEEN_KEY } from './QuickTourOverlay';

const WIZARD_DISMISS_KEY = 'crate.wizard.dismissed.v1';

const WIZARD_APP_ICONS = [
  { id: 'icon1', label: 'Crimson', src: '/app-icons/icon1.png' },
  { id: 'icon2', label: 'Silver', src: '/app-icons/icon2.png' },
  { id: 'icon3', label: 'Oxblood', src: '/app-icons/icon3.png' },
  { id: 'icon4', label: 'Aubergine', src: '/app-icons/icon4.png' },
] as const;

const WIZARD_DISPLAY_FONT_CSS: Record<string, string> = {
  cabinet: '"Cabinet Grotesk", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  clash: '"Clash Grotesk", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  bricolage:
    '"Bricolage Grotesque Variable", "Bricolage Grotesque", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
};

export function FirstRunWizardModal() {
  const qc = useQueryClient();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const {
    theme,
    setTheme,
    accentSwatch,
    setAccentSwatch,
    setDynamicColorMode,
    displayFont,
    setDisplayFont,
    uiFont,
    fontScale,
    contrastBoost,
    wizardReplayOpen,
    closeWizardReplay,
    startTour,
  } = useUiPrefsStore();

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
  });

  const [dismissed, setDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WIZARD_DISMISS_KEY) === '1';
    } catch {
      return false;
    }
  });

  const open =
    wizardReplayOpen ||
    Boolean(settings && !dismissed && settings.soulseek_username.trim().length === 0);

  const { data: detected, isLoading: detecting } = useQuery({
    queryKey: ['onboarding-detect'],
    queryFn: api.getOnboardingDetect,
    enabled: open,
    staleTime: 30_000,
  });

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [libraryPath, setLibraryPath] = useState('');
  const [customFolderMode, setCustomFolderMode] = useState(false);
  const [noctisLinked, setNoctisLinked] = useState(false);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [appIcon, setAppIcon] = useState('icon1');

  useEffect(() => {
    if (open) {
      setStep(1);
      setCustomFolderMode(false);
    }
  }, [open]);

  useEffect(() => {
    if (!settings) return;
    if (!libraryPath) setLibraryPath(settings.library_path || '');
    if (!username) setUsername(settings.soulseek_username || '');
    if (settings.app_icon) {
      const valid = WIZARD_APP_ICONS.some((o) => o.id === settings.app_icon);
      setAppIcon(valid ? settings.app_icon : 'icon1');
    }
  }, [settings, libraryPath, username]);

  const pickFolderMut = useMutation({
    mutationFn: api.pickLibraryFolder,
    onSuccess: (res) => {
      if (res.path) {
        setLibraryPath(res.path);
        setCustomFolderMode(true);
      }
    },
  });

  const importAndContinueMut = useMutation({
    mutationFn: async (targetPath: string) => {
      if (targetPath.trim()) {
        await api.updateSettings({ library_path: targetPath.trim() });
      }
      await api.triggerLibraryScan().catch(() => undefined);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      setStep(2);
    },
    onError: () => {
      setStep(2);
    },
  });

  const finishMut = useMutation({
    mutationFn: () =>
      api.updateSettings({
        library_path: (libraryPath || detected?.detected_music_dir || '').trim() || undefined,
        ...(username.trim() ? { soulseek_username: username.trim() } : {}),
        ...(password ? { soulseek_password: password } : {}),
        app_icon: appIcon,
      }),
    onSuccess: () => {
      try {
        localStorage.setItem(WIZARD_DISMISS_KEY, '1');
      } catch {
        // ignore
      }
      setDismissed(true);
      closeWizardReplay();
      qc.invalidateQueries({ queryKey: ['settings'] });
      qc.invalidateQueries({ queryKey: ['slskd'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      pushToast({
        title: 'Crate is ready',
        subtitle: 'Your library and studio preferences are live',
        tone: 'success',
      });
      try {
        if (!wizardReplayOpen && !localStorage.getItem(TOUR_SEEN_KEY)) {
          window.setTimeout(() => startTour(0), 250);
        }
      } catch {
        // ignore
      }
    },
  });

  const dismiss = () => {
    try {
      localStorage.setItem(WIZARD_DISMISS_KEY, '1');
    } catch {
      // ignore
    }
    setDismissed(true);
    closeWizardReplay();
    try {
      if (!wizardReplayOpen && !localStorage.getItem(TOUR_SEEN_KEY)) {
        window.setTimeout(() => startTour(0), 250);
      }
    } catch {
      // ignore
    }
  };

  const detectedCount = detected?.detected_track_count ?? 0;
  const detectedDir = detected?.detected_music_dir ?? null;
  const showAutoDetectedHero = !customFolderMode && detectedCount > 0 && Boolean(detectedDir);

  const stepLabels = [
    { n: 1 as const, label: 'Library' },
    { n: 2 as const, label: 'Connect' },
    { n: 3 as const, label: 'Style' },
  ];

  return (
    <Modal
      open={open}
      onClose={dismiss}
      title="Welcome to Crate"
      subtitle={`Step ${step} of 3 · 60-second setup`}
      maxWidth="md"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button size="md" variant="ghost" onClick={dismiss}>
            Skip setup
          </Button>

          <div className="flex items-center gap-2">
            {step > 1 && (
              <Button
                size="md"
                variant="secondary"
                onClick={() => setStep((s) => (s === 3 ? 2 : 1))}
              >
                Back
              </Button>
            )}

            {step === 1 && !showAutoDetectedHero && (
              <Button
                size="md"
                variant="primary"
                iconRight="arrow_forward"
                loading={importAndContinueMut.isPending}
                onClick={() => importAndContinueMut.mutate(libraryPath)}
              >
                Continue
              </Button>
            )}

            {step === 1 && showAutoDetectedHero && (
              <Button
                size="md"
                variant="primary"
                iconRight="arrow_forward"
                loading={importAndContinueMut.isPending}
                onClick={() => {
                  const chosen = detectedDir || libraryPath;
                  setLibraryPath(chosen);
                  importAndContinueMut.mutate(chosen);
                }}
              >
                Import &amp; Continue
              </Button>
            )}

            {step === 2 && (
              <>
                <Button size="md" variant="ghost" onClick={() => setStep(3)}>
                  Skip for now (Library Only)
                </Button>
                <Button
                  size="md"
                  variant="primary"
                  iconRight="arrow_forward"
                  onClick={() => setStep(3)}
                >
                  Next
                </Button>
              </>
            )}

            {step === 3 && (
              <Button
                size="md"
                variant="primary"
                icon="rocket_launch"
                loading={finishMut.isPending}
                onClick={() => finishMut.mutate()}
              >
                Start Exploring
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="space-y-5">
        {/* Step Progress Indicator */}
        <div className="flex items-center gap-2">
          {stepLabels.map((item) => {
            const active = step === item.n;
            const done = step > item.n;
            return (
              <button
                key={item.n}
                type="button"
                onClick={() => setStep(item.n)}
                style={{
                  borderRadius: 'var(--r-pill)',
                  backgroundColor: active
                    ? 'var(--pd-accent-soft)'
                    : done
                      ? 'color-mix(in srgb, var(--pd-ok) 12%, transparent)'
                      : 'var(--pd-surface-1)',
                  color: active
                    ? 'var(--pd-accent)'
                    : done
                      ? 'var(--pd-ok)'
                      : 'var(--pd-ink-3)',
                }}
                className="pd-press pd-caption pd-tabular flex flex-1 cursor-pointer items-center justify-center gap-1.5 py-1.5 font-medium transition-colors"
              >
                <Icon
                  name={done ? 'check_circle' : active ? 'radio_button_checked' : 'circle'}
                  size={14}
                  filled={done || active}
                />
                <span>
                  {item.n}. {item.label}
                </span>
              </button>
            );
          })}
        </div>

        <div key={step} className="pd-view-enter space-y-4">
          {/* STEP 1: LIBRARY AUTO-DETECT */}
          {step === 1 && (
            <div className="space-y-4">
              <div className="flex items-center gap-2.5 text-[var(--pd-ink-1)]">
                <Icon name="library_music" size={20} className="text-[var(--pd-accent)]" />
                <p className="pd-body-md font-semibold">Point Crate at Your Music Library</p>
              </div>

              {detecting ? (
                <Card radius="lg" padding="md" surface="surface-1">
                  <p className="pd-body-sm text-[var(--pd-ink-2)]">
                    Scanning your default Music folder…
                  </p>
                </Card>
              ) : showAutoDetectedHero ? (
                <Card radius="lg" padding="lg" surface="surface-1" className="space-y-4">
                  <div className="flex items-start gap-3">
                    <span
                      style={{
                        borderRadius: 'var(--r-sm)',
                        backgroundColor: 'color-mix(in srgb, var(--pd-ok) 14%, transparent)',
                        color: 'var(--pd-ok)',
                      }}
                      className="flex h-11 w-11 shrink-0 items-center justify-center"
                    >
                      <Icon name="folder_special" size={22} filled />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="pd-heading-sm pd-tabular text-[var(--pd-ink-1)]">
                        We found {detectedCount.toLocaleString()}
                        {detected?.track_count_capped ? '+' : ''} tracks in your Music folder
                      </p>
                      <p className="selectable pd-caption mt-1 truncate text-[var(--pd-ink-2)]">
                        {detectedDir}
                      </p>
                      <p className="pd-caption mt-1.5 text-[var(--pd-ink-3)]">
                        Crate indexes your existing files read-only — nothing is moved or overwritten.
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="md"
                      variant="secondary"
                      icon="folder_open"
                      loading={pickFolderMut.isPending}
                      onClick={() => {
                        setCustomFolderMode(true);
                        pickFolderMut.mutate();
                      }}
                    >
                      Choose another folder
                    </Button>
                  </div>
                </Card>
              ) : (
                <div className="space-y-3">
                  <p className="pd-body-sm text-[var(--pd-ink-2)]">
                    Pick the folder where you store your music. Crate indexes albums read-only and organizes new lossless imports into clean Artist / Album folders.
                  </p>
                  <div className="flex items-center gap-2">
                    <Input
                      size="md"
                      value={libraryPath}
                      onChange={(e) => setLibraryPath(e.target.value)}
                      placeholder="C:\Users\you\Music"
                      className="min-w-0 flex-1 text-[13px]"
                    />
                    <Button
                      size="md"
                      variant="secondary"
                      icon="folder_open"
                      loading={pickFolderMut.isPending}
                      onClick={() => pickFolderMut.mutate()}
                    >
                      Browse
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* STEP 2: NOCTIS & SOULSEEK */}
          {step === 2 && (
            <div className="space-y-4">
              {detected?.noctis_detected && (
                <Card
                  radius="lg"
                  padding="md"
                  surface="surface-1"
                  style={{
                    border: '1px solid color-mix(in srgb, var(--pd-ok) 32%, transparent)',
                    backgroundColor: 'color-mix(in srgb, var(--pd-ok) 7%, var(--pd-surface-1))',
                  }}
                  className="flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span
                      style={{
                        borderRadius: 'var(--r-sm)',
                        backgroundColor: 'color-mix(in srgb, var(--pd-ok) 18%, transparent)',
                        color: 'var(--pd-ok)',
                      }}
                      className="flex h-10 w-10 shrink-0 items-center justify-center"
                    >
                      <Icon name="hub" size={20} filled />
                    </span>
                    <div className="min-w-0">
                      <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                        Noctis detected on this PC
                      </p>
                      <p className="pd-caption text-[var(--pd-ink-2)]">
                        Local bridge ready for live scrobbles, playlists, and lossless upgrades.
                      </p>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant={noctisLinked ? 'secondary' : 'primary'}
                    icon={noctisLinked ? 'check_circle' : 'bolt'}
                    onClick={() => {
                      setNoctisLinked(true);
                      pushToast({
                        title: 'Noctis Companion Bridge ready',
                        subtitle: 'Loopback sync is active on this PC',
                        tone: 'success',
                      });
                    }}
                  >
                    {noctisLinked ? 'Bridge Ready' : 'Enable Companion'}
                  </Button>
                </Card>
              )}

              <Card radius="lg" padding="md" surface="surface-1" className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Icon name="dns" size={20} className="text-[var(--pd-accent)]" />
                    <p className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
                      Soulseek Lossless Engine
                    </p>
                  </div>
                  <Badge
                    tone={
                      detected?.soulseek_port_ok && detected?.upnp_ok
                        ? 'ok'
                        : detected?.soulseek_port_ok
                          ? 'accent'
                          : 'warn'
                    }
                    icon={detected?.upnp_ok ? 'verified' : 'router'}
                  >
                    {detected?.soulseek_port_ok && detected?.upnp_ok
                      ? 'Port Ready · UPnP Active'
                      : detected?.soulseek_port_ok
                        ? 'Port Ready'
                        : 'Configure Port Later'}
                  </Badge>
                </div>

                <p className="pd-caption text-[var(--pd-ink-2)]">
                  Sign in with a Soulseek account to hunt missing albums and upgrade lossy files to verified FLAC. Pure-library users can skip this anytime.
                </p>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">Soulseek Username</p>
                    <Input
                      size="md"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="your_slsk_user (optional)"
                    />
                  </div>
                  <div>
                    <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">Soulseek Password</p>
                    <Input
                      size="md"
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                    />
                  </div>
                </div>
              </Card>
            </div>
          )}

          {/* STEP 3: MAKE IT YOURS — INSTANT LIVE PREVIEW */}
          {step === 3 && (
            <div className="space-y-4">
              <div className="flex items-center gap-2.5 text-[var(--pd-ink-1)]">
                <Icon name="palette" size={20} className="text-[var(--pd-accent)]" />
                <p className="pd-body-md font-semibold">Make It Yours</p>
              </div>

              <AppearancePreviewCard
                displayFont={displayFont}
                uiFont={uiFont}
                fontScale={fontScale}
                contrastBoost={contrastBoost}
                appIcon={appIcon}
              />

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Theme</p>
                  <Segmented<SurfaceTheme>
                    size="md"
                    fullWidth
                    value={theme}
                    onChange={setTheme}
                    aria-label="Theme"
                    options={[
                      { value: 'obsidian', label: 'Obsidian Dark', icon: 'dark_mode' },
                      { value: 'linen', label: 'Paper Light', icon: 'light_mode' },
                    ]}
                  />
                </div>

                <div className="space-y-2">
                  <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Accent Swatch</p>
                  <div
                    role="radiogroup"
                    aria-label="Accent swatch"
                    className="flex h-[38px] items-center gap-2.5"
                  >
                    {CURATED_ACCENT_SWATCHES.map((sw) => {
                      const selected = accentSwatch === sw.id;
                      return (
                        <button
                          key={sw.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          aria-label={sw.label}
                          data-pd-tooltip={sw.label}
                          onClick={() => {
                            setDynamicColorMode('off');
                            setAccentSwatch(sw.id);
                          }}
                          style={{
                            backgroundColor: sw.hex,
                            boxShadow: selected
                              ? '0 0 0 2px var(--pd-surface-2), 0 0 0 4px var(--pd-accent)'
                              : 'inset 0 0 0 1px rgba(255, 255, 255, 0.2)',
                          }}
                          className="pd-press flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-white"
                        >
                          {selected && <Icon name="check" size={14} filled />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Display Font</p>
                <div className="grid grid-cols-3 gap-2">
                  {DISPLAY_FONT_PRESETS.map((preset) => {
                    const selected = displayFont === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => setDisplayFont(preset.id)}
                        style={{
                          borderRadius: 'var(--r-lg)',
                          backgroundColor: selected
                            ? 'var(--pd-accent-soft)'
                            : 'var(--pd-surface-1)',
                          boxShadow: selected
                            ? 'inset 0 0 0 1.5px var(--pd-accent)'
                            : 'inset 0 0 0 1px var(--pd-hairline)',
                        }}
                        className="pd-press cursor-pointer px-3 py-2.5 text-left transition-colors"
                      >
                        <p
                          style={{
                            fontFamily: WIZARD_DISPLAY_FONT_CSS[preset.id],
                            fontWeight: 700,
                          }}
                          className="pd-body-sm truncate text-[var(--pd-ink-1)]"
                        >
                          {preset.label.split(' ')[0]}
                        </p>
                        <p className="pd-micro truncate text-[var(--pd-ink-3)]">
                          {preset.label.split(' ').slice(1).join(' ')}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2">
                <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">App Icon</p>
                <div className="grid grid-cols-4 gap-2">
                  {WIZARD_APP_ICONS.map((opt) => {
                    const selected = appIcon === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setAppIcon(opt.id)}
                        style={{
                          borderRadius: 'var(--r-lg)',
                          backgroundColor: 'var(--pd-surface-1)',
                          boxShadow: selected
                            ? 'inset 0 0 0 1.5px var(--pd-accent)'
                            : 'inset 0 0 0 1px var(--pd-hairline)',
                        }}
                        className="pd-press flex cursor-pointer flex-col items-center gap-1.5 p-2.5 text-center"
                      >
                        <span className="block h-10 w-10 overflow-hidden rounded-[22%] shadow-sm">
                          <img
                            src={opt.src}
                            alt={opt.label}
                            className="h-full w-full object-cover"
                          />
                        </span>
                        <span className="pd-micro font-medium text-[var(--pd-ink-1)]">
                          {opt.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
