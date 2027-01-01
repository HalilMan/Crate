import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import QRCode from 'qrcode';
import { api } from '../api/client';
import { useRealtimeStore } from '../api/ws';
import { CHANGELOG_RELEASES } from '../data/changelog';
import { openExternalUrl } from '../lib/externalUrl';
import { formatMediaCacheBytes, useEffectiveReduceMotion } from '../lib/liveMedia';
import { formatSpeed, useDownloadsUiStore } from '../state/downloadsUi';
import {
  CURATED_ACCENT_SWATCHES,
  DEFAULT_PREFS,
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  UI_ZOOM_STEPS,
  useUiPrefsStore,
  type CardSize,
  type HomeSectionId,
  type MobileLiveCoversPolicy,
  type NotificationLevel,
  type PdDynamicColorMode,
  type SettingsTab,
  type ShelfViewMode,
  type SidebarNavId,
  type SurfaceTheme,
  type UiZoom,
} from '../state/uiPrefs';
import { APP_VERSION, GITHUB_REPO, getAppVersion, useUpdaterStore } from '../state/updater';
import {
  Badge,
  Button,
  Card,
  ConfirmModal,
  EmptyState,
  Icon,
  IconButton,
  Input,
  SearchInput,
  Segmented,
  Select,
  Slider,
  ToggleRow,
  type BadgeTone,
} from '../ui';
import { AppearancePreviewCard } from './AppearancePreviewCard';
import { ByokIntegrationsSection } from './ByokIntegrationsSection';
import { HomeLayoutList } from './HomeLayoutList';
import { getInitialCustomTitlebar, isTauriDesktop } from './Titlebar';

const APP_ICON_OPTIONS = [
  { id: 'icon1', label: 'Classic Crimson', src: '/app-icons/icon1.png' },
  { id: 'icon2', label: 'Obsidian Silver', src: '/app-icons/icon2.png' },
  { id: 'icon3', label: 'Bone & Oxblood', src: '/app-icons/icon3.png' },
  { id: 'icon4', label: 'Aubergine', src: '/app-icons/icon4.png' },
] as const;

const FILENAME_PRESETS = [
  { label: '01 - Track Title', value: '{track} - {title}' },
  { label: 'Artist - Track Title', value: '{artist} - {title}' },
  { label: '01 Track Title', value: '{track} {title}' },
  { label: 'Track Title only', value: '{title}' },
];

const AUTO_CLEAR_OPTIONS = [
  { value: '0', label: 'Never (Keep all)' },
  { value: '30', label: 'After 30 minutes' },
  { value: '120', label: 'After 2 hours' },
  { value: '1440', label: 'After 24 hours' },
];

const SIDEBAR_LABELS: Record<SidebarNavId, { label: string; icon: string; desc: string }> = {
  home: { label: 'Home', icon: 'home', desc: 'Highlights rail, recently added, and quick actions' },
  search: { label: 'Search', icon: 'search', desc: 'Catalog search, playlist import, and Soulseek' },
  library: { label: 'Library', icon: 'library_music', desc: 'Your local albums and artists' },
  wanted: { label: 'Wanted', icon: 'playlist_add', desc: 'Missing tracks and new drops from followed artists' },
  mastering: { label: 'Mastering', icon: 'graphic_eq', desc: 'FFT forensics and lossless upgrade hunt' },
  stats: { label: 'Stats', icon: 'monitoring', desc: 'Listening clock, mastering profile, and Crate Wrapped' },
  downloads: { label: 'Downloads', icon: 'download', desc: 'Live transfer queue and completed imports' },
};

const HOME_SECTION_LABELS: Record<HomeSectionId, { label: string; icon: string; desc: string }> = {
  highlights: { label: 'Highlights', icon: 'auto_awesome', desc: 'Editorial spotlight cards from your library and drops' },
  recent: { label: 'Recently Added', icon: 'album', desc: 'Your newest albums on disk' },
  recommended: { label: 'Recommended For You', icon: 'explore', desc: 'Personalized discovery from your listening & library' },
  finish: { label: 'Finish These Records', icon: 'library_add_check', desc: 'Incomplete albums and discography gaps to complete' },
  drops: { label: 'New Drops', icon: 'podcasts', desc: 'Recent releases from followed artists' },
  imports: { label: 'Recent Imports', icon: 'verified', desc: 'Latest verified downloads' },
};

type CanonicalSection =
  | 'appearance'
  | 'sidebar'
  | 'library'
  | 'downloads'
  | 'integrations'
  | 'remote'
  | 'audio'
  | 'updates';

const SETTINGS_CATEGORIES: Array<{ id: CanonicalSection; label: string; icon: string }> = [
  { id: 'appearance', label: 'Appearance', icon: 'palette' },
  { id: 'sidebar', label: 'Sidebar & Navigation', icon: 'dock_to_left' },
  { id: 'library', label: 'Library & Folders', icon: 'folder_open' },
  { id: 'downloads', label: 'Downloads & Soulseek', icon: 'download' },
  { id: 'integrations', label: 'Integrations & Keys', icon: 'hub' },
  { id: 'remote', label: 'Phone & Remote', icon: 'smartphone' },
  { id: 'audio', label: 'Audio & Studio', icon: 'graphic_eq' },
  { id: 'updates', label: 'About & Updates', icon: 'info' },
];

interface SettingsSearchItem {
  id: string;
  section: CanonicalSection;
  sectionLabel: string;
  title: string;
  subtitle: string;
  icon: string;
  keywords: string[];
}

const SETTINGS_SEARCH_INDEX: SettingsSearchItem[] = [
  {
    id: 'search-theme-oled',
    section: 'appearance',
    sectionLabel: 'Appearance',
    title: 'Theme, Dynamic Color & OLED Contrast Boost',
    subtitle: 'Obsidian dark, Paper light, true-black OLED boost, accent swatches',
    icon: 'contrast',
    keywords: ['theme', 'dark', 'light', 'obsidian', 'paper', 'oled', 'contrast', 'black', 'dynamic', 'color', 'accent', 'swatch', 'preview'],
  },
  {
    id: 'search-font-scale',
    section: 'appearance',
    sectionLabel: 'Appearance',
    title: 'Font Scale, Zoom & Notifications',
    subtitle: 'Scale text 85%–125%, mobile live covers bandwidth policy, notification level',
    icon: 'format_size',
    keywords: ['scale', 'size', 'font scale', 'zoom', 'density', 'motion', 'reduce', 'live covers', 'wifi', 'bandwidth', 'notifications', 'silent', 'icon'],
  },
  {
    id: 'search-sidebar',
    section: 'sidebar',
    sectionLabel: 'Sidebar & Navigation',
    title: 'Sidebar & Home Layout',
    subtitle: 'Expand on hover, reorder navigation items, customize Home sections',
    icon: 'dock_to_left',
    keywords: ['sidebar', 'nav', 'navigation', 'hover', 'home', 'layout', 'order', 'sections', 'columns'],
  },
  {
    id: 'search-library',
    section: 'library',
    sectionLabel: 'Library & Folders',
    title: 'Music Library Folder & Maintenance',
    subtitle: 'Root scan path, ignored local-only folders, synced lyrics, tray & staging cache',
    icon: 'folder_open',
    keywords: ['library', 'folder', 'path', 'music', 'scan', 'ignored', 'lyrics', 'lrc', 'startup', 'tray', 'staging'],
  },
  {
    id: 'search-trash',
    section: 'library',
    sectionLabel: 'Library & Folders',
    title: 'Trash & Cleanup',
    subtitle: 'Auto-purge retention, empty Crate Trash, and clean legacy Music/.trash',
    icon: 'delete_sweep',
    keywords: ['trash', 'cleanup', 'retention', 'purge', 'empty', 'legacy', 'noctis', 'delete', 'space'],
  },
  {
    id: 'search-soulseek-port',
    section: 'downloads',
    sectionLabel: 'Downloads & Soulseek',
    title: 'Soulseek Connection, Listen Port & UPnP',
    subtitle: 'Account credentials, listen port, UPnP port forwarding, pause for Nicotine+',
    icon: 'dns',
    keywords: ['port', 'upnp', 'soulseek', 'slskd', 'nicotine', 'connection', 'password', 'username', 'download', 'queue', 'speed'],
  },
  {
    id: 'search-shares-peers',
    section: 'downloads',
    sectionLabel: 'Downloads & Soulseek',
    title: 'Excluded Share Folders, Naming & Peers',
    subtitle: 'Private share exclusions, filename templates, and peer cooldown reputation',
    icon: 'folder_off',
    keywords: ['share', 'shares', 'exclude', 'upload', 'filename', 'template', 'peer', 'cooldown', 'reputation'],
  },
  {
    id: 'search-byok-keys',
    section: 'integrations',
    sectionLabel: 'Integrations & Keys',
    title: 'BYOK API Keys (OS Keychain)',
    subtitle: 'Fanart.tv, Last.fm, Genius, and ListenBrainz personal API keys',
    icon: 'key',
    keywords: ['key', 'keys', 'byok', 'keychain', 'api', 'fanart', 'lastfm', 'last.fm', 'genius', 'listenbrainz', 'integrations'],
  },
  {
    id: 'search-noctis-bridge',
    section: 'integrations',
    sectionLabel: 'Integrations & Keys',
    title: 'Noctis Companion Bridge & Genre Aliases',
    subtitle: 'Local loopback bridge status and canonical genre tag normalization',
    icon: 'hub',
    keywords: ['noctis', 'bridge', 'companion', 'genre', 'alias', 'aliases', 'tags'],
  },
  {
    id: 'search-remote',
    section: 'remote',
    sectionLabel: 'Phone & Remote',
    title: 'Android Companion & Remote Pairing',
    subtitle: 'QR pairing, bearer token, Caddy HTTPS reverse proxy snippet',
    icon: 'smartphone',
    keywords: ['phone', 'android', 'remote', 'qr', 'caddy', 'tailscale', 'token', 'pair', 'pairing'],
  },
  {
    id: 'search-incognito-shortcuts',
    section: 'audio',
    sectionLabel: 'Audio & Studio',
    title: 'Incognito Listening & Keyboard Shortcuts',
    subtitle: 'Pause scrobble/Stats recording quietly and inspect all Crate hotkeys',
    icon: 'visibility_off',
    keywords: ['incognito', 'private', 'ghost', 'scrobble', 'stats', 'shortcut', 'shortcuts', 'hotkey', 'keyboard'],
  },
  {
    id: 'search-audio-dsp',
    section: 'audio',
    sectionLabel: 'Audio & Studio',
    title: 'Audio Quality & Mastering DSP',
    subtitle: '24-bit Hi-Res preference, lossy fallback, manual source picker, FFT strictness',
    icon: 'graphic_eq',
    keywords: ['audio', 'studio', 'hires', '24-bit', 'flac', 'lossy', 'mp3', 'fft', 'forensics', 'telemetry'],
  },
  {
    id: 'search-backup-diagnostics',
    section: 'updates',
    sectionLabel: 'About & Updates',
    title: 'Backup (.cratebak), Diagnostics & Setup',
    subtitle: 'Export/restore portable archive, copy sanitized diagnostic report, replay onboarding',
    icon: 'backup',
    keywords: ['backup', 'cratebak', 'export', 'restore', 'diagnostic', 'diagnostics', 'report', 'bug', 'update', 'version', 'tour', 'setup', 'onboarding', 'wizard'],
  },
];

function ModifiedDot({ modified }: { modified: boolean }) {
  if (!modified) return null;
  return (
    <span
      aria-label="Modified from default"
      data-pd-tooltip="Modified from default"
      style={{ backgroundColor: 'var(--pd-accent)' }}
      className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
    />
  );
}

function AdvancedAccordion({
  title = 'Advanced',
  description,
  modifiedCount = 0,
  reduceMotion,
  defaultOpen = false,
  children,
}: {
  title?: string;
  description: string;
  modifiedCount?: number;
  reduceMotion: boolean;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Card padding="none" className="overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 px-5 py-4 text-left transition-colors hover:bg-[var(--pd-surface-3)]/45"
      >
        <div className="flex min-w-0 items-center gap-3">
          <span
            style={{
              borderRadius: 'var(--r-sm)',
              backgroundColor: 'var(--pd-surface-3)',
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center text-[var(--pd-ink-2)]"
          >
            <Icon name="tune" size={18} />
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="pd-heading-sm text-[var(--pd-ink-1)]">{title}</span>
              {modifiedCount > 0 && (
                <Badge tone="accent">{modifiedCount} modified</Badge>
              )}
            </div>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">{description}</p>
          </div>
        </div>
        <Icon
          name="expand_more"
          size={20}
          className={`shrink-0 text-[var(--pd-ink-2)] transition-transform ${
            reduceMotion ? 'duration-0' : 'duration-200'
          } ${open ? 'rotate-180' : 'rotate-0'}`}
        />
      </button>

      <div
        style={{
          transition: reduceMotion
            ? 'none'
            : 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
        }}
        className={`grid ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
      >
        <div className="overflow-hidden">
          <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />
          <div className="space-y-5 p-5">{children}</div>
        </div>
      </div>
    </Card>
  );
}

function canonicalizeTab(tab: SettingsTab): CanonicalSection {
  if (tab === 'soulseek') return 'downloads';
  if (tab === 'system') return 'library';
  return tab;
}

function renderTemplatePreview(tpl: string): string {
  const safe = (tpl || '{track} - {title}')
    .replace(/\{track(?::0?(\d+))?\}/gi, (_, pad) => '4'.padStart(pad ? Number(pad) : 2, '0'))
    .replace(/\{disc(?::0?(\d+))?\}/gi, (_, pad) => '1'.padStart(pad ? Number(pad) : 1, '0'))
    .replace(/\{artist\}/gi, 'PinkPantheress')
    .replace(/\{title\}/gi, 'Capable of love')
    .replace(/\{album\}/gi, 'Heaven knows')
    .replace(/\{year\}/gi, '2023');
  return `${safe}.flac`;
}

export function SettingsModal({
  inline = false,
  onSelectSection,
}: {
  inline?: boolean;
  onSelectSection?: (section: SettingsTab) => void;
} = {}) {
  const qc = useQueryClient();
  const effectiveReduceMotion = useEffectiveReduceMotion();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const {
    settingsOpen,
    settingsTab,
    setSettingsTab,
    theme,
    setTheme,
    uiZoom,
    setUiZoom,
    defaultShelfView,
    setDefaultShelfView,
    cardSize,
    setCardSize,
    reduceMotion,
    setReduceMotion,
    liveCoversInPlayer,
    setLiveCoversInPlayer,
    liveCoversOnCards,
    setLiveCoversOnCards,
    animatedArtistBanners,
    setAnimatedArtistBanners,
    dynamicColorMode,
    setDynamicColorMode,
    accentSwatch,
    setAccentSwatch,
    fontScale,
    setFontScale,
    contrastBoost,
    setContrastBoost,
    incognitoListening,
    setIncognitoListening,
    mobileLiveCoversPolicy,
    setMobileLiveCoversPolicy,
    notificationLevel,
    setNotificationLevel,
    resetAppearancePrefs,
    studioTelemetry,
    setStudioTelemetry,
    sidebarExpandOnHover,
    setSidebarExpandOnHover,
    sidebarOrder,
    sidebarHidden,
    setSidebarOrder,
    setSidebarItemVisible,
    resetSidebarCustomization,
    homeSectionOrder,
    homeSectionHidden,
    homeRecentCols,
    adaptiveHomeOrder,
    setHomeSectionOrder,
    setHomeSectionVisible,
    setHomeRecentCols,
    setAdaptiveHomeOrder,
    resetHomeCustomization,
    autoCheckUpdates,
    setAutoCheckUpdates,
    openShortcutsModal,
    openWizardReplay,
    startTour,
    openWhatsNew,
  } = useUiPrefsStore();

  const isOpen = inline || settingsOpen;
  const activeSection = canonicalizeTab(settingsTab);
  const selectSection = (section: CanonicalSection) => {
    setSettingsTab(section);
    onSelectSection?.(section);
  };

  const [settingsSearch, setSettingsSearch] = useState('');
  const restoreInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingRestoreFile, setPendingRestoreFile] = useState<File | null>(null);
  const [restoreRestartNotice, setRestoreRestartNotice] = useState<string[] | null>(null);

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
  const stagingNoticeTimerRef = useRef<number | null>(null);
  const mediaCacheNoticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedNoticeTimerRef.current !== null) window.clearTimeout(savedNoticeTimerRef.current);
      if (stagingNoticeTimerRef.current !== null) window.clearTimeout(stagingNoticeTimerRef.current);
      if (mediaCacheNoticeTimerRef.current !== null) {
        window.clearTimeout(mediaCacheNoticeTimerRef.current);
      }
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
  const { data: pairing } = useQuery({
    queryKey: ['remote-pairing'],
    queryFn: api.getRemotePairing,
    enabled: isOpen && activeSection === 'remote',
  });
  const { data: peers = [], refetch: refetchPeers } = useQuery({
    queryKey: ['peers'],
    queryFn: api.getPeerReputations,
    enabled: isOpen && activeSection === 'downloads',
  });
  const { data: mediaCacheStats, refetch: refetchMediaCacheStats } = useQuery({
    queryKey: ['media-cache-stats'],
    queryFn: api.getMediaCacheStats,
    enabled: isOpen && activeSection === 'appearance',
  });
  const { data: trashStats, refetch: refetchTrashStats } = useQuery({
    queryKey: ['system', 'trash-stats'],
    queryFn: api.getTrashStats,
    enabled: isOpen && activeSection === 'library',
  });

  const {
    checking: updateChecking,
    info: updateInfo,
    stage: updateStage,
    percent: updatePercent,
    installError: updateError,
    checkDesktop: checkUpdate,
    installDesktop: installUpdate,
  } = useUpdaterStore();

  // Text / path inputs (dirty-only inline Save/Discard bar)
  const [libraryPath, setLibraryPath] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [listenPort, setListenPort] = useState(50300);
  const [filenameTemplate, setFilenameTemplate] = useState('{track} - {title}');
  const [remotePublicUrl, setRemotePublicUrl] = useState('');

  // Auto-saved toggles & lists
  const [upnp, setUpnp] = useState(true);
  const [allowLossy, setAllowLossy] = useState(true);
  const [preferHires, setPreferHires] = useState(true);
  const [manualSource, setManualSource] = useState(false);
  const [forensicsMode, setForensicsMode] = useState<'smart' | 'strict'>('smart');
  const [fetchLyricsOnImport, setFetchLyricsOnImport] = useState(true);
  const [maxConcurrent, setMaxConcurrent] = useState(3);
  const [minSpeedKbps, setMinSpeedKbps] = useState(0);
  const [autoClearMins, setAutoClearMins] = useState(0);
  const [excludedShares, setExcludedShares] = useState<string[]>([]);
  const [newShareInput, setNewShareInput] = useState('');
  const [localOnlyFolders, setLocalOnlyFolders] = useState<string[]>([]);
  const [newLocalOnlyInput, setNewLocalOnlyInput] = useState('');
  const [launchAtStartup, setLaunchAtStartup] = useState(false);
  const [minimizeToTray, setMinimizeToTray] = useState(true);
  const [desktopNotif, setDesktopNotif] = useState(true);
  const [remoteAccessEnabled, setRemoteAccessEnabled] = useState(true);
  const [confirmResetSidebarOpen, setConfirmResetSidebarOpen] = useState(false);
  const [confirmResetPeer, setConfirmResetPeer] = useState<string | null>(null);
  const [trashRetentionDays, setTrashRetentionDays] = useState<number>(14);
  const [emptyTrashConfirm, setEmptyTrashConfirm] = useState<'app' | 'legacy' | null>(null);
  const [trashNotice, setTrashNotice] = useState<string | null>(null);
  const [customTitlebar, setCustomTitlebar] = useState(getInitialCustomTitlebar);
  const [appIcon, setAppIcon] = useState('icon1');
  const [liveMediaLocal, setLiveMediaLocal] = useState(true);
  const [liveMediaApple, setLiveMediaApple] = useState(true);
  const [liveMediaYtdlp, setLiveMediaYtdlp] = useState(false);

  const [showToken, setShowToken] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [stagingNotice, setStagingNotice] = useState<string | null>(null);
  const [mediaCacheNotice, setMediaCacheNotice] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<'caddy' | 'code' | 'token' | null>(null);
  const [appVersion, setAppVersion] = useState(APP_VERSION);
  const [peerSearch, setPeerSearch] = useState('');
  const [peerFilter, setPeerFilter] = useState<'cooldown' | 'history'>('cooldown');
  const [expandedReleases, setExpandedReleases] = useState<Set<string>>(
    () => new Set(CHANGELOG_RELEASES[0] ? [CHANGELOG_RELEASES[0].version] : []),
  );

  const toggleReleaseExpanded = (version: string) => {
    setExpandedReleases((prev) => {
      const next = new Set(prev);
      if (next.has(version)) next.delete(version);
      else next.add(version);
      return next;
    });
  };

  const changelogCategoryTone = (cat: string): BadgeTone => {
    switch (cat) {
      case 'Design':
        return 'hires';
      case 'Speed & Engine':
        return 'ok';
      case 'Fixes':
        return 'warn';
      default:
        return 'accent';
    }
  };

  useEffect(() => {
    let alive = true;
    void getAppVersion().then((v) => {
      if (alive && v) setAppVersion(v);
    });
    return () => {
      alive = false;
    };
  }, []);

  const displayVersion = updateInfo?.current_version || appVersion;

  useEffect(() => {
    if (!settings) return;
    setLibraryPath(settings.library_path);
    setUsername(settings.soulseek_username);
    setListenPort(settings.listen_port);
    setUpnp(settings.upnp_enabled);
    setAllowLossy(settings.allow_lossy_fallback);
    setPreferHires(settings.prefer_hires_24bit);
    setManualSource(settings.manual_source_selection);
    setForensicsMode(settings.forensics_mode === 'strict' ? 'strict' : 'smart');
    setFetchLyricsOnImport(settings.fetch_lyrics_on_import ?? true);
    setMaxConcurrent(settings.max_concurrent_downloads ?? 3);
    setMinSpeedKbps(settings.min_peer_speed_kbps ?? 0);
    setAutoClearMins(settings.auto_clear_completed_mins ?? 0);
    setFilenameTemplate(settings.filename_template || '{track} - {title}');
    setExcludedShares(settings.excluded_share_dirs ?? []);
    setLocalOnlyFolders(settings.local_only_folders ?? []);
    setLaunchAtStartup(settings.launch_at_startup);
    setMinimizeToTray(settings.minimize_to_tray_on_close ?? true);
    setDesktopNotif(settings.desktop_notifications_on_import ?? true);
    setRemotePublicUrl(settings.remote_public_url);
    setRemoteAccessEnabled(settings.remote_access_enabled);
    setCustomTitlebar(settings.custom_titlebar ?? true);
    setAppIcon(
      APP_ICON_OPTIONS.some((o) => o.id === settings.app_icon)
        ? settings.app_icon
        : 'icon1',
    );
    setLiveMediaLocal(settings.live_media_local_enabled ?? true);
    setLiveMediaApple(settings.live_media_apple_enabled ?? true);
    setLiveMediaYtdlp(settings.live_media_ytdlp_enabled ?? false);
    setTrashRetentionDays(settings.trash_retention_days ?? 14);
  }, [settings]);

  const effectiveRemoteUrl = (remotePublicUrl || pairing?.url || '').trim().replace(/\/+$/, '');
  const pairingPayload = pairing
    ? JSON.stringify({
        url: effectiveRemoteUrl || `http://127.0.0.1:${pairing.server_port}`,
        token: pairing.token,
      })
    : '';

  useEffect(() => {
    if (!pairingPayload) {
      setQrDataUrl('');
      return;
    }
    let alive = true;
    QRCode.toDataURL(pairingPayload, {
      margin: 1,
      width: 512,
      color: { dark: '#0e0d0c', light: '#ffffff' },
    })
      .then((url) => {
        if (alive) setQrDataUrl(url);
      })
      .catch(() => {
        if (alive) setQrDataUrl('');
      });
    return () => {
      alive = false;
    };
  }, [pairingPayload]);

  const flashSaved = (key: string) => {
    setSavedNotice(key);
    if (savedNoticeTimerRef.current !== null) {
      window.clearTimeout(savedNoticeTimerRef.current);
    }
    savedNoticeTimerRef.current = window.setTimeout(() => {
      savedNoticeTimerRef.current = null;
      setSavedNotice(null);
    }, 2000);
  };

  const patchMut = useMutation({
    mutationFn: (payload: Parameters<typeof api.updateSettings>[0] & { _section?: string }) => {
      const { _section, ...rest } = payload;
      return api.updateSettings(rest);
    },
    onSuccess: (data, vars) => {
      setPassword('');
      flashSaved(vars._section ?? 'general');
      qc.setQueryData(['settings'], data);
      qc.invalidateQueries({ queryKey: ['slskd'] });
      qc.invalidateQueries({ queryKey: ['remote-pairing'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['live-media'] });
    },
  });

  const pauseMut = useMutation({
    mutationFn: () => (slskd?.paused_by_user ? api.resumeSlskd() : api.pauseSlskd()),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['slskd'] }),
  });

  const scanMut = useMutation({
    mutationFn: api.triggerLibraryScan,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['library'] }),
  });

  const pickFolderMut = useMutation({
    mutationFn: api.pickLibraryFolder,
    onSuccess: (res) => {
      if (res.path) {
        setLibraryPath(res.path);
        patchMut.mutate({ library_path: res.path, _section: 'library' });
      }
    },
  });

  const cleanupStagingMut = useMutation({
    mutationFn: api.cleanupStaging,
    onSuccess: (res) => {
      const mb = (res.freed_bytes / (1024 * 1024)).toFixed(1);
      setStagingNotice(`Removed ${res.removed_files} file(s), freed ${mb} MB`);
      if (stagingNoticeTimerRef.current !== null) {
        window.clearTimeout(stagingNoticeTimerRef.current);
      }
      stagingNoticeTimerRef.current = window.setTimeout(() => {
        stagingNoticeTimerRef.current = null;
        setStagingNotice(null);
      }, 4000);
    },
  });

  const emptyTrashMut = useMutation({
    mutationFn: (includeLegacy: boolean) => api.emptyTrash(includeLegacy),
    onSuccess: (res, includeLegacy) => {
      setEmptyTrashConfirm(null);
      qc.invalidateQueries({ queryKey: ['system', 'trash-stats'] });
      void refetchTrashStats();
      const totalFiles = res.removed_files + (includeLegacy ? res.legacy_removed_files : 0);
      const totalBytes = res.freed_bytes + (includeLegacy ? res.legacy_freed_bytes : 0);
      setTrashNotice(
        totalFiles > 0
          ? `Removed ${totalFiles} ${totalFiles === 1 ? 'file' : 'files'}, freed ${formatMediaCacheBytes(totalBytes)}`
          : 'Trash is already empty',
      );
      flashSaved('library');
    },
    onError: (err) => {
      setEmptyTrashConfirm(null);
      setTrashNotice((err as Error).message || 'Could not empty Trash');
    },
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

  const unblockPeerMut = useMutation({
    mutationFn: (user: string) => api.resetPeerReputation(user),
    onSuccess: () => void refetchPeers(),
  });

  const resetAllPeersMut = useMutation({
    mutationFn: (scope: 'cooldown' | 'all') => api.resetAllPeerReputations(scope),
    onSuccess: () => void refetchPeers(),
  });

  const regenTokenMut = useMutation({
    mutationFn: api.regenerateRemoteToken,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['remote-pairing'] }),
  });

  const exportBackupMut = useMutation({
    mutationFn: api.exportSystemBackup,
    onSuccess: ({ blob, filename }) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      pushToast({
        title: 'Backup exported',
        subtitle: filename,
        tone: 'success',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Backup export failed',
        subtitle: err instanceof Error ? err.message : 'Unable to export backup',
        tone: 'error',
      });
    },
  });

  const restoreBackupMut = useMutation({
    mutationFn: (file: File) => api.restoreSystemBackup(file),
    onSuccess: (res) => {
      setPendingRestoreFile(null);
      setRestoreRestartNotice(res.restored_tables);
      qc.invalidateQueries({ queryKey: ['settings'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['stats'] });
      pushToast({
        title: 'Backup restored',
        subtitle: res.requires_restart
          ? 'Restart Crate to finish loading restored settings'
          : 'Restored cleanly',
        tone: 'success',
      });
    },
    onError: (err) => {
      setPendingRestoreFile(null);
      pushToast({
        title: 'Backup restore failed',
        subtitle: err instanceof Error ? err.message : 'Invalid or unreadable .cratebak archive',
        tone: 'error',
      });
    },
  });

  const copyDiagnosticsMut = useMutation({
    mutationFn: api.getSystemDiagnostics,
    onSuccess: async (res) => {
      try {
        await navigator.clipboard.writeText(res.markdown);
        pushToast({
          title: 'Diagnostic report copied',
          subtitle: 'Sanitized Markdown copied to clipboard (zero personal paths or keys)',
          tone: 'success',
        });
      } catch {
        pushToast({
          title: 'Diagnostic report ready',
          subtitle: 'Clipboard write was blocked by browser permissions',
          tone: 'default',
        });
      }
    },
    onError: (err) => {
      pushToast({
        title: 'Could not generate report',
        subtitle: err instanceof Error ? err.message : 'Diagnostics unavailable',
        tone: 'error',
      });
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

  const libraryAdvancedModifiedCount =
    Number(localOnlyFolders.length > 0) +
    Number(launchAtStartup) +
    Number(!minimizeToTray) +
    Number(!desktopNotif);

  const activeCooldownPeers = useMemo(() => peers.filter((p) => p.is_cooled_down), [peers]);

  const downloadsAdvancedModifiedCount =
    Number(filenameTemplate !== '{track} - {title}') +
    Number(excludedShares.length > 0) +
    Number(activeCooldownPeers.length > 0);

  const audioAdvancedModifiedCount =
    Number(!allowLossy) +
    Number(manualSource) +
    Number(forensicsMode !== 'smart');

  const audioModifiedCount =
    Number(incognitoListening !== DEFAULT_PREFS.incognitoListening) +
    Number(!preferHires) +
    audioAdvancedModifiedCount;

  const historyPeers = useMemo(
    () =>
      peers.filter(
        (p) => p.is_cooled_down || p.reject_count > 0 || p.stall_count > 0 || p.fake_count > 0,
      ),
    [peers],
  );
  const visiblePeers = useMemo(() => {
    const base = peerFilter === 'cooldown' ? activeCooldownPeers : historyPeers;
    const q = peerSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((p) => p.username.toLowerCase().includes(q));
  }, [activeCooldownPeers, historyPeers, peerFilter, peerSearch]);

  // Dirty checks for text/path forms ONLY (toggles & dropdowns auto-save)
  const libraryPathDirty = useMemo(() => {
    if (!settings) return false;
    const trimmed = libraryPath.trim();
    return trimmed.length > 0 && trimmed !== (settings.library_path ?? '').trim();
  }, [settings, libraryPath]);

  const soulseekCredsDirty = useMemo(() => {
    if (!settings) return false;
    return (
      username !== (settings.soulseek_username ?? '') ||
      password.length > 0 ||
      listenPort !== settings.listen_port
    );
  }, [settings, username, password, listenPort]);

  const filenameDirty = useMemo(() => {
    if (!settings) return false;
    const savedTpl = settings.filename_template || '{track} - {title}';
    const currentTpl = filenameTemplate.trim() || '{track} - {title}';
    return currentTpl !== savedTpl;
  }, [settings, filenameTemplate]);

  const remoteUrlDirty = useMemo(() => {
    if (!settings) return false;
    return remotePublicUrl.trim() !== (settings.remote_public_url ?? '').trim();
  }, [settings, remotePublicUrl]);

  const copyText = (key: 'caddy' | 'code' | 'token', text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1800);
  };

  if (!isOpen) return null;

  const caddyHost = (() => {
    if (!effectiveRemoteUrl) return 'crate.your-domain.example';
    try {
      return new URL(effectiveRemoteUrl).host || 'crate.your-domain.example';
    } catch {
      return effectiveRemoteUrl.replace(/^https?:\/\//i, '');
    }
  })();

  const caddySnippet = `${caddyHost} {\n    reverse_proxy 127.0.0.1:${settings?.server_port ?? 48120}\n}`;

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

                <div className="divide-y divide-[var(--pd-hairline)]">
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
                </div>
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

                <div className="divide-y divide-[var(--pd-hairline)]">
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
                </div>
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
                          patchMut.mutate({ app_icon: opt.id, _section: 'appearance' });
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

                  <div className="divide-y divide-[var(--pd-hairline)]">
                    {isTauriDesktop() && (
                      <div className="py-2">
                        <ToggleRow
                          title="Custom Titlebar"
                          description="Use Crate's integrated top strip and window controls instead of the OS frame."
                          checked={customTitlebar}
                          onChange={(v) => {
                            setCustomTitlebar(v);
                            patchMut.mutate({ custom_titlebar: v, _section: 'appearance' });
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
                  </div>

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

                  <div className="divide-y divide-[var(--pd-hairline)]">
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
                  </div>

                  <div
                    style={{ borderTop: '1px solid var(--pd-hairline)' }}
                    className="space-y-2 pt-3"
                  >
                    <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Media Sources</p>
                    <div className="divide-y divide-[var(--pd-hairline)]">
                      <div className="py-2">
                        <ToggleRow
                          title="Local Library Media"
                          description="Detect cover.mp4/.webm/.gif and banner.mp4/artist.mp4 inside album and artist folders without modifying library files."
                          checked={liveMediaLocal}
                          onChange={(v) => {
                            setLiveMediaLocal(v);
                            patchMut.mutate({ live_media_local_enabled: v, _section: 'appearance' });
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
                            patchMut.mutate({ live_media_apple_enabled: v, _section: 'appearance' });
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
                            patchMut.mutate({ live_media_ytdlp_enabled: v, _section: 'appearance' });
                          }}
                        />
                      </div>
                    </div>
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
          )}

          {/* 2. SIDEBAR & NAVIGATION */}
          {activeSection === 'sidebar' && (
            <div className="space-y-4">
              <Card padding="lg" className="space-y-2">
                <div>
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Behavior</h2>
                  <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                    Drag the sidebar edge to resize (180–320px), click the edge or press Ctrl+B to collapse.
                  </p>
                </div>
                <ToggleRow
                  title="Expand on hover"
                  description="When collapsed to the slim icon rail, hovering smoothly expands the sidebar as an overlay without shifting page content."
                  checked={sidebarExpandOnHover}
                  onChange={setSidebarExpandOnHover}
                />
              </Card>

              <Card padding="lg" className="space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Sidebar Customization</h2>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      Toggle visibility and reorder navigation items. Changes apply immediately.
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="restart_alt"
                    onClick={() => setConfirmResetSidebarOpen(true)}
                  >
                    Reset Default Order
                  </Button>
                </div>

                <HomeLayoutList<SidebarNavId>
                  items={sidebarOrder.map((id) => ({
                    id,
                    label: SIDEBAR_LABELS[id].label,
                    icon: SIDEBAR_LABELS[id].icon,
                    desc: SIDEBAR_LABELS[id].desc,
                  }))}
                  hiddenIds={sidebarHidden}
                  disabledToggleIds={['home']}
                  onReorder={setSidebarOrder}
                  onToggleVisible={setSidebarItemVisible}
                  toggleAriaContext="in sidebar"
                />
              </Card>

              <Card padding="lg" className="space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Home Layout</h2>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      Customize section order, visibility, and Recently Added column density.
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="restart_alt"
                    onClick={resetHomeCustomization}
                  >
                    Reset Home
                  </Button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 pb-1">
                  <div>
                    <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">
                      Recently Added Density
                    </p>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      Choose grid density for Recently Added on Home.
                    </p>
                  </div>
                  <Segmented<'standard' | 'compact'>
                    size="md"
                    value={homeRecentCols === 'compact' ? 'compact' : 'standard'}
                    onChange={setHomeRecentCols}
                    options={[
                      { value: 'standard', label: 'Standard' },
                      { value: 'compact', label: 'Compact' },
                    ]}
                  />
                </div>

                <ToggleRow
                  title="Adaptive Time-of-Day Order"
                  description="Gently shifts visible shelves for morning discovery, afternoon rotation, and late-night digging."
                  icon="schedule"
                  checked={adaptiveHomeOrder}
                  onChange={setAdaptiveHomeOrder}
                />

                <HomeLayoutList
                  items={homeSectionOrder.map((id) => ({
                    id,
                    label: HOME_SECTION_LABELS[id].label,
                    icon: HOME_SECTION_LABELS[id].icon,
                    desc: HOME_SECTION_LABELS[id].desc,
                  }))}
                  hiddenIds={homeSectionHidden}
                  reorderDisabled={adaptiveHomeOrder}
                  onReorder={setHomeSectionOrder}
                  onToggleVisible={setHomeSectionVisible}
                />
              </Card>
            </div>
          )}

          {/* 3. LIBRARY & FOLDERS */}
          {activeSection === 'library' && (
            <>
              <Card padding="lg">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Music Library Folder</h2>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      Root directory scanned by Crate and shared with Soulseek.
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="refresh"
                    loading={scanMut.isPending}
                    onClick={() => scanMut.mutate()}
                  >
                    Rescan Disk
                  </Button>
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <div className="min-w-[240px] flex-1">
                    <Input
                      size="md"
                      value={libraryPath}
                      onChange={(e) => setLibraryPath(e.target.value)}
                      placeholder="C:\Users\you\Music"
                      className="text-[13px]"
                    />
                  </div>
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

                <div
                  style={{
                    transition: 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel), margin-top var(--pd-dur-decel) var(--pd-ease-decel)',
                  }}
                  className={`grid ${libraryPathDirty ? 'mt-4 grid-rows-[1fr]' : 'mt-0 grid-rows-[0fr]'}`}
                >
                  <div className="overflow-hidden">
                    <div
                      style={{
                        borderRadius: 'var(--r-sm)',
                        backgroundColor: 'var(--pd-surface-3)',
                      }}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
                    >
                      <span className="pd-body-sm text-[var(--pd-ink-1)]">
                        Unsaved library path change
                      </span>
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setLibraryPath(settings?.library_path ?? '')}
                        >
                          Discard
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          icon="save"
                          loading={patchMut.isPending}
                          onClick={() =>
                            patchMut.mutate({ library_path: libraryPath.trim(), _section: 'library' })
                          }
                        >
                          Save Path
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              </Card>

              <Card padding="lg" className="space-y-2">
                <ToggleRow
                  title="Fetch Synced Lyrics on Import"
                  description="Automatically save .lrc lyrics alongside imported lossless tracks."
                  checked={fetchLyricsOnImport}
                  onChange={(v) => {
                    setFetchLyricsOnImport(v);
                    patchMut.mutate({ fetch_lyrics_on_import: v, _section: 'library' });
                  }}
                />
              </Card>

              <Card padding="lg" className="space-y-4" data-testid="settings-trash-card">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Trash &amp; Cleanup</h2>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      Soft-deleted duplicates and replaced files are isolated inside Crate app data, outside your Music folder.
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="delete_sweep"
                    disabled={(trashStats?.file_count ?? 0) === 0 || emptyTrashMut.isPending}
                    loading={emptyTrashMut.isPending && emptyTrashConfirm === 'app'}
                    onClick={() => setEmptyTrashConfirm('app')}
                  >
                    Empty Trash
                  </Button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="pd-body-sm pd-tabular font-medium text-[var(--pd-ink-1)]">
                      {trashStats
                        ? trashStats.file_count === 0
                          ? 'Crate Trash is empty'
                          : `${trashStats.file_count.toLocaleString()} ${trashStats.file_count === 1 ? 'file' : 'files'} · ${formatMediaCacheBytes(trashStats.total_bytes)}`
                        : 'Checking Trash size...'}
                    </p>
                    <p className="pd-caption text-[var(--pd-ink-2)]">
                      {trashNotice ??
                        (trashRetentionDays === 0
                          ? 'Auto-purge is turned off. Files stay until emptied manually.'
                          : `Files older than ${trashRetentionDays} days are purged automatically in the background.`)}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <span className="pd-caption text-[var(--pd-ink-2)]">Auto-purge</span>
                    <Segmented
                      size="sm"
                      aria-label="Trash auto-purge retention"
                      value={String(
                        [7, 14, 30, 0].includes(trashRetentionDays) ? trashRetentionDays : 14,
                      )}
                      onChange={(val) => {
                        const next = Number.parseInt(val, 10);
                        setTrashRetentionDays(next);
                        patchMut.mutate({ trash_retention_days: next, _section: 'library' });
                      }}
                      options={[
                        { value: '7', label: '7 days' },
                        { value: '14', label: '14 days' },
                        { value: '30', label: '30 days' },
                        { value: '0', label: 'Never' },
                      ]}
                    />
                  </div>
                </div>

                {(trashStats?.legacy_file_count ?? 0) > 0 && (
                  <div
                    style={{
                      borderRadius: 'var(--r-sm)',
                      backgroundColor: 'var(--pd-surface-3)',
                    }}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                    data-testid="settings-legacy-trash-banner"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <Icon
                        name="folder_delete"
                        size={18}
                        style={{ color: 'var(--pd-warn)' }}
                        className="mt-0.5 shrink-0"
                      />
                      <div className="min-w-0">
                        <p className="pd-body-sm pd-tabular font-medium text-[var(--pd-ink-1)]">
                          Legacy Music/.trash detected ({trashStats!.legacy_file_count.toLocaleString()}{' '}
                          {trashStats!.legacy_file_count === 1 ? 'file' : 'files'} ·{' '}
                          {formatMediaCacheBytes(trashStats!.legacy_total_bytes)})
                        </p>
                        <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                          Older .trash files left inside your Music folder can be scanned as duplicate tracks by players like Noctis.
                        </p>
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="cleaning_services"
                      loading={emptyTrashMut.isPending && emptyTrashConfirm === 'legacy'}
                      onClick={() => setEmptyTrashConfirm('legacy')}
                    >
                      Clean Legacy Music/.trash
                    </Button>
                  </div>
                )}
              </Card>

              <AdvancedAccordion
                title="Advanced"
                description="Ignored local-only folders, Windows startup & tray behavior, and staging cache cleanup"
                modifiedCount={libraryAdvancedModifiedCount}
                reduceMotion={effectiveReduceMotion}
              >
                <div className="space-y-4">
                  <div>
                    <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
                      Local-Only Ignored Folders
                    </h3>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      Subfolders excluded from missing-track and upgrade hunts (e.g. voice memos, DJ edits).
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="min-w-[200px] flex-1">
                      <Input
                        size="md"
                        value={newLocalOnlyInput}
                        onChange={(e) => setNewLocalOnlyInput(e.target.value)}
                        placeholder="Folder name (e.g. Demos, Podcasts)"
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && newLocalOnlyInput.trim()) {
                            const next = Array.from(
                              new Set([...localOnlyFolders, newLocalOnlyInput.trim()]),
                            );
                            setLocalOnlyFolders(next);
                            setNewLocalOnlyInput('');
                            patchMut.mutate({ local_only_folders: next, _section: 'library' });
                          }
                        }}
                      />
                    </div>
                    <Button
                      size="md"
                      variant="secondary"
                      icon="add"
                      disabled={!newLocalOnlyInput.trim()}
                      onClick={() => {
                        const next = Array.from(
                          new Set([...localOnlyFolders, newLocalOnlyInput.trim()]),
                        );
                        setLocalOnlyFolders(next);
                        setNewLocalOnlyInput('');
                        patchMut.mutate({ local_only_folders: next, _section: 'library' });
                      }}
                    >
                      Add Folder
                    </Button>
                  </div>

                  {localOnlyFolders.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {localOnlyFolders.map((dir) => (
                        <div
                          key={dir}
                          style={{
                            borderRadius: 'var(--r-pill)',
                            backgroundColor: 'var(--pd-surface-3)',
                          }}
                          className="inline-flex h-8 items-center gap-1.5 pl-3 pr-1 text-[var(--pd-ink-1)]"
                        >
                          <span className="pd-caption font-medium">{dir}</span>
                          <IconButton
                            size="sm"
                            variant="ghost"
                            pill
                            icon="close"
                            label={`Remove ${dir}`}
                            onClick={() => {
                              const next = localOnlyFolders.filter((d) => d !== dir);
                              setLocalOnlyFolders(next);
                              patchMut.mutate({ local_only_folders: next, _section: 'library' });
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />

                <div className="space-y-3">
                  <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
                    Desktop &amp; Maintenance
                  </h3>
                  <div className="divide-y divide-[var(--pd-hairline)]">
                    <div className="py-2">
                      <ToggleRow
                        title="Launch Crate at Startup"
                        description="Start in the background when you sign in to Windows."
                        checked={launchAtStartup}
                        onChange={(v) => {
                          setLaunchAtStartup(v);
                          patchMut.mutate({ launch_at_startup: v, _section: 'library' });
                        }}
                      />
                    </div>
                    <div className="py-2">
                      <ToggleRow
                        title="Minimize to System Tray on Close"
                        description="Keep downloads running quietly in the tray when closing the window."
                        checked={minimizeToTray}
                        onChange={(v) => {
                          setMinimizeToTray(v);
                          patchMut.mutate({ minimize_to_tray_on_close: v, _section: 'library' });
                        }}
                      />
                    </div>
                    <div className="py-2">
                      <ToggleRow
                        title="Desktop Notifications on Import"
                        description="Show a subtle OS toast when a track or album finishes importing."
                        checked={desktopNotif}
                        onChange={(v) => {
                          setDesktopNotif(v);
                          patchMut.mutate({
                            desktop_notifications_on_import: v,
                            _section: 'library',
                          });
                        }}
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                    <div>
                      <p className="pd-body-sm font-medium text-[var(--pd-ink-1)]">Staging Cache</p>
                      <p className="pd-caption text-[var(--pd-ink-2)]">
                        {stagingNotice ?? 'Clear leftover temporary files from cancelled transfers.'}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="cleaning_services"
                      loading={cleanupStagingMut.isPending}
                      onClick={() => cleanupStagingMut.mutate()}
                    >
                      Clean Staging
                    </Button>
                  </div>
                </div>
              </AdvancedAccordion>
            </>
          )}

          {/* 4. DOWNLOADS & SOULSEEK */}
          {activeSection === 'downloads' && (
            <>
              <Card padding="lg" className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Soulseek Connection</h2>
                    <Badge
                      tone={
                        slskd?.logged_in
                          ? 'ok'
                          : slskd?.paused_by_user
                            ? 'warn'
                            : slskd?.error
                              ? 'err'
                              : 'neutral'
                      }
                    >
                      {slskd?.logged_in
                        ? 'Online'
                        : slskd?.paused_by_user
                          ? 'Paused'
                          : slskd?.error
                            ? 'Error'
                            : 'Offline'}
                    </Badge>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={slskd?.paused_by_user ? 'play_arrow' : 'pause'}
                    loading={pauseMut.isPending}
                    onClick={() => pauseMut.mutate()}
                  >
                    {slskd?.paused_by_user ? 'Resume Soulseek' : 'Pause for Nicotine+'}
                  </Button>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div className="min-w-0">
                    <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">Soulseek Username</p>
                    <Input
                      size="md"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder="username"
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">
                      Password (leave blank to keep)
                    </p>
                    <Input
                      size="md"
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="pd-caption mb-1.5 flex items-center gap-1.5 text-[var(--pd-ink-2)]">
                      <span>Listen Port</span>
                      <ModifiedDot modified={listenPort !== 50300} />
                    </p>
                    <Input
                      size="md"
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={5}
                      value={String(listenPort)}
                      onChange={(e) => {
                        const digits = e.target.value.replace(/\D+/g, '');
                        const parsed = digits ? Number.parseInt(digits, 10) : 0;
                        setListenPort(Math.min(65535, parsed));
                      }}
                      onBlur={() => {
                        if (listenPort < 1024 || listenPort > 65535) {
                          setListenPort(50300);
                        }
                      }}
                    />
                  </div>
                </div>

                <div
                  style={{
                    transition: 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
                  }}
                  className={`grid ${soulseekCredsDirty ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
                >
                  <div className="overflow-hidden">
                    <div
                      style={{
                        borderRadius: 'var(--r-sm)',
                        backgroundColor: 'var(--pd-surface-3)',
                      }}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
                    >
                      <span className="pd-body-sm text-[var(--pd-ink-1)]">
                        Unsaved Soulseek connection changes
                      </span>
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            setUsername(settings?.soulseek_username ?? '');
                            setPassword('');
                            setListenPort(settings?.listen_port ?? 50300);
                          }}
                        >
                          Discard
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          icon="save"
                          loading={patchMut.isPending}
                          onClick={() =>
                            patchMut.mutate({
                              soulseek_username: username.trim(),
                              ...(password ? { soulseek_password: password } : {}),
                              listen_port: listenPort,
                              _section: 'downloads',
                            })
                          }
                        >
                          Save &amp; Reconnect
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="pt-1">
                  <ToggleRow
                    title="UPnP Automatic Port Forwarding"
                    description={
                      <span className="inline-flex items-center gap-1.5">
                        <span>Open your Soulseek listen port automatically on supported routers.</span>
                        <ModifiedDot modified={!upnp} />
                      </span>
                    }
                    checked={upnp}
                    onChange={(v) => {
                      setUpnp(v);
                      patchMut.mutate({ upnp_enabled: v, _section: 'downloads' });
                    }}
                  />
                </div>
              </Card>

              <Card padding="lg" className="space-y-4">
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Queue &amp; Limits</h2>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div className="min-w-0">
                    <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">
                      Max Concurrent Downloads
                    </p>
                    <Select
                      size="md"
                      className="w-full"
                      value={String(maxConcurrent)}
                      onChange={(v) => {
                        const n = Number(v);
                        setMaxConcurrent(n);
                        patchMut.mutate({ max_concurrent_downloads: n, _section: 'downloads' });
                      }}
                      options={[1, 2, 3, 4, 5, 6].map((n) => ({
                        value: String(n),
                        label: `${n} simultaneous`,
                      }))}
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">Min Peer Speed</p>
                    <Select
                      size="md"
                      className="w-full"
                      value={String(minSpeedKbps)}
                      onChange={(v) => {
                        const n = Number(v);
                        setMinSpeedKbps(n);
                        patchMut.mutate({ min_peer_speed_kbps: n, _section: 'downloads' });
                      }}
                      options={[
                        { value: '0', label: 'No minimum' },
                        { value: '100', label: '100 KB/s+' },
                        { value: '250', label: '250 KB/s+' },
                        { value: '500', label: '500 KB/s+' },
                        { value: '1000', label: '1 MB/s+' },
                      ]}
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">
                      Auto-Clear Completed
                    </p>
                    <Select
                      size="md"
                      className="w-full"
                      value={String(autoClearMins)}
                      onChange={(v) => {
                        const n = Number(v);
                        setAutoClearMins(n);
                        patchMut.mutate({ auto_clear_completed_mins: n, _section: 'downloads' });
                      }}
                      options={AUTO_CLEAR_OPTIONS}
                    />
                  </div>
                </div>
              </Card>

              {/* Collapsible 16px Advanced Accordion (Downloads & Soulseek) */}
              <AdvancedAccordion
                title="Advanced"
                description="Filename templates, excluded upload share folders, and peer cooldown reputation"
                modifiedCount={downloadsAdvancedModifiedCount}
                reduceMotion={effectiveReduceMotion}
              >
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Filename Template</p>
                    <span className="pd-caption text-[var(--pd-ink-3)]">
                      Preview: {renderTemplatePreview(filenameTemplate)}
                    </span>
                  </div>
                  <Input
                    size="md"
                    value={filenameTemplate}
                    onChange={(e) => setFilenameTemplate(e.target.value)}
                    placeholder="{track} - {title}"
                  />
                  <div className="flex flex-wrap gap-1.5">
                    {FILENAME_PRESETS.map((p) => (
                      <Button
                        key={p.value}
                        size="sm"
                        variant={filenameTemplate === p.value ? 'secondary' : 'ghost'}
                        onClick={() => setFilenameTemplate(p.value)}
                      >
                        {p.label}
                      </Button>
                    ))}
                  </div>

                  <div
                    style={{
                      transition: effectiveReduceMotion
                        ? 'none'
                        : 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
                    }}
                    className={`grid ${filenameDirty ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
                  >
                    <div className="overflow-hidden">
                      <div
                        style={{
                          borderRadius: 'var(--r-sm)',
                          backgroundColor: 'var(--pd-surface-3)',
                        }}
                        className="mt-2 flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
                      >
                        <span className="pd-body-sm text-[var(--pd-ink-1)]">
                          Unsaved filename template
                        </span>
                        <div className="flex items-center gap-2">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              setFilenameTemplate(settings?.filename_template || '{track} - {title}')
                            }
                          >
                            Discard
                          </Button>
                          <Button
                            size="sm"
                            variant="primary"
                            icon="save"
                            loading={patchMut.isPending}
                            onClick={() =>
                              patchMut.mutate({
                                filename_template: filenameTemplate.trim() || '{track} - {title}',
                                _section: 'downloads',
                              })
                            }
                          >
                            Save Template
                          </Button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />

                <div className="space-y-4">
                  <div>
                    <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
                      Excluded Share Folders
                    </h3>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      Subfolders kept private from Soulseek uploads.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="min-w-[200px] flex-1">
                      <Input
                        size="md"
                        value={newShareInput}
                        onChange={(e) => setNewShareInput(e.target.value)}
                        placeholder="Folder name to exclude from sharing"
                      />
                    </div>
                    <Button
                      size="md"
                      variant="secondary"
                      icon="add"
                      disabled={!newShareInput.trim()}
                      onClick={() => {
                        const next = Array.from(new Set([...excludedShares, newShareInput.trim()]));
                        setExcludedShares(next);
                        setNewShareInput('');
                        patchMut.mutate({ excluded_share_dirs: next, _section: 'downloads' });
                      }}
                    >
                      Exclude
                    </Button>
                  </div>
                  {excludedShares.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {excludedShares.map((dir) => (
                        <div
                          key={dir}
                          style={{
                            borderRadius: 'var(--r-pill)',
                            backgroundColor: 'var(--pd-surface-3)',
                          }}
                          className="inline-flex h-8 items-center gap-1.5 pl-3 pr-1 text-[var(--pd-ink-1)]"
                        >
                          <span className="pd-caption font-medium">{dir}</span>
                          <IconButton
                            size="sm"
                            variant="ghost"
                            pill
                            icon="close"
                            label={`Remove ${dir}`}
                            onClick={() => {
                              const next = excludedShares.filter((d) => d !== dir);
                              setExcludedShares(next);
                              patchMut.mutate({ excluded_share_dirs: next, _section: 'downloads' });
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />

                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
                        Peer Reputation
                      </h3>
                      <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                        Peers automatically cooled down after stalls, rejections, or failed FFT checks.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Segmented<'cooldown' | 'history'>
                        size="sm"
                        value={peerFilter}
                        onChange={setPeerFilter}
                        options={[
                          { value: 'cooldown', label: 'Cooled Down', badge: activeCooldownPeers.length },
                          { value: 'history', label: 'All Flagged', badge: historyPeers.length },
                        ]}
                      />
                      {activeCooldownPeers.length > 0 && (
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={resetAllPeersMut.isPending}
                          onClick={() => resetAllPeersMut.mutate('cooldown')}
                        >
                          Unblock All
                        </Button>
                      )}
                    </div>
                  </div>

                  {historyPeers.length > 0 && (
                    <SearchInput
                      size="sm"
                      value={peerSearch}
                      onValueChange={setPeerSearch}
                      placeholder="Filter peer username…"
                      className="max-w-xs"
                    />
                  )}

                  {visiblePeers.length === 0 ? (
                    <EmptyState
                      icon="verified_user"
                      title="No peers in cooldown"
                      description="All Soulseek peers are currently eligible for downloads."
                    />
                  ) : (
                    <div className="max-h-60 divide-y divide-[var(--pd-hairline)] overflow-y-auto">
                      {visiblePeers.map((p) => (
                        <div
                          key={p.username}
                          className="flex items-center justify-between gap-3 py-2.5"
                        >
                          <div className="min-w-0">
                            <p className="selectable pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                              {p.username}
                            </p>
                            <p className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                              {p.reject_count} rejects · {p.stall_count} stalls · {p.fake_count} fakes
                              {studioTelemetry && p.avg_speed_bps > 0 ? ` · ${formatSpeed(p.avg_speed_bps)}` : ''}
                            </p>
                          </div>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => setConfirmResetPeer(p.username)}
                          >
                            Reset
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </AdvancedAccordion>
            </>
          )}

          {/* 4B. INTEGRATIONS & KEYS */}
          {activeSection === 'integrations' && <ByokIntegrationsSection />}

          {/* 5. PHONE & REMOTE */}
          {activeSection === 'remote' && (
            <Card padding="lg" className="space-y-5">
              <div>
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Android Companion &amp; Remote Access</h2>
                <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                  Pair your Android phone to dig, queue downloads, and monitor your PC from anywhere.
                </p>
              </div>

              <ToggleRow
                title="Enable Remote Companion API"
                description="Allow paired mobile devices to connect to this PC over LAN or reverse proxy."
                checked={remoteAccessEnabled}
                onChange={(v) => {
                  setRemoteAccessEnabled(v);
                  patchMut.mutate({ remote_access_enabled: v, _section: 'remote' });
                }}
              />

              <div className="space-y-2">
                <p className="pd-caption text-[var(--pd-ink-2)]">
                  Public HTTPS URL (optional, for away-from-home access via Caddy / Tailscale)
                </p>
                <Input
                  size="md"
                  value={remotePublicUrl}
                  onChange={(e) => setRemotePublicUrl(e.target.value)}
                  placeholder="https://crate.yourdomain.com"
                />
                <div
                  style={{
                    transition: 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
                  }}
                  className={`grid ${remoteUrlDirty ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
                >
                  <div className="overflow-hidden">
                    <div
                      style={{
                        borderRadius: 'var(--r-sm)',
                        backgroundColor: 'var(--pd-surface-3)',
                      }}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
                    >
                      <span className="pd-body-sm text-[var(--pd-ink-1)]">
                        Unsaved public URL
                      </span>
                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setRemotePublicUrl(settings?.remote_public_url ?? '')}
                        >
                          Discard
                        </Button>
                        <Button
                          size="sm"
                          variant="primary"
                          icon="save"
                          loading={patchMut.isPending}
                          onClick={() =>
                            patchMut.mutate({
                              remote_public_url: remotePublicUrl.trim(),
                              _section: 'remote',
                            })
                          }
                        >
                          Save URL
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {pairing && (
                <div className="flex flex-col items-start gap-5 pt-2 md:flex-row md:items-center">
                  <div
                    style={{ borderRadius: 'var(--r-lg)' }}
                    className="aspect-square w-[220px] shrink-0 overflow-hidden bg-white p-3 md:w-[276px]"
                  >
                    {qrDataUrl && (
                      <img
                        src={qrDataUrl}
                        alt="Remote pairing QR code"
                        className="block h-full w-full"
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1 space-y-4">
                    <div>
                      <p className="pd-caption text-[var(--pd-ink-2)]">Pairing URL</p>
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <code className="selectable pd-caption rounded-lg bg-[var(--pd-surface-3)] px-3 py-1.5 text-[var(--pd-ink-1)]">
                          {effectiveRemoteUrl || `http://127.0.0.1:${pairing.server_port}`}
                        </code>
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={copiedKey === 'code' ? 'check' : 'content_copy'}
                          onClick={() =>
                            copyText(
                              'code',
                              effectiveRemoteUrl || `http://127.0.0.1:${pairing.server_port}`,
                            )
                          }
                        >
                          {copiedKey === 'code' ? 'Copied' : 'Copy'}
                        </Button>
                      </div>
                    </div>

                    <div>
                      <p className="pd-caption text-[var(--pd-ink-2)]">Bearer Token</p>
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <code className="selectable pd-caption rounded-lg bg-[var(--pd-surface-3)] px-3 py-1.5 text-[var(--pd-ink-1)]">
                          {showToken ? pairing.token : '••••••••••••••••••••••••'}
                        </code>
                        <IconButton
                          size="sm"
                          variant="secondary"
                          icon={showToken ? 'visibility_off' : 'visibility'}
                          label={showToken ? 'Hide token' : 'Show token'}
                          onClick={() => setShowToken((v) => !v)}
                        />
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={copiedKey === 'token' ? 'check' : 'content_copy'}
                          onClick={() => copyText('token', pairing.token)}
                        >
                          {copiedKey === 'token' ? 'Copied' : 'Copy'}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="refresh"
                          loading={regenTokenMut.isPending}
                          onClick={() => regenTokenMut.mutate()}
                        >
                          Regenerate
                        </Button>
                      </div>
                    </div>

                    <div>
                      <div className="flex items-center justify-between">
                        <p className="pd-caption text-[var(--pd-ink-2)]">Caddyfile Snippet</p>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={copiedKey === 'caddy' ? 'check' : 'content_copy'}
                          onClick={() => copyText('caddy', caddySnippet)}
                        >
                          {copiedKey === 'caddy' ? 'Copied' : 'Copy'}
                        </Button>
                      </div>
                      <pre
                        style={{
                          fontFamily: 'var(--pd-font-ui)',
                          borderRadius: 'var(--r-sm)',
                        }}
                        className="selectable pd-tabular mt-1 overflow-x-auto bg-[var(--pd-surface-3)] p-3 text-[12px] text-[var(--pd-ink-1)]"
                      >
                        {caddySnippet}
                      </pre>
                    </div>
                  </div>
                </div>
              )}
            </Card>
          )}

          {/* 6. AUDIO & STUDIO */}
          {activeSection === 'audio' && (
            <div className="space-y-5">
              <Card
                padding="lg"
                style={
                  incognitoListening
                    ? { boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--pd-ink-2) 34%, transparent)' }
                    : undefined
                }
                className="space-y-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                        Playback Privacy &amp; Audio Quality
                      </h2>
                      {incognitoListening && (
                        <Badge tone="neutral" icon="visibility_off">
                          Incognito Active
                        </Badge>
                      )}
                    </div>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      Pause listening tracking quietly and set lossless quality priorities.
                    </p>
                  </div>
                  {audioModifiedCount > 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="restart_alt"
                      onClick={() => {
                        setIncognitoListening(false);
                        setPreferHires(true);
                        setAllowLossy(true);
                        setManualSource(false);
                        setForensicsMode('smart');
                        patchMut.mutate({
                          prefer_hires_24bit: true,
                          allow_lossy_fallback: true,
                          manual_source_selection: false,
                          forensics_mode: 'smart',
                          _section: 'audio',
                        });
                      }}
                    >
                      Reset to Default
                    </Button>
                  )}
                </div>

                <div className="divide-y divide-[var(--pd-hairline)]">
                  <div className="py-2">
                    <ToggleRow
                      title="Incognito Listening"
                      icon="visibility_off"
                      description={
                        <span className="inline-flex items-center gap-1.5">
                          <span>
                            Pause scrobbling and local Collector Stats recording. Displays a subtle pulsing ghost icon in the Mini Player while active.
                          </span>
                          <ModifiedDot modified={incognitoListening} />
                        </span>
                      }
                      checked={incognitoListening}
                      onChange={setIncognitoListening}
                    />
                  </div>
                  <div className="py-2">
                    <ToggleRow
                      title="Prefer 24-Bit Hi-Res Masters"
                      description={
                        <span className="inline-flex items-center gap-1.5">
                          <span>
                            Rank verified 24-bit FLAC releases above 16-bit CD rips when available.
                          </span>
                          <ModifiedDot modified={!preferHires} />
                        </span>
                      }
                      checked={preferHires}
                      onChange={(v) => {
                        setPreferHires(v);
                        patchMut.mutate({ prefer_hires_24bit: v, _section: 'audio' });
                      }}
                    />
                  </div>
                </div>
              </Card>

              <Card padding="lg">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    <span
                      style={{
                        borderRadius: 'var(--r-sm)',
                        backgroundColor: 'var(--pd-surface-3)',
                      }}
                      className="flex h-10 w-10 shrink-0 items-center justify-center text-[var(--pd-ink-1)]"
                    >
                      <Icon name="keyboard" size={20} />
                    </span>
                    <div>
                      <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Keyboard Shortcuts</h2>
                      <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                        Press <span className="font-semibold text-[var(--pd-ink-1)]">?</span> anywhere outside text inputs to open the full shortcut sheet.
                      </p>
                    </div>
                  </div>
                  <Button
                    size="md"
                    variant="secondary"
                    icon="keyboard"
                    onClick={openShortcutsModal}
                  >
                    View Shortcuts
                  </Button>
                </div>
              </Card>

              <AdvancedAccordion
                title="Advanced"
                description="Lossy fallback rules, manual candidate picker, and FFT forensics strictness"
                modifiedCount={audioAdvancedModifiedCount}
                reduceMotion={effectiveReduceMotion}
              >
                <div className="divide-y divide-[var(--pd-hairline)]">
                  <div className="py-2">
                    <ToggleRow
                      title="Allow Lossy Fallback (320k MP3)"
                      description={
                        <span className="inline-flex items-center gap-1.5">
                          <span>
                            Fall back to high-bitrate MP3 only when zero lossless peers exist.
                          </span>
                          <ModifiedDot modified={!allowLossy} />
                        </span>
                      }
                      checked={allowLossy}
                      onChange={(v) => {
                        setAllowLossy(v);
                        patchMut.mutate({ allow_lossy_fallback: v, _section: 'audio' });
                      }}
                    />
                  </div>
                  <div className="py-2">
                    <ToggleRow
                      title="Manual Source Selection"
                      description={
                        <span className="inline-flex items-center gap-1.5">
                          <span>
                            Always open the Soulseek candidate picker before starting a download.
                          </span>
                          <ModifiedDot modified={manualSource} />
                        </span>
                      }
                      checked={manualSource}
                      onChange={(v) => {
                        setManualSource(v);
                        patchMut.mutate({ manual_source_selection: v, _section: 'audio' });
                      }}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">
                        FFT Forensics Strictness
                      </p>
                      <ModifiedDot modified={forensicsMode !== 'smart'} />
                    </div>
                    <p className="pd-caption text-[var(--pd-ink-2)]">
                      Smart mode allows warm vintage masters; Strict flags any shelf below 19 kHz.
                    </p>
                  </div>
                  <Segmented<'smart' | 'strict'>
                    size="md"
                    value={forensicsMode}
                    onChange={(v) => {
                      setForensicsMode(v);
                      patchMut.mutate({ forensics_mode: v, _section: 'audio' });
                    }}
                    options={[
                      { value: 'smart', label: 'Smart' },
                      { value: 'strict', label: 'Strict' },
                    ]}
                  />
                </div>
              </AdvancedAccordion>
            </div>
          )}

          {/* 7. ABOUT & UPDATES */}
          {activeSection === 'updates' && (
            <div className="space-y-5">
              <Card padding="lg" className="space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-3.5">
                    <span className="block h-12 w-12 shrink-0 overflow-hidden rounded-[22%] shadow-sm">
                      <img
                        src={`/app-icons/${appIcon}.png`}
                        alt="Crate"
                        className="h-full w-full scale-[1.04] object-cover"
                      />
                    </span>
                    <div>
                      <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Crate Desktop</h2>
                      <p className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                        Version {displayVersion} · Platter Dynamic 1
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="md"
                      variant="secondary"
                      icon="refresh"
                      loading={updateChecking}
                      onClick={() => void checkUpdate()}
                    >
                      Check for Updates
                    </Button>
                    {updateInfo?.available && (
                      <Button
                        size="md"
                        variant="primary"
                        icon="upgrade"
                        loading={updateStage === 'downloading' || updateStage === 'installing'}
                        onClick={() => void installUpdate()}
                      >
                        {updateStage === 'downloading'
                          ? `Downloading ${Math.max(0, Math.min(100, Math.round(updatePercent || 0)))}%`
                          : `Install v${updateInfo.version}`}
                      </Button>
                    )}
                  </div>
                </div>

                {updateError && (
                  <p className="selectable pd-caption text-[var(--pd-err)]">{updateError}</p>
                )}

                <ToggleRow
                  title="Check for Updates Automatically"
                  description="Quietly check GitHub Releases on launch and show a pill when a new version is ready."
                  checked={autoCheckUpdates}
                  onChange={setAutoCheckUpdates}
                />

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="auto_awesome"
                    onClick={() => openWhatsNew()}
                  >
                    What&apos;s New
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="rocket_launch"
                    onClick={() => openWizardReplay()}
                  >
                    Replay Setup
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="help"
                    onClick={() => startTour(0)}
                  >
                    Replay Quick Tour
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="open_in_new"
                    onClick={() => void openExternalUrl(`https://github.com/${GITHUB_REPO}`)}
                  >
                    GitHub Repository
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="bug_report"
                    onClick={() =>
                      void openExternalUrl(`https://github.com/${GITHUB_REPO}/issues`)
                    }
                  >
                    Issues
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="forum"
                    onClick={() => void openExternalUrl('https://discord.gg/xnfAFuZFQu')}
                  >
                    Join Discord
                  </Button>
                </div>
              </Card>

              {/* Portable .cratebak Backup & Sanitized Diagnostics */}
              <Card padding="lg" className="space-y-4">
                <div>
                  <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">
                    Backup &amp; Diagnostics
                  </h3>
                  <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                    Export portable configuration and stats archives or copy a strictly sanitized Markdown diagnostic report.
                  </p>
                </div>

                <input
                  ref={restoreInputRef}
                  type="file"
                  accept=".cratebak,.zip"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    e.target.value = '';
                    if (file) setPendingRestoreFile(file);
                  }}
                />

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="md"
                    variant="secondary"
                    icon="download"
                    loading={exportBackupMut.isPending}
                    onClick={() => exportBackupMut.mutate()}
                  >
                    Export Backup (.cratebak)
                  </Button>
                  <Button
                    size="md"
                    variant="secondary"
                    icon="upload"
                    loading={restoreBackupMut.isPending}
                    onClick={() => restoreInputRef.current?.click()}
                  >
                    Restore Backup (.cratebak)
                  </Button>
                  <Button
                    size="md"
                    variant="secondary"
                    icon="content_copy"
                    loading={copyDiagnosticsMut.isPending}
                    onClick={() => copyDiagnosticsMut.mutate()}
                  >
                    Copy Diagnostic Report
                  </Button>
                </div>

                {restoreRestartNotice && (
                  <div
                    style={{
                      borderRadius: 'var(--r-lg)',
                      backgroundColor: 'color-mix(in srgb, var(--pd-ok) 12%, transparent)',
                      border: '1px solid color-mix(in srgb, var(--pd-ok) 28%, transparent)',
                    }}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
                  >
                    <div className="flex items-center gap-2.5 text-[var(--pd-ok)]">
                      <Icon name="restart_alt" size={18} filled />
                      <p className="pd-caption font-medium">
                        Backup restored ({restoreRestartNotice.join(', ')}). Restart Crate to apply all restored data cleanly.
                      </p>
                    </div>
                  </div>
                )}
              </Card>

              <Card padding="lg" className="space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div>
                    <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">What&apos;s New</h3>
                    <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                      Release history and highlights across Crate versions.
                    </p>
                  </div>
                  <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
                    v{displayVersion}
                  </span>
                </div>

                <div className="divide-y divide-[var(--pd-hairline)]">
                  {CHANGELOG_RELEASES.map((rel, index) => {
                    const isLatest = index === 0;
                    const expanded = expandedReleases.has(rel.version);
                    return (
                      <div key={rel.version} className="py-3 first:pt-0 last:pb-0">
                        <button
                          type="button"
                          aria-expanded={expanded}
                          onClick={() => toggleReleaseExpanded(rel.version)}
                          style={{ borderRadius: 'var(--r-sm)' }}
                          className="group -mx-2 flex w-[calc(100%+16px)] cursor-pointer items-center justify-between gap-3 px-2 py-1.5 text-left transition-colors hover:bg-[var(--pd-surface-3)]/50"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <Badge tone={isLatest ? 'accent' : 'neutral'}>v{rel.version}</Badge>
                            <span className="pd-body-md min-w-0 truncate font-semibold text-[var(--pd-ink-1)]">
                              {rel.headline}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
                              {rel.date}
                            </span>
                            <Icon
                              name="expand_more"
                              size={18}
                              className={`text-[var(--pd-ink-3)] transition-transform duration-200 ${
                                expanded ? 'rotate-180' : ''
                              }`}
                            />
                          </div>
                        </button>

                        {expanded && (
                          <div className="mt-3 space-y-4 pl-0.5">
                            <p className="pd-body-sm text-[var(--pd-ink-2)]">{rel.summary}</p>
                            <div className="space-y-3">
                              {rel.sections.map((sec) => (
                                <div key={sec.category} className="space-y-1.5">
                                  <Badge tone={changelogCategoryTone(sec.category)}>
                                    {sec.category}
                                  </Badge>
                                  <ul className="space-y-1.5 pl-1">
                                    {sec.items.map((item, idx) => (
                                      <li
                                        key={idx}
                                        className="pd-body-sm flex items-start gap-2.5 text-[var(--pd-ink-1)]"
                                      >
                                        <span
                                          style={{ backgroundColor: 'var(--pd-accent)' }}
                                          className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full opacity-80"
                                        />
                                        <span>{item}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </Card>
            </div>
          )}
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

      <ConfirmModal
        open={pendingRestoreFile !== null}
        onClose={() => setPendingRestoreFile(null)}
        onConfirm={() => {
          if (pendingRestoreFile) restoreBackupMut.mutate(pendingRestoreFile);
        }}
        title="Restore backup archive?"
        description={
          pendingRestoreFile
            ? `This replaces your local Crate settings, genre aliases, and telemetry history with "${pendingRestoreFile.name}". A restart will be required afterwards.`
            : 'Restore selected .cratebak archive?'
        }
        confirmLabel="Restore Backup"
        danger
        loading={restoreBackupMut.isPending}
      />

      <ConfirmModal
        open={confirmResetPeer !== null}
        onClose={() => setConfirmResetPeer(null)}
        onConfirm={() => {
          const peer = confirmResetPeer;
          setConfirmResetPeer(null);
          if (peer) unblockPeerMut.mutate(peer);
        }}
        title={confirmResetPeer ? `Reset reputation for ${confirmResetPeer}?` : 'Reset peer?'}
        description="This clears any cooldown or failure history recorded for this Soulseek peer."
        confirmLabel="Reset Peer"
        loading={unblockPeerMut.isPending}
      />

      <ConfirmModal
        open={emptyTrashConfirm !== null}
        onClose={() => setEmptyTrashConfirm(null)}
        onConfirm={() => {
          const includeLegacy = emptyTrashConfirm === 'legacy';
          emptyTrashMut.mutate(includeLegacy);
        }}
        title={
          emptyTrashConfirm === 'legacy'
            ? 'Empty Trash and clean legacy Music/.trash?'
            : 'Empty Crate Trash?'
        }
        description={
          emptyTrashConfirm === 'legacy'
            ? 'This permanently removes files in Crate Trash and the legacy .trash folder inside your Music directory. Active tracks and lyrics in your library are never touched.'
            : 'This permanently removes files inside Crate Trash and clears matching undo entries. Active tracks and lyrics in your library are never touched.'
        }
        confirmLabel={emptyTrashConfirm === 'legacy' ? 'Clean Legacy & Empty' : 'Empty Trash'}
        danger
        loading={emptyTrashMut.isPending}
      />
    </div>
  );
}
