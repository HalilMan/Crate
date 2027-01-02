import { useState, type ReactNode } from 'react';
import type { api } from '../../api/client';
import type { HomeSectionId, SettingsTab, SidebarNavId } from '../../state/uiPrefs';
import { Badge, Card, Icon } from '../../ui';

export const APP_ICON_OPTIONS = [
  { id: 'icon1', label: 'Classic Crimson', src: '/app-icons/icon1.png' },
  { id: 'icon2', label: 'Obsidian Silver', src: '/app-icons/icon2.png' },
  { id: 'icon3', label: 'Bone & Oxblood', src: '/app-icons/icon3.png' },
  { id: 'icon4', label: 'Aubergine', src: '/app-icons/icon4.png' },
] as const;

export const FILENAME_PRESETS = [
  { label: '01 - Track Title', value: '{track} - {title}' },
  { label: 'Artist - Track Title', value: '{artist} - {title}' },
  { label: '01 Track Title', value: '{track} {title}' },
  { label: 'Track Title only', value: '{title}' },
];

export const AUTO_CLEAR_OPTIONS = [
  { value: '0', label: 'Never (Keep all)' },
  { value: '30', label: 'After 30 minutes' },
  { value: '120', label: 'After 2 hours' },
  { value: '1440', label: 'After 24 hours' },
];

export const SIDEBAR_LABELS: Record<SidebarNavId, { label: string; icon: string; desc: string }> = {
  home: { label: 'Home', icon: 'home', desc: 'Highlights rail, recently added, and quick actions' },
  search: { label: 'Search', icon: 'search', desc: 'Catalog search, playlist import, and Soulseek' },
  library: { label: 'Library', icon: 'library_music', desc: 'Your local albums and artists' },
  wanted: { label: 'Wanted', icon: 'playlist_add', desc: 'Missing tracks and new drops from followed artists' },
  mastering: { label: 'Mastering', icon: 'graphic_eq', desc: 'FFT forensics and lossless upgrade hunt' },
  stats: { label: 'Stats', icon: 'monitoring', desc: 'Listening clock, mastering profile, and Crate Wrapped' },
  downloads: { label: 'Downloads', icon: 'download', desc: 'Live transfer queue and completed imports' },
};

export const HOME_SECTION_LABELS: Record<HomeSectionId, { label: string; icon: string; desc: string }> = {
  highlights: { label: 'Highlights', icon: 'auto_awesome', desc: 'Editorial spotlight cards from your library and drops' },
  recent: { label: 'Recently Added', icon: 'album', desc: 'Your newest albums on disk' },
  recommended: { label: 'Recommended For You', icon: 'explore', desc: 'Personalized discovery from your listening & library' },
  finish: { label: 'Finish These Records', icon: 'library_add_check', desc: 'Incomplete albums and discography gaps to complete' },
  drops: { label: 'New Drops', icon: 'podcasts', desc: 'Recent releases from followed artists' },
  imports: { label: 'Recent Imports', icon: 'verified', desc: 'Latest verified downloads' },
};

export type CanonicalSection =
  | 'appearance'
  | 'sidebar'
  | 'library'
  | 'downloads'
  | 'integrations'
  | 'remote'
  | 'audio'
  | 'updates';

export const SETTINGS_CATEGORIES: Array<{ id: CanonicalSection; label: string; icon: string }> = [
  { id: 'appearance', label: 'Appearance', icon: 'palette' },
  { id: 'sidebar', label: 'Sidebar & Navigation', icon: 'dock_to_left' },
  { id: 'library', label: 'Library & Folders', icon: 'folder_open' },
  { id: 'downloads', label: 'Downloads & Soulseek', icon: 'download' },
  { id: 'integrations', label: 'Integrations & Keys', icon: 'hub' },
  { id: 'remote', label: 'Phone & Remote', icon: 'smartphone' },
  { id: 'audio', label: 'Audio & Studio', icon: 'graphic_eq' },
  { id: 'updates', label: 'About & Updates', icon: 'info' },
];

export interface SettingsSearchItem {
  id: string;
  section: CanonicalSection;
  sectionLabel: string;
  title: string;
  subtitle: string;
  icon: string;
  keywords: string[];
}

export const SETTINGS_SEARCH_INDEX: SettingsSearchItem[] = [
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

export type SettingsPatchPayload = Parameters<typeof api.updateSettings>[0] & { _section?: string };
export type PatchSettingsFn = (
  payload: SettingsPatchPayload,
  options?: { onSuccess?: () => void },
) => void;

export function ModifiedDot({ modified }: { modified: boolean }) {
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

export function AdvancedAccordion({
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

export function canonicalizeTab(tab: SettingsTab): CanonicalSection {
  if (tab === 'soulseek') return 'downloads';
  if (tab === 'system') return 'library';
  return tab;
}

export function renderTemplatePreview(tpl: string): string {
  const safe = (tpl || '{track} - {title}')
    .replace(/\{track(?::0?(\d+))?\}/gi, (_, pad) => '4'.padStart(pad ? Number(pad) : 2, '0'))
    .replace(/\{disc(?::0?(\d+))?\}/gi, (_, pad) => '1'.padStart(pad ? Number(pad) : 1, '0'))
    .replace(/\{artist\}/gi, 'PinkPantheress')
    .replace(/\{title\}/gi, 'Capable of love')
    .replace(/\{album\}/gi, 'Heaven knows')
    .replace(/\{year\}/gi, '2023');
  return `${safe}.flac`;
}
