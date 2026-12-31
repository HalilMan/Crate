import {
  Component,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { App as CapApp } from '@capacitor/app';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useShallow } from 'zustand/react/shallow';
import { api } from '../api/client';
import { useBackendWebSocket } from '../api/ws';
import type { DownloadJob } from '../api/types';
import { useCandidatePickerStore } from '../state/candidatePicker';
import {
  MiniPlayerBar,
  useHasActivePlayer,
  type PlayerTrack,
} from '../components/MiniPlayerBar';
import { ToastHost } from '../components/ToastHost';
import { UpdateToastBanner } from '../components/UpdateToastBanner';
import { isNativeMobile, useConnectionStore } from '../state/connection';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import { useDownloadsUiStore, useLiveDownloadJobs } from '../state/downloadsUi';
import { useOfflineQueueStore } from '../state/offlineQueue';
import { useUiPrefsStore } from '../state/uiPrefs';
import { APP_VERSION, LAST_SEEN_VERSION_KEY, useUpdaterStore } from '../state/updater';
import { Button, EmptyState, Icon, IconButton } from '../ui';
import {
  MobileAlbumView,
  MobileArtistView,
  type MobileHeaderActionConfig,
} from './MobileDetailViews';
import { MobileDeckTab } from './MobileDeckTab';
import { MobileDeskTab } from './MobileDeskTab';
import { MobileDigTab } from './MobileDigTab';
import { MobileExploreView } from './MobileExploreView';
import { initMobileNative, notifyMobile } from './mobileNative';
import { MobilePlayerSheet } from './MobilePlayerSheet';
import {
  MobileCertSheet,
  MobilePickSourceSheet,
  MobileSettingsPage,
  type MobileCertPayload,
  type MobileSettingsSection,
} from './MobileSheets';
import { MobileShelfTab, type MobileShelfSub } from './MobileShelfTab';
import { MobileStudioTab, type MobileStudioSub } from './MobileStudioTab';
import { MobileNewDropsSheet } from './MobileNewDropsSheet';

const StatsPage = lazy(() =>
  import('../pages/StatsPage').then((m) => ({ default: m.StatsPage })),
);
const PairingScreen = lazy(() =>
  import('./PairingScreen').then((m) => ({ default: m.PairingScreen })),
);
const WhatsNewModal = lazy(() =>
  import('../components/WhatsNewModal').then((m) => ({ default: m.WhatsNewModal })),
);
const QuickTourOverlay = lazy(() =>
  import('../components/QuickTourOverlay').then((m) => ({ default: m.QuickTourOverlay })),
);

const RADAR_INBOX_SEEN_KEY = 'crate.radar.inbox.seen.v1';

class MobileViewErrorBoundary extends Component<
  { children: ReactNode; onReset: () => void },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[MobileShell] View render error:', error, info);
  }

  render() {
    if (this.state.hasError) {
      return (
        <EmptyState
          icon="error_outline"
          title="Something went wrong"
          description="This view ran into an unexpected error."
          action={
            <Button
              variant="secondary"
              size="lg"
              icon="refresh"
              onClick={() => {
                this.setState({ hasError: false });
                this.props.onReset();
              }}
            >
              Reload View
            </Button>
          }
        />
      );
    }
    return this.props.children;
  }
}

type MobileRootTab = 'desk' | 'dig' | 'shelf' | 'studio' | 'deck';

type MobileView =
  | { tab: 'desk' }
  | { tab: 'explore' }
  | { tab: 'dig' }
  | { tab: 'shelf'; sub: MobileShelfSub; decade?: number | null }
  | { tab: 'studio'; sub: MobileStudioSub }
  | { tab: 'stats' }
  | { tab: 'deck' }
  | { tab: 'settings'; section?: MobileSettingsSection }
  | { tab: 'album_local'; id: number; seed?: AlbumDetailSeed }
  | {
      tab: 'album_catalog';
      provider: string;
      id: string;
      localAlbumId?: number | null;
      seed?: AlbumDetailSeed;
    }
  | { tab: 'album_offline'; provider: string; id: string; seed?: AlbumDetailSeed }
  | { tab: 'artist_local'; id: number; seed?: ArtistDetailSeed }
  | { tab: 'artist_catalog'; provider: string; id: string; seed?: ArtistDetailSeed };

function rootViewForMobileTab(
  tab: MobileRootTab,
  sub?: MobileShelfSub | MobileStudioSub,
): MobileView {
  if (tab === 'shelf') {
    const shelfSub: MobileShelfSub =
      sub === 'artists' || sub === 'songs' ? sub : 'albums';
    return { tab: 'shelf', sub: shelfSub };
  }
  if (tab === 'studio') {
    const studioSub: MobileStudioSub = sub === 'wanted' ? 'wanted' : 'lab';
    return { tab: 'studio', sub: studioSub };
  }
  return { tab };
}

function viewScrollKey(tab: MobileRootTab, view: MobileView, depth: number): string {
  if (view.tab === 'shelf') return `${tab}:root:shelf:${view.sub}`;
  if (view.tab === 'studio') return `${tab}:root:studio:${view.sub}`;
  if (view.tab === 'desk' || view.tab === 'dig' || view.tab === 'deck') {
    return `${tab}:root:${view.tab}`;
  }
  if (view.tab === 'settings') {
    return `${tab}:stack:${depth}:settings:${view.section ?? 'index'}`;
  }
  return `${tab}:stack:${depth}:${view.tab}:${'id' in view ? view.id : ''}`;
}

function viewHeaderTitle(view: MobileView): string {
  switch (view.tab) {
    case 'desk':
      return 'Home';
    case 'explore':
      return 'Explore';
    case 'dig':
      return 'Search';
    case 'shelf':
      return 'Library';
    case 'studio':
      return 'Studio';
    case 'stats':
      return 'Stats';
    case 'deck':
      return 'Downloads';
    case 'settings':
      switch (view.section) {
        case 'connection':
          return 'Connection & PC';
        case 'appearance':
          return 'Appearance & Live Media';
        case 'home':
          return 'Home Layout';
        case 'audio':
          return 'Audio & Mastering';
        case 'about':
          return 'About & Updates';
        default:
          return 'Settings';
      }
    case 'album_local':
    case 'album_catalog':
    case 'album_offline':
      return 'Album';
    case 'artist_local':
    case 'artist_catalog':
      return 'Artist';
  }
}

export function MobileShell() {
  const qc = useQueryClient();
  const {
    hydrated,
    serverBaseUrl,
    authToken,
    pcStatus,
    authError,
    hydrate: hydrateConn,
    checkHealth,
  } = useConnectionStore(
    useShallow((s) => ({
      hydrated: s.hydrated,
      serverBaseUrl: s.serverBaseUrl,
      authToken: s.authToken,
      pcStatus: s.pcStatus,
      authError: s.authError,
      hydrate: s.hydrate,
      checkHealth: s.checkHealth,
    })),
  );
  const { hydrate: hydrateOffline, items: offlineItems, flushToPc } = useOfflineQueueStore(
    useShallow((s) => ({
      hydrate: s.hydrate,
      items: s.items,
      flushToPc: s.flushToPc,
    })),
  );
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const hasMiniPlayer = useHasActivePlayer();

  const [activeTab, setActiveTab] = useState<MobileRootTab>('desk');
  const [tabStacks, setTabStacks] = useState<Record<MobileRootTab, MobileView[]>>({
    desk: [{ tab: 'desk' }],
    dig: [{ tab: 'dig' }],
    shelf: [{ tab: 'shelf', sub: 'albums' }],
    studio: [{ tab: 'studio', sub: 'lab' }],
    deck: [{ tab: 'deck' }],
  });
  const [dropsSheetOpen, setDropsSheetOpen] = useState(false);
  const [seenDropIds, setSeenDropIds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(RADAR_INBOX_SEEN_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      // ignore
    }
    return [];
  });
  const stack = tabStacks[activeTab];
  const [scrolled, setScrolled] = useState(false);
  const [pickerJob, setPickerJob] = useState<DownloadJob | null>(null);
  const storePickerJob = useCandidatePickerStore((s) => s.job);
  const closeStorePicker = useCandidatePickerStore((s) => s.closePicker);
  const [certTarget, setCertTarget] = useState<MobileCertPayload | null>(null);
  const [playerSheetOpen, setPlayerSheetOpen] = useState(false);
  const [headerAction, setHeaderAction] = useState<MobileHeaderActionConfig | null>(null);
  const autoCheckUpdates = useUiPrefsStore((s) => s.autoCheckUpdates);
  const openWhatsNew = useUiPrefsStore((s) => s.openWhatsNew);
  const whatsNewOpen = useUiPrefsStore((s) => s.whatsNewOpen);
  const tourOpen = useUiPrefsStore((s) => s.tourOpen);
  const settingsOpen = useUiPrefsStore((s) => s.settingsOpen);
  const closeSettings = useUiPrefsStore((s) => s.closeSettings);
  const checkAndroid = useUpdaterStore((s) => s.checkAndroid);

  const mainScrollRef = useRef<HTMLElement | null>(null);
  const scrollPositionsRef = useRef<Map<string, number>>(new Map());
  const pendingScrollTargetRef = useRef<number | null>(null);
  const activeTabRef = useRef<MobileRootTab>(activeTab);
  activeTabRef.current = activeTab;
  const tabStacksRef = useRef(tabStacks);
  tabStacksRef.current = tabStacks;
  const stackRef = useRef(stack);
  stackRef.current = stack;

  const activePickerJob = pickerJob ?? storePickerJob;
  const closeAnyPicker = useCallback(() => {
    setPickerJob(null);
    closeStorePicker();
  }, [closeStorePicker]);

  const currentView = stack[stack.length - 1] ?? { tab: 'desk' };
  const isPaired = isNativeMobile()
    ? Boolean(serverBaseUrl && authToken)
    : Boolean(serverBaseUrl || authToken !== undefined);
  const isOnline = pcStatus === 'online';

  useEffect(() => {
    void initMobileNative();
    void hydrateConn();
    void hydrateOffline();
  }, [hydrateConn, hydrateOffline]);

  useEffect(() => {
    if (!hydrated || !autoCheckUpdates) return;
    const t = window.setTimeout(() => {
      void checkAndroid();
    }, 3200);
    return () => window.clearTimeout(t);
  }, [hydrated, autoCheckUpdates, checkAndroid]);

  useEffect(() => {
    if (!hydrated || !isPaired) return;
    try {
      if (localStorage.getItem(LAST_SEEN_VERSION_KEY) !== APP_VERSION) {
        const t = window.setTimeout(() => openWhatsNew(), 700);
        return () => window.clearTimeout(t);
      }
    } catch {
      // ignore
    }
  }, [hydrated, isPaired, openWhatsNew]);

  // Health polling + app resume auto-sync
  const prevOnlineRef = useRef(false);
  useEffect(() => {
    if (!hydrated || !serverBaseUrl) return;

    const runCheck = async () => {
      const ok = await checkHealth();
      if (ok && useOfflineQueueStore.getState().items.length > 0) {
        const res = await flushToPc();
        if (res.synced > 0) {
          void qc.invalidateQueries({ queryKey: ['downloads'] });
          pushToast({
            title: `Synced ${res.synced} queued track${res.synced === 1 ? '' : 's'}`,
            subtitle: 'Sent to PC Soulseek queue',
            tone: 'success',
          });
          void notifyMobile(
            'Crate Synced Offline Queue',
            `Enqueued ${res.synced} track${res.synced === 1 ? '' : 's'} on your PC.`,
          );
        }
      }
      prevOnlineRef.current = ok;
    };

    void runCheck();
    const timer = window.setInterval(() => {
      void runCheck();
    }, 12000);

    let cancelled = false;
    let listenerHandle: { remove: () => Promise<void> } | null = null;
    if (isNativeMobile()) {
      void CapApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) void runCheck();
      }).then((h) => {
        if (cancelled) {
          void h.remove();
        } else {
          listenerHandle = h;
        }
      });
    }

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      void listenerHandle?.remove();
    };
  }, [hydrated, serverBaseUrl, checkHealth, flushToPc, pushToast, qc]);

  useBackendWebSocket({ enabled: hydrated && isPaired && isOnline });

  const { data: radarData } = useQuery({
    queryKey: ['radar', 'new-drops'],
    queryFn: api.getRadarDrops,
    enabled: hydrated && isPaired && isOnline,
  });

  const hasUnseenDrops = useMemo(() => {
    const releases = radarData?.releases ?? [];
    if (releases.length === 0) return false;
    const seenSet = new Set(seenDropIds);
    return releases.some((r) => !seenSet.has(r.id));
  }, [radarData?.releases, seenDropIds]);

  const openDropsSheet = useCallback(() => {
    const releases = radarData?.releases ?? [];
    if (releases.length > 0) {
      setSeenDropIds((prev) => {
        const nextSet = new Set(prev);
        for (const r of releases) nextSet.add(r.id);
        const next = [...nextSet].slice(-200);
        try {
          localStorage.setItem(RADAR_INBOX_SEEN_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
    }
    setDropsSheetOpen(true);
  }, [radarData?.releases]);

  const { data: jobs = [] } = useLiveDownloadJobs();
  const activeCount = jobs.filter((j) =>
    ['queued', 'awaiting_selection', 'searching', 'downloading', 'verifying', 'importing'].includes(
      j.status,
    ),
  ).length;
  const needsActionCount = jobs.filter(
    (j) => j.status === 'awaiting_selection' || j.status === 'needs_review' || j.status === 'failed',
  ).length;

  // Watch transfer state transitions for native notifications
  const prevStatusesRef = useRef<Map<string, DownloadJob['status']>>(new Map());
  useEffect(() => {
    const prev = prevStatusesRef.current;
    if (prev.size > 0) {
      for (const j of jobs) {
        const old = prev.get(j.id);
        if (old && old !== j.status) {
          if (j.status === 'completed') {
            void notifyMobile(
              `Imported: ${j.target_track}`,
              `${j.target_artist} · Verified in library`,
            );
          } else if (j.status === 'awaiting_selection') {
            void notifyMobile(
              `Pick Source: ${j.target_track}`,
              `${j.target_artist} needs manual peer selection`,
            );
          }
        }
      }
    }
    const nextMap = new Map<string, DownloadJob['status']>();
    for (const j of jobs) nextMap.set(j.id, j.status);
    prevStatusesRef.current = nextMap;
  }, [jobs]);

  const saveCurrentScroll = useCallback(() => {
    const curTab = activeTabRef.current;
    const curStack = tabStacksRef.current[curTab];
    const top = curStack[curStack.length - 1];
    if (!top) return;
    const key = viewScrollKey(curTab, top, curStack.length);
    scrollPositionsRef.current.set(key, mainScrollRef.current?.scrollTop ?? 0);
  }, []);

  const scheduleScrollRestore = useCallback(
    (tab: MobileRootTab, view: MobileView, depth: number, forceZero = false) => {
      const key = viewScrollKey(tab, view, depth);
      pendingScrollTargetRef.current = forceZero ? 0 : (scrollPositionsRef.current.get(key) ?? 0);
    },
    [],
  );

  // Restore scroll synchronously after React commits view change, plus a post-paint pass for cached lists
  useLayoutEffect(() => {
    const target = pendingScrollTargetRef.current;
    if (target === null) return;
    pendingScrollTargetRef.current = null;
    const apply = () => {
      const el = mainScrollRef.current;
      if (!el) return;
      el.scrollTo({ top: target, behavior: 'instant' as ScrollBehavior });
      const next = el.scrollTop > 12;
      setScrolled((prev) => (prev === next ? prev : next));
    };
    apply();
    const r1 = window.requestAnimationFrame(() => {
      apply();
      if (target > 0) {
        window.requestAnimationFrame(apply);
      }
    });
    return () => window.cancelAnimationFrame(r1);
  }, [stack]);

  // Passive native scroll listener ensures scrolled header state stays in sync across all detail tabs
  useEffect(() => {
    const el = mainScrollRef.current;
    if (!el) return;
    const sync = () => {
      const next = el.scrollTop > 12;
      setScrolled((prev) => (prev === next ? prev : next));
    };
    sync();
    el.addEventListener('scroll', sync, { passive: true });
    return () => el.removeEventListener('scroll', sync);
  }, [hydrated, isPaired, stack]);

  const pushView = useCallback(
    (next: MobileView) => {
      saveCurrentScroll();
      const curTab = activeTabRef.current;
      setTabStacks((prev) => {
        const curStack = prev[curTab];
        const nextStack = [...curStack.slice(-16), next];
        scheduleScrollRestore(curTab, next, nextStack.length, true);
        return { ...prev, [curTab]: nextStack };
      });
    },
    [saveCurrentScroll, scheduleScrollRestore],
  );

  const switchRootTab = useCallback(
    (tab: MobileRootTab, sub?: MobileShelfSub | MobileStudioSub) => {
      saveCurrentScroll();
      const curTab = activeTabRef.current;

      // Tapping the already-active tab resets it cleanly back to its root view
      if (tab === curTab && !sub) {
        const root = rootViewForMobileTab(tab);
        const curStack = tabStacksRef.current[tab];
        const top = curStack[curStack.length - 1];
        const isNonDefaultShelfSub =
          tab === 'shelf' && top?.tab === 'shelf' && top.sub !== 'albums';
        const isNonDefaultStudioSub =
          tab === 'studio' && top?.tab === 'studio' && top.sub !== 'lab';
        if (curStack.length > 1 || isNonDefaultShelfSub || isNonDefaultStudioSub) {
          scheduleScrollRestore(tab, root, 1, true);
          setTabStacks((prev) => ({ ...prev, [tab]: [root] }));
        } else {
          mainScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
        }
        return;
      }

      if (tab === 'shelf' && (sub === 'albums' || sub === 'artists' || sub === 'songs')) {
        const nextView: MobileView = { tab: 'shelf', sub };
        scheduleScrollRestore('shelf', nextView, 1);
        setTabStacks((prev) => ({ ...prev, shelf: [nextView] }));
        setActiveTab('shelf');
        return;
      }

      if (tab === 'studio' && (sub === 'lab' || sub === 'wanted')) {
        const nextView: MobileView = { tab: 'studio', sub };
        scheduleScrollRestore('studio', nextView, 1);
        setTabStacks((prev) => ({ ...prev, studio: [nextView] }));
        setActiveTab('studio');
        return;
      }

      // Restore the target tab's remembered stack and scroll position
      const targetStack = tabStacksRef.current[tab];
      const topView = targetStack[targetStack.length - 1] ?? rootViewForMobileTab(tab);
      scheduleScrollRestore(tab, topView, targetStack.length);
      setActiveTab(tab);
    },
    [saveCurrentScroll, scheduleScrollRestore],
  );

  const openSettings = useCallback(() => {
    const cur = stackRef.current[stackRef.current.length - 1];
    if (cur?.tab === 'settings') return;
    pushView({ tab: 'settings' });
  }, [pushView]);

  const openSettingsSection = useCallback(
    (section: MobileSettingsSection) => {
      pushView({ tab: 'settings', section });
    },
    [pushView],
  );

  const exitSettings = useCallback(() => {
    saveCurrentScroll();
    const curTab = activeTabRef.current;
    setTabStacks((prev) => {
      const s = prev[curTab];
      const firstSettingsIdx = s.findIndex((v) => v.tab === 'settings');
      if (firstSettingsIdx <= 0) {
        const nextView = rootViewForMobileTab(curTab);
        scheduleScrollRestore(curTab, nextView, 1);
        return { ...prev, [curTab]: [nextView] };
      }
      const nextStack = s.slice(0, firstSettingsIdx);
      const prevView = nextStack[nextStack.length - 1];
      if (prevView) scheduleScrollRestore(curTab, prevView, nextStack.length);
      return { ...prev, [curTab]: nextStack };
    });
  }, [saveCurrentScroll, scheduleScrollRestore]);

  // Honor global openSettings() triggers (e.g. WhatsNewModal "Explore Appearance")
  useEffect(() => {
    if (!settingsOpen) return;
    closeSettings();
    openSettings();
  }, [settingsOpen, closeSettings, openSettings]);

  const goBack = useCallback(() => {
    saveCurrentScroll();
    const curTab = activeTabRef.current;
    setTabStacks((prev) => {
      const s = prev[curTab];
      if (s.length <= 1) return prev;
      const nextStack = s.slice(0, -1);
      const prevView = nextStack[nextStack.length - 1];
      if (prevView) scheduleScrollRestore(curTab, prevView, nextStack.length);
      return { ...prev, [curTab]: nextStack };
    });
  }, [saveCurrentScroll, scheduleScrollRestore]);

  const handleOpenAlbumFromPlayer = useCallback(
    (track: PlayerTrack) => {
      if (track.localAlbumId) {
        pushView({ tab: 'album_local', id: track.localAlbumId });
      } else if (track.catalogProvider && track.catalogId) {
        if (isOnline) {
          pushView({ tab: 'album_catalog', provider: track.catalogProvider, id: track.catalogId });
        } else {
          pushView({ tab: 'album_offline', provider: track.catalogProvider, id: track.catalogId });
        }
      }
    },
    [pushView, isOnline],
  );

  const handleOpenArtistFromPlayer = useCallback(
    (track: PlayerTrack) => {
      if (track.localArtistId) {
        pushView({ tab: 'artist_local', id: track.localArtistId });
        return;
      }
      if (track.catalogArtistProvider && track.catalogArtistId) {
        pushView({
          tab: 'artist_catalog',
          provider: track.catalogArtistProvider,
          id: track.catalogArtistId,
        });
        return;
      }
      const name = track.artist.trim();
      if (!name || !isOnline) return;
      void api
        .resolveCatalogArtistByName(name)
        .then((match) => {
          if (match?.local_artist_id) {
            pushView({ tab: 'artist_local', id: match.local_artist_id });
          } else if (match) {
            pushView({ tab: 'artist_catalog', provider: match.provider, id: match.id });
          }
        })
        .catch(() => {});
    },
    [pushView, isOnline],
  );

  const backModalStateRef = useRef({
    dropsSheetOpen,
    activePickerJob,
    closeAnyPicker,
    certTarget,
    playerSheetOpen,
  });
  backModalStateRef.current = {
    dropsSheetOpen,
    activePickerJob,
    closeAnyPicker,
    certTarget,
    playerSheetOpen,
  };

  // Android Hardware Back Gesture
  useEffect(() => {
    if (!isNativeMobile()) return;
    let cancelled = false;
    let handle: { remove: () => Promise<void> } | null = null;
    void CapApp.addListener('backButton', () => {
      const ui = useUiPrefsStore.getState();
      if (ui.whatsNewOpen) {
        ui.closeWhatsNew();
        return;
      }
      if (ui.tourOpen) {
        ui.closeTour();
        return;
      }
      const modals = backModalStateRef.current;
      if (modals.dropsSheetOpen) {
        setDropsSheetOpen(false);
        return;
      }
      if (modals.activePickerJob) {
        modals.closeAnyPicker();
        return;
      }
      if (modals.certTarget) {
        setCertTarget(null);
        return;
      }
      if (modals.playerSheetOpen) {
        setPlayerSheetOpen(false);
        return;
      }
      const curStack = stackRef.current;
      if (curStack.length > 1) {
        goBack();
        return;
      }
      if (activeTabRef.current !== 'desk') {
        switchRootTab('desk');
        return;
      }
      void CapApp.exitApp();
    }).then((h) => {
      if (cancelled) {
        void h.remove();
      } else {
        handle = h;
      }
    });
    return () => {
      cancelled = true;
      void handle?.remove();
    };
  }, [goBack, switchRootTab]);

  if (!hydrated) {
    return <div className="h-[100dvh] w-full bg-[var(--pd-surface-0)]" />;
  }

  if (isNativeMobile() && (!serverBaseUrl || !authToken)) {
    return (
      <Suspense fallback={<div className="h-[100dvh] w-full bg-[var(--pd-surface-0)]" />}>
        <PairingScreen />
      </Suspense>
    );
  }

  if (!isNativeMobile() && (!serverBaseUrl || authError) && authToken === null) {
    const host = window.location.hostname.toLowerCase();
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '';
    if (!isLocal) {
      return (
        <Suspense fallback={<div className="h-[100dvh] w-full bg-[var(--pd-surface-0)]" />}>
          <PairingScreen />
        </Suspense>
      );
    }
  }

  const canBack = stack.length > 1;
  const isSettings = currentView.tab === 'settings';
  const isDetailView =
    currentView.tab === 'album_local' ||
    currentView.tab === 'album_catalog' ||
    currentView.tab === 'album_offline' ||
    currentView.tab === 'artist_local' ||
    currentView.tab === 'artist_catalog';
  const activeRoot = activeTab;

  const downloadsBadge = activeCount + offlineItems.length;
  const downloadsBadgeWarn = offlineItems.length > 0 || (activeCount === 0 && needsActionCount > 0);
  const titleText = viewHeaderTitle(currentView);

  return (
    <div
      style={
        {
          '--p1a-nav-h': isSettings ? '0px' : '68px',
          '--p1a-mini-offset': hasMiniPlayer && !isSettings ? '72px' : '0px',
        } as CSSProperties
      }
      className="p1a-shell relative flex h-[100dvh] w-full flex-col overflow-hidden bg-[var(--pd-surface-0)] text-[var(--pd-ink-1)]"
    >
      {/* P1A 56px Page-Title Top App Bar — transparent at scroll y=0 on detail views so hero wash flows seamlessly */}
      <header
        style={{
          paddingTop: 'var(--p1a-safe-top)',
          backgroundColor: isDetailView
            ? scrolled
              ? 'var(--pd-surface-1)'
              : 'transparent'
            : scrolled
              ? 'var(--pd-surface-1)'
              : 'var(--pd-surface-0)',
          borderBottom: scrolled ? '1px solid var(--pd-hairline)' : '1px solid transparent',
        }}
        className={`${
          isDetailView ? 'absolute left-0 right-0 top-0 z-40' : 'z-40 shrink-0'
        } transition-[background-color,border-color] duration-150`}
      >
        <div
          style={{
            height: 'var(--p1a-topbar-h)',
            paddingLeft: 'var(--p1a-gutter)',
            paddingRight: 'var(--p1a-gutter)',
          }}
          className="mx-auto flex w-full max-w-lg items-center justify-between gap-2"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {canBack ? (
              <>
                <IconButton
                  icon="arrow_back"
                  size="lg"
                  variant="ghost"
                  pill
                  onClick={goBack}
                  label="Back"
                  className="-ml-2"
                />
                <h1
                  style={
                    isSettings
                      ? undefined
                      : {
                          fontFamily: 'var(--pd-font-display)',
                          fontSize: '21px',
                          lineHeight: 1.2,
                          fontWeight: 700,
                          letterSpacing: '-0.02em',
                        }
                  }
                  className={`${isSettings ? 'pd-display-md' : ''} truncate text-[var(--pd-ink-1)]`}
                >
                  {titleText}
                </h1>
              </>
            ) : (
              <h1 className="pd-display-md truncate text-[var(--pd-ink-1)]">{titleText}</h1>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {!isOnline && currentView.tab !== 'settings' && (
              <button
                type="button"
                onClick={openSettings}
                className="pd-press inline-flex min-h-[44px] items-center px-1"
                aria-label="PC offline, open connection settings"
              >
                <span
                  style={{
                    borderRadius: 'var(--r-pill)',
                    backgroundColor: 'color-mix(in srgb, var(--pd-warn) 14%, transparent)',
                    color: 'var(--pd-warn)',
                  }}
                  className="pd-micro pd-tabular inline-flex h-8 items-center gap-1.5 px-3"
                >
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: 'var(--pd-warn)' }}
                  />
                  <span>
                    PC Offline
                    {offlineItems.length > 0 ? ` · ${offlineItems.length}` : ''}
                  </span>
                </span>
              </button>
            )}
            {!isSettings &&
              !isDetailView &&
              (currentView.tab === 'desk' || currentView.tab === 'shelf') && (
                <button
                  type="button"
                  onClick={() => pushView({ tab: 'stats' })}
                  className="pd-press inline-flex min-h-[44px] items-center px-1"
                  aria-label="Open Stats"
                >
                  <span
                    style={{
                      borderRadius: 'var(--r-pill)',
                      backgroundColor: 'var(--pd-surface-2)',
                      border: '1px solid var(--pd-hairline)',
                      color: 'var(--pd-ink-1)',
                    }}
                    className="pd-caption inline-flex h-8 items-center gap-1.5 px-3 font-medium"
                  >
                    <Icon name="monitoring" size={16} className="text-[var(--pd-accent)]" />
                    <span>Stats</span>
                  </span>
                </button>
              )}
            {!isSettings && !isDetailView && currentView.tab === 'desk' && (
              <button
                type="button"
                onClick={openDropsSheet}
                aria-label={
                  hasUnseenDrops ? 'New Drops notifications (unread)' : 'New Drops notifications'
                }
                className="pd-press relative inline-flex h-11 w-11 min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-[var(--pd-ink-2)] transition-colors hover:bg-[var(--pd-surface-2)] hover:text-[var(--pd-ink-1)]"
              >
                <Icon name="notifications" size={22} filled={dropsSheetOpen} />
                {hasUnseenDrops && (
                  <span
                    aria-hidden="true"
                    data-testid="mobile-drops-unread-dot"
                    style={{
                      backgroundColor: 'var(--pd-accent)',
                      boxShadow: '0 0 0 2px var(--pd-surface-0)',
                    }}
                    className="absolute right-2.5 top-2.5 h-2 w-2 rounded-full"
                  />
                )}
              </button>
            )}
            {isDetailView && headerAction ? (
              <IconButton
                icon="more_vert"
                size="lg"
                variant="ghost"
                pill
                onClick={headerAction.onPress}
                label={headerAction.label}
                className="-mr-2"
              />
            ) : (
              !isSettings &&
              !isDetailView && (
                <IconButton
                  icon="settings"
                  size="lg"
                  variant="ghost"
                  pill
                  onClick={openSettings}
                  label="Settings"
                  className="-mr-2"
                />
              )
            )}
          </div>
        </div>
      </header>

      {/* Locked Single Scroll Container with Dynamic Mini Player Clearance */}
      <main
        ref={mainScrollRef}
        style={{
          paddingLeft: 'var(--p1a-gutter)',
          paddingRight: 'var(--p1a-gutter)',
          paddingTop: isDetailView ? '0px' : '6px',
          paddingBottom:
            'calc(var(--p1a-nav-h) + var(--p1a-safe-bottom) + var(--p1a-mini-offset, 0px) + 20px)',
        }}
        className="pd-scrollbar-none min-h-0 flex-1 overflow-y-auto overflow-x-hidden"
      >
        <div className="mx-auto w-full max-w-lg">
          {authError && currentView.tab !== 'settings' && (
            <button
              type="button"
              onClick={openSettings}
              style={{
                marginTop: isDetailView
                  ? 'calc(var(--p1a-safe-top) + var(--p1a-topbar-h) + 8px)'
                  : undefined,
                borderRadius: 'var(--r-lg)',
                backgroundColor: 'color-mix(in srgb, var(--pd-err) 12%, transparent)',
                border: '1px solid color-mix(in srgb, var(--pd-err) 35%, transparent)',
              }}
              className="pd-press mb-4 flex min-h-[48px] w-full items-center gap-2.5 px-3.5 py-2.5 text-left"
            >
              <Icon name="warning" size={20} filled className="shrink-0 text-[var(--pd-err)]" />
              <span className="pd-body-sm font-medium text-[var(--pd-ink-1)]">
                Access token rejected (401), tap to Re-Pair
              </span>
            </button>
          )}
          <MobileViewErrorBoundary
            key={
              currentView.tab === 'shelf'
                ? `shelf-${currentView.sub ?? 'albums'}`
                : currentView.tab === 'studio'
                  ? `studio-${currentView.sub ?? 'lab'}`
                  : currentView.tab === 'settings'
                    ? `settings-${currentView.section ?? 'index'}`
                    : 'id' in currentView
                      ? `${currentView.tab}-${currentView.id}`
                      : currentView.tab
            }
            onReset={() => switchRootTab('desk')}
          >
          <div
            className="pd-view-enter"
          >
            {currentView.tab === 'desk' && (
              <MobileDeskTab
                scrollRef={mainScrollRef}
                onSwitchTab={switchRootTab}
                onOpenExplore={() => pushView({ tab: 'explore' })}
                onOpenLocalAlbum={(id, seed) => pushView({ tab: 'album_local', id, seed })}
                onOpenLocalArtist={(id, seed) => pushView({ tab: 'artist_local', id, seed })}
                onOpenCatalogAlbum={(provider, id, localAlbumId, seed) =>
                  pushView({ tab: 'album_catalog', provider, id, localAlbumId, seed })
                }
                onOpenCert={setCertTarget}
                onOpenSettings={openSettings}
              />
            )}
            {currentView.tab === 'explore' && (
              <MobileExploreView
                scrollRef={mainScrollRef}
                onOpenCatalogAlbum={(provider, id, localAlbumId, seed) =>
                  pushView({ tab: 'album_catalog', provider, id, localAlbumId, seed })
                }
                onOpenCatalogArtist={(provider, id, seed) =>
                  pushView({ tab: 'artist_catalog', provider, id, seed })
                }
                onOpenLocalArtist={(id, seed) => pushView({ tab: 'artist_local', id, seed })}
                onOpenSearch={() => switchRootTab('dig')}
                onOpenDownloads={() => switchRootTab('deck')}
              />
            )}
            {currentView.tab === 'dig' && (
              <MobileDigTab
                onOpenCatalogArtist={(provider, id, seed) =>
                  pushView({ tab: 'artist_catalog', provider, id, seed })
                }
                onOpenLocalArtist={(id, seed) => pushView({ tab: 'artist_local', id, seed })}
                onOpenCatalogAlbum={(provider, id, localAlbumId, seed) =>
                  pushView({ tab: 'album_catalog', provider, id, localAlbumId, seed })
                }
                onOpenLocalAlbum={(id, seed) => pushView({ tab: 'album_local', id, seed })}
                onOpenOfflineAlbum={(provider, id, seed) =>
                  pushView({ tab: 'album_offline', provider, id, seed })
                }
                onOpenPicker={setPickerJob}
              />
            )}
            {currentView.tab === 'shelf' && (
              <MobileShelfTab
                scrollRef={mainScrollRef}
                sub={currentView.sub}
                decadeFilter={currentView.decade ?? null}
                onClearDecadeFilter={() => {
                  setTabStacks((prev) => {
                    const s = prev[activeTab];
                    const top = s[s.length - 1];
                    if (!top || top.tab !== 'shelf') return prev;
                    return {
                      ...prev,
                      [activeTab]: [...s.slice(0, -1), { ...top, decade: null }],
                    };
                  });
                }}
                onChangeSub={(sub) => {
                  saveCurrentScroll();
                  const nextView: MobileView = { tab: 'shelf', sub };
                  scheduleScrollRestore('shelf', nextView, 1);
                  setTabStacks((prev) => ({ ...prev, shelf: [nextView] }));
                }}
                onOpenLocalAlbum={(id, seed) => pushView({ tab: 'album_local', id, seed })}
                onOpenCatalogAlbum={(provider, id, localAlbumId, seed) =>
                  pushView({ tab: 'album_catalog', provider, id, localAlbumId, seed })
                }
                onOpenLocalArtist={(id, seed) => pushView({ tab: 'artist_local', id, seed })}
                onOpenCert={setCertTarget}
              />
            )}
            {currentView.tab === 'studio' && (
              <MobileStudioTab
                scrollRef={mainScrollRef}
                sub={currentView.sub}
                onChangeSub={(sub) => {
                  saveCurrentScroll();
                  const nextView: MobileView = { tab: 'studio', sub };
                  scheduleScrollRestore('studio', nextView, 1);
                  setTabStacks((prev) => ({ ...prev, studio: [nextView] }));
                }}
                onOpenLocalAlbum={(id, seed) => pushView({ tab: 'album_local', id, seed })}
                onOpenCatalogAlbum={(provider, id, localAlbumId, seed) =>
                  pushView({ tab: 'album_catalog', provider, id, localAlbumId, seed })
                }
                onOpenCert={setCertTarget}
              />
            )}
            {currentView.tab === 'stats' && (
              <Suspense fallback={null}>
                <StatsPage
                  isMobile
                  onOpenLocalArtist={(id, seed) => pushView({ tab: 'artist_local', id, seed })}
                  onOpenLocalAlbum={(id, seed) => pushView({ tab: 'album_local', id, seed })}
                  onOpenLibraryDecade={(decade) => {
                    saveCurrentScroll();
                    const nextView: MobileView = { tab: 'shelf', sub: 'albums', decade };
                    scheduleScrollRestore('shelf', nextView, 1, true);
                    setTabStacks((prev) => ({ ...prev, shelf: [nextView] }));
                    setActiveTab('shelf');
                  }}
                  onOpenMastering={() => switchRootTab('studio', 'lab')}
                />
              </Suspense>
            )}
            {currentView.tab === 'deck' && (
              <MobileDeckTab
                scrollRef={mainScrollRef}
                onOpenPicker={setPickerJob}
                onOpenCert={setCertTarget}
              />
            )}
            {currentView.tab === 'settings' && (
              <MobileSettingsPage
                section={currentView.section}
                onSelectSection={openSettingsSection}
                onExitSettings={exitSettings}
              />
            )}
            {currentView.tab === 'album_local' && (
              <MobileAlbumView
                mode="local"
                localAlbumId={currentView.id}
                seed={currentView.seed}
                onOpenLocalAlbum={(id, seed) => pushView({ tab: 'album_local', id, seed })}
                onOpenLocalArtist={(id, seed) => pushView({ tab: 'artist_local', id, seed })}
                onOpenCatalogArtist={(provider, id, seed) =>
                  pushView({ tab: 'artist_catalog', provider, id, seed })
                }
                onOpenPicker={setPickerJob}
                onOpenCert={setCertTarget}
                onRegisterHeaderAction={setHeaderAction}
              />
            )}
            {currentView.tab === 'album_catalog' && (
              <MobileAlbumView
                mode="catalog"
                catalogProvider={currentView.provider}
                catalogId={currentView.id}
                localAlbumId={currentView.localAlbumId ?? undefined}
                seed={currentView.seed}
                onOpenLocalAlbum={(id, seed) => pushView({ tab: 'album_local', id, seed })}
                onOpenLocalArtist={(id, seed) => pushView({ tab: 'artist_local', id, seed })}
                onOpenCatalogArtist={(provider, id, seed) =>
                  pushView({ tab: 'artist_catalog', provider, id, seed })
                }
                onOpenPicker={setPickerJob}
                onOpenCert={setCertTarget}
                onRegisterHeaderAction={setHeaderAction}
              />
            )}
            {currentView.tab === 'album_offline' && (
              <MobileAlbumView
                mode="offline"
                catalogProvider={currentView.provider}
                catalogId={currentView.id}
                seed={currentView.seed}
                onOpenPicker={setPickerJob}
                onOpenCert={setCertTarget}
                onRegisterHeaderAction={setHeaderAction}
              />
            )}
            {currentView.tab === 'artist_local' && (
              <MobileArtistView
                mode="local"
                localArtistId={currentView.id}
                seed={currentView.seed}
                onOpenLocalAlbum={(id, seed) => pushView({ tab: 'album_local', id, seed })}
                onOpenCatalogAlbum={(provider, id, localAlbumId, seed) =>
                  pushView({ tab: 'album_catalog', provider, id, localAlbumId, seed })
                }
                onOpenLocalArtist={(id, seed) => pushView({ tab: 'artist_local', id, seed })}
                onOpenCatalogArtist={(provider, id, seed) =>
                  pushView({ tab: 'artist_catalog', provider, id, seed })
                }
                onOpenCert={setCertTarget}
                onRegisterHeaderAction={setHeaderAction}
              />
            )}
            {currentView.tab === 'artist_catalog' && (
              <MobileArtistView
                mode="catalog"
                catalogProvider={currentView.provider}
                catalogId={currentView.id}
                seed={currentView.seed}
                onOpenLocalAlbum={(id, seed) => pushView({ tab: 'album_local', id, seed })}
                onOpenCatalogAlbum={(provider, id, localAlbumId, seed) =>
                  pushView({ tab: 'album_catalog', provider, id, localAlbumId, seed })
                }
                onOpenLocalArtist={(id, seed) => pushView({ tab: 'artist_local', id, seed })}
                onOpenCatalogArtist={(provider, id, seed) =>
                  pushView({ tab: 'artist_catalog', provider, id, seed })
                }
                onOpenCert={setCertTarget}
                onRegisterHeaderAction={setHeaderAction}
              />
            )}
          </div>
          </MobileViewErrorBoundary>
        </div>
      </main>

      <MiniPlayerBar
        compact
        hidden={isSettings || playerSheetOpen}
        onExpand={() => setPlayerSheetOpen(true)}
      />
      <MobilePlayerSheet
        open={playerSheetOpen}
        onClose={() => setPlayerSheetOpen(false)}
        onOpenAlbum={handleOpenAlbumFromPlayer}
        onOpenArtist={handleOpenArtistFromPlayer}
        onOpenCert={setCertTarget}
      />
      <ToastHost mobile />

      {/* P1A Full-Width Android 16 / M3E Bottom Navigation Bar (hidden on full-page Settings) */}
      {!isSettings && (
        <nav
          aria-label="Primary navigation"
          style={{
            height: 'calc(var(--p1a-nav-h) + var(--p1a-safe-bottom))',
            paddingBottom: 'var(--p1a-safe-bottom)',
          }}
          className="p1a-bottom-nav fixed bottom-0 left-0 right-0 z-30 flex items-center"
        >
          <div className="mx-auto flex h-full w-full max-w-lg items-center px-1">
            {(
              [
                { id: 'desk', label: 'Home', icon: 'home', badge: 0, warn: false },
                { id: 'dig', label: 'Search', icon: 'search', badge: 0, warn: false },
                { id: 'shelf', label: 'Library', icon: 'library_music', badge: 0, warn: false },
                { id: 'studio', label: 'Studio', icon: 'graphic_eq', badge: 0, warn: false },
                {
                  id: 'deck',
                  label: 'Downloads',
                  icon: 'download',
                  badge: downloadsBadge,
                  warn: downloadsBadgeWarn,
                },
              ] as const
            ).map(({ id, label, icon, badge, warn }) => {
              const active = activeRoot === id;
              return (
                <button
                  key={id}
                  data-tour-id={id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => switchRootTab(id)}
                  className="flex min-h-[56px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-0.5"
                >
                  <div className="relative flex h-8 w-12 items-center justify-center">
                    <span
                      aria-hidden="true"
                      style={{
                        borderRadius: 'var(--r-pill)',
                        backgroundColor: 'var(--pd-accent-soft)',
                        transition:
                          'transform 220ms var(--pd-ease-spring), opacity 180ms var(--pd-ease-decel)',
                      }}
                      className={`absolute inset-0 ${
                        active ? 'scale-x-100 opacity-100' : 'scale-x-50 opacity-0'
                      }`}
                    />
                    <Icon
                      name={icon}
                      size={22}
                      filled={active}
                      className="relative z-10"
                      style={{ color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)' }}
                    />
                    {badge > 0 && (
                      <span
                        style={{
                          borderRadius: 'var(--r-pill)',
                          backgroundColor: warn ? 'var(--pd-warn)' : 'var(--pd-accent)',
                          color: warn ? 'var(--pd-warn-badge-ink)' : 'var(--pd-accent-ink)',
                        }}
                        className="pd-micro pd-tabular absolute right-[2px] top-[1px] z-20 inline-flex h-[18px] min-w-[18px] items-center justify-center px-1 text-[10.5px] leading-none"
                      >
                        {badge > 99 ? '99+' : badge}
                      </span>
                    )}
                  </div>
                  <span
                    style={{
                      color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
                    }}
                    className={`whitespace-nowrap text-[11px] leading-tight transition-colors ${
                      active ? 'font-semibold' : 'font-medium'
                    }`}
                  >
                    {label}
                  </span>
                </button>
              );
            })}
          </div>
        </nav>
      )}

      <MobileNewDropsSheet
        open={dropsSheetOpen}
        onClose={() => setDropsSheetOpen(false)}
        onOpenCatalogAlbum={(provider, id, localAlbumId, seed) =>
          pushView({ tab: 'album_catalog', provider, id, localAlbumId, seed })
        }
      />
      <MobilePickSourceSheet job={activePickerJob} onClose={closeAnyPicker} />
      <MobileCertSheet cert={certTarget} onClose={() => setCertTarget(null)} />
      {whatsNewOpen && (
        <Suspense fallback={null}>
          <WhatsNewModal />
        </Suspense>
      )}
      {tourOpen && (
        <Suspense fallback={null}>
          <QuickTourOverlay />
        </Suspense>
      )}
      <UpdateToastBanner
        mobile
        onViewUpdate={() => {
          const upd = useUpdaterStore.getState().androidUpdate;
          const url = upd?.apkUrl || upd?.releaseUrl;
          if (url) {
            const link = document.createElement('a');
            link.href = url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            return;
          }
          openSettings();
        }}
      />
    </div>
  );
}
