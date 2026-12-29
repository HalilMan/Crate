import { create } from 'zustand';
import { api } from '../api/client';
import { syncNativeThemeBar } from '../mobile/mobileNative';
import {
  buildPd1DynamicPalette,
  type PdDynamicColorMode,
  type PdThemeMode,
} from '../styles/pd1DynamicColor';

export const UI_ZOOM_STEPS = [90, 100, 110, 120, 130] as const;
export type UiZoom = (typeof UI_ZOOM_STEPS)[number];
export type ShelfViewMode = 'albums' | 'artists' | 'songs';
export type CardSize = 'compact' | 'comfortable' | 'large';
export type SettingsTab =
  | 'appearance'
  | 'sidebar'
  | 'library'
  | 'downloads'
  | 'integrations'
  | 'soulseek'
  | 'remote'
  | 'audio'
  | 'system'
  | 'updates';
export type TapeDeckDensity = 'compact' | 'detailed';
export type SurfaceTheme = 'obsidian' | 'linen';
export type UiDensity = 'comfortable' | 'compact';
export type CollectionLayout = 'grid' | 'list';
export type PersistedAlbumSort = 'recent' | 'alpha' | 'year' | 'incomplete';
export type PersistedMobileAlbumSort = 'recent' | 'title' | 'artist' | 'year';
export type PersistedArtistSort = 'name' | 'albums' | 'tracks';
export type PersistedWantedSort = 'fewest' | 'most' | 'title';
export type PersistedMasteringSort = 'artist' | 'title' | 'bitrate';
export type PersistedMasteringFilter = 'corrupted' | 'suspect' | 'lossy' | 'all' | null;
export type PersistedMasteringViewMode = 'album' | 'tracks';
export type PersistedDownloadsFilter = 'all' | 'active' | 'needs_action' | 'done';
export type DisplayFontPreset = 'cabinet' | 'clash' | 'bricolage';
export type UiFontPreset = 'rethink' | 'aspekta' | 'clash';
export type MobileLiveCoversPolicy = 'wifi' | 'always' | 'never';
export type NotificationLevel = 'all' | 'errors' | 'silent';

export const FONT_SCALE_MIN = 0.85;
export const FONT_SCALE_MAX = 1.25;

export const DISPLAY_FONT_PRESETS: ReadonlyArray<{
  id: DisplayFontPreset;
  label: string;
  tagline: string;
}> = [
  { id: 'cabinet', label: 'Cabinet Grotesk', tagline: 'Default warm studio display' },
  { id: 'clash', label: 'Clash Grotesk', tagline: 'Sharp geometric neo-grotesk' },
  { id: 'bricolage', label: 'Bricolage Grotesque', tagline: 'Expressive editorial grotesk' },
] as const;

export const UI_FONT_PRESETS: ReadonlyArray<{
  id: UiFontPreset;
  label: string;
  tagline: string;
}> = [
  { id: 'rethink', label: 'Rethink Sans', tagline: 'Default balanced UI voice' },
  { id: 'aspekta', label: 'Aspekta', tagline: 'Crisp technical neo-grotesk' },
  { id: 'clash', label: 'Clash Grotesk', tagline: 'Unified geometric UI voice' },
] as const;

function clampFontScale(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 1;
  return Math.round(Math.max(FONT_SCALE_MIN, Math.min(FONT_SCALE_MAX, raw)) * 100) / 100;
}

const MAX_PERSISTED_GROUP_IDS = 150;

function sanitizeBoundedIdList(raw: unknown, max = MAX_PERSISTED_GROUP_IDS): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim() && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out.length > max ? out.slice(out.length - max) : out;
}

export const DEFAULT_SIDEBAR_ORDER = [
  'home',
  'search',
  'library',
  'wanted',
  'mastering',
  'stats',
  'downloads',
] as const;
export type SidebarNavId = (typeof DEFAULT_SIDEBAR_ORDER)[number];

export const DEFAULT_HOME_SECTION_ORDER = [
  'highlights',
  'recent',
  'recommended',
  'finish',
  'drops',
  'imports',
] as const;
export type HomeSectionId = (typeof DEFAULT_HOME_SECTION_ORDER)[number];
export type HomeRecentCols = 'standard' | 'three-col' | 'compact';

export type { PdDynamicColorMode };

export interface CuratedAccentSwatch {
  id: string;
  label: string;
  hex: string;
}

/**
 * Curated PD1-calibrated accent swatches shown in Appearance when Dynamic Color is Off.
 * Non-default swatches pass through `buildPd1DynamicPalette(..., 'accent')` so they are
 * OKLCH contrast-clamped (>= 4.5:1 WCAG AA) across both Obsidian and Paper themes.
 */
export const CURATED_ACCENT_SWATCHES: readonly CuratedAccentSwatch[] = [
  { id: 'crimson', label: 'Crimson', hex: '#E84855' },
  { id: 'cobalt', label: 'Cobalt', hex: '#4F7DF3' },
  { id: 'violet', label: 'Violet', hex: '#8B5CF6' },
  { id: 'emerald', label: 'Emerald', hex: '#22B07D' },
  { id: 'amber', label: 'Amber', hex: '#E69B35' },
  { id: 'orchid', label: 'Orchid', hex: '#E05297' },
] as const;

export type AccentSwatchId = (typeof CURATED_ACCENT_SWATCHES)[number]['id'];

export const SURFACE_THEMES: Array<{
  id: SurfaceTheme;
  label: string;
  tagline: string;
  canvas: string;
  rail: string;
  desk: string;
  ink: string;
  accent: string;
}> = [
  {
    id: 'obsidian',
    label: 'Obsidian',
    tagline: 'Calibrated dark studio',
    canvas: '#09090b',
    rail: '#111114',
    desk: '#18181d',
    ink: '#f7f7f8',
    accent: '#e84855',
  },
  {
    id: 'linen',
    label: 'Paper',
    tagline: 'Soft warm daylight paper',
    canvas: '#eae7e1',
    rail: '#e1ddd5',
    desk: '#f4f2ed',
    ink: '#141416',
    accent: '#d13444',
  },
];

interface PersistedUiPrefs {
  theme: SurfaceTheme;
  uiDensity: UiDensity;
  uiZoom: UiZoom;
  defaultShelfView: ShelfViewMode;
  libraryLayout: CollectionLayout;
  artistLayout: CollectionLayout;
  cardSize: CardSize;
  reduceMotion: boolean;
  liveCoversInPlayer: boolean;
  liveCoversOnCards: boolean;
  animatedArtistBanners: boolean;
  dynamicColorMode: PdDynamicColorMode;
  accentSwatch: AccentSwatchId;
  displayFont: DisplayFontPreset;
  uiFont: UiFontPreset;
  fontScale: number;
  contrastBoost: boolean;
  incognitoListening: boolean;
  mobileLiveCoversPolicy: MobileLiveCoversPolicy;
  notificationLevel: NotificationLevel;
  studioTelemetry: boolean;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  sidebarExpandOnHover: boolean;
  sidebarOrder: SidebarNavId[];
  sidebarHidden: SidebarNavId[];
  homeSectionOrder: HomeSectionId[];
  homeSectionHidden: HomeSectionId[];
  homeRecentCols: HomeRecentCols;
  tapeDeckDensity: TapeDeckDensity;
  tapeDeckPinned: boolean;
  tapeDeckExpanded: boolean;
  tapeDeckFollowActive: boolean;
  tapeDeckGroupByAlbum: boolean;
  downloadsCompactGrouped: boolean;
  downloadsFilter: PersistedDownloadsFilter;
  downloadsCollapsedGroups: string[];
  masteringViewMode: PersistedMasteringViewMode;
  masteringCompactGrouped: boolean;
  masteringFilter: PersistedMasteringFilter;
  masteringExpandedGroups: string[];
  masteringSort: PersistedMasteringSort;
  libraryAlbumSort: PersistedAlbumSort;
  mobileAlbumSort: PersistedMobileAlbumSort;
  libraryArtistSort: PersistedArtistSort;
  stackEditions: boolean;
  wantedSort: PersistedWantedSort;
  wantedCompactGrouped: boolean;
  wantedCollapsedGroups: string[];
  autoCheckUpdates: boolean;
  skippedUpdateVersion: string | null;
}

const STORAGE_KEY = 'crate.ui.prefs.v1';

export const DEFAULT_PREFS: PersistedUiPrefs = {
  theme: 'obsidian',
  uiDensity: 'comfortable',
  uiZoom: 100,
  defaultShelfView: 'albums',
  libraryLayout: 'grid',
  artistLayout: 'grid',
  cardSize: 'comfortable',
  reduceMotion: false,
  liveCoversInPlayer: true,
  liveCoversOnCards: false,
  animatedArtistBanners: true,
  dynamicColorMode: 'accent',
  accentSwatch: 'crimson',
  displayFont: 'cabinet',
  uiFont: 'rethink',
  fontScale: 1,
  contrastBoost: false,
  incognitoListening: false,
  mobileLiveCoversPolicy: 'wifi',
  notificationLevel: 'all',
  studioTelemetry: false,
  sidebarCollapsed: false,
  sidebarWidth: 232,
  sidebarExpandOnHover: false,
  sidebarOrder: [...DEFAULT_SIDEBAR_ORDER],
  sidebarHidden: [],
  homeSectionOrder: [...DEFAULT_HOME_SECTION_ORDER],
  homeSectionHidden: [],
  homeRecentCols: 'standard',
  tapeDeckDensity: 'compact',
  tapeDeckPinned: false,
  tapeDeckExpanded: false,
  tapeDeckFollowActive: true,
  tapeDeckGroupByAlbum: true,
  downloadsCompactGrouped: false,
  downloadsFilter: 'all',
  downloadsCollapsedGroups: [],
  masteringViewMode: 'album',
  masteringCompactGrouped: false,
  masteringFilter: null,
  masteringExpandedGroups: [],
  masteringSort: 'artist',
  libraryAlbumSort: 'recent',
  mobileAlbumSort: 'recent',
  libraryArtistSort: 'name',
  stackEditions: true,
  wantedSort: 'fewest',
  wantedCompactGrouped: false,
  wantedCollapsedGroups: [],
  autoCheckUpdates: true,
  skippedUpdateVersion: null,
};

function sanitizeSidebarOrder(raw: unknown): SidebarNavId[] {
  const valid = new Set<string>(DEFAULT_SIDEBAR_ORDER);
  const seen = new Set<SidebarNavId>();
  const out: SidebarNavId[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && valid.has(item) && !seen.has(item as SidebarNavId)) {
        seen.add(item as SidebarNavId);
        out.push(item as SidebarNavId);
      }
    }
  }
  for (const fallback of DEFAULT_SIDEBAR_ORDER) {
    if (!seen.has(fallback)) out.push(fallback);
  }
  return out;
}

function sanitizeSidebarHidden(raw: unknown): SidebarNavId[] {
  const valid = new Set<string>(DEFAULT_SIDEBAR_ORDER);
  const seen = new Set<SidebarNavId>();
  const out: SidebarNavId[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (
        typeof item === 'string' &&
        item !== 'home' &&
        valid.has(item) &&
        !seen.has(item as SidebarNavId)
      ) {
        seen.add(item as SidebarNavId);
        out.push(item as SidebarNavId);
      }
    }
  }
  return out;
}

function sanitizeHomeSectionOrder(raw: unknown): HomeSectionId[] {
  const valid = new Set<string>(DEFAULT_HOME_SECTION_ORDER);
  const seen = new Set<HomeSectionId>();
  const out: HomeSectionId[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && valid.has(item) && !seen.has(item as HomeSectionId)) {
        seen.add(item as HomeSectionId);
        out.push(item as HomeSectionId);
      }
    }
  }
  for (const fallback of DEFAULT_HOME_SECTION_ORDER) {
    if (!seen.has(fallback)) out.push(fallback);
  }
  return out;
}

function sanitizeHomeSectionHidden(raw: unknown): HomeSectionId[] {
  const valid = new Set<string>(DEFAULT_HOME_SECTION_ORDER);
  const seen = new Set<HomeSectionId>();
  const out: HomeSectionId[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && valid.has(item) && !seen.has(item as HomeSectionId)) {
        seen.add(item as HomeSectionId);
        out.push(item as HomeSectionId);
      }
    }
  }
  return out;
}

function migrateTheme(raw: unknown): SurfaceTheme {
  if (raw === 'obsidian' || raw === 'linen') return raw;
  if (raw === 'paper' || raw === 'light') return 'linen';
  // Migrate legacy 'midnight', 'slate', or 'dark' cleanly back to 'obsidian'
  return 'obsidian';
}

function readStoredPrefs(): PersistedUiPrefs {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const theme = migrateTheme(parsed.theme);
    const uiDensity: UiDensity =
      parsed.uiDensity === 'compact' || parsed.uiDensity === 'comfortable'
        ? parsed.uiDensity
        : DEFAULT_PREFS.uiDensity;
    const uiZoom = UI_ZOOM_STEPS.includes(parsed.uiZoom as UiZoom)
      ? (parsed.uiZoom as UiZoom)
      : DEFAULT_PREFS.uiZoom;
    const defaultShelfView: ShelfViewMode =
      parsed.defaultShelfView === 'artists' ||
      parsed.defaultShelfView === 'albums' ||
      parsed.defaultShelfView === 'songs'
        ? parsed.defaultShelfView
        : DEFAULT_PREFS.defaultShelfView;
    const libraryLayout: CollectionLayout =
      parsed.libraryLayout === 'list' ? 'list' : 'grid';
    const artistLayout: CollectionLayout =
      parsed.artistLayout === 'list' ? 'list' : 'grid';
    const cardSize: CardSize =
      parsed.cardSize === 'compact' || parsed.cardSize === 'comfortable' || parsed.cardSize === 'large'
        ? parsed.cardSize
        : DEFAULT_PREFS.cardSize;
    const reduceMotion =
      typeof parsed.reduceMotion === 'boolean' ? parsed.reduceMotion : DEFAULT_PREFS.reduceMotion;
    const liveCoversInPlayer =
      typeof parsed.liveCoversInPlayer === 'boolean'
        ? parsed.liveCoversInPlayer
        : DEFAULT_PREFS.liveCoversInPlayer;
    const liveCoversOnCards =
      typeof parsed.liveCoversOnCards === 'boolean'
        ? parsed.liveCoversOnCards
        : DEFAULT_PREFS.liveCoversOnCards;
    const animatedArtistBanners =
      typeof parsed.animatedArtistBanners === 'boolean'
        ? parsed.animatedArtistBanners
        : DEFAULT_PREFS.animatedArtistBanners;
    const dynamicColorMode: PdDynamicColorMode =
      parsed.dynamicColorMode === 'off' ||
      parsed.dynamicColorMode === 'accent' ||
      parsed.dynamicColorMode === 'full-tint'
        ? parsed.dynamicColorMode
        : DEFAULT_PREFS.dynamicColorMode;
    const validSwatches = new Set(CURATED_ACCENT_SWATCHES.map((s) => s.id));
    const accentSwatch: AccentSwatchId =
      typeof parsed.accentSwatch === 'string' && validSwatches.has(parsed.accentSwatch)
        ? parsed.accentSwatch
        : DEFAULT_PREFS.accentSwatch;
    const displayFont: DisplayFontPreset =
      parsed.displayFont === 'cabinet' ||
      parsed.displayFont === 'clash' ||
      parsed.displayFont === 'bricolage'
        ? parsed.displayFont
        : DEFAULT_PREFS.displayFont;
    const uiFont: UiFontPreset =
      parsed.uiFont === 'rethink' || parsed.uiFont === 'aspekta' || parsed.uiFont === 'clash'
        ? parsed.uiFont
        : DEFAULT_PREFS.uiFont;
    const fontScale = clampFontScale(parsed.fontScale);
    const contrastBoost =
      typeof parsed.contrastBoost === 'boolean'
        ? parsed.contrastBoost
        : DEFAULT_PREFS.contrastBoost;
    const incognitoListening =
      typeof parsed.incognitoListening === 'boolean'
        ? parsed.incognitoListening
        : DEFAULT_PREFS.incognitoListening;
    const mobileLiveCoversPolicy: MobileLiveCoversPolicy =
      parsed.mobileLiveCoversPolicy === 'wifi' ||
      parsed.mobileLiveCoversPolicy === 'always' ||
      parsed.mobileLiveCoversPolicy === 'never'
        ? parsed.mobileLiveCoversPolicy
        : DEFAULT_PREFS.mobileLiveCoversPolicy;
    const notificationLevel: NotificationLevel =
      parsed.notificationLevel === 'all' ||
      parsed.notificationLevel === 'errors' ||
      parsed.notificationLevel === 'silent'
        ? parsed.notificationLevel
        : DEFAULT_PREFS.notificationLevel;
    const studioTelemetry =
      typeof parsed.studioTelemetry === 'boolean'
        ? parsed.studioTelemetry
        : DEFAULT_PREFS.studioTelemetry;
    const sidebarCollapsed =
      typeof parsed.sidebarCollapsed === 'boolean'
        ? parsed.sidebarCollapsed
        : DEFAULT_PREFS.sidebarCollapsed;
    const rawSidebarWidth =
      typeof parsed.sidebarWidth === 'number' && Number.isFinite(parsed.sidebarWidth)
        ? Math.round(parsed.sidebarWidth)
        : DEFAULT_PREFS.sidebarWidth;
    const sidebarWidth = Math.max(180, Math.min(320, rawSidebarWidth));
    const sidebarExpandOnHover =
      typeof parsed.sidebarExpandOnHover === 'boolean'
        ? parsed.sidebarExpandOnHover
        : DEFAULT_PREFS.sidebarExpandOnHover;
    const sidebarOrder = sanitizeSidebarOrder(parsed.sidebarOrder);
    const sidebarHidden = sanitizeSidebarHidden(parsed.sidebarHidden);
    const homeSectionOrder = sanitizeHomeSectionOrder(parsed.homeSectionOrder);
    const homeSectionHidden = sanitizeHomeSectionHidden(parsed.homeSectionHidden);
    const homeRecentCols: HomeRecentCols =
      parsed.homeRecentCols === 'standard' ||
      parsed.homeRecentCols === 'three-col' ||
      parsed.homeRecentCols === 'compact'
        ? parsed.homeRecentCols
        : DEFAULT_PREFS.homeRecentCols;
    const tapeDeckDensity: TapeDeckDensity =
      parsed.tapeDeckDensity === 'detailed' ? 'detailed' : 'compact';
    return {
      theme,
      uiDensity,
      uiZoom,
      defaultShelfView,
      libraryLayout,
      artistLayout,
      cardSize,
      reduceMotion,
      liveCoversInPlayer,
      liveCoversOnCards,
      animatedArtistBanners,
      dynamicColorMode,
      accentSwatch,
      displayFont,
      uiFont,
      fontScale,
      contrastBoost,
      incognitoListening,
      mobileLiveCoversPolicy,
      notificationLevel,
      studioTelemetry,
      sidebarCollapsed,
      sidebarWidth,
      sidebarExpandOnHover,
      sidebarOrder,
      sidebarHidden,
      homeSectionOrder,
      homeSectionHidden,
      homeRecentCols,
      tapeDeckDensity,
      tapeDeckPinned:
        typeof parsed.tapeDeckPinned === 'boolean'
          ? parsed.tapeDeckPinned
          : DEFAULT_PREFS.tapeDeckPinned,
      tapeDeckExpanded:
        typeof parsed.tapeDeckExpanded === 'boolean'
          ? parsed.tapeDeckExpanded
          : DEFAULT_PREFS.tapeDeckExpanded,
      tapeDeckFollowActive:
        typeof parsed.tapeDeckFollowActive === 'boolean'
          ? parsed.tapeDeckFollowActive
          : DEFAULT_PREFS.tapeDeckFollowActive,
      tapeDeckGroupByAlbum:
        typeof parsed.tapeDeckGroupByAlbum === 'boolean'
          ? parsed.tapeDeckGroupByAlbum
          : DEFAULT_PREFS.tapeDeckGroupByAlbum,
      downloadsCompactGrouped:
        typeof parsed.downloadsCompactGrouped === 'boolean'
          ? parsed.downloadsCompactGrouped
          : DEFAULT_PREFS.downloadsCompactGrouped,
      downloadsFilter:
        parsed.downloadsFilter === 'all' ||
        parsed.downloadsFilter === 'active' ||
        parsed.downloadsFilter === 'needs_action' ||
        parsed.downloadsFilter === 'done'
          ? parsed.downloadsFilter
          : DEFAULT_PREFS.downloadsFilter,
      downloadsCollapsedGroups: sanitizeBoundedIdList(parsed.downloadsCollapsedGroups),
      masteringViewMode:
        parsed.masteringViewMode === 'tracks' ? 'tracks' : DEFAULT_PREFS.masteringViewMode,
      masteringCompactGrouped:
        typeof parsed.masteringCompactGrouped === 'boolean'
          ? parsed.masteringCompactGrouped
          : DEFAULT_PREFS.masteringCompactGrouped,
      masteringFilter:
        parsed.masteringFilter === 'suspect' ||
        parsed.masteringFilter === 'lossy' ||
        parsed.masteringFilter === 'all'
          ? parsed.masteringFilter
          : null,
      masteringExpandedGroups: sanitizeBoundedIdList(parsed.masteringExpandedGroups),
      masteringSort:
        parsed.masteringSort === 'artist' ||
        parsed.masteringSort === 'title' ||
        parsed.masteringSort === 'bitrate'
          ? parsed.masteringSort
          : DEFAULT_PREFS.masteringSort,
      libraryAlbumSort:
        parsed.libraryAlbumSort === 'recent' ||
        parsed.libraryAlbumSort === 'alpha' ||
        parsed.libraryAlbumSort === 'year' ||
        parsed.libraryAlbumSort === 'incomplete'
          ? parsed.libraryAlbumSort
          : DEFAULT_PREFS.libraryAlbumSort,
      mobileAlbumSort:
        parsed.mobileAlbumSort === 'recent' ||
        parsed.mobileAlbumSort === 'title' ||
        parsed.mobileAlbumSort === 'artist' ||
        parsed.mobileAlbumSort === 'year'
          ? parsed.mobileAlbumSort
          : DEFAULT_PREFS.mobileAlbumSort,
      libraryArtistSort:
        parsed.libraryArtistSort === 'name' ||
        parsed.libraryArtistSort === 'albums' ||
        parsed.libraryArtistSort === 'tracks'
          ? parsed.libraryArtistSort
          : DEFAULT_PREFS.libraryArtistSort,
      stackEditions:
        typeof parsed.stackEditions === 'boolean'
          ? parsed.stackEditions
          : DEFAULT_PREFS.stackEditions,
      wantedSort:
        parsed.wantedSort === 'fewest' ||
        parsed.wantedSort === 'most' ||
        parsed.wantedSort === 'title'
          ? parsed.wantedSort
          : DEFAULT_PREFS.wantedSort,
      wantedCompactGrouped:
        typeof parsed.wantedCompactGrouped === 'boolean'
          ? parsed.wantedCompactGrouped
          : DEFAULT_PREFS.wantedCompactGrouped,
      wantedCollapsedGroups: sanitizeBoundedIdList(parsed.wantedCollapsedGroups),
      autoCheckUpdates:
        typeof parsed.autoCheckUpdates === 'boolean'
          ? parsed.autoCheckUpdates
          : DEFAULT_PREFS.autoCheckUpdates,
      skippedUpdateVersion:
        typeof parsed.skippedUpdateVersion === 'string' && parsed.skippedUpdateVersion.trim()
          ? parsed.skippedUpdateVersion.trim()
          : null,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function writeStoredPrefs(prefs: PersistedUiPrefs) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

let lastAppliedZoom: number | null = null;
let lastNativeTheme: SurfaceTheme | null = null;
let playingDynamicSeed: string | null = null;
let viewDynamicSeed: string | null = null;

function effectiveDynamicSeed(): string | null {
  return viewDynamicSeed ?? playingDynamicSeed;
}

const DYNAMIC_VAR_KEYS = [
  '--pd-accent',
  '--pd-accent-ink',
  '--pd-surface-0',
  '--pd-surface-1',
  '--pd-surface-2',
  '--pd-surface-3',
] as const;

export function applyDynamicColorToRoot(
  seedHex: string | null,
  theme: SurfaceTheme,
  mode: PdDynamicColorMode,
  accentSwatch: AccentSwatchId = 'crimson',
  contrastBoost = false,
) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  for (const key of DYNAMIC_VAR_KEYS) {
    root.style.removeProperty(key);
  }
  const pdTheme: PdThemeMode = theme === 'linen' ? 'light' : 'dark';
  const hasValidSeed = Boolean(seedHex && /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(seedHex.trim()));

  if (mode !== 'off' && hasValidSeed && seedHex) {
    // Preserve pure OLED true-black surfaces in Obsidian when contrastBoost is active
    const effectiveMode: PdDynamicColorMode =
      contrastBoost && pdTheme === 'dark' && mode === 'full-tint' ? 'accent' : mode;
    const palette = buildPd1DynamicPalette(seedHex.trim(), pdTheme, effectiveMode);
    for (const [k, v] of Object.entries(palette.cssVars)) {
      if (typeof v === 'string') {
        root.style.setProperty(k, v);
      }
    }
    return;
  }

  // Fallback to curated static accent swatch (contrast-clamped) when Dynamic Color is Off or idle
  if (accentSwatch && accentSwatch !== 'crimson') {
    const swatch = CURATED_ACCENT_SWATCHES.find((s) => s.id === accentSwatch);
    if (swatch) {
      const palette = buildPd1DynamicPalette(swatch.hex, pdTheme, 'accent');
      for (const [k, v] of Object.entries(palette.cssVars)) {
        if (typeof v === 'string') {
          root.style.setProperty(k, v);
        }
      }
    }
  }
}

export function applyPrefsToRoot(prefs: PersistedUiPrefs) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const pdTheme: PdThemeMode = prefs.theme === 'linen' ? 'light' : 'dark';
  root.style.zoom = '';
  root.dataset.theme = prefs.theme;
  root.dataset.pdTheme = pdTheme;
  root.dataset.density = prefs.uiDensity;
  root.dataset.pdDisplayFont = prefs.displayFont;
  root.dataset.pdUiFont = prefs.uiFont;
  root.dataset.pdContrastBoost = String(prefs.contrastBoost);
  root.style.setProperty('--pd-font-scale', String(prefs.fontScale));
  delete root.dataset.reduceMotion;
  root.dataset.pdReduceMotion = String(prefs.reduceMotion);
  root.dataset.studioTelemetry = String(prefs.studioTelemetry);

  // Clear any legacy inline accent overrides from v1 so PD1 palette owns accent
  root.style.removeProperty('--crate-accent');
  root.style.removeProperty('--crate-accent-ink');
  root.style.removeProperty('--crate-vermilion');

  applyDynamicColorToRoot(
    effectiveDynamicSeed(),
    prefs.theme,
    prefs.dynamicColorMode,
    prefs.accentSwatch,
    prefs.contrastBoost,
  );

  if (lastNativeTheme !== prefs.theme) {
    lastNativeTheme = prefs.theme;
    void syncNativeThemeBar(prefs.theme);
  }

  const isTauri = Boolean((window as unknown as { __CRATE_TAURI__?: boolean }).__CRATE_TAURI__);
  if (isTauri) {
    root.style.fontSize = prefs.fontScale === 1 ? '' : `${prefs.fontScale * 16}px`;
    if (lastAppliedZoom !== prefs.uiZoom) {
      lastAppliedZoom = prefs.uiZoom;
      void api.setNativeZoom(prefs.uiZoom / 100).catch(() => {
        root.style.fontSize = `${(prefs.uiZoom / 100) * prefs.fontScale * 16}px`;
      });
    }
  } else {
    root.style.fontSize =
      prefs.uiZoom === 100 && prefs.fontScale === 1
        ? ''
        : `${(prefs.uiZoom / 100) * prefs.fontScale * 16}px`;
  }
}

export function applyInitialUiPrefs() {
  applyPrefsToRoot(readStoredPrefs());
}

export function gridColsForCardSize(size: CardSize): string {
  switch (size) {
    case 'compact':
      return 'grid-cols-2 gap-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6';
    case 'large':
      return 'grid-cols-2 gap-4 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4';
    default:
      return 'grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5';
  }
}

interface UiPrefsStore extends PersistedUiPrefs {
  dynamicColorSeed: string | null;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  commandPaletteOpen: boolean;
  shortcutsModalOpen: boolean;
  wizardReplayOpen: boolean;
  tourOpen: boolean;
  tourStep: number;
  whatsNewOpen: boolean;
  setTheme: (theme: SurfaceTheme) => void;
  setUiDensity: (density: UiDensity) => void;
  setAutoCheckUpdates: (v: boolean) => void;
  setSkippedUpdateVersion: (ver: string | null) => void;
  setUiZoom: (zoom: UiZoom) => void;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
  setDefaultShelfView: (view: ShelfViewMode) => void;
  setLibraryLayout: (layout: CollectionLayout) => void;
  setArtistLayout: (layout: CollectionLayout) => void;
  setCardSize: (size: CardSize) => void;
  setReduceMotion: (val: boolean) => void;
  setLiveCoversInPlayer: (val: boolean) => void;
  setLiveCoversOnCards: (val: boolean) => void;
  setAnimatedArtistBanners: (val: boolean) => void;
  setDynamicColorMode: (mode: PdDynamicColorMode) => void;
  setAccentSwatch: (swatch: AccentSwatchId) => void;
  setDisplayFont: (font: DisplayFontPreset) => void;
  setUiFont: (font: UiFontPreset) => void;
  setFontScale: (scale: number) => void;
  setContrastBoost: (val: boolean) => void;
  setIncognitoListening: (val: boolean) => void;
  toggleIncognitoListening: () => void;
  setMobileLiveCoversPolicy: (policy: MobileLiveCoversPolicy) => void;
  setNotificationLevel: (level: NotificationLevel) => void;
  resetAppearancePrefs: () => void;
  setDynamicColorSeed: (seedHex: string | null, source?: 'playing' | 'view') => void;
  setStudioTelemetry: (val: boolean) => void;
  toggleStudioTelemetry: () => void;
  setSidebarCollapsed: (val: boolean) => void;
  toggleSidebarCollapsed: () => void;
  setSidebarWidth: (width: number) => void;
  setSidebarExpandOnHover: (val: boolean) => void;
  setSidebarOrder: (order: SidebarNavId[]) => void;
  moveSidebarItem: (id: SidebarNavId, dir: -1 | 1) => void;
  setSidebarItemVisible: (id: SidebarNavId, visible: boolean) => void;
  toggleSidebarItemVisibility: (id: SidebarNavId) => void;
  resetSidebarCustomization: () => void;
  setHomeSectionOrder: (order: HomeSectionId[]) => void;
  moveHomeSection: (id: HomeSectionId, dir: -1 | 1) => void;
  setHomeSectionVisible: (id: HomeSectionId, visible: boolean) => void;
  setHomeRecentCols: (cols: HomeRecentCols) => void;
  resetHomeCustomization: () => void;
  setTapeDeckDensity: (d: TapeDeckDensity) => void;
  setTapeDeckPinned: (v: boolean) => void;
  setTapeDeckExpanded: (v: boolean) => void;
  setTapeDeckFollowActive: (v: boolean) => void;
  setTapeDeckGroupByAlbum: (v: boolean) => void;
  setDownloadsCompactGrouped: (v: boolean) => void;
  setDownloadsFilter: (f: PersistedDownloadsFilter) => void;
  toggleDownloadsGroupCollapsed: (key: string) => void;
  setDownloadsCollapsedGroups: (keys: string[]) => void;
  setMasteringViewMode: (m: PersistedMasteringViewMode) => void;
  setMasteringCompactGrouped: (v: boolean) => void;
  setMasteringFilter: (f: PersistedMasteringFilter) => void;
  toggleMasteringGroupExpanded: (key: string) => void;
  setMasteringExpandedGroups: (keys: string[]) => void;
  setMasteringSort: (s: PersistedMasteringSort) => void;
  setLibraryAlbumSort: (s: PersistedAlbumSort) => void;
  setMobileAlbumSort: (s: PersistedMobileAlbumSort) => void;
  setLibraryArtistSort: (s: PersistedArtistSort) => void;
  setStackEditions: (v: boolean) => void;
  setWantedSort: (s: PersistedWantedSort) => void;
  setWantedCompactGrouped: (v: boolean) => void;
  toggleWantedGroupCollapsed: (key: string) => void;
  setWantedCollapsedGroups: (keys: string[]) => void;
  openSettings: (tab?: SettingsTab) => void;
  closeSettings: () => void;
  setSettingsTab: (tab: SettingsTab) => void;
  openCommandPalette: () => void;
  closeCommandPalette: () => void;
  toggleCommandPalette: () => void;
  openShortcutsModal: () => void;
  closeShortcutsModal: () => void;
  toggleShortcutsModal: () => void;
  openWizardReplay: () => void;
  closeWizardReplay: () => void;
  startTour: (step?: number) => void;
  closeTour: () => void;
  setTourStep: (step: number) => void;
  openWhatsNew: () => void;
  closeWhatsNew: () => void;
}

const initial = readStoredPrefs();
applyPrefsToRoot(initial);

function persistUpdate(
  set: (partial: Partial<UiPrefsStore>) => void,
  get: () => UiPrefsStore,
  patch: Partial<PersistedUiPrefs>,
) {
  const cur = get();
  const next: PersistedUiPrefs = {
    theme: patch.theme ?? cur.theme,
    uiDensity: patch.uiDensity ?? cur.uiDensity,
    uiZoom: patch.uiZoom ?? cur.uiZoom,
    defaultShelfView: patch.defaultShelfView ?? cur.defaultShelfView,
    libraryLayout: patch.libraryLayout ?? cur.libraryLayout,
    artistLayout: patch.artistLayout ?? cur.artistLayout,
    cardSize: patch.cardSize ?? cur.cardSize,
    reduceMotion: patch.reduceMotion ?? cur.reduceMotion,
    liveCoversInPlayer: patch.liveCoversInPlayer ?? cur.liveCoversInPlayer,
    liveCoversOnCards: patch.liveCoversOnCards ?? cur.liveCoversOnCards,
    animatedArtistBanners: patch.animatedArtistBanners ?? cur.animatedArtistBanners,
    dynamicColorMode: patch.dynamicColorMode ?? cur.dynamicColorMode,
    accentSwatch: patch.accentSwatch ?? cur.accentSwatch,
    displayFont: patch.displayFont ?? cur.displayFont,
    uiFont: patch.uiFont ?? cur.uiFont,
    fontScale: patch.fontScale !== undefined ? clampFontScale(patch.fontScale) : cur.fontScale,
    contrastBoost: patch.contrastBoost ?? cur.contrastBoost,
    incognitoListening: patch.incognitoListening ?? cur.incognitoListening,
    mobileLiveCoversPolicy: patch.mobileLiveCoversPolicy ?? cur.mobileLiveCoversPolicy,
    notificationLevel: patch.notificationLevel ?? cur.notificationLevel,
    studioTelemetry: patch.studioTelemetry ?? cur.studioTelemetry,
    sidebarCollapsed: patch.sidebarCollapsed ?? cur.sidebarCollapsed,
    sidebarWidth: patch.sidebarWidth ?? cur.sidebarWidth,
    sidebarExpandOnHover: patch.sidebarExpandOnHover ?? cur.sidebarExpandOnHover,
    sidebarOrder: patch.sidebarOrder ?? cur.sidebarOrder,
    sidebarHidden: patch.sidebarHidden ?? cur.sidebarHidden,
    homeSectionOrder: patch.homeSectionOrder ?? cur.homeSectionOrder,
    homeSectionHidden: patch.homeSectionHidden ?? cur.homeSectionHidden,
    homeRecentCols: patch.homeRecentCols ?? cur.homeRecentCols,
    tapeDeckDensity: patch.tapeDeckDensity ?? cur.tapeDeckDensity,
    tapeDeckPinned: patch.tapeDeckPinned ?? cur.tapeDeckPinned,
    tapeDeckExpanded: patch.tapeDeckExpanded ?? cur.tapeDeckExpanded,
    tapeDeckFollowActive: patch.tapeDeckFollowActive ?? cur.tapeDeckFollowActive,
    tapeDeckGroupByAlbum: patch.tapeDeckGroupByAlbum ?? cur.tapeDeckGroupByAlbum,
    downloadsCompactGrouped: patch.downloadsCompactGrouped ?? cur.downloadsCompactGrouped,
    downloadsFilter: patch.downloadsFilter ?? cur.downloadsFilter,
    downloadsCollapsedGroups: patch.downloadsCollapsedGroups ?? cur.downloadsCollapsedGroups,
    masteringViewMode: patch.masteringViewMode ?? cur.masteringViewMode,
    masteringCompactGrouped: patch.masteringCompactGrouped ?? cur.masteringCompactGrouped,
    masteringFilter:
      patch.masteringFilter !== undefined ? patch.masteringFilter : cur.masteringFilter,
    masteringExpandedGroups: patch.masteringExpandedGroups ?? cur.masteringExpandedGroups,
    masteringSort: patch.masteringSort ?? cur.masteringSort,
    libraryAlbumSort: patch.libraryAlbumSort ?? cur.libraryAlbumSort,
    mobileAlbumSort: patch.mobileAlbumSort ?? cur.mobileAlbumSort,
    libraryArtistSort: patch.libraryArtistSort ?? cur.libraryArtistSort,
    stackEditions: patch.stackEditions ?? cur.stackEditions,
    wantedSort: patch.wantedSort ?? cur.wantedSort,
    wantedCompactGrouped: patch.wantedCompactGrouped ?? cur.wantedCompactGrouped,
    wantedCollapsedGroups: patch.wantedCollapsedGroups ?? cur.wantedCollapsedGroups,
    autoCheckUpdates: patch.autoCheckUpdates ?? cur.autoCheckUpdates,
    skippedUpdateVersion:
      patch.skippedUpdateVersion !== undefined
        ? patch.skippedUpdateVersion
        : cur.skippedUpdateVersion,
  };
  applyPrefsToRoot(next);
  writeStoredPrefs(next);
  set(next);
}

export const useUiPrefsStore = create<UiPrefsStore>((set, get) => ({
  ...initial,
  dynamicColorSeed: null,
  settingsOpen: false,
  settingsTab: 'appearance',
  commandPaletteOpen: false,
  shortcutsModalOpen: false,
  wizardReplayOpen: false,
  tourOpen: false,
  tourStep: 0,
  whatsNewOpen: false,

  setTheme: (theme) => persistUpdate(set, get, { theme }),
  setUiDensity: (uiDensity) => persistUpdate(set, get, { uiDensity }),
  setAutoCheckUpdates: (autoCheckUpdates) => persistUpdate(set, get, { autoCheckUpdates }),
  setSkippedUpdateVersion: (skippedUpdateVersion) =>
    persistUpdate(set, get, { skippedUpdateVersion }),
  setUiZoom: (uiZoom) => persistUpdate(set, get, { uiZoom }),
  zoomIn: () => {
    const idx = UI_ZOOM_STEPS.indexOf(get().uiZoom);
    const next = UI_ZOOM_STEPS[Math.min(UI_ZOOM_STEPS.length - 1, idx + 1)] ?? 130;
    persistUpdate(set, get, { uiZoom: next });
  },
  zoomOut: () => {
    const idx = UI_ZOOM_STEPS.indexOf(get().uiZoom);
    const next = UI_ZOOM_STEPS[Math.max(0, idx - 1)] ?? 90;
    persistUpdate(set, get, { uiZoom: next });
  },
  resetZoom: () => persistUpdate(set, get, { uiZoom: 100 }),
  setDefaultShelfView: (defaultShelfView) => persistUpdate(set, get, { defaultShelfView }),
  setLibraryLayout: (libraryLayout) => persistUpdate(set, get, { libraryLayout }),
  setArtistLayout: (artistLayout) => persistUpdate(set, get, { artistLayout }),
  setCardSize: (cardSize) => persistUpdate(set, get, { cardSize }),
  setReduceMotion: (reduceMotion) => persistUpdate(set, get, { reduceMotion }),
  setLiveCoversInPlayer: (liveCoversInPlayer) => persistUpdate(set, get, { liveCoversInPlayer }),
  setLiveCoversOnCards: (liveCoversOnCards) => persistUpdate(set, get, { liveCoversOnCards }),
  setAnimatedArtistBanners: (animatedArtistBanners) =>
    persistUpdate(set, get, { animatedArtistBanners }),
  setDynamicColorMode: (dynamicColorMode) => persistUpdate(set, get, { dynamicColorMode }),
  setAccentSwatch: (accentSwatch) => persistUpdate(set, get, { accentSwatch }),
  setDisplayFont: (displayFont) => persistUpdate(set, get, { displayFont }),
  setUiFont: (uiFont) => persistUpdate(set, get, { uiFont }),
  setFontScale: (fontScale) => persistUpdate(set, get, { fontScale: clampFontScale(fontScale) }),
  setContrastBoost: (contrastBoost) => persistUpdate(set, get, { contrastBoost }),
  setIncognitoListening: (incognitoListening) => persistUpdate(set, get, { incognitoListening }),
  toggleIncognitoListening: () =>
    persistUpdate(set, get, { incognitoListening: !get().incognitoListening }),
  setMobileLiveCoversPolicy: (mobileLiveCoversPolicy) =>
    persistUpdate(set, get, { mobileLiveCoversPolicy }),
  setNotificationLevel: (notificationLevel) => persistUpdate(set, get, { notificationLevel }),
  resetAppearancePrefs: () =>
    persistUpdate(set, get, {
      theme: DEFAULT_PREFS.theme,
      dynamicColorMode: DEFAULT_PREFS.dynamicColorMode,
      accentSwatch: DEFAULT_PREFS.accentSwatch,
      displayFont: DEFAULT_PREFS.displayFont,
      uiFont: DEFAULT_PREFS.uiFont,
      fontScale: DEFAULT_PREFS.fontScale,
      contrastBoost: DEFAULT_PREFS.contrastBoost,
      uiZoom: DEFAULT_PREFS.uiZoom,
      cardSize: DEFAULT_PREFS.cardSize,
      defaultShelfView: DEFAULT_PREFS.defaultShelfView,
      reduceMotion: DEFAULT_PREFS.reduceMotion,
      liveCoversInPlayer: DEFAULT_PREFS.liveCoversInPlayer,
      liveCoversOnCards: DEFAULT_PREFS.liveCoversOnCards,
      animatedArtistBanners: DEFAULT_PREFS.animatedArtistBanners,
      mobileLiveCoversPolicy: DEFAULT_PREFS.mobileLiveCoversPolicy,
      notificationLevel: DEFAULT_PREFS.notificationLevel,
    }),
  setDynamicColorSeed: (seedHex, source = 'playing') => {
    if (source === 'view') {
      viewDynamicSeed = seedHex;
    } else {
      playingDynamicSeed = seedHex;
    }
    const effective = effectiveDynamicSeed();
    const { theme, dynamicColorMode, accentSwatch, contrastBoost } = get();
    applyDynamicColorToRoot(effective, theme, dynamicColorMode, accentSwatch, contrastBoost);
    set({ dynamicColorSeed: effective });
  },
  setStudioTelemetry: (studioTelemetry) => persistUpdate(set, get, { studioTelemetry }),
  toggleStudioTelemetry: () =>
    persistUpdate(set, get, { studioTelemetry: !get().studioTelemetry }),
  setSidebarCollapsed: (sidebarCollapsed) => persistUpdate(set, get, { sidebarCollapsed }),
  toggleSidebarCollapsed: () =>
    persistUpdate(set, get, { sidebarCollapsed: !get().sidebarCollapsed }),
  setSidebarWidth: (width) => {
    const clamped = Math.max(180, Math.min(320, Math.round(width)));
    persistUpdate(set, get, { sidebarWidth: clamped });
  },
  setSidebarExpandOnHover: (sidebarExpandOnHover) =>
    persistUpdate(set, get, { sidebarExpandOnHover }),
  setSidebarOrder: (order) =>
    persistUpdate(set, get, { sidebarOrder: sanitizeSidebarOrder(order) }),
  moveSidebarItem: (id, dir) => {
    const cur = [...get().sidebarOrder];
    const idx = cur.indexOf(id);
    if (idx < 0) return;
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= cur.length) return;
    const [moved] = cur.splice(idx, 1);
    cur.splice(nextIdx, 0, moved);
    persistUpdate(set, get, { sidebarOrder: cur });
  },
  setSidebarItemVisible: (id, visible) => {
    if (id === 'home') return;
    const hidden = new Set(get().sidebarHidden);
    if (visible) hidden.delete(id);
    else hidden.add(id);
    persistUpdate(set, get, { sidebarHidden: Array.from(hidden) });
  },
  toggleSidebarItemVisibility: (id) => {
    if (id === 'home') return;
    const hidden = new Set(get().sidebarHidden);
    if (hidden.has(id)) hidden.delete(id);
    else hidden.add(id);
    persistUpdate(set, get, { sidebarHidden: Array.from(hidden) });
  },
  resetSidebarCustomization: () =>
    persistUpdate(set, get, {
      sidebarOrder: [...DEFAULT_SIDEBAR_ORDER],
      sidebarHidden: [],
      sidebarCollapsed: false,
      sidebarWidth: DEFAULT_PREFS.sidebarWidth,
      sidebarExpandOnHover: false,
    }),
  setHomeSectionOrder: (order) =>
    persistUpdate(set, get, { homeSectionOrder: sanitizeHomeSectionOrder(order) }),
  moveHomeSection: (id, dir) => {
    const cur = [...get().homeSectionOrder];
    const idx = cur.indexOf(id);
    if (idx < 0) return;
    const nextIdx = idx + dir;
    if (nextIdx < 0 || nextIdx >= cur.length) return;
    const [moved] = cur.splice(idx, 1);
    cur.splice(nextIdx, 0, moved);
    persistUpdate(set, get, { homeSectionOrder: cur });
  },
  setHomeSectionVisible: (id, visible) => {
    const hidden = new Set(get().homeSectionHidden);
    if (visible) hidden.delete(id);
    else hidden.add(id);
    persistUpdate(set, get, { homeSectionHidden: Array.from(hidden) });
  },
  setHomeRecentCols: (homeRecentCols) => persistUpdate(set, get, { homeRecentCols }),
  resetHomeCustomization: () =>
    persistUpdate(set, get, {
      homeSectionOrder: [...DEFAULT_HOME_SECTION_ORDER],
      homeSectionHidden: [],
      homeRecentCols: 'standard',
    }),
  setTapeDeckDensity: (tapeDeckDensity) => persistUpdate(set, get, { tapeDeckDensity }),
  setTapeDeckPinned: (tapeDeckPinned) => persistUpdate(set, get, { tapeDeckPinned }),
  setTapeDeckExpanded: (tapeDeckExpanded) => persistUpdate(set, get, { tapeDeckExpanded }),
  setTapeDeckFollowActive: (tapeDeckFollowActive) =>
    persistUpdate(set, get, { tapeDeckFollowActive }),
  setTapeDeckGroupByAlbum: (tapeDeckGroupByAlbum) =>
    persistUpdate(set, get, { tapeDeckGroupByAlbum }),
  setDownloadsCompactGrouped: (downloadsCompactGrouped) =>
    persistUpdate(set, get, { downloadsCompactGrouped }),
  setDownloadsFilter: (downloadsFilter) => persistUpdate(set, get, { downloadsFilter }),
  toggleDownloadsGroupCollapsed: (key) => {
    const cur = get().downloadsCollapsedGroups;
    const exists = cur.includes(key);
    const next = exists
      ? cur.filter((k) => k !== key)
      : sanitizeBoundedIdList([...cur, key]);
    persistUpdate(set, get, { downloadsCollapsedGroups: next });
  },
  setDownloadsCollapsedGroups: (keys) =>
    persistUpdate(set, get, { downloadsCollapsedGroups: sanitizeBoundedIdList(keys) }),
  setMasteringViewMode: (masteringViewMode) => persistUpdate(set, get, { masteringViewMode }),
  setMasteringCompactGrouped: (masteringCompactGrouped) =>
    persistUpdate(set, get, { masteringCompactGrouped }),
  setMasteringFilter: (masteringFilter) => persistUpdate(set, get, { masteringFilter }),
  toggleMasteringGroupExpanded: (key) => {
    const cur = get().masteringExpandedGroups;
    const exists = cur.includes(key);
    const next = exists
      ? cur.filter((k) => k !== key)
      : sanitizeBoundedIdList([...cur, key]);
    persistUpdate(set, get, { masteringExpandedGroups: next });
  },
  setMasteringExpandedGroups: (keys) =>
    persistUpdate(set, get, { masteringExpandedGroups: sanitizeBoundedIdList(keys) }),
  setMasteringSort: (masteringSort) => persistUpdate(set, get, { masteringSort }),
  setLibraryAlbumSort: (libraryAlbumSort) => persistUpdate(set, get, { libraryAlbumSort }),
  setMobileAlbumSort: (mobileAlbumSort) => persistUpdate(set, get, { mobileAlbumSort }),
  setLibraryArtistSort: (libraryArtistSort) => persistUpdate(set, get, { libraryArtistSort }),
  setStackEditions: (stackEditions) => persistUpdate(set, get, { stackEditions }),
  setWantedSort: (wantedSort) => persistUpdate(set, get, { wantedSort }),
  setWantedCompactGrouped: (wantedCompactGrouped) =>
    persistUpdate(set, get, { wantedCompactGrouped }),
  toggleWantedGroupCollapsed: (key) => {
    const cur = get().wantedCollapsedGroups;
    const exists = cur.includes(key);
    const next = exists
      ? cur.filter((k) => k !== key)
      : sanitizeBoundedIdList([...cur, key]);
    persistUpdate(set, get, { wantedCollapsedGroups: next });
  },
  setWantedCollapsedGroups: (keys) =>
    persistUpdate(set, get, { wantedCollapsedGroups: sanitizeBoundedIdList(keys) }),

  openSettings: (tab) =>
    set((s) => ({
      settingsOpen: true,
      settingsTab: tab ?? s.settingsTab,
      commandPaletteOpen: false,
    })),
  closeSettings: () => set({ settingsOpen: false }),
  setSettingsTab: (settingsTab) => set({ settingsTab }),

  openCommandPalette: () => set({ commandPaletteOpen: true, settingsOpen: false }),
  closeCommandPalette: () => set({ commandPaletteOpen: false }),
  toggleCommandPalette: () =>
    set((s) => ({
      commandPaletteOpen: !s.commandPaletteOpen,
      settingsOpen: false,
    })),

  openShortcutsModal: () =>
    set({
      shortcutsModalOpen: true,
      commandPaletteOpen: false,
    }),
  closeShortcutsModal: () => set({ shortcutsModalOpen: false }),
  toggleShortcutsModal: () =>
    set((s) => ({
      shortcutsModalOpen: !s.shortcutsModalOpen,
      commandPaletteOpen: false,
    })),

  openWizardReplay: () =>
    set({
      wizardReplayOpen: true,
      settingsOpen: false,
      commandPaletteOpen: false,
    }),
  closeWizardReplay: () => set({ wizardReplayOpen: false }),

  startTour: (step = 0) =>
    set({
      tourOpen: true,
      tourStep: step,
      settingsOpen: false,
      commandPaletteOpen: false,
    }),
  closeTour: () => set({ tourOpen: false, tourStep: 0 }),
  setTourStep: (tourStep) => set({ tourStep }),

  openWhatsNew: () =>
    set({ whatsNewOpen: true, settingsOpen: false, commandPaletteOpen: false }),
  closeWhatsNew: () => set({ whatsNewOpen: false }),
}));
