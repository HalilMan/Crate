# CRATE - Master Roadmap & Execution Plan

> Repository: `C:\Users\roblo\Documents\PROJEKT CODE\Crate` (`https://github.com/HalilMan/crate`)
> Design System Spec: `DESIGN_SYSTEM.md` (**Platter 1 Dynamic / P1D**)
> Shipped Baseline: **`v2.5.3`** (`v2.5.4` Architecture, Locks & Multi-Disc Filenames ready on branch `fix/v2.5.4-multidisc-and-release`)

---

## Phase 0 - Pre-2.0 Audit & Sandbox (Do First Before Rebuilding Pages)
- [ ] Rename local repo folder from `music-manager` to `Crate`, re-attach in Antigravity, and run `graphify update .`.
- [ ] Save `DESIGN_SYSTEM.md` (`Platter 1 Dynamic`) in repo root; update `GEMINI.md` (1-line pointer to `DESIGN_SYSTEM.md` so pure Rust chats stay lean) and update `.agents/skills/crate-ui-check/SKILL.md` to reference P1D.
- [ ] **Live Perfectionist Visual & DOM Audit (1 dedicated AG chat):**
  - Enable `Chrome DevTools` plugin temporarily + `impeccable` skill on `Gemini 4 Neon Medium/High`.
  - Inspect running app at `900px`, `1280px`, `1920px` (Desktop) and `390px` (Android Mobile).
  - Run automated DOM geometry check (rendered button heights, border radii, font families, spacing drift between grouped/ungrouped children, z-index behind titlebar, Tape Deck collapse, broken images, mobile haptics & legacy logos).
  - Save findings under `## Live Audit Log` below, then disable `Chrome DevTools`.
- [ ] **Live `/design-system` Sandbox Route (Dev Only):**
  - Build a lightweight preview page inside Vite to visually verify `Cabinet Grotesk` + `Rethink Sans` (plus quick preview toggles for `Clash Grotesk` and `Aspekta`), `Material Symbols Rounded` variable `FILL` morphing, `.pd-glass` frosted recipe, Dynamic Color clamping, Soft & Sculpted radii, and Highlights cards directly in WebView2 before touching real pages.

---

## Milestone `v2.0.0` - Platter 1 Dynamic (Complete Ground-Up Redesign + Core UX) ✅ SHIPPED

### 1. Unbreakable Desktop Shell & Platform Split
- [x] Lock root viewport to `h-screen w-screen overflow-hidden flex` (never scroll `html`/`body` -> scrollbar can NEVER slide behind the titlebar).
- [x] Strict platform split via `Capacitor.isNativePlatform()` ONLY (desktop NEVER morphs into the phone app on resize).
- [x] Build full-height animated collapsible **Left Sidebar** (flush top-left to bottom-left, zero triangular gaps; `232px` expanded / `68px` slim icon rail; auto-collapses below `960px`, drag-resizable, `Ctrl+B`, Expand on Hover).
- [x] Add Noctis-style **Sidebar Customization** in Settings (toggle visibility & reorder sidebar items).
- [x] Build locked non-scrolling `48px` right-side top strip (`Back / Forward` with full `ViewState[]` + sub-tab + scroll history + Mouse buttons 3/4, `Search Ctrl K`, drag region, warning-only Soulseek chip, update pill, and toggleable `Custom Titlebar` `– / ▢ / ×` window controls).

### 2. Platter 1 Dynamic Tokens, Icons & Locked Primitives (`src/ui/`)
- [x] Bundle & wire `Cabinet Grotesk` (Display) + `Rethink Sans` (UI + `tabular-nums`, zero monospace in standard UI).
- [x] Replace all `lucide-react` / `@phosphor-icons/react` / legacy v1 `CrateIcons.tsx` SVGs with **Material Symbols Rounded** (variable `FILL 0 -> 1` morphing). Delete unused legacy icon files.
- [x] Implement perfected Dark + Light roots, protected semantic colors (`ok`, `warn`, `err`, `hires`), `.pd-glass` frosted chrome recipe, and **Dynamic Color** (both **Accent-Only** and **Full-Window Subtle Tint** options with OKLCH WCAG AA contrast clamping + 6 curated Accent Swatches).
- [x] Implement tactile spring motion curves + mandatory **Reduce Motion** toggle.
- [x] Build locked `src/ui/` primitive library (`Button`, `IconButton`, `Select`, `Segmented`, `Toggle`, `ToggleRow`, `Input`, `SearchInput`, `Card`, `HighlightCard`, `Badge`, `Modal`, `Sheet`, `CoverImage`, `EmptyState`, `Skeleton`). Zero raw `<select>` or native checkboxes anywhere.
- [x] Build **First-Class Dynamic Context Menu** (`src/ui/ContextMenu.tsx`) across Albums, Artists, Tracks, Downloads, Sidebar items, and Inputs (frosted glass, Material Symbols Rounded, keyboard nav, zero native Chromium leaks).

### 3. Desktop Page Rebuilds & Core Features
- [x] **Home ("Useful Visual Candy"):** Build Cinematic **Crate Highlights Rail** (adapts to Dark & Light modes), real **Recommended For You** rail, airy Recently Added grid, and horizontal **Finish These Records** rail (`Incomplete | Discographies` switcher, frosted edge-fade arrows).
- [x] **Search (Dig):** Clean Catalog Search + Playlist Importer (Spotify/Apple/Deezer) + **Raw Manual Soulseek Search with Pro Filters** (codec, bit depth, free slots, speed, folder match) cleanly integrated without overwhelming beginners.
- [x] **Library, Wanted & Mastering:** Promote `Wanted` and `Mastering` to 1-click sidebar pages; implement **3-Layer Progressive Disclosure** (Layer 1 calm by default "only problems speak", Layer 2 1-click Inspect Mastering Certificate anywhere, Layer 3 `Studio Telemetry` toggle + `Shift+I` for inline specs).
- [x] **Downloads Page (replaces broken bottom Tape Deck):** Full airy Steam-Downloads-style page (never squishes vertically) + quiet sidebar live progress ring/count (transfer speed shown only in Studio Telemetry mode).
- [x] **Floating Frosted Mini Player Capsule:** Bottom-center wider Spotify-style floating pill with cover, Title/Artist, Play/Pause, scrub bar, Mute, and wheel-scrollable persisted Volume slider.
- [x] **Full-Page Settings:** Left sub-rail (`Appearance`, `Sidebar & Navigation`, `Library & Folders`, `Downloads & Soulseek`, `Phone & Remote`, `Audio & Studio`, `About & Updates`), instant auto-save on toggles/dropdowns, dirty-only inline Save/Discard bar on text/path edits, 4-icon live Windows picker (`icon-1`–`icon-4`).

### 4. Android Companion Full Parity (`Capacitor 7`)
- [x] Migrate entire `src/mobile/` onto `Platter 1 Dynamic` tokens, `Cabinet Grotesk` + `Rethink Sans`, `Material Symbols Rounded`, Dynamic Color, Studio Telemetry, and new vinyl branding (remove all legacy v1 Crate logos).
- [x] Rebuild native 4-tab frosted bottom navigation (**Home** with top-right Settings gear, **Search**, **Library**, **Downloads**) + fixed root scroll + compact mobile Mini Player.
- [x] Enforce **Sane Haptics Policy**: trigger light/medium haptics ONLY on queued download confirm, pull-to-refresh threshold, and destructive confirm. Remove vibration on all regular taps.

### 5. Verification & Release (`v2.0.0`)
- [x] Verify `pnpm typecheck`, `pnpm build`, and `cargo test` in `src-tauri`.
- [x] Bump version to `2.0.0` across `package.json`, `Cargo.toml`, `tauri.conf.json`, and `android/app/build.gradle`, and update `src/data/changelog.ts`.

---

## Milestone `v2.1.0` - Platter 1 Adaptive (`P1A`) & Core Reliability ✅ SHIPPED
- [x] **Platter 1 Adaptive (`P1A`) Android Companion Overhaul:** Android 15/16 Edge-to-Edge, native 4-tab bottom bar with 56×32 active pill, container-free Album/Artist/Search views, full-page Settings, transparent detail headers, `MarqueeText` smooth overflow scroll, elastic horizontal rails, sleek 32px filter pills + tune trigger, circular artist avatars, centered download badge, long-press track & download actions, custom 5-bar/5-dot playing equalizer, and full-screen Now Playing sheet.
- [x] **Android Live Icon Switching:** Option B Adaptive & One UI monochrome launcher icons (`icon-1`–`icon-4`) with safe `activity-alias` live switching (`AppIconPlugin`).
- [x] **Home Highlights & Recommendations Polish:** Cover-extracted dynamic gradients on Home Highlights cards (Desktop & Mobile, borderless, 16px radius) + rotating Home Highlights & Recommendations.
- [x] **Catalog Reliability & Fallbacks:** Fixed catalog metadata concurrency/timeouts/cache locking (`69/69` backend tests passing), Radar cache fix, and 1:1 square missing-cover fallback.

---

## Milestone `v2.1.1` - Android Splash, Top-Bar & Adaptive Icon Safe-Zone Fix ✅ READY
- [x] Removed `android:background="@drawable/splash"` from `AppTheme.NoActionBarLaunch`, enforced `windowActionBar=false` / `windowNoTitle=true` across all themes, added `values-v31/styles.xml`, and wired `SplashScreen.installSplashScreen(this)` in `MainActivity.java`.
- [x] Configured Capacitor `SplashScreen` with `androidScaleType: 'CENTER_INSIDE'` and `#0e0d0c` background matching `@color/crateBackground`.
- [x] Regenerated all 4 `ic_launcher_icon{1..4}` adaptive/monochrome/legacy sets and all 11 splash screens (including `land-xxhdpi` and `land-xxxhdpi`) from the `500×500px` safe-zone exports.

---

## Queued - Customization Depth & Pro Soulseek Phase 1
- [ ] **Curated Typography Presets** in Settings -> Appearance:
  - Display presets: `Cabinet Grotesk`, `Bricolage Grotesque`
  - UI presets (Tier 1): `Rethink Sans` (default), `Clash Grotesk`, `Aspekta`
  - UI presets (Tier 2 candidates to evaluate): `Uncut Sans`, `BDO Grotesk`, `Overused Grotesk`, `Mona Sans`, `Gantari`, `Readex Pro`, `Archivo`
- [ ] **Mini Player Customization:** Compact vs. expanded capsule styles, artwork glow intensity, auto-hide/position preferences.
- [ ] **Browse Peer Shared Folders:** Right-click any peer or search result to browse their shared directory tree cleanly and queue entire albums/discographies.
- [ ] **Uploads & Share Health Tab (inside Downloads):** Monitor active uploads, peer queues, upload speed caps, and shared folder health.
- [ ] **Settings UX Check:** Re-evaluate full-page Settings after real v2.1 daily use (keep full-page or add optional modal preference).

---

## Milestone `v2.2.0` - Full Soulseek Client Replacement & Library Mastery ✅ READY
- [ ] **Persistent Auto-Hunt Wishlist:** Background watches for rare/unreleased tracks that automatically grab as soon as a verified lossless peer comes online.
- [ ] **Optional Soulseek Chat Rooms & Direct Messages:** Opt-in sidebar module (hidden by default so casual users never see chat clutter).
- [ ] **Full-Library Integrity Scanner (Batch FLAC CRC/MD5 + Corruption Sweep):** 1-click scan across the entire local library to flag corrupted/truncated/fake-lossless files and auto-queue clean replacements (moving bad files safely to `.trash/`).
- [ ] **Metadata & Cover Polishing Tools:** Safe tag inspection/cleanup, manual compilation grouping overrides, and bulk synced-lyrics (`.lrc`) upgrade workflow.

---

## Milestone `v2.4.0` - Streaming Search, Rounded Panels & Unified Groups ✅ SHIPPED
- [x] Axum NDJSON progressive search with FTS5 trigram + Levenshtein typo tolerance, Singleflight coalescing, and direct Spotify/Apple Music/Deezer URL pasting.
- [x] Separated 16px rounded panels desktop shell with 44px borderless topbar, single-row Up Next header, and narrow-window slide-over drawer.
- [x] Unified album groups across Downloads, Mastering, and Wanted with Compact Grouped mode, M3E Library Health bar, and persistent view/collapse state.
- [x] Platter primitives, Beets-style canonical release dedup, ListenBrainz similar artists, Apple WebPlayKid fast path, and 1-tap Mobile update.

---

## Milestone `v2.5.0` - Editorial Home Hero, Affinity Search, Forensics Mastery, Stats & 5-Tab Mobile ✅ SHIPPED
- [x] **5-Template Editorial Home Hero:** New 5-template hero rail, zero-orphan `Recently Added` grid, and optional adaptive time-of-day ordering.
- [x] **Noctis-First Listening Affinity Search & Quick Dig:** Bounded relevance tie-breaker combining Noctis and local Crate listening signals with Spotify/Apple Music/Deezer URL resolution and race-streaming artist discographies.
- [x] **Mastering Forensics & Soulseek Swap Matrix:** Batch FLAC MD5 and CRC integrity sweep, Blackman-Harris DSP, LUFS/LRA/True Peak/DR14 metrics, best-available ceiling, objective swap matrix with automatic `.trash/` rollback, peer strikes and shadow-banning, pack coherence, and share health panel.
- [x] **Library Power-Up:** Keyset pagination, 60fps virtualized Songs view, edition stacking, dynamic shelves, pure-Rust Chromaprint acoustic duplicate finder with 1-click undoable `.trash/`, batch tag editing, and mobile A-Z rail.
- [x] **Collector's Stats & `Crate Wrapped`:** Local-first SQLite telemetry, charts, Canonical Genres with aliasing, Collaborator MVPs, Privacy Blur, and local 2x PNG Wrapped export.
- [x] **Settings Overhaul & 60-Second Onboarding:** Searchable settings, OS-Keychain BYOK integrations, portable `.cratebak` backup and restore, OLED True-Black theme, Incognito Listening, font presets, diagnostics export, and onboarding v2.
- [x] **Android 5-Tab Studio Nav & Polish:** `Home | Search | Library | Studio | Downloads` bottom navigation, `New Drops` Bell inbox, hidden-at-rest scrubber, Platter masks/scrollbars polish, and locked signature fonts.
- [x] **Release Bump & Verification:** Bumped version to `2.5.0` across `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json`, and `android/app/build.gradle` (`versionCode 20105`), updated `README.md` and `src/data/changelog.ts`, and recaptured `2x` Retina showcase screenshots.

---

## Milestone `v2.5.1` - Pre-Import Metadata Hygiene, AppData Trash Isolation & Live Audit Polish ✅ READY
- [x] **Pre-Import Metadata Hygiene & Album-Split Prevention:** Canonical `ALBUMARTIST` and folder-root anchoring (featured credits stay in track `ARTIST`), sibling album folder and tag casing lock against disk + SQLite `local_albums`, and Soulseek promo comment/URL sanitization with clean `TRACKNUMBER`/`TRACKTOTAL`/`DISCNUMBER`/`DISCTOTAL`/release year and single-`CoverFront` protection.
- [x] **AppData Staging & Trash Isolation + Auto-Purge:** Moved Crate staging and Trash out of `<library_path>/.incoming` and `<library_path>/.trash` into `app_data_dir/staging` and `app_data_dir/trash`, preserved backwards-compatible Undo for legacy `.trash`, added configurable `trash_retention_days` (`7 | 14 | 30 | Never`) with lazy startup and idle pruning, loopback-only Trash APIs, and the `Trash & Cleanup` card in `Settings -> Library & Folders`.
- [x] **Windows Reveal in Explorer Fix:** Replaced quoted `/select,<path>` with normalized `raw_arg` `/select,"<clean_path>"` stripping `\\?\` prefixes and rejecting unsafe quotes so spaces, brackets, and Unicode paths highlight reliably.
- [x] **Desktop & Mobile Audit Fixes:** Concentric `p-2` surfaces + standalone hover-hiding hairlines on Library Songs/Albums/Artists lists, top-aligned Search Songs + hover-only Pause overlays, streamlined Album Detail hero paired-edition indicator, Paper contrast, telemetry gates, frontend crash/re-render fixes, and mobile P1A `44px` touch floor + `320px` polish.
- [x] **Version Bump & Verification:** Bumped version to `2.5.1` across `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json`, `android/app/build.gradle` (`versionCode 20106`), and `scripts/showcase-mock.mjs`, and updated `src/data/changelog.ts`.

---

## Milestone `v2.5.2` - Security First (Desktop, Android & Supply Chain Hardening) ✅ READY
- [x] **Desktop Tauri & Axum Hardening (Batch 1):** Strict Tauri CSP, DNS-rebinding `Host` guard, CSRF/Origin checks, `Sec-WebSocket-Protocol` WebSocket auth, short-lived route-scoped ephemeral media tickets, remote auth throttling, loopback-only host route guards, and pinned `slskd` SHA-256 verification.
- [x] **Capacitor 7.6.11 & Android Keystore (Batch 2):** Upgraded `@capacitor/core`, `@capacitor/cli`, and `@capacitor/android` to `7.6.11` (`CVE-2026-103922`), added native `AndroidKeyStore` AES-256-GCM Bearer token storage (`SecureTokenPlugin.java`) with one-time zero-logout migration, and gated WebSocket/API auth on Keystore hydration readiness.
- [x] **Android Manifest & Public-Host HTTPS Enforcement:** Disabled `allowBackup`, `fullBackupContent`, and API 31+ `data_extraction_rules.xml` transfers; locked down `MainActivity` export; enforced HTTPS for public domains while keeping local LAN / RFC 1918 / Tailscale CGNAT HTTP working, backed by `scripts/test-connection-security.ts`.
- [x] **CI Supply Chain, `SECURITY.md` & Issue Templates:** Set read-only default workflow permissions, pinned every GitHub Action to verified 40-char commit SHAs, added `SHA256SUMS.txt` and `actions/attest-build-provenance`, created `SECURITY.md` and `.github/ISSUE_TEMPLATE/*`, and bumped versions to `2.5.2` (`versionCode 20107`).

---

## Milestone `v2.5.3` - Release CI Fix, Canonical Row Presets & UI Audit Guardrails ✅ READY
- [x] **Release CI Job 4 Fix (`.github/workflows/release.yml`):** Passed `--repo "${GITHUB_REPOSITORY}"` explicitly to both `gh release download` and `gh release upload`, computed `SHA256SUMS.txt` outside `release-assets/`, and preserved SHA-pinned actions and minimal job-scoped permissions.
- [x] **Desktop vs Mobile `SearchInput` Clear Button Fix:** Kept Desktop `SearchInput` clear button sleek (`28px` on `lg`, `24px` on `md`/`sm`) while preserving the `44x44px` touch clear target strictly on Mobile.
- [x] **Single-Source-of-Truth `RowList` & `TrackRow`/`ListRow` App-Wide:** Built canonical `RowList`, `RowDivider`, `TrackRow`, `ListRow`, and `EqualizerBars` primitives in `src/ui/` (`density="standard"` default with `p-2` outer card, hover-hiding standalone `1px` separators, `32x32` ghost actions, `12px` timer gap, and universal playing equalizer -> Pause/Play hover contract) and swept every Desktop view, modal list, and `divide-y` container app-wide, plus fixed Search `Top Result` playing equalizer inset bounds.
- [x] **Design System Lock, Zero Em Dashes & `ui-audit.mjs` Guardrails:** Locked the row preset and `SearchInput` rules into `DESIGN_SYSTEM.md`, `PLATTER_ADAPTIVE.md`, and `.agents/rules/crate-invariants.md`, enforced 5 new static checks in `scripts/ui-audit.mjs` (4th-tier radii, unsafe DOM/eval sinks, `<pre>` UI font styling, `divide-y`, and em dashes), and bumped version to `2.5.3` (`versionCode 20108`).

---

## Milestone `v2.5.4` - Phase 2 Architecture, Poison-Free Locks & Multi-Disc Filenames ✅ READY
- [x] **`parking_lot` Lock Migration:** Replaced all `std::sync::Mutex` and `RwLock` usages across the entire Rust backend (`0` `std::sync` locks remaining) with non-poisoning, lower-overhead `parking_lot` locks.
- [x] **Backend & Frontend Monolith Decomposition:** Split oversized modules across Rust (`catalog`, `soulseek`, `library`, `stats`, `media_cache`, `audit`/`settings`) and React (`SettingsModal`, `ShelfPage`, `MiniPlayerBar`, `MobileDetailViews`) into focused submodules.
- [x] **Multi-Disc `1-01` Filename Prefixing:** Automatically formats multi-disc releases as `1-01 - Title.flac`, `2-01 - Title.flac`, `3-01 - Title.flac` inside a single album folder while preserving single-disc `01 - Title.flac` naming, respecting custom `{disc}` templates, and resolving `disc_total` accurately from catalog cache and album metadata.
- [x] **Version Bump & Docs Sync:** Bumped version to `2.5.4` (`versionCode 20109`) across `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json`, `android/app/build.gradle`, `scripts/showcase-mock.mjs`, `README.md`, and `src/data/changelog.ts`.
- [ ] **Material Symbols Icon Strategy (Parked):** Intentionally parked while icon bundling and styling options remain undecided; `v2.6.0` and `Noctis.Plugins.Crate v1.1` are up next.

---

## Post-`v2.5.x` Roadmap
- [ ] **Pro Soulseek Phase 1:** Browse Peer Shared Folders (directory tree + queue albums/discographies) and dedicated **Uploads & Share Health** tab inside Downloads.
- [ ] **`Noctis.Plugins.Crate v1.1`:** Support Noctis API `1.11` with `Ctrl+K` Search integration and native `AlbumPage` status/upgrade hooks.
- [ ] **Android Offline Pinning:** Pin albums/tracks directly onto the Android device for offline playback on the go.
- [ ] **`v3.0` Standalone Android:** Evaluate full standalone Android library and playback capabilities.
- [ ] **Packaging & Ecosystem:** `winget` / `scoop` / `chocolatey` manifests, self-hosted Crate website, and permanent Discord community webhooks (`https://discord.gg/xnfAFuZFQu`).

---

## Milestone `v2.3.0` - Fast Discography, Fix Match, Noctis Bridge & Linux Tray Fix ✅ SHIPPED
- [x] Blazing-fast discography engine (single-shot iTunes lookup + parallel Deezer merge, persistent provider map, SQLite SWR instant returns, interactive priority lane).
- [x] 1-click "Fix Match / Apple Music Link" override in Artist & Album menus (locks metadata & live artwork across rescans), 150ms desktop hover prefetch, and local-first discography.
- [x] Local Noctis Bridge API (`/api/v1/bridge/*` + `track_imported` WS events) and native C# Noctis Companion Plugin (`Noctis.Plugins.Crate` v1.0.0).
- [x] Portaled all modals, sheets, and overlays to `document.body` at `z-[110]` so dialogs never render off-center or behind the Mini Player.
- [x] Switched Linux system tray backend to Tauri 2.13 `linux-ksni` to fix blank Ubuntu GNOME tray menus (fixes #1).
- [x] Bumped version to `2.3.0` across `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, and `android/app/build.gradle` (`versionCode 20103`), updated `src/data/changelog.ts`.

## Milestone `v2.3.0+` - Packaging, Website & Ecosystem
- [ ] **Windows Package Managers:** Publish & automate official manifests for **`winget`**, **`scoop`**, and **`chocolatey`** (1-command install and upgrade).
- [ ] **Official Crate Website:** Build & self-host for 0 euros on existing Freebox + Dynu wildcard + Caddy setup (latest downloads, P1D visual showcase, feature walkthrough, Discord invite).
- [ ] **Discord Community Polish:** Permanent Discord invite link in `README.md`, website, and Crate's `About & Updates` page; GitHub webhook feeding `#github` and `#releases`.
- [ ] **Deeper Noctis Synergy:** Improved read-only Noctis paired-album sync, shared cover/lyrics naming standards, and optional local companion hooks.
- [ ] **Noctis Plugin (`Noctis.Plugins.Crate`):** Native missing-track, wishlist, and upgrade integration directly inside Noctis.
- [ ] **Long-Term Exploration:** Signed macOS desktop build (`.dmg` / universal binary) when needed.

## Milestone `v2.6.0` / `v2.7.0` - Future Discovery Exploration (Archived Notes)
- [ ] Deeper Spotify-style label-mate and era-based discovery rails on top of `v2.5.0` affinity search.
- [ ] Seasonal/yearly `Crate Wrapped` recap archives building on `v2.5.0` SQLite telemetry.

---

## Live Audit Log

### Phase 0 Pre-2.0 Live + Static Audit (`http://localhost:5173` - `900x720`, `1280x800`, `1920x1080`, `390x844`)

#### P0 - Structural Shell, Breakpoint & Tape Deck Failures
- **Scrollbar slides behind sticky titlebar (`src/App.tsx:662-668`, `src/index.css:129-174`)**: Root wrapper uses `min-h-screen` and `<header className="sticky top-0 z-30 h-11">`, so `document.scrollingElement` (`html`/`body`) scrolls the full viewport. The `6px` `::-webkit-scrollbar` runs beside the `44px` titlebar (`clientWidth` drops by `6px` on scrollable routes vs non-scrolling Dig), and `1280x800` Desk measured `1282px` (`+2px` width anomaly). **Fix in v2.0:** Lock root to `h-screen w-screen overflow-hidden flex` and scroll only the inner content pane.
- **Desktop morphs into `MobileShell` at `< 768px` (`src/App.tsx:1021-1030, 1040`)**: `useShouldUseMobileShell()` returns `isNativeMobile() || window.innerWidth < 768` (`matchMedia('(max-width: 767px)')`). Verified live: `768x720` renders Desktop `<Shell />`; `767x720` rips out Desktop and mounts `<MobileShell />` (`57px` mobile header, `max-w-lg` `512px` body, `58.25px` fixed bottom `<nav>`). `<Shell />` also hides top nav below `640px` (`src/App.tsx:708, 969`). **Fix in v2.0:** Gate `MobileShell` strictly on `Capacitor.isNativePlatform()`.
- **Tape Deck collapses to `77px` strip & Expand is a no-op (`src/components/TransferDrawer.tsx:746-759, 958`)**: Drawer only sets `max-h-[42vh]` / `max-h-[70vh]` with `flex-auto` body and no explicit height or `min-h`. With 1 job, rendered height is **`77px`** (`40px` header + `37px` row); clicking Expand toggles class to `max-h-[70vh]` while rendered height stays **`77px`**. **Fix in v2.0:** Replace bottom drawer with dedicated full-page `Downloads`.
- **Duplicate / mismatched Tape Deck icons**: Topbar uses Phosphor `<CassetteTape>` (`src/App.tsx:761`), while Tape Deck header (`src/components/TransferDrawer.tsx:771`), Command Palette (`src/components/CommandPalette.tsx:241`), and Mobile nav (`src/mobile/MobileShell.tsx:456`) use legacy custom SVG `<TransferTapeIcon>`; Desk "Active Hunts" adds a second text-only `Tape Deck (0)` trigger.

#### P1 - DOM Geometry, Height/Radius Drift & Viewport Wrapping
- **Desktop Top Header (`h=44px`) mixes 3 heights & 3 radii**: Back/Forward `26px` (`rounded-[5px]`), center segmented buttons `24px` (`rounded-[4px]` inside `30px` track), `Search Ctrl K` / `Tape Deck` / `Settings` `28px` (`rounded-[6px]`).
- **Settings Modal (`src/components/SettingsModal.tsx:460, 1181, 1493`)**: `894x692.75px` panel lacks `role="dialog"` / `aria-modal="true"`, mixes **5 radius scales** (`4px`, `6px`, `8px`, `rounded-lg`, `rounded-xl` `12px`) and **9 control heights** (`24px`–`40px`), and renders tiny **`12x12px`** folder-chip remove buttons (`<X className="h-3 w-3" />`).
- **Mastering Lab row misalignment (`src/pages/ShelfPage.tsx:990-1005`)**: `Suspect · FLAC 16/44.1` badge (`h=24px`) sits inline with `Certificate` / `Source` / `Replace` (`h=28px`, `4px` height mismatch) with uneven horizontal gaps (`12px` vs `12px` vs `6px`).
- **Card radius & grid issues**: Desk/Shelf cards use `rounded-[8px]`, while Dig Artists & Artist Detail cards use `rounded-xl` (`12px`). Desk "Recently Added" stays locked at 8 narrow columns (`140px` at `1280px`, `143.75px` at `1920px`), truncating almost every title. Dig/Artist 5-col grids leave lonely 1–2 card orphan rows.
- **`900x720` orphan wraps**: Desk hero telemetry splits into 3 rows (`Wanted` orphaned on row 2, `Dig New Releases` orphaned on row 3); Shelf Collection toolbar wraps `Rescan Disk` (`120x34px`) alone onto a second row.
- **Broken artwork & metadata edge cases**: `GET /api/v1/artwork/album/196112?size=320` returns HTTP `404` (`Madvillainy 2`); `My Speakers` Album Detail renders `UNKNOWN` eyebrow; artist casing inconsistent (`Nine Vicious` vs `nine vicious`).

#### P2 - Icons, Fonts, Native Inputs & Legacy Leaks (`src/` + `src/mobile/`)
- **Icon library migration pending**: **0** `lucide-react` imports, **33 files** on `@phosphor-icons/react`, and **13 files** still importing legacy v1 SVGs from `src/components/icons/CrateIcons.tsx` (`CrateMarkIcon`, `DeskIcon`, `DigIcon`, `ShelfIcon`, `MasteringOscIcon`, `MasterStampIcon`, `TransferTapeIcon`, `RotaryDialIcon`). All must migrate to **Material Symbols Rounded** (keeping only `Icon1`-`Icon4` vinyl assets).
- **Native `<select>` & `<input type="checkbox">` leaks**: **0** raw `<select>` elements. **4 real native checkbox leaks**: `src/pages/ShelfPage.tsx:797` (`45` native `16x16px` checkboxes in Wanted Queue paired with custom `18x18px` album-header buttons), `src/components/FirstRunWizardModal.tsx:189`, and `src/mobile/MobileSheets.tsx:455, 499` (`Reduce Motion`, `Auto-check updates`).
- **Fonts & monospace overuse**: App still loads `Instrument Sans` + `IBM Plex Mono` (`src/index.css:73-74`) instead of PD1 `Cabinet Grotesk` + `Clash Grotesk` (`tabular-nums`). `.font-mono-spec` appears in **30 source files** (784 live DOM nodes on Shelf Collection, 110 on Mobile Lab, 85 on Desktop Lab, 54 on Dig, 46 on Album Detail, 27 on Desk) alongside ALL CAPS eyebrows/badges (`NO JOBS IN THIS VIEW`, `CERT`, `ARCHIVE`, `WANTED`).

#### P1/P2 - Android Mobile Audit (`src/mobile/` + `390x844` Live)
- **Excessive Haptics (103 call sites across 9 files)**: `hapticTap()`/`hapticMedium()` fire on almost every regular tap - bottom tab switches (`MobileShell.tsx:210`), back button (`294`), settings gear (`316, 327`), filter pills, album/artist taps, and sheet dismissals (`MobileDeckTab.tsx` 23 calls, `MobileDeskTab.tsx` 19, `MobileSheets.tsx` 12, `PairingScreen.tsx` 12, `MobileDetailViews.tsx` 11, `MobileShell.tsx` 9, `MobileDigTab.tsx` 8, `MobileShelfTab.tsx` 8, `MobileSheet.tsx` 1). **Fix in v2.0:** Strip all regular-tap haptics; keep light/medium haptics ONLY on download queued confirm, pull-to-refresh threshold, and destructive confirm.
- **Legacy v1 logo & icons in Mobile**: `CrateMarkIcon` in `MobileShell.tsx:304` & `PairingScreen.tsx:267`; legacy `DeskIcon`, `DigIcon`, `ShelfIcon`, `TransferTapeIcon`, `RotaryDialIcon`, `MasterStampIcon` across `MobileShell.tsx`, `MobileDeskTab.tsx`, `MobileSheets.tsx`.
- **Live `390x844` geometry & state bugs**:
  - `MobileDeckTab.tsx:601`: Active filter pill `Active · 0` is `h=28.5px` (`y=74`) vs inactive `30.5px` (`y=73`) due to missing `1px` border; second toolbar mixes `36px` input, `34px` group button, and `24px` `1L`/`2L` toggle.
  - `MobileDigTab.tsx` & `MobileShelfTab.tsx`: `24px` segmented tabs sit next to `30.5px` (`Playlist`) and `36px` icon buttons (`12px` height mismatch).
  - `MobileSheets.tsx:324`: Settings modal header shows `"UNPAIRED"` while the card directly below shows green `"PC CONNECTED"`.
- **Gaps vs. PD1 4-Tab Mobile Spec (`DESIGN_SYSTEM.md` §10)**: Tabs still use legacy labels/icons (`Desk`/`Dig`/`Shelf`/`Deck`) instead of `Home`/`Search`/`Library`/`Downloads`; no `.pd-glass` frosted bottom bar; no Dynamic Color; still on `Instrument Sans` + `IBM Plex Mono` + Phosphor/v1 SVGs instead of `Cabinet Grotesk` + `Clash Grotesk` + `Material Symbols Rounded` + `Icon1`.

---

## Pre-v2.2.0 Live Audit

> Audited live against `http://localhost:5173` (Desktop `1280×800` & `900×720`) and `http://localhost:5173/?mobile=1` (Mobile `360×780`) with `studioTelemetry` OFF. Zero `src/` edits made during audit.

### Desktop (`1280×800` & `900×720`)

#### P0 - Critical
- None. Zero horizontal overflow (`scrollWidth === clientWidth`), zero MiniPlayerBar overlap over scrolled bottom content, and zero dead primary screens across all 13 desktop views (`Home`, `Explore`, `Search`, `Library`, `Wanted`, `Mastering`, `Downloads`, `Album Detail`, `Artist Detail`, `MiniPlayerBar`, `DesktopPlayerModal`, `Settings`, `CommandPalette`).

#### P1 - Locked Rule & Native Control Violations
1. **Native HTML `title=` tooltip leaks on `MiniPlayerBar` & Window Chrome**
   - **Files:** `src/components/MiniPlayerBar.tsx:1479, 1489, 1506, 1521, 1557, 1674, 1689` (also `src/App.tsx:912, 945` and `src/components/Titlebar.tsx:101, 110`).
   - **Evidence (`1280×800` & `900×720`):** 7 rendered controls inside `MiniPlayerBar` expose native browser `title` attributes (`Previous`, `Pause (Space)`, `Next`, `Stop`, `Output Device (PC / Phone)`, `Volume 85% - scroll mouse wheel to adjust`, `Mute`).
2. **Native `<input type="number">` spinner control in `Settings > Downloads & Soulseek`**
   - **File:** `src/components/SettingsModal.tsx:1316` (`Listen Port`, `min=1024`, `max=65535`).
   - **Evidence (`1280×800` & `900×720`):** Renders `role="spinbutton"` (`192×36px`) while all other inputs/controls across all 7 Settings categories are custom primitives.
3. **Non-circular Artist avatars in `CommandPalette` (`Ctrl+K`)**
   - **File:** `src/components/CommandPalette.tsx:419` (`<CoverImage ... radius="sm" className="h-9 w-9 shrink-0" />`).
   - **Evidence (`1280×800` & `900×720`):** Under the `Artists` section (`2Hollis`, `2slimey`, `Atlus Sound Team`, `B0YG1RL`), artist thumbnails render as square `radius="sm"` tiles instead of strictly circular (`radius="pill"` / `aspect-square rounded-full`).
4. **`studioTelemetry` OFF leaks raw Soulseek peer usernames on `Downloads` & `Wanted`**
   - **Files:** `src/lib/jobError.ts:9` (`humanizeJobError`), `src/pages/DownloadsPage.tsx:825` (`placeholder="Filter tracks, artists, peers…"`), and `Wanted` error button `aria-label`.
   - **Evidence (`1280×800` & `900×720`):** With Studio Telemetry OFF, failed job `My Speakers` visibly renders `"Peer edideaur2 stalled - switching peer"`, exposing raw peer username `edideaur2`, and the search placeholder references `peers`.

#### P2 - Geometry, Alignment & Interaction Polish
5. **`Home` Highlights cards truncate subtitles & awkwardly wrap titles in 4-col grid (`1280×800`)**
   - **File:** `src/pages/DeskPage.tsx:185` (`.pd-highlight-card`, `~234×224px` at `1280×800`).
   - **Evidence (`1280×800`):** Card 1 subtitle truncates to `"4 followed artists · All..."`, Card 2 truncates to `"nine vicious · 0/1 ow..."`, Card 4 wraps `"JACKBOYS 2"` awkwardly as `"JACKBOYS"` / `"2"`. (Resolves cleanly at `900×720` in 2×2 layout.)
6. **`Library` `Albums` filter input squeezes to `93.8px` at `900×720`**
   - **File:** `src/pages/ShelfPage.tsx:537` (`Filter albums...`).
   - **Evidence (`900×720`):** Single-row toolbar compresses `textbox "Filter albums..."` (`x:641.2, h:36`) to `w: 93.8px` (vs `285.8px` at `1280×800`), causing typed queries to clip almost immediately.
7. **`MiniPlayerBar` Seek bar narrows to `80px` at `900×720`**
   - **File:** `src/components/MiniPlayerBar.tsx:1535, 1544` (`min-w-[80px] flex-1`).
   - **Evidence (`900×720`):** `[role="slider"][aria-label="Seek"]` shrinks to `w: 80px`, matching the `80px` volume slider width.
8. **`Search` `TrackRow` duration horizontal shift & slow initial remote artist images**
   - **File:** `src/pages/DigPage.tsx:1296-1329`.
   - **Evidence (`1280×800`):** Rows with an `Owned` pill (`74px` wide) vs a single `Grab` icon (`32px` wide) shift the duration column horizontally instead of aligning on a fixed right column; 6/8 `dzcdn.net` artist circles initially rendered blank dark circles before populating.
9. **Top-bar `Back` button no-op from `Artist Detail` & sticky collapsed sidebar after resize**
   - **File:** `src/App.tsx:866` (Back button & `< 960px` sidebar auto-collapse).
   - **Evidence:** Clicking enabled `Back (Mouse 4 / Alt+Left)` on `#/artist/local/12` did not return to `#/album/local/87`. Resizing from `900×720` (auto-collapsed `68px` rail) back to `1280×800` left the sidebar stuck at `68px` until manually expanded.
10. **Broken album artwork `404` (`/api/v1/artwork/album/196112`)**
    - **Evidence (`1280×800`, `900×720`, & Mobile `360×780`):** `GET /api/v1/artwork/album/196112?size=320` (and `?size=160` on Mobile) returns `HTTP 404 Not Found` across Library, Wanted, and Mastering.

---

### Mobile (`360×780`, `?mobile=1`)

#### P0 - Critical
1. **`Artist Detail` transparent top bar overlaps scrolled content (no backdrop on scroll)**
   - **File:** `src/mobile/MobileShell.tsx:513-521, 625` (`className={isDetailView ? 'absolute left-0 right-0 top-0 z-30' : ...}` + scroll state sync).
   - **Evidence (`360×780`, `step_82_shot_1_artist_songs_bottom.png`):** `<header>` (`360×57px`) is transparent at `y=0` (expected), but remains transparent with no opaque/frosted backdrop when scrolling `Artist Detail` (`Songs` tab), causing track text (`39 Grey / Days Before Rodeo`) to collide directly behind `← Artist` and `⋮`. (`Album Detail` clips cleanly below `y=57`.)

#### P1 - Accessibility, Touch Floor (`< 44px`) & Interactive Structure
2. **Invalid nested `<button>` inside track row `<button>` on `Album Detail`**
   - **File:** `src/mobile/MobileDetailViews.tsx:1108, 1271` (`aria-label="Inspect mastering details for ..."`).
   - **Evidence (`360×780`):** Tracks with a mastering badge (e.g., `VELOUR`, `FLORIDA FLOW` on `JACKBOYS 2`) render a `<button>` (`78.8×44px`) nested inside the outer track-row `<button>` (invalid HTML / unpredictable tap dispatch).
3. **Widespread `< 44px` touch targets across Mobile screens (P1A touch floor violation)**
   - **`Segmented` tabs (`34px` tall across `Home`, `Search`, `Library`, `Downloads`, `Settings`):** `src/ui/Segmented.tsx:29` - all mobile segmented pills measure `34px` height (`Catalog` `73.4×34`, `Soulseek` `81.2×34`, `Albums` `76.1×34`, `Artists` `69.6×34`, `Wanted` `77.4×34`, `Mastering` `88.9×34`, `All`/`Active`/`Issues`/`Done` `34px`, `Incomplete`/`Discographies` `34px`, and 7 Settings segmented tabs `34px`).
   - **`SearchInput` clear button (`24×24px`) & `42px` mobile toolbars:** `src/ui/SearchInput.tsx:44` (`Clear search` is `24×24px`); `src/mobile/MobileDigTab.tsx:768, 779, 806` (`Import playlist` `44×42`, `Switch to list view` `44×42`, `Sort and filter` `32×44`, `All` pill `39.5×44`, search input `42px`); `src/mobile/MobileShelfTab.tsx:495` & `src/mobile/MobileDeckTab.tsx:828, 856` (`42px`-tall inputs & toolbar buttons, Mastering row `220×40.2px`).
   - **`Home` Highlights CTAs (`40px`) & `Recommended For You` label buttons (`34.4px`):** `src/mobile/MobileDeskTab.tsx:600, 629, 1021` (`Complete Record` `165.8×40`, `Upgrade to Lossless` `180.9×40`, `Open Record` `140.1×40`).
   - **`Artist Detail` `See all` button (`32px`):** `src/mobile/MobileDetailViews.tsx:2210, 2229` (`87.5×32px`).
   - **`MobilePlayerSheet` header album button (`16.2px`) & Seek input (`16px`):** `src/mobile/MobilePlayerSheet.tsx:411, 510` (`JACKBOYS 2` `69.5×16.2px`, `.pd-range` `328×16px`).
   - **`Settings` switches (`44×24px`):** `role="switch"` inputs measure `24px` tall (relying on outer `cursor-pointer` row wrapper).

#### P2 - Truncation, Alignment, Telemetry & Copy Polish
4. **`Settings > Home Layout` section labels truncate with `...` at `360px`**
   - **File:** `src/mobile/MobileSheets.tsx:1000, 1036`.
   - **Evidence (`360×780`, `step_236_shot_1_settings_bottom.png`):** Labels clip to `"Recommended Fo..."` and `"Finish These Reco..."`.
5. **`Downloads` leaks raw Soulseek peer username when `studioTelemetry` is OFF**
   - **Files:** `src/mobile/MobileDeckTab.tsx:615, 828` & `src/lib/jobError.ts:9`.
   - **Evidence (`360×780`):** Failed item (`My Speakers`) displays `"Peer edideaur2 stalled - switching peer"`, and filter input says `"Filter track or peer…"`.
6. **`Search` sibling toolbar height mismatch (`42px` vs `44px`)**
   - **File:** `src/mobile/MobileDigTab.tsx` (top search row).
   - **Evidence (`360×780`):** Search input (`h: 42px, y: 70`) sits beside `Go` button (`h: 44px, y: 69`).
7. **`Library > Artists` singular/plural copy bug**
   - **File:** `src/mobile/MobileShelfTab.tsx:764, 821`.
   - **Evidence (`360×780`):** Renders `"1 releases · 1 tracks"` (`B0YG1RL`, `Don Toliver`, `Glo`).
8. **`What's New in Crate` modal shows horizontal scrollbar under version pills at `360px`**
   - **File:** `src/components/WhatsNewModal.tsx:77` (`overflow-x-auto pb-1`, missing `pd-scrollbar-none`).
   - **Evidence (`360×780`):** Visible scrollbar renders beneath version pill strip on mobile.
9. **`PairingScreen` (`src/mobile/PairingScreen.tsx`) - Live Unreachable (Static Check Passed)**
   - **Note:** Non-destructive URL overrides redirected to `Home` because live PC pairing is active (did not click `Disconnect` to preserve live pairing). Static audit of `src/mobile/PairingScreen.tsx` found `0` native `<select>`/checkbox/number-spinner/`title=` leaks and `0` `more_vert` buttons.

#### Mobile Locked Rules Verified Passing (`360×780`)
- **`Explore`** passed completely clean (`0` defects, `104×104` circular artist avatars, `0` `< 44px` targets, `0` overflow).
- **Zero `⋮` (`more_vert`) on mobile track/download rows** (`Album Detail`, `Artist Detail`, `Downloads`, `Search`, `Library` all clean).
- **`MobileSettings`** hides both Bottom Navigation Bar (`navCount: 0`) and Floating Mini Player (`miniExpandCount: 0`) even during active playback.
- **`MobilePlayerSheet`** hides volume slider (`0` volume controls) and centers `Prev | Play | Next` (`Certificate` left, borderless `Stop` right).
- **`ArtworkLightbox`** is strictly square (`288×288px`, `rounded-[16px]`) on both Album and Artist Detail.
- **Zero horizontal overflow** (`scrollWidth === 360`) and **zero native `<select>` / checkbox / `[title]` leaks** across all audited mobile screens.