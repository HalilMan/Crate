import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useRealtimeStore } from '../api/ws';
import { useEffectiveReduceMotion } from '../lib/liveMedia';
import { useUiPrefsStore, type SettingsTab } from '../state/uiPrefs';
import { Badge, Card, ConfirmModal, Icon, IconButton, SearchInput } from '../ui';
import { ByokIntegrationsSection } from './ByokIntegrationsSection';
import { AppearanceSection } from './settings/AppearanceSection';
import { AudioSection } from './settings/AudioSection';
import { DownloadsPeersSection } from './settings/DownloadsPeersSection';
import { LibrarySection } from './settings/LibrarySection';
import { RemotePairingSection } from './settings/RemotePairingSection';
import { SidebarSection } from './settings/SidebarSection';
import { SoulseekSection } from './settings/SoulseekSection';
import { UpdatesChangelogSection } from './settings/UpdatesChangelogSection';
import {
  APP_ICON_OPTIONS,
  SETTINGS_CATEGORIES,
  SETTINGS_SEARCH_INDEX,
  canonicalizeTab,
  type CanonicalSection,
  type PatchSettingsFn,
  type SettingsPatchPayload,
} from './settings/shared';

export function SettingsModal({
  inline = false,
  onSelectSection,
}: {
  inline?: boolean;
  onSelectSection?: (section: SettingsTab) => void;
} = {}) {
  const qc = useQueryClient();
  const effectiveReduceMotion = useEffectiveReduceMotion();

  const settingsOpen = useUiPrefsStore((s) => s.settingsOpen);
  const settingsTab = useUiPrefsStore((s) => s.settingsTab);
  const setSettingsTab = useUiPrefsStore((s) => s.setSettingsTab);
  const resetSidebarCustomization = useUiPrefsStore((s) => s.resetSidebarCustomization);

  const isOpen = inline || settingsOpen;
  const activeSection = canonicalizeTab(settingsTab);
  const selectSection = (section: CanonicalSection) => {
    setSettingsTab(section);
    onSelectSection?.(section);
  };

  const [settingsSearch, setSettingsSearch] = useState('');
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [appIcon, setAppIcon] = useState('icon1');
  const [confirmResetSidebarOpen, setConfirmResetSidebarOpen] = useState(false);

  const searchMatches = useMemo(() => {
    const q = settingsSearch.trim().toLowerCase();
    if (!q) return [];
    const tokens = q.split(/\s+/).filter(Boolean);
    return SETTINGS_SEARCH_INDEX.filter((item) => {
      const hay = [item.title, item.subtitle, item.sectionLabel, ...item.keywords]
        .join(' ')
        .toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [settingsSearch]);

  const matchingSectionSet = useMemo(
    () => new Set(searchMatches.map((m) => m.section)),
    [searchMatches],
  );

  const navScrollRef = useRef<HTMLElement | null>(null);
  const [navScrollState, setNavScrollState] = useState({ left: false, right: false });

  useEffect(() => {
    const el = navScrollRef.current;
    if (!el || !isOpen) return;

    const update = () => {
      const left = el.scrollLeft > 4;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
      setNavScrollState((prev) =>
        prev.left === left && prev.right === right ? prev : { left, right },
      );
    };

    update();
    el.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    ro?.observe(el);

    return () => {
      el.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      ro?.disconnect();
    };
  }, [isOpen]);

  const wsConnected = useRealtimeStore((s) => s.connected);
  const savedNoticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedNoticeTimerRef.current !== null) window.clearTimeout(savedNoticeTimerRef.current);
    };
  }, []);

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
    enabled: isOpen,
  });
  const { data: slskd } = useQuery({
    queryKey: ['slskd'],
    queryFn: api.getSlskdStatus,
    refetchInterval: isOpen ? (wsConnected ? 30_000 : 4000) : false,
  });

  useEffect(() => {
    if (!settings) return;
    setAppIcon(
      APP_ICON_OPTIONS.some((o) => o.id === settings.app_icon)
        ? settings.app_icon
        : 'icon1',
    );
  }, [settings]);

  const flashSaved = useCallback((key: string) => {
    setSavedNotice(key);
    if (savedNoticeTimerRef.current !== null) {
      window.clearTimeout(savedNoticeTimerRef.current);
    }
    savedNoticeTimerRef.current = window.setTimeout(() => {
      savedNoticeTimerRef.current = null;
      setSavedNotice(null);
    }, 2000);
  }, []);

  const patchMut = useMutation({
    mutationFn: (payload: SettingsPatchPayload) => {
      const { _section, ...rest } = payload;
      return api.updateSettings(rest);
    },
    onSuccess: (data, vars) => {
      flashSaved(vars._section ?? 'general');
      qc.setQueryData(['settings'], data);
      qc.invalidateQueries({ queryKey: ['slskd'] });
      qc.invalidateQueries({ queryKey: ['remote-pairing'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['live-media'] });
    },
  });

  const patchSettings: PatchSettingsFn = useCallback(
    (payload, options) => {
      patchMut.mutate(payload, {
        onSuccess: () => {
          options?.onSuccess?.();
        },
      });
    },
    [patchMut],
  );

  if (!isOpen) return null;

  return (
    <div className="space-y-6">
      {/* Header + Pinned Search Settings */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="pd-display-md text-[var(--pd-ink-1)]">Settings</h1>
            <p className="pd-body-sm mt-1 text-[var(--pd-ink-2)]">
              Toggles and selections save automatically. Text and path changes prompt before saving.
            </p>
          </div>
          {savedNotice && (
            <Badge tone="ok" icon="check_circle">
              Saved
            </Badge>
          )}
        </div>

        <div className="sticky top-0 z-20 -mx-1 bg-[var(--pd-surface-1)]/95 px-1 py-2 backdrop-blur-sm">
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput
              size="md"
              value={settingsSearch}
              onValueChange={setSettingsSearch}
              placeholder="Search settings... (font, oled, port, key, incognito, backup)"
              className="min-w-[240px] flex-1"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && searchMatches.length > 0) {
                  e.preventDefault();
                  selectSection(searchMatches[0]!.section);
                  setSettingsSearch('');
                }
              }}
            />
            {settingsSearch.trim() && (
              <span className="pd-caption pd-tabular shrink-0 px-2 text-[var(--pd-ink-2)]">
                {searchMatches.length} {searchMatches.length === 1 ? 'match' : 'matches'}
              </span>
            )}
          </div>

          {settingsSearch.trim() && (
            <Card padding="sm" className="mt-2.5 border border-[var(--pd-hairline)]">
              {searchMatches.length === 0 ? (
                <p className="pd-caption px-2 py-2 text-[var(--pd-ink-3)]">
                  No settings matched &ldquo;{settingsSearch.trim()}&rdquo;. Try font, oled, port, upnp, fanart, noctis, incognito, shortcut, backup, or diagnostic.
                </p>
              ) : (
                <div>
                  {searchMatches.map((match, idx) => (
                    <div key={match.id}>
                      {idx > 0 && <div aria-hidden="true" className="mx-2 h-px bg-[var(--pd-hairline)]" />}
                      <button
                        type="button"
                        onClick={() => {
                          selectSection(match.section);
                          setSettingsSearch('');
                        }}
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="pd-press flex w-full cursor-pointer items-center justify-between gap-3 px-2.5 py-2 text-left transition-colors hover:bg-[var(--pd-surface-3)]/70"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <Icon name={match.icon} size={18} className="shrink-0 text-[var(--pd-accent)]" />
                          <div className="min-w-0">
                            <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                              {match.title}
                            </p>
                            <p className="pd-caption truncate text-[var(--pd-ink-2)]">
                              {match.subtitle}
                            </p>
                          </div>
                        </div>
                        <Badge tone="neutral">{match.sectionLabel}</Badge>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          )}
        </div>
      </div>

      {/* Left Category Rail (Sticky on Desktop) + Spacious 16px-Rounded Section Cards */}
      <div className="flex flex-col gap-6 lg:flex-row lg:items-start">
        <div className="flex shrink-0 items-center gap-1.5 lg:sticky lg:top-16 lg:w-[228px] lg:self-start">
          {navScrollState.left && (
            <div className="flex shrink-0 items-center lg:hidden">
              <IconButton
                size="sm"
                variant="secondary"
                pill
                icon="chevron_left"
                label="Scroll categories left"
                onClick={() => navScrollRef.current?.scrollBy({ left: -180, behavior: 'smooth' })}
              />
            </div>
          )}
          <nav
            ref={navScrollRef}
            aria-label="Settings categories"
            style={
              navScrollState.left && navScrollState.right
                ? {
                    maskImage:
                      'linear-gradient(to right, transparent 0, black 28px, black calc(100% - 28px), transparent 100%)',
                    WebkitMaskImage:
                      'linear-gradient(to right, transparent 0, black 28px, black calc(100% - 28px), transparent 100%)',
                  }
                : navScrollState.left
                  ? {
                      maskImage: 'linear-gradient(to right, transparent 0, black 28px, black 100%)',
                      WebkitMaskImage:
                        'linear-gradient(to right, transparent 0, black 28px, black 100%)',
                    }
                  : navScrollState.right
                    ? {
                        maskImage:
                          'linear-gradient(to right, black 0, black calc(100% - 28px), transparent 100%)',
                        WebkitMaskImage:
                          'linear-gradient(to right, black 0, black calc(100% - 28px), transparent 100%)',
                      }
                    : undefined
            }
            className="pd-scrollbar-none flex min-w-0 flex-1 shrink-0 gap-1 overflow-x-auto pb-1 lg:w-[228px] lg:flex-col lg:overflow-visible lg:pb-0"
          >
            {SETTINGS_CATEGORIES.map((cat) => {
              const active = activeSection === cat.id;
              const isSearchHit = Boolean(settingsSearch.trim() && matchingSectionSet.has(cat.id));
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => selectSection(cat.id)}
                  style={{
                    height: 'var(--pd-h-md)',
                    borderRadius: 'var(--r-pill)',
                    backgroundColor: active
                      ? 'color-mix(in srgb, var(--pd-accent) 14%, transparent)'
                      : 'transparent',
                    color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                  }}
                  className="pd-press pd-body-sm flex shrink-0 items-center justify-between gap-2 px-4 font-medium transition-colors cursor-pointer hover:bg-[var(--pd-surface-2)] hover:text-[var(--pd-ink-1)]"
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <Icon name={cat.icon} size={20} filled={active} />
                    <span className="whitespace-nowrap lg:truncate">{cat.label}</span>
                  </span>
                  {isSearchHit && (
                    <Badge tone="accent" className="shrink-0">
                      Match
                    </Badge>
                  )}
                </button>
              );
            })}
          </nav>
          {navScrollState.right && (
            <div className="flex shrink-0 items-center lg:hidden">
              <IconButton
                size="sm"
                variant="secondary"
                pill
                icon="chevron_right"
                label="Scroll categories right"
                onClick={() => navScrollRef.current?.scrollBy({ left: 180, behavior: 'smooth' })}
              />
            </div>
          )}
        </div>

        <div key={activeSection} className="pd-view-enter min-w-0 flex-1 space-y-5">
          {/* 1. APPEARANCE */}
          {activeSection === 'appearance' && (
            <AppearanceSection
              isOpen={isOpen}
              settings={settings}
              appIcon={appIcon}
              setAppIcon={setAppIcon}
              effectiveReduceMotion={effectiveReduceMotion}
              patchSettings={patchSettings}
            />
          )}

          {/* 2. SIDEBAR & NAVIGATION */}
          {activeSection === 'sidebar' && (
            <SidebarSection
              onRequestResetSidebar={() => setConfirmResetSidebarOpen(true)}
            />
          )}

          {/* 3. LIBRARY & FOLDERS */}
          {activeSection === 'library' && (
            <LibrarySection
              isOpen={isOpen}
              settings={settings}
              effectiveReduceMotion={effectiveReduceMotion}
              patchSettings={patchSettings}
              patchPending={patchMut.isPending}
              flashSaved={flashSaved}
            />
          )}

          {/* 4. DOWNLOADS & SOULSEEK */}
          {activeSection === 'downloads' && (
            <>
              <SoulseekSection
                settings={settings}
                slskd={slskd}
                patchSettings={patchSettings}
                patchPending={patchMut.isPending}
              />
              <DownloadsPeersSection
                isOpen={isOpen}
                settings={settings}
                effectiveReduceMotion={effectiveReduceMotion}
                patchSettings={patchSettings}
                patchPending={patchMut.isPending}
              />
            </>
          )}

          {/* 4B. INTEGRATIONS & KEYS */}
          {activeSection === 'integrations' && <ByokIntegrationsSection />}

          {/* 5. PHONE & REMOTE */}
          {activeSection === 'remote' && (
            <RemotePairingSection
              isOpen={isOpen}
              settings={settings}
              patchSettings={patchSettings}
              patchPending={patchMut.isPending}
            />
          )}

          {/* 6. AUDIO & STUDIO */}
          {activeSection === 'audio' && (
            <AudioSection
              settings={settings}
              effectiveReduceMotion={effectiveReduceMotion}
              patchSettings={patchSettings}
            />
          )}

          {/* 7. ABOUT & UPDATES */}
          {activeSection === 'updates' && <UpdatesChangelogSection appIcon={appIcon} />}
        </div>
      </div>

      <ConfirmModal
        open={confirmResetSidebarOpen}
        onClose={() => setConfirmResetSidebarOpen(false)}
        onConfirm={() => {
          setConfirmResetSidebarOpen(false);
          resetSidebarCustomization();
        }}
        title="Reset sidebar to default order?"
        description="This restores the default navigation order and shows any hidden sidebar destinations."
        confirmLabel="Reset Default Order"
      />
    </div>
  );
}
