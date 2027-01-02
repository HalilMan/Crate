export interface ChangelogSection {
  category: 'New' | 'Design' | 'Speed & Engine' | 'Fixes';
  items: string[];
}

export interface ChangelogHighlight {
  icon: string;
  tone?: 'accent' | 'ok' | 'warn' | 'hires';
  title: string;
  description: string;
}

export interface ChangelogRelease {
  version: string;
  date: string;
  headline: string;
  summary: string;
  highlights?: ChangelogHighlight[];
  sections: ChangelogSection[];
}

export const CHANGELOG_RELEASES: ChangelogRelease[] = [
  {
    version: '2.5.4',
    date: 'January 2027',
    headline: 'Multi-Disc 1-01 Filenames, Poison-Free Locks & Full Architecture Split',
    summary:
      'Fixes colliding track prefixes on multi-disc albums with automatic 1-01, 2-01, 3-01 naming inside a single album folder, migrates every Rust backend lock to non-poisoning parking_lot primitives, and decomposes the largest Rust and React monoliths into focused submodules.',
    highlights: [
      {
        icon: 'album',
        tone: 'accent',
        title: 'Multi-Disc 1-01 Filename Prefixing',
        description:
          'Multi-disc releases automatically write 1-01, 2-01, and 3-01 track prefixes inside one album folder while keeping single-disc 01 naming and custom {disc} templates untouched.',
      },
      {
        icon: 'lock_open',
        tone: 'ok',
        title: 'Poison-Free parking_lot Locks',
        description:
          'Migrated every backend Mutex and RwLock to parking_lot with 0 std::sync locks remaining, eliminating lock poisoning panics and cutting contention overhead.',
      },
      {
        icon: 'account_tree',
        tone: 'hires',
        title: 'Rust & Frontend Architecture Split',
        description:
          'Decomposed catalog, soulseek, library, stats, media_cache, audit/settings, SettingsModal, ShelfPage, MiniPlayerBar, and MobileDetailViews into focused modules.',
      },
    ],
    sections: [
      {
        category: 'Fixes',
        items: [
          'Automatically prefix multi-disc filenames as {disc}-{track:02} (for example 1-01 - Title.flac, 2-01 - Title.flac) inside a single album folder whenever disc_total > 1 or disc_number > 1',
          'Keep single-disc releases on the exact 01 - Title.flac format and respect custom filename templates that already include {disc} without double-prefixing',
          'Fixed catalog album cache lookup in resolve_catalog_album_import_hints so disc_total, album artist, and release year hydrate reliably from album_detail cache entries, sibling download jobs, and existing local album tracks',
        ],
      },
      {
        category: 'Speed & Engine',
        items: [
          'Completed full backend migration from std::sync::Mutex and RwLock to non-poisoning parking_lot locks (0 std::sync locks remaining across src-tauri/)',
          'Decomposed oversized Rust modules across catalog, soulseek, library, stats, media_cache, and audit/settings into smaller cohesive submodules',
          'Decomposed oversized React views across SettingsModal, ShelfPage, MiniPlayerBar, and MobileDetailViews for faster navigation and cleaner maintenance',
        ],
      },
    ],
  },
  {
    version: '2.5.3',
    date: 'January 2027',
    headline: 'Canonical Row Presets App-Wide, Search Clear Fix & Release CI Guardrails',
    summary:
      'Fixes GitHub Release checksum and SLSA provenance publishing, scopes the 44px SearchInput clear button strictly to Mobile so Desktop stays sleek, unifies every Desktop list onto single-source-of-truth RowList and TrackRow presets with universal playing equalizer animations, and locks strict static UI guardrails into pnpm ui-check.',
    highlights: [
      {
        icon: 'view_list',
        tone: 'accent',
        title: 'Canonical RowList & TrackRow Presets',
        description:
          'One reusable row system with symmetrical p-2 concentric cards, hover-hiding standalone 1px separators, 32x32 ghost actions, and 12px timer rhythm app-wide.',
      },
      {
        icon: 'graphic_eq',
        tone: 'ok',
        title: 'Universal Playable Row Animations',
        description:
          'Every playable track row shows an animated 3-bar equalizer at rest, swaps cleanly to Pause on hover or keyboard focus, and displays crisp Play on idle rows.',
      },
      {
        icon: 'search',
        tone: 'hires',
        title: 'Desktop Search Clear & Top Result Polish',
        description:
          'Desktop SearchInput clear button stays a sleek 28px while Mobile keeps its 44px touch floor, and Top Result playing equalizer sits cleanly inset inside card bounds.',
      },
      {
        icon: 'verified_user',
        tone: 'warn',
        title: 'Release CI Fix & Static UI Linter',
        description:
          'Fixes release checksum and SLSA attestation uploads without checkout and expands ui-check to block divide-y, 4th-tier radii, unsafe DOM sinks, and em dashes.',
      },
    ],
    sections: [
      {
        category: 'Design',
        items: [
          'Introduced single-source-of-truth RowList, RowDivider, TrackRow, ListRow, and EqualizerBars primitives in src/ui/ with density="standard" (default) and density="compact" presets',
          'Migrated Search Songs & Soulseek Peers, Artist Overview Popular / Songs / Release lists, Album tracklists, Library Songs / Albums / Artists lists, Up Next Queue, Recent Imports, Stats, and modal lists onto RowList + TrackRow/ListRow',
          'Standardized trailing row actions to 32x32 ghost icon buttons with a locked 12px gap before tabular-nums durations on all standard Desktop rows',
          'Fixed Search Top Result playing equalizer inset padding so it never clips against card edges or artwork',
        ],
      },
      {
        category: 'Fixes',
        items: [
          'Fixed GitHub Release Job 4 (SHA256SUMS.txt & SLSA provenance) by passing --repo explicitly to gh release download and upload',
          'Scoped SearchInput 44x44px clear button strictly to Mobile so Desktop large search inputs keep a sleek 28px clear trigger',
          'Eliminated all divide-y list containers and em dashes across production UI copy and authoritative design docs',
        ],
      },
      {
        category: 'Speed & Engine',
        items: [
          'Expanded scripts/ui-audit.mjs (pnpm ui-check) with zero-false-positive checks for 4th-tier radii, unsafe DOM/eval sinks, <pre> UI font styling, divide-y lists, and em dashes',
        ],
      },
    ],
  },
  {
    version: '2.5.2',
    date: 'January 2027',
    headline: 'Security Hardening, Android Keystore & Release Provenance',
    summary:
      'Hardens Desktop Tauri/Axum security boundaries, patches Capacitor 7 to 7.6.11, encrypts the Android remote Bearer token in hardware-backed Android Keystore with zero-logout migration, enforces HTTPS on public hosts while preserving local LAN HTTP, and adds SHA-pinned CI releases with SHA256SUMS and SLSA build provenance.',
    highlights: [
      {
        icon: 'shield',
        tone: 'ok',
        title: 'Desktop & Axum Security Hardening',
        description:
          'Strict Tauri CSP, DNS-rebinding Host checks, Sec-WebSocket-Protocol auth, ephemeral media tickets, auth throttling, and pinned slskd SHA-256 verification.',
      },
      {
        icon: 'key',
        tone: 'accent',
        title: 'Android Keystore & Backup Lockdown',
        description:
          'Remote Bearer tokens migrate automatically into hardware-backed AndroidKeyStore AES-256-GCM with cloud backup and device transfer disabled.',
      },
      {
        icon: 'https',
        tone: 'hires',
        title: 'Public-Host HTTPS Enforcement',
        description:
          'Requires HTTPS for all public domains while preserving direct HTTP connections on local LAN and Tailscale private addresses.',
      },
      {
        icon: 'verified',
        tone: 'warn',
        title: 'Verified Releases & Security Policy',
        description:
          'SHA-pinned GitHub Actions with least-privilege permissions, SHA256SUMS.txt, SLSA build provenance attestations, and SECURITY.md.',
      },
    ],
    sections: [
      {
        category: 'New',
        items: [
          'Hardware-backed AndroidKeyStore AES-256-GCM storage for the Android remote Bearer token with automatic one-time migration from legacy storage',
          'App-level transport validation requiring HTTPS for public hostnames while allowing HTTP strictly on localhost, RFC 1918 LAN, *.local/*.lan/*.home.arpa, and Tailscale CGNAT hosts',
          'Published SECURITY.md with private vulnerability reporting instructions, scope boundaries, and security architecture overview',
          'Structured GitHub issue forms (bug report, feature request) and Discord community contact link',
        ],
      },
      {
        category: 'Speed & Engine',
        items: [
          'Upgraded Capacitor core, CLI, and Android runtime to 7.6.11 (patching CVE-2026-103922)',
          'Disabled Android allowBackup, fullBackupContent, and API 31+ data extraction transfers; restricted MainActivity export to launcher aliases only',
          'Hardened GitHub release workflow with read-only default permissions, SHA-pinned actions, SHA256SUMS.txt, and SLSA build provenance attestations',
        ],
      },
      {
        category: 'Fixes',
        items: [
          'Blocked dangerous non-HTTP URL schemes (javascript:, file:, data:) in mobile pairing and remote connection helpers',
          'Gated WebSocket connections and 401 auth errors on Android Keystore hydration readiness to prevent premature PairingScreen flashes',
        ],
      },
    ],
  },
  {
    version: '2.5.1',
    date: 'December 2026',
    headline: 'Pre-Import Metadata Hygiene, Isolated AppData Trash & Live Polish',
    summary:
      'Fixes album-splitting featured track imports, moves Crate staging and Trash out of your Music folder with configurable auto-purge, fixes Windows Reveal in Explorer for paths with spaces and Unicode, and polishes Desktop and Mobile UI geometry, contrast, and stability.',
    highlights: [
      {
        icon: 'library_music',
        tone: 'ok',
        title: 'Zero Album Splits on Featured Tracks',
        description:
          'Canonical ALBUMARTIST anchoring, sibling album folder and tag casing lock, and Soulseek promo comment stripping keep albums unified in Crate and Noctis.',
      },
      {
        icon: 'delete_sweep',
        tone: 'accent',
        title: 'AppData Trash Isolation & Auto-Purge',
        description:
          'Staging and soft-deleted files now live inside Crate app data instead of Music/.trash, with 7/14/30-day or Never retention and 1-click legacy cleanup in Settings.',
      },
      {
        icon: 'folder_open',
        tone: 'hires',
        title: 'Reliable Windows Reveal in Explorer',
        description:
          'Uses native raw Explorer arguments so files with spaces, brackets, and Unicode characters highlight cleanly instead of opening Documents.',
      },
      {
        icon: 'auto_awesome',
        tone: 'warn',
        title: 'Desktop & Mobile UI Audit Polish',
        description:
          'Concentric p-2 list surfaces with hover-hiding hairlines, top-aligned Search Songs with hover-only Pause overlays, cleaner Album Detail hero, Paper contrast, and 44px mobile touch floor.',
      },
    ],
    sections: [
      {
        category: 'New',
        items: [
          'AppData staging and Trash isolation (outside your Music folder so Noctis, Jellyfin, and Plex never scan trashed duplicates or rollbacks)',
          'Configurable Trash auto-purge retention (7 days, 14 days, 30 days, or Never) with idle background pruning and backwards-compatible Undo for legacy Music/.trash',
          'Trash & Cleanup card in Settings -> Library & Folders with live size/count, 1-click Empty Trash, and legacy Music/.trash cleanup when detected',
        ],
      },
      {
        category: 'Speed & Engine',
        items: [
          'Pre-import canonical ALBUMARTIST and folder-root anchoring so featured tracks (e.g. Artist & Feature) stay inside the primary artist album folder while keeping featured credits in track ARTIST',
          'Sibling album folder and tag casing lock against disk and SQLite local_albums so casing differences never split an album into two entries',
          'Soulseek tag sanitization stripping spammy promo comments/URLs and writing clean TRACKNUMBER, TRACKTOTAL, DISCNUMBER, DISCTOTAL, release year, and single CoverFront art',
        ],
      },
      {
        category: 'Design',
        items: [
          'Concentric p-2 surfaces and standalone hover-hiding hairline separators in Library Songs, Albums List, and Artists List views',
          'Top-aligned Search Songs rows for 1-to-3 result queries and hover-only Pause icon overlays on active song thumbnails',
          'Removed the redundant paired-edition link pill from the Album Detail hero and moved it discreetly to the Editions bar (or inline eyebrow)',
          'Paper Light contrast tuning, telemetry gates, mobile P1A 44px touch floor, and 320px narrow-screen polish',
        ],
      },
      {
        category: 'Fixes',
        items: [
          'Fixed Windows Reveal in Explorer failing on paths with spaces, brackets, or Unicode characters by formatting raw /select,"<path>" arguments and stripping \\\\?\\ prefixes',
          'Fixed frontend crash guards, re-render storms, and dead settings controls discovered during the v2.5.1 audit',
        ],
      },
    ],
  },
  {
    version: '2.5.0',
    date: 'December 2026',
    headline: 'Editorial Home Hero, Noctis Affinity Search, Soulseek Swap Matrix & Collector\'s Stats',
    summary:
      'Brings the 5-template editorial Home Hero rail with a zero-orphan Recently Added grid, Noctis-first listening affinity search ranking, Collector\'s Stats with Crate Wrapped PNG export, an objective Soulseek swap matrix with automatic rollback, pure-Rust Chromaprint duplicate detection, searchable Settings with OS-Keychain BYOK and portable .cratebak backups, and a 5-tab Android Studio navigation shell.',
    highlights: [
      {
        icon: 'auto_awesome',
        tone: 'accent',
        title: '5-Template Home Hero & Zero-Orphan Grid',
        description:
          'Editorial 5-template hero rail, balanced zero-orphan Recently Added grid, and optional adaptive time-of-day section ordering.',
      },
      {
        icon: 'graphic_eq',
        tone: 'hires',
        title: 'Forensics Sweep & Objective Swap Matrix',
        description:
          'Blackman-Harris DSP, batch FLAC MD5/CRC integrity sweep, LUFS/LRA/True Peak/DR14 metrics, peer strikes, and automatic .trash/ rollback.',
      },
      {
        icon: 'query_stats',
        tone: 'ok',
        title: 'Collector\'s Stats & Crate Wrapped',
        description:
          'Local-first SQLite telemetry, Canonical Genres, Collaborator MVPs, Privacy Blur, and local 2x PNG Wrapped card export.',
      },
      {
        icon: 'smartphone',
        tone: 'warn',
        title: '5-Tab Android Studio Nav & Bell Inbox',
        description:
          'Dedicated Home, Search, Library, Studio, and Downloads tabs, New Drops Bell inbox, A-Z jump rail, and hidden-at-rest scrubber.',
      },
    ],
    sections: [
      {
        category: 'New',
        items: [
          '5-template editorial Home Hero rail, zero-orphan Recently Added grid, and optional adaptive time-of-day ordering',
          'Noctis-first listening affinity search ranking and Quick Dig (bounded relevance tie-breaker across local and catalog results)',
          'Collector\'s Stats page with Canonical Genres (alias rules), Collaborator MVPs, Privacy Blur, and local 2x PNG Crate Wrapped export',
          'Pure-Rust Chromaprint acoustic duplicate finder with 1-click undoable .trash/ cleanup, edition stacking, dynamic shelves, and batch tag editing',
          'Searchable Settings overhaul with OS-Keychain BYOK integrations, portable .cratebak backup/restore, OLED True-Black theme, Incognito Listening, font presets, diagnostics export, and 60-second onboarding v2',
          'Android 5-tab navigation (Home, Search, Library, Studio, Downloads) with New Drops Bell inbox, mobile A-Z jump rail, and hidden-at-rest scrubber',
        ],
      },
      {
        category: 'Speed & Engine',
        items: [
          'Batch FLAC MD5 and CRC integrity sweep, best-available ceiling policy, and LUFS/LRA/True Peak/DR14 mastering metrics',
          'Objective Soulseek swap matrix with automatic .trash/ rollback, peer strikes and shadow-banning, pack coherence, and share health panel',
          'Keyset-paginated 60fps virtualized Songs view and deferred SQLite migration indexes for fast upgrades from v2.4.0',
          'Updated slskd transfers.global configuration and race-streaming artist discographies with Spotify/Apple Music/Deezer URL resolution',
        ],
      },
      {
        category: 'Design',
        items: [
          'Locked signature fonts, crisp 24x24 row actions, header health pill, 1-row Library toolbar, and Platter masks/scrollbars polish',
          'Refined Home, Search, Library, Stats, and Downloads layouts across Obsidian Dark, Paper Light, and OLED True-Black',
        ],
      },
      {
        category: 'Fixes',
        items: [
          'Backend stats/search/cover data fixes and cleaner desktop/mobile consistency across all views',
          'Gated test-only ListeningAffinityIndex helpers for a warning-free Rust build',
        ],
      },
    ],
  },
  {
    version: '2.4.0',
    date: 'December 2026',
    headline: 'Sub-150ms Streaming Search, Rounded Panels Shell, Unified Groups & Platter Primitives',
    summary:
      'Brings progressive Axum NDJSON search with FTS5 trigram and Levenshtein typo tolerance, a separated 16px rounded panels desktop shell with a 44px borderless topbar, unified album groups across Downloads, Mastering, and Wanted, and polished Platter primitives with smarter discovery.',
    highlights: [
      {
        icon: 'bolt',
        tone: 'ok',
        title: 'Sub-150ms Streaming Search & Typo Tolerance',
        description:
          'Axum NDJSON progressive search, SQLite FTS5 trigram + Levenshtein typo matching, Singleflight coalescing, and direct Spotify/Apple Music/Deezer URL pasting.',
      },
      {
        icon: 'dashboard',
        tone: 'accent',
        title: 'Separated Rounded Panels Desktop Shell',
        description:
          'Clean 44px borderless topbar, 16px rounded Sidebar, Main, and Up Next panels, single-row Up Next header, and narrow-window slide-over drawer.',
      },
      {
        icon: 'layers',
        tone: 'hires',
        title: 'Unified Groups Across Downloads, Mastering & Wanted',
        description:
          'Shared album group layout with aligned covers, cover-hover expand chevrons, dense Compact Grouped mode, M3E Library Health bar, and persistent view/collapse state.',
      },
      {
        icon: 'auto_awesome',
        tone: 'warn',
        title: 'Platter Primitives & Smarter Discovery',
        description:
          'True sliding Segmented pills, B1 center-pop icons, hover-only connected Volume pill, Beets-style canonical release deduplication, ListenBrainz similar artists, Apple WebPlayKid fast path, 1-tap Mobile update, and sleek What\'s New card.',
      },
    ],
    sections: [
      {
        category: 'Speed & Engine',
        items: [
          'Axum NDJSON progressive search with SQLite FTS5 trigram + Levenshtein typo matching, Singleflight coalescing, and direct Spotify/Apple Music/Deezer URL pasting',
          'Beets-style canonical release deduplication, ListenBrainz similar artists, and Apple WebPlayKid fast path',
        ],
      },
      {
        category: 'Design',
        items: [
          'Clean 44px borderless topbar, 16px rounded Sidebar, Main, and Up Next panels, single-row Up Next header, and narrow-window slide-over drawer',
          'Unified album group layout across Downloads, Mastering, and Wanted with aligned covers, cover-hover expand chevrons, dense Compact Grouped mode, M3E Library Health bar, and persistent view/collapse state',
          'True sliding Segmented pills, B1 center-pop icons, hover-only connected Volume pill, and sleek What\'s New card',
        ],
      },
      {
        category: 'New',
        items: [
          '1-tap Mobile update flow inside the Android companion',
        ],
      },
    ],
  },
  {
    version: '2.3.0',
    date: 'December 2026',
    headline: 'Instant Discographies, Fix Match Overrides, Noctis Bridge & Linux Tray Fix',
    summary:
      'Delivers a much faster SQLite SWR discography engine, 1-click Fix Match and Apple Music Link overrides, the local Noctis Bridge API with the native C# Noctis Companion Plugin, portaled dialogs, and the Ubuntu GNOME tray menu fix.',
    highlights: [
      {
        icon: 'bolt',
        tone: 'ok',
        title: 'Instant discography loading',
        description:
          'Single-shot lookups, persistent provider maps, and SQLite SWR caching open artist catalogs immediately.',
      },
      {
        icon: 'link',
        tone: 'accent',
        title: '1-click Fix Match & Apple Music links',
        description:
          'Pin the exact artist or album match from any menu so metadata and live artwork stay locked across rescans.',
      },
      {
        icon: 'hub',
        tone: 'hires',
        title: 'Local Noctis Bridge & companion plugin',
        description:
          'Sync live imports, artwork, and playback telemetry directly with Noctis over the local bridge API.',
      },
      {
        icon: 'layers',
        tone: 'warn',
        title: 'Portaled dialogs & GNOME tray fix',
        description:
          'All modals center cleanly above the Mini Player, and Linux trays now use Tauri’s native ksni backend.',
      },
    ],
    sections: [
      {
        category: 'Speed & Engine',
        items: [
          'Blazing-fast discography engine (single-shot iTunes lookup + parallel Deezer merge, persistent provider map, SQLite SWR instant returns, interactive priority lane)',
        ],
      },
      {
        category: 'New',
        items: [
          '1-click "Fix Match / Apple Music Link" override in Artist & Album menus (locks metadata & live artwork across rescans) + 150ms desktop hover prefetch & local-first discography',
          'Local Noctis Bridge API (/api/v1/bridge/* + track_imported WS events) and native C# Noctis Companion Plugin (Noctis.Plugins.Crate v1.0.0)',
        ],
      },
      {
        category: 'Fixes',
        items: [
          'Fixed modals/sheets appearing off-center or behind the Mini Player by portaling all dialogs to document.body',
          'Fixed blank system tray menu on Ubuntu GNOME by switching Linux trays to Tauri\'s linux-ksni backend (#1)',
        ],
      },
    ],
  },
  {
    version: '2.2.0',
    date: 'December 2026',
    headline: 'Animated Covers, Full-Pane Now Playing, Live Watcher & Transfer Resilience',
    summary:
      'Brings animated Apple Music album covers and artist video banners, a true full-pane Desktop Now Playing experience, live filesystem watching, per-peer serialized Soulseek transfers, reliable 30s catalog previews, two-way Phone <-> PC Connect, and a redesigned Mastering workflow.',
    highlights: [
      {
        icon: 'motion_photos_on',
        tone: 'hires',
        title: 'Animated covers & artist banners',
        description:
          'Apple Music animated artwork and full-bleed artist motion headers bring your collection to life.',
      },
      {
        icon: 'album',
        tone: 'accent',
        title: 'Full-pane Desktop Now Playing',
        description:
          'Ambient cover lighting, centered transport controls, and a collapsible Up Next queue.',
      },
      {
        icon: 'sync',
        tone: 'ok',
        title: 'Live watcher & resilient transfers',
        description:
          'Instant filesystem indexing paired with per-peer serialized Soulseek lanes and smart failover.',
      },
    ],
    sections: [
      {
        category: 'New',
        items: [
          'Animated Apple Music album covers and full-bleed artist video banners (with opt-in Home/Library live covers and Lightbox play/pause)',
          'Live filesystem watcher for instant library updates without manual scans',
          'Affinity listening brain, rotating Recommendations, fixed New Drops, faster parallel catalog loading, and Deezer >25-track pagination',
          'Two-way Phone <-> PC Connect, per-tab route memory, instant seeded detail heroes, and Mobile Search persistence',
          'Windows NSIS branded installer and pnpm ui-check static linter',
        ],
      },
      {
        category: 'Design',
        items: [
          'True full-pane Desktop Now Playing (ambient cover mesh, dead-center controls, collapsible queue, unified device switcher) and cleaned-up Mini Player',
          'Mastering page redesign (compact Library Health strip, By Album default, single row action, strict Studio Telemetry gating)',
          'Redesigned Desktop Home cards (larger Highlights, concentric radii, 2-icon density toggle), Downloads grouped ambient strip, and Mobile polish (compact album link sheet, swipe-up Mini Player, tighter pull-to-refresh)',
        ],
      },
      {
        category: 'Speed & Engine',
        items: [
          'Soulseek PeerCoordinator per-peer serialized transfer lanes, 429 handling, pack failover, and auto-resume',
          'Reliable 30s catalog preview resolver (fresh Deezer URLs with iTunes fallback)',
        ],
      },
      {
        category: 'Fixes',
        items: [
          'Security and file integrity hardening across desktop, backend, and mobile',
        ],
      },
    ],
  },
  {
    version: '2.1.1',
    date: 'December 2026',
    headline: 'Android Splash, Top-Bar & Adaptive Icon Safe-Zone Fix',
    summary:
      'Removes the native Android launch-theme artifact on Android 12–16 devices, prevents splash image stretching, and updates all 4 adaptive launcher icon sets with the newly padded 500×500px safe-zone vinyl exports.',
    sections: [
      {
        category: 'Fixes',
        items: [
          'Removed android:background="@drawable/splash" from AppTheme.NoActionBarLaunch and enforced windowActionBar=false / windowNoTitle=true across all Android themes (plus values-v31/styles.xml) so the native ActionBar and stretched splash strip never appear above Home',
          'Installed AndroidX SplashScreen before super.onCreate() in MainActivity and configured Capacitor SplashScreen with CENTER_INSIDE scaling and matching #0e0d0c background',
          'Regenerated all 4 ic_launcher_icon{1..4} adaptive, monochrome, legacy, and dark splash screen sets (including land-xxhdpi and land-xxxhdpi) from the 500×500px safe-zone exports',
        ],
      },
    ],
  },
  {
    version: '2.1.0',
    date: 'December 2026',
    headline: 'Platter 1 Adaptive (P1A) Mobile Overhaul, Adaptive Icons & Cover-Extracted Gradients',
    summary:
      'Delivers the complete Platter 1 Adaptive (P1A) Android companion redesign with Edge-to-Edge polish, live adaptive/monochrome launcher icon switching, cover-extracted dynamic gradients on Home Highlights, and major catalog reliability fixes.',
    sections: [
      {
        category: 'Design',
        items: [
          'Platter 1 Adaptive (P1A) complete Android companion overhaul: Android 15/16 Edge-to-Edge, native 4-tab bottom bar with 56×32 active pill, container-free Album/Artist/Search views, full-page Settings, and transparent detail headers',
          'MarqueeText smooth overflow scroll, elastic horizontal rails, sleek 32px filter pills with tune trigger, custom 5-bar/5-dot playing equalizer, and full-screen Now Playing sheet',
          'Cover-extracted dynamic gradients on Home Highlights cards (Desktop & Mobile, borderless, 16px radius) with rotating Home Highlights & Recommendations',
        ],
      },
      {
        category: 'New',
        items: [
          'Option B Android Adaptive & One UI monochrome launcher icons (icon-1 to icon-4) with live launcher icon switching via activity-alias',
          'Long-press track & download action menus across Android views',
        ],
      },
      {
        category: 'Fixes',
        items: [
          'Fixed catalog metadata concurrency, timeouts, and cache locking (69/69 backend tests passing)',
          'Fixed New Releases Radar caching and added 1:1 square missing-cover fallback',
        ],
      },
    ],
  },
  {
    version: '2.0.3',
    date: 'December 2026',
    headline: 'Unified Artist Discographies, Artwork Lightbox & Persistent Catalog Cache',
    summary:
      'Brings full catalog discographies into local Artist Detail pages, adds a full-res portaled Artwork & Avatar Lightbox on desktop and mobile, and introduces persistent SQLite + React Query caching for instant repeat visits.',
    sections: [
      {
        category: 'New',
        items: [
          'Unified Artist Detail pages: opening an artist from Library now automatically resolves and merges their full catalog discography (including Not in Library)',
          'Full-res portaled Artwork & Avatar Lightbox across desktop and mobile (click any hero album cover or artist photo to view full size)',
        ],
      },
      {
        category: 'Speed & Engine',
        items: [
          'Persistent SQLite catalog caching + React Query caching for instant repeat visits on unowned albums and artists (64/64 backend tests passing)',
        ],
      },
    ],
  },
  {
    version: '2.0.2',
    date: 'December 2026',
    headline: 'Narrow-Width Polish, Readable Artist Follow & Calmer Downloads',
    summary:
      'Refines narrow-window toolbars across Library, Wanted, Mastering, and Settings, improves Artist Following readability, and replaces noisy transfer errors with calm, plain-English messages.',
    sections: [
      {
        category: 'Design',
        items: [
          'Narrow-width polish across Library (1:1 Rescan icon), Wanted (single clean action row and Collapse icon), Mastering (aligned KPI baseline with formatted counts), and Settings (faded scrollable narrow tab bar with chevrons)',
          'Moved the Artist Following indicator next to the artist name for better readability on bright artwork',
        ],
      },
      {
        category: 'Fixes',
        items: [
          'Calm, plain-English error and suspect messages in Downloads (amber for suspect, muted summary with collapsible raw Details, compact 2-row toolbar, and unified Approve wording)',
        ],
      },
    ],
  },
  {
    version: '2.0.1',
    date: 'December 2026',
    headline: 'Windows Icon Variants Fix & Tooltip Timing Polish',
    summary:
      'Fixes corrupted Windows shortcut .ico variants for clean live App Icon switching and adds Notion/Radix-style warm-up and skip-delay cooldown timing to frosted tooltips.',
    sections: [
      {
        category: 'Fixes',
        items: [
          'Fixed corrupted Windows shortcut .ico variants so live App Icon switching updates Taskbar, Start Menu, Desktop, Window, and Tray cleanly',
        ],
      },
      {
        category: 'Design',
        items: [
          'Added warm-up (500ms) and instant back-to-back cooldown (400ms) timing to frosted tooltips',
        ],
      },
    ],
  },
  {
    version: '2.0.0',
    date: 'December 2026',
    headline: 'Platter Dynamic 1: Complete Crate 2.0 Redesign',
    summary:
      'A ground-up visual and architectural overhaul on Desktop and Android: expressive typography, adaptive Dynamic Color, real Home recommendations, unified detail views, frosted chrome, and brand-new vinyl app icons.',
    sections: [
      {
        category: 'Design',
        items: [
          'Platter Dynamic 1 (PD1) design system: Cabinet Grotesk display headings + Rethink Sans UI with tabular-nums, Material Symbols Rounded variable fill morphing, calibrated Obsidian Dark & Paper Light themes, Dynamic Color (Accent Only / Full Tint) + 6 curated Accent Swatches, frosted .pd-glass chrome, smooth PD1 motion curves, and Reduce Motion toggle',
          'Unbreakable Desktop Shell: full-height drag-resizable collapsible Sidebar (Ctrl+B & Expand on Hover), locked 48px draggable top strip, and strict Capacitor.isNativePlatform() platform split',
          'Brand-new icon-1 to icon-4 vinyl app icons with live Windows taskbar, Start Menu, tray, and window switching, plus Linux system tray fix',
        ],
      },
      {
        category: 'New',
        items: [
          'Renewed Home screen: Highlights cards adapting cleanly to Dark & Light modes, real Recommended For You rail powered by catalog discovery, Finish These Records with Incomplete | Discographies switcher, and frosted edge-fade horizontal rails',
          'Unified Artist Detail tabs (zero duplicates), Grid/List views, 3-layer Mastering Progressive Disclosure (Shift+I Studio Telemetry), dedicated Downloads page, wider Spotify-style floating Mini Player with wheel-scrollable volume, and global frosted tooltips & context menus',
          'First-Run Wizard native Browse button and Soulseek Pro Filters in Search',
        ],
      },
      {
        category: 'Speed & Engine',
        items: [
          'Parallelized catalog search, artist metadata, and Home recommendations with tight per-request timeouts and stale-while-cached queries',
          'Android Mobile full PD1 parity: fixed root scrolling, compact mobile Mini Player, 4-tab frosted bottom bar, sane haptics policy, and Dynamic Color & Studio Telemetry toggles',
        ],
      },
    ],
  },
  {
    version: '1.4.1',
    date: 'December 2026',
    headline: 'Live Windows Taskbar & Start Menu Icon Switching',
    summary:
      'Changing the app icon in Settings now updates Windows taskbar, Start Menu, and Desktop shortcuts live with multi-resolution .ico assets.',
    sections: [
      {
        category: 'New',
        items: [
          'Live Windows taskbar button, pinned taskbar, Start Menu, and Desktop shortcut icon updates when switching variants in Settings',
          'Bundled multi-size Windows .ico variants (16–256px) synced to a persistent per-user folder with immediate Explorer refresh',
        ],
      },
    ],
  },
  {
    version: '1.4.0',
    date: 'December 2026',
    headline: 'Crate v2 Studio Chassis, Unified Titlebar & 4-Icon Picker',
    summary:
      'Complete Flush Studio Chassis redesign with 3 calibrated themes, unified frameless titlebar, Phosphor Icons, live desktop icon picker, and 10 backend reliability fixes.',
    sections: [
      {
        category: 'Design',
        items: [
          'Crate v2 Flush Studio Chassis redesign: 3 calibrated themes, Instrument Sans + IBM Plex Mono typography, uniform geometry, global user-select: none, docked Mini Player with volume slider, and docked Tape Deck',
          'Single unified 44px draggable frameless titlebar (toggleable in Settings)',
          'Switched icon pack to Phosphor Icons, removed raw <select> elements, added custom right-click context menu, and calmed visual hierarchy',
        ],
      },
      {
        category: 'New',
        items: [
          'New default app icon (Icon1.png) with in-app 4-icon picker and live window/tray icon swap',
          'Standardized artist-only Follow action with Heart icon',
        ],
      },
      {
        category: 'Fixes',
        items: [
          'Fixed disappearing cover cache race, Mouse Back/Forward history with sub-tab and scroll restoration, Album/Artist detail cover alignment, and compilation grouping (JACKBOYS 2 etc.)',
          '10 backend reliability, forensics, data-safety, and auth fixes (58/58 tests passing)',
        ],
      },
    ],
  },
  {
    version: '1.3.0',
    date: 'December 2026',
    headline: 'Theme Engine, Typography Relief & Pro Settings',
    summary:
      'Independent surface & accent customization on PC and Android, cleaner Instrument Sans typography, onboarding walkthrough, non-intrusive updates, and full transfer & naming controls.',
    sections: [
      {
        category: 'Design',
        items: [
          '4 Surface Themes: Warm Charcoal, Pure OLED Black, Slate Graphite, and Studio Paper Light with WCAG AA contrast across desktop and mobile',
          '6 Accent Swatches + custom hex picker with automatic button text contrast',
          'Typography relief: bundled IBM Plex Mono (Soft Tech), Clean Sans, or Classic Mono reserved strictly for specs, codecs, speeds, counts, and paths',
          'UI Density modes (Comfortable / Compact) and toggleable sleeve-art Ambient Cover Glow',
        ],
      },
      {
        category: 'New',
        items: [
          'Left-Rail Pro Settings with 6 organized sections, native folder picker, filename template presets, concurrent transfer limits, minimum peer speed filter, and Blocked/Cooled-Down Peers unblocking',
          'Interactive 4-step Quick Tour and What’s New changelog sheet',
          'Non-intrusive post-launch update toast with View & Install, Later, and Skip This Version',
          'Minimize-to-tray close behavior and optional desktop notifications on verified import',
        ],
      },
    ],
  },
  {
    version: '1.2.0',
    date: 'December 2026',
    headline: 'Parallel Engine, New Releases Radar & Android Native UX',
    summary:
      'Multi-worker downloads, cached 320px sleeve thumbnails, editorial Desk hub, New Drops radar, and tactile Android gestures.',
    sections: [
      {
        category: 'Speed & Engine',
        items: [
          'Up to 3 concurrent transfers with atomic job claiming and instant incremental single-file library indexing',
          'Cached 320px JPEG cover thumbnails in app data cache for faster scrolling on desktop and phone',
        ],
      },
      {
        category: 'New',
        items: [
          'New Releases Radar checking Followed artists for drops within the last 60 days (desktop Desk + Android local notifications)',
          'Quick Attention strip, live throughput sparkline, Reveal in Explorer, and 1-click Fix Cover Art',
          'Android swipe-to-retry/remove Deck rows, drag-to-dismiss sheets, and cached offline Shelf browsing',
        ],
      },
    ],
  },
  {
    version: '1.1.0',
    date: 'December 2026',
    headline: 'Smart 19.8 kHz Policy, LRCLIB Lyrics & Playlist Import',
    summary:
      'Calibrated spectral forensics, 1-click suspect approval, automatic synced lyrics, Spotify/Apple playlist diffing, and interactive spectrograms.',
    sections: [
      {
        category: 'Fixes',
        items: [
          'Fixed dark bass-heavy FLAC false positives (-54 dBFS) by requiring a true dead digital floor (<= -72 dBFS) for 128k MP3 rejection',
          'Smart 19.8 kHz Master Policy auto-imports genuine 16/44.1 FLAC masters with MD5 or multi-peer agreement',
          'Transliterated non-decomposing Latin characters (Ø, Ł, Đ, Æ, Œ, ß) and live missing-cache pruning on import',
        ],
      },
      {
        category: 'New',
        items: [
          'Auto-fetch synced/plain .lrc lyrics via LRCLIB without touching existing Noctis .elrc/.lrc files',
          'Lossy Upgrade Hunt in Shelf Lab and public Spotify/Apple Music playlist importer in Dig',
          'Album-level Tape Deck grouping and interactive hover crosshair + cutoff zoom in Mastering Certificate',
        ],
      },
    ],
  },
  {
    version: '1.0.1',
    date: 'December 2026',
    headline: 'Desktop 1.0 + Android Companion & FFT Timeout Guards',
    summary:
      'Initial Crate 1.0 NSIS installer, Caddy remote auth with QR pairing, offline Android queue, and Symphonia decoding resilience.',
    sections: [
      {
        category: 'New',
        items: [
          'Windows 11 NSIS installer with single-instance wake-up, System Tray mode, and GitHub Releases in-app updater',
          'Signed Android companion APK with QR pairing via Caddy HTTPS, haptics, local notifications, and offline PC queue',
          '20s hard DSP timeout, Symphonia ALAC/AIFF/Vorbis decoders, and orphaned job recovery on startup',
        ],
      },
    ],
  },
];
