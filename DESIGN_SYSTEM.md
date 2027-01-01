# PLATTER 1 DYNAMIC (P1D) - Crate 2.0 Design System & Architecture Spec

> Version: 1.0 (Crate 2.0 Foundation)
> Scope: Windows 11, Linux (WebKitGTK 4.1), and Android (Capacitor 7)
> Status: Authoritative source of truth for all UI, motion, shell geometry, and component work in Crate.

---

## 1. Philosophy & Creative Direction

**Platter 1 Dynamic (P1D)** is Crate's signature design language: **Lively Tonal Expressive**.
It combines bold, joyful modern consumer energy (inspired by Deezer's confidence and Android 16 / Material 3 Expressive's engineering completeness) with restrained, consistent frosted-glass optical depth on floating chrome.

### Core Principles
1. **Borrow M3 Expressive's discipline, not Google's widgets:** Every component has a defined role, shape, surface layer, motion curve, and complete state matrix (default, hover, focus, active, disabled, loading, empty, error). Zero half-baked screens or unstyled browser defaults.
2. **Useful visual candy:** Opening Crate should feel fun, warm, and rewarding. Lead with large, vibrant album artwork paired with direct actions, never cold spreadsheets or developer debug panels.
3. **Calm by default, deep on demand:** Beginners and casual listeners see a clean, stress-free music experience. Audiophiles and power users get 1-click deep forensics anywhere plus an instant Studio Telemetry overlay.
4. **Zero half-assed translucency:** Main content stays 100% opaque tonal surfaces (fast and crisp at 60fps across Windows WebView2, Linux WebKitGTK, and Android WebView). Frosted glass is strictly reserved for floating/elevated layers and applied consistently everywhere those layers appear.
5. **Strict primitive discipline:** Pages compose ONLY from locked primitives in `src/ui/`. No ad-hoc heights, random border radii, or one-off button overrides inside page files.

---

## 2. Typography (2 Voices, Zero Monospace in UI)

Monospace fonts are **banned** from standard UI badges, track durations, album counts, and telemetry readouts. All numbers align cleanly using proportional typography with CSS `font-variant-numeric: tabular-nums`.

### Active P1D Font Pairing (Locked Default)
- **Display Voice:** `Cabinet Grotesk` (Indian Type Foundry / Fontshare)
  - Used for: Page titles, Home Highlights hero headlines, Album/Artist detail titles, modal/empty-state hero headings.
  - Tracking: `-0.025em` on headings `>= 24px`, `-0.015em` on `18px-22px`.
- **UI Workhorse Voice:** `Rethink Sans` (Google Fonts / Fontsource Variable)
  - Used for: Navigation, buttons, inputs, dropdowns, track rows, subtitles, Settings, badges, file paths, diagnostic details, and all numeric specs (`tabular-nums`).
- **Zero Monospace Anywhere in UI:** `font-mono` and monospace font families are strictly banned everywhere in `src/` and `src/mobile/` (including Settings path inputs like `Music Library Folder` and expandable diagnostic logs). Enforced automatically by `pnpm ui-check`.

### Type Scale
- `display-lg`: `32px` / `1.12` / `Cabinet Grotesk` `700` (Album & Artist hero titles)
- `display-md`: `24px` / `1.18` / `Cabinet Grotesk` `700` (Page titles, Highlights headlines)
- `heading-sm`: `17px` / `1.25` / `Cabinet Grotesk` `600` (Section headings, modal titles)
- `body-md`: `14px` / `1.45` / `Rethink Sans` `400` / `500` (Track titles, Settings labels, primary body)
- `body-sm`: `13px` / `1.40` / `Rethink Sans` `400` / `500` (Buttons, inputs, sidebar items, metadata)
- `caption`: `12px` / `1.35` / `Rethink Sans` `500` (Secondary subtitles, helper descriptions, counts with `tabular-nums`)
- `micro`: `11px` / `1.20` / `Rethink Sans` `600` (Compact status chips, keyboard shortcuts, `tabular-nums`)

### Casing & Selection Rules
- **Buttons & Tabs:** Always Sentence Case or Title Case. **Never `ALL CAPS`** on buttons.
- **Text Selection:** Global `user-select: none` on `html, body` and all UI chrome (buttons, nav, headers, badges, tabs). Re-enable `user-select: text` ONLY on `input`, `textarea`, `code`, `pre`, and elements marked `.selectable` (detail-page titles, error details, peer names, file paths).

### Signature Typography Lock
- Crate intentionally locks ONE brand pairing across Desktop and Mobile: **`Cabinet Grotesk`** (Display) + **`Rethink Sans`** (UI, with `tabular-nums` and `liga 0, calt 0, dlig 0`). No font-switching presets are exposed in Settings.

---

## 3. Iconography (`Material Symbols Rounded`)

- **Single Icon Library:** Google **Material Symbols Rounded** (variable icon font).
- **Zero Legacy Leaks:** Remove all `lucide-react`, `@phosphor-icons/react`, and legacy custom v1 SVG icons from `CrateIcons.tsx` (keep ONLY the official vinyl app icon assets `Icon1`-`Icon4`). Never show duplicate icons for the same feature (e.g., two Tape Deck icons).
- **Variable Axes & Activation Pop:**
  - Default inactive state: `'FILL' 0, 'wght' 400, 'GRAD' 0, 'opsz' 24`
  - Active nav / active toggle / primary Play-Pause-Heart state: instant crisp `'FILL' 1, 'wght' 500, 'GRAD' 0, 'opsz' 24` swap paired with **B1 Center Spring Pop** (`transform-origin: center`, `200ms cubic-bezier(0.22, 1.4, 0.36, 1)`: `0.82 -> 1.11 -> 1.0`, disabled under `Reduce Motion`). Zero slow sideways `font-variation-settings` contour smear.
- **Strict Icon Sizing:**
  - Inside `sm` (`32px`) controls: `18px`
  - Inside `md` (`38px`) controls & sidebar items: `20px`
  - Inside `lg` (`44px`) controls & mobile bottom nav: `22px` to `24px`

---

## 4. Color System, Dynamic Color & Restrained Frosted Glass

### 4.1 Perfected Base Roots (Dark Default + Light Counterpart)
Depth is built through clean tonal surface elevation (`surface-0` -> `surface-1` -> `surface-2` -> `surface-3`), NOT heavy borders around every card.

**Dark Root (Obsidian Base):**
- `--pd-surface-0`: `#09090B` (Window canvas / deep well)
- `--pd-surface-1`: `#111114` (Sidebar & top strip base)
- `--pd-surface-2`: `#18181D` (Cards, inputs, panels)
- `--pd-surface-3`: `#22222A` (Hover states, elevated controls)
- `--pd-ink-1`: `#F7F7F8` (Primary text)
- `--pd-ink-2`: `#A3A3AE` (Secondary text)
- `--pd-ink-3`: `#686875` (Muted hints & disabled)
- `--pd-hairline`: `rgba(255, 255, 255, 0.08)` (Subtle separators)
- `--pd-hairline-strong`: `rgba(255, 255, 255, 0.14)` (Focused/elevated borders)

**Light Root (Soft Warm Paper / Stone Base):**
- `--pd-surface-0`: `#EAE7E1` (Window canvas)
- `--pd-surface-1`: `#E1DDD5` (Sidebar & top strip)
- `--pd-surface-2`: `#F4F2ED` (Cards, inputs, panels)
- `--pd-surface-3`: `#D8D3C9` (Hover states, elevated controls)
- `--pd-ink-1`: `#141416` (Primary text)
- `--pd-ink-2`: `#4A4A52` (Secondary text)
- `--pd-ink-3`: `#6C6C76` (Muted hints)
- `--pd-hairline`: `rgba(20, 20, 22, 0.12)`
- `--pd-hairline-strong`: `rgba(20, 20, 22, 0.20)`

### 4.2 Accent & Noctis-Inspired Dynamic Color
- **Default Accent (when Dynamic Color is OFF):** Vibrant signature Crimson-Coral (`#E84855` dark / `#D13444` light, echoing `Icon1`'s vinyl label), plus a curated set of vibrant tested accent swatches in Appearance.
- **Dynamic Color (Optional Toggle, Inspired by Noctis):**
  - Extracts a vibrant, harmonized accent from the currently playing or viewed album cover.
  - **2 User-Selectable Scopes:**
    1. **Accent Only:** Updates primary accent, active nav highlights, Mini Player glow, and Album/Artist hero wash while keeping base surfaces neutral.
    2. **Full-Window Subtle Tint:** Gently shifts `surface-0` through `surface-3` and sidebar toward the active album hue at strictly clamped low chroma (`<= 6%` saturation tint) so contrast never muddies.
  - **Strict Contrast Guardrail:** Every extracted accent is clamped in OKLCH lightness/chroma before applying so text on solid pill CTAs always passes WCAG AA (`>= 4.5:1`), computing `--pd-accent-ink` (`#FFFFFF` or `#0E0E11`) automatically.

### 4.3 Protected Semantic Colors (NEVER Overridden by Accent or Dynamic Color)
Semantic status meanings stay constant regardless of theme or album art:
- `--pd-ok`: `#3CC67A` (dark) / `#1B874B` (light): Verified lossless / completed
- `--pd-warn`: `#F0A93B` (dark) / `#B86E08` (light): Suspect rip / lossy upgrade available / paused
- `--pd-err`: `#F05252` (dark) / `#C92A2A` (light): Failed download / corrupted audio / offline error
- `--pd-hires`: `#A78BFA` (dark) / `#6D28D9` (light): 24-bit / Hi-Res badge (visible in Inspect / Studio Telemetry)
- Status badges use calm tinted backgrounds (`12%` opacity fill + crisp text, no heavy neon borders).

### 4.4 Restrained Frosted Glass Recipe (Floating Chrome ONLY)
Strictly applied to: **Floating Mini Player Capsule**, **Context Menus**, **Dropdown Popovers**, **Modals / Inspection Sheets**, and **Mobile Bottom Bar**. Never used on main scrolling album grids or Settings cards.

    .pd-glass {
        background: color-mix(in srgb, var(--pd-surface-2) 78%, transparent);
        backdrop-filter: blur(22px) saturate(165%);
        -webkit-backdrop-filter: blur(22px) saturate(165%);
        border: 1px solid rgba(255, 255, 255, 0.12); /* Light mode: rgba(0, 0, 0, 0.08) */
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
    }

---

## 5. Shape Language (Soft & Sculpted) & Geometry Scale

### Border Radius Tokens (Locked 3-Tier System)
- **Tier 1 - Subtle / Inner (`--r-sm: 8px`):** Nested items, context menu rows, inner covers, album thumbnails, compact row controls.
- **Tier 2 - Card / Panel (`--r-lg: 16px`):** ALL cards, panels, modals, sheets, Settings containers, Context Menus, Dropdown Popovers, Home Highlights hero cards, and Recommended/Catalog cards (`8px` inner cover + `8px` pad = `16px` outer; no separate `20px` tier).
- **Tier 3 - Full Pill (`--r-pill: 9999px`):** Buttons, segmented tracks & sliding thumbs, toggles, search inputs, active sidebar pills, status chips, connected volume pill, Floating Mini Player capsule.
- *(Plus `--r-joint: 3px` micro-corners reserved strictly for M3E connected inner joints.)*

**Concentric Nesting Rule:** Whenever a rounded element sits inside a padded container, enforce `outer_radius = inner_radius + padding` (e.g., `8px` menu item or cover inside `8px` padding = `16px` outer container). No pinched corners anywhere.

**Mandatory Row & Row-Container Primitives (`RowList`, `TrackRow`, `ListRow`):**
- NEVER hand-roll row paddings, `border-b`, `divide-y`, or custom play/pause hover overlays inside page or modal components. Always compose the canonical shared presets exported from `src/ui/` (`RowList`, `RowDivider`, `TrackRow`, `ListRow`).
- **`RowList` Container:** `16px` (`--r-lg`) rounded card (`surface="surface-1" | "surface-2"`) with locked symmetrical `p-2` (`8px`) outer padding on all 4 sides (`16px outer - 8px pad = 8px --r-sm` inner concentric match). Automatically renders standalone `1px` inset hairline separators (`mx-2` / `mx-3`) between adjacent rows that fade to `opacity-0` above and below hovered, keyboard-focused, playing, or selected rows.
- **`TrackRow` / `ListRow` Density Presets (`density="standard"` default vs `density="compact"`):**
  - `density="standard"` (DEFAULT): Symmetrical `p-2` (`8px`) row padding, `rounded-[8px]` (`--r-sm`) highlight, `gap-3` (`12px`) internal rhythm, `40x40` cover thumbnails, **Standard `32x32` ghost icon buttons** (never `24x24` micro-actions), and a locked `12px` (`gap-3`) gap before the far-right `tabular-nums` duration timer.
  - `density="compact"` (strictly for dense grouped child rows or explicit compact list modes): Symmetrical `px-2 py-1.5` padding, `rounded-[8px]` highlight, `28x28` covers, and `24x24` `.pd-micro-action` buttons.
- **Universal Playable Track Animation & Hover Contract:** Every playable row app-wide renders an animated 3-bar equalizer (`EqualizerBars` / `.pd-eq-bars`) centered inside its playback slot (over the `40x40` cover on thumbnail rows, or in the track-number column on numbered tracklists) while playing at rest, swaps cleanly to `Pause` on fine-pointer hover / `:focus-visible`, and shows crisp `Play` on hover / `:focus-visible` when not playing.
- Drag-reorder rows (`Sidebar Customization`, `Home Layout`) maintain balanced horizontal and vertical `items-center` padding so the 6-dot handle and `Toggle` sit centered with breathing room.

**Zero Floating Cover Year Badges & Unified Section Arrows:** Never overlay floating year pills (e.g. `2025`) on album or release cover artwork anywhere in the app; place release years cleanly in metadata subtitles or omit them. Every `See all` and `See more` section header action uses the identical `arrow_forward` right-arrow icon and spacing.

**Scroll-Aware Edge-Fade Masks (Locked Invariant):** Every horizontal scrollable rail, chip strip, and overflowing search/filter text input MUST apply smooth CSS `mask-image` edge fades. Horizontal rails fade on the left edge ONLY when scrolled past start (`scrollLeft > 4`) and fade on the right edge ONLY when more content remains (`scrollLeft + clientWidth < scrollWidth - 4`). Overflowing search/filter text inputs fade their overflowing edge(s) smoothly so text never hard-clips mid-letter.

**`0px` Invisible Scrollbars (Locked Invariant):** Native scrollbars MUST NEVER take layout width, reserve gutters, or shift page layout across tabs, modals, drawers, rails, or virtual lists (`scrollbar-width: none; -ms-overflow-style: none;` and `::-webkit-scrollbar { width: 0; height: 0; display: none; }` applied globally).

### Spacing & Control Height Scale (`4px` base / `8px` rhythm)
- **Locked Control Heights:**
  - `sm` = `32px` (`h-8`, `px-3`, `12px` text, `18px` icon): inline row actions, compact filters, header controls.
  - `md` = `38px` (`h-[38px]`, `px-4`, `13px` text, `20px` icon): standard buttons, inputs, dropdown triggers, segmented controls.
  - `lg` = `44px` (`h-11`, `px-5`, `14px` text, `20px` icon): primary search bar, hero CTAs, modal primary actions.
- **`SearchInput` Clear Button Rule (Desktop vs Mobile):** Keep the clear `X` button sleek (`28-32px`, `h-7 w-7` for `lg` and `h-6 w-6` for `md`/`sm`) on Desktop so it never collides with the `44px` search bar borders. Apply `44x44px` (`h-11 w-11`) strictly on Mobile (`mobile` prop / native Mobile shell) to preserve Mobile's `>= 44px` touch floor.
- **Row Alignment Rule:** Every sibling control on the same horizontal toolbar or row MUST share the exact same height token (`sm`, `md`, or `lg`), vertical center alignment, and uniform `gap-2` (`8px`) or `gap-3` (`12px`).
- **Button Hierarchy Rule:** Reserve solid accent fill (`--pd-accent`) strictly for **one** primary action per view or section. All repeated row actions (`Grab`, `Replace`, `Upgrade`, `Inspect`) use calm tonal secondary or ghost styling.

---

## 6. Tactile Motion Language (M3 Expressive Spirit)

- **Spring Overshoot (Pop-ins: Mini Player, Context Menu, Popovers, Highlights hover):**
  - `cubic-bezier(0.34, 1.56, 0.64, 1)`, `220ms`
- **Smooth Decel (Structural: Sidebar collapse/expand, Sheet slide, Page transitions):**
  - `cubic-bezier(0.2, 0.9, 0.2, 1)`, `240ms`
- **Tactile Press Feedback:**
  - Primary/secondary buttons scale subtly to `scale(0.97)` on `:active` (`100ms`).
- **Icon Morph:**
  - Material Symbols Rounded smoothly morphs `'FILL' 0` <-> `'FILL' 1` (`180ms`) on active nav & Heart/Play states.
- **Accessibility:** Mandatory **Reduce Motion** toggle in Settings -> Appearance (also honors OS `prefers-reduced-motion: reduce`), collapsing springs to clean `100ms` opacity fades.

---

## 7. Unbreakable Desktop Shell & Navigation Architecture

### 7.1 Locked Viewport Frame - Separated Rounded Panels Shell
- Root container MUST be `h-screen w-screen overflow-hidden flex flex-col bg-[var(--pd-surface-0)]` (never scroll `html` or `body`!).
- **Full-Width Sleek Topbar (`h-11` / `44px`, `shrink-0`, over `--pd-surface-0`, ZERO bottom border line, `data-tauri-drag-region`):**
  - Left: ONLY `<-` / `->` Back & Forward history icon buttons (`32px`, wired to full `ViewState[]` + sub-tab + scroll history + Mouse buttons 3 & 4). No Crate logo or app title text in the topbar.
  - Center: clean empty window drag region (double-click maximizes/restores).
  - Right: `Studio` neutral chip (only when `studioTelemetry` is ON), Soulseek warning chip (HIDDEN when healthy/online; shown ONLY when Paused/Offline/Error), Update pill (only when an update is available), and toggleable custom window controls (`46x44` Minimize / Maximize / Close, red hover on Close).
- **Separated `16px` (`--r-lg`) Rounded Panels Workspace (`flex-1 min-h-0 flex gap-2 px-2 pb-2`):**
  - **Left Panel - Collapsible & Resizable Sidebar (`--pd-surface-1`, `rounded-[16px]`, `overflow-hidden`, zero right border):**
    - Drag-resizable (`180px`–`320px`, default `232px`); Collapsed icon-rail width: `68px` (smoothly animated with fixed icon X offset and symmetric horizontal padding so collapse never jumps; `Collapse` matches `Settings` `38px`). Optional `Expand on hover` floats with `.pd-glass` and `16px` corners.
    - **Responsive Desktop Rule:** Desktop NEVER morphs into the phone layout at narrow widths! Below `960px` window width, the sidebar smoothly auto-collapses to the `68px` icon rail while keeping full desktop ergonomics.
    - **Default Sidebar Order (Customizable: toggle visibility & reorder in Settings!):**
      1. `Home`
      2. `Search` *(Dig + Playlist Import + Raw Manual Soulseek Search)*
      3. `Library` *(Albums / Artists)*
      4. `Wanted` *(Missing tracks & New Drops)*
      5. `Mastering` *(DSP Forensics & Lossy Upgrades)*
      6. `Downloads` *(Dedicated page; sidebar item displays a quiet live progress ring + count when active, plus raw speed ONLY when Studio Telemetry is ON)*
      - *Pinned Bottom:* `Settings` + Sidebar Collapse/Expand button.
  - **Main Stage Panel (`<main>`, `--pd-surface-1`, `rounded-[16px]`, `overflow-x-hidden overflow-y-auto`):**
    - ONLY this pane scrolls; full-bleed Artist Hero and detail views clip cleanly inside its `16px` corners with zero harsh T-junctions or wireframe borders. Bottom padding (`pb-28` when player active) ensures content never hides behind the Floating Mini Player capsule.
  - **`NowPlayingPage` + Responsive `Up Next` Panel:**
    - Single-row `Up Next` header (`Up Next` title + track count + close toggle on one horizontal row); when closed, only a quiet floating `Up Next` toggle sits top-right of the stage.
    - **Wide (`>= 900px`):** `Up Next` sits beside the Now Playing stage as a peer `16px` rounded `--pd-surface-1` panel separated by an `8px` (`gap-2`) gutter with independent `overflow-y-auto` scroll.
    - **Narrow (`< 900px`):** `Up Next` opens as a floating `.pd-glass` slide-over overlay drawer (`rounded-[16px]`) on the right edge with click-outside backdrop dismissal while the centered cover and transport stay intact behind it.

### 7.2 Floating Frosted Mini Player Capsule
- Anchored bottom-center inside the content column (`bottom-5`, wide Spotify-style capsule `max-width: 820px`, `w-[min(820px,calc(100%-48px))]`, `h-14` / `56px`, `--r-pill`, `.pd-glass`).
- Outer overlay uses `pointer-events-none` so content beside it remains clickable; capsule uses `pointer-events-auto`.
- Contents: `38x38` rounded cover art, Title + Artist, full transport cluster (**Previous**, **Play/Pause** pill with `Material Symbols Rounded` filled morph, **Next**, **Stop**), wide `flex-1` continuous scrub bar (`5px` rounded fill track + crisp `4×14px` vertical rounded bar handle) with `tabular-nums` elapsed/total, and a wheel-scrollable (`±5%` steps) Mute + Volume zone.

### 7.3 Dedicated Downloads Page (Replacing Cramped Bottom Tape Deck)
- Full, spacious page (inspired by Steam Downloads):
  - Clean summary header + segmented filter (`All`, `Active`, `Needs Action`, `Completed`) + Search + bulk actions (`Retry Failed`, `Clear Done`).
  - Generous rows that NEVER squish vertically, with clean progress bars, peer info (tucked in Studio Telemetry mode), and clear 1-click actions (`Inspect`, `Repick`, `Reveal in Explorer`, `Cancel`).

### 7.4 Home Page ("Useful Visual Candy")
- **Section 1: Crate Highlights Rail** (3 to 4 tall `16px`-rounded borderless hero cards with uniform `16px` padding, bold `Cabinet Grotesk` titles, ambient gradient extracted from each card's own displayed album cover with calm contrast-clamped dark/light fallbacks, softly tilted/layered concentric album cover art thumbnails showcasing the concerned album covers, or random shelf covers when none are pending, and 1-click actions):
  1. New Drop Spotlight *(when followed artists have new releases)*
  2. Almost Complete Record *(e.g. "3 tracks left" + 1-click Complete)*
  3. Lossless Upgrade Spotlight *(favorite MP3 album + 1-click Upgrade)*
  4. From Your Vault / Verified Master *(keeps Home inspiring even when library is spotless)*
- **Section 2: Recently Added:** spacious, generous album grid (clean covers, zero fake progress bars).
- **Section 3: Finish These Records:** clean horizontal scroll rail (never leaves an awkward lonely 1-card orphan row!).

### 7.5 Full-Page Settings
- Dedicated page (not a cramped modal) with clean left category list (`Appearance`, `Sidebar & Navigation`, `Library & Folders`, `Downloads & Soulseek`, `Phone & Remote`, `Audio & Studio`, `About & Updates`) and spacious `20px`-rounded section cards.
- All toggles and dropdowns auto-save immediately; text/path edits show a clean inline "Save / Discard" bar ONLY when dirty.
- Includes `App Icon` 4-variant live picker (`Icon1`-`Icon4`, updating desktop window, tray, taskbar, and Start Menu `.lnk` on Windows), `Custom Titlebar` toggle, `Dynamic Color` (Accent-only vs. Full-window tint), `Studio Telemetry` toggle, and `Reduce Motion` toggle.

---

## 8. 3-Layer Progressive Disclosure (Audio Telemetry)

1. **Layer 1: Calm by Default ("Only Problems Speak")**
   - Verified lossless albums and tracks remain visually quiet (no wall of `FLAC · 24B/44.1K · 1,411 KBPS` badges on normal tracks).
   - Only actionable states softly appear: missing tracks dot/count, `Upgrade` chip on lossy tracks, or `Suspect` chip on flagged rips.
2. **Layer 2: 1-Click Inspect Anywhere**
   - Clicking any status indicator or choosing **Mastering Details** from the context menu opens the frosted **Mastering Certificate** sheet (full FFT spectrogram, bit depth, kHz, MD5 status, cutoff zoom).
3. **Layer 3: Studio Telemetry Mode (Toggle in Settings + `Shift+I`)**
   - Unlocks inline audio specs (`24/96`, `16/44.1`, `320k` in `Rethink Sans` `tabular-nums`), live transfer speeds in the sidebar, peer cooldown tables, and deep Soulseek metrics.

---

## 9. First-Class Dynamic Context Menu (`src/ui/ContextMenu.tsx`)

- Built as a flagship P1D component (`.pd-glass`, `--r-lg: 16px`, `8px` inner padding, `--r-sm: 8px` menu rows, `Material Symbols Rounded` icons, right-aligned muted shortcut labels, full keyboard arrow/Enter/Esc navigation, viewport clamping).
- Suppresses the native Chromium context menu everywhere outside editable inputs/selectable text.
- **Dynamic Context Sets:**
  - **Album Card / Header:** Open, Play Preview, Grab Missing / Upgrade Lossless, Pair with Album, Fix Cover Art, Reveal in Explorer, Copy Title.
  - **Artist Card / Header:** Open, Follow / Unfollow (`Heart`), Scan Missing Releases, Copy Name.
  - **Track Row:** Play Preview, Mastering Details (Spectrogram), Upgrade / Repick Source, Reveal in Explorer, Copy Title / File Path.
  - **Download Job:** Inspect Match, Repick Another Peer, Reveal File, Retry / Cancel.
  - **Sidebar Item:** Hide from Sidebar, Customize Sidebar...
  - **Text Inputs / Selected Text:** Cut, Copy, Paste, Select All.

---

## 10. True Platform Split & Android Mobile (`Capacitor 7`)

- **Strict Platform Switch:** Switch between Desktop Shell and Mobile Shell strictly via `Capacitor.isNativePlatform()`. NEVER switch via CSS media queries or window width!
- **Full P1D Parity:** Mobile uses the exact same `Platter 1 Dynamic` tokens, `Cabinet Grotesk` + `Rethink Sans`, `Material Symbols Rounded`, dynamic color, and `Icon1` vinyl branding (delete all remaining v1 Crate logos).
- **4-Tab Native Bottom Bar** (`.pd-glass`, safe-area inset aware, tuned for remote PC digging while away from home):
  1. `Home` *(New Drops, Highlights, PC Online/Offline pill, Settings gear top-right)*
  2. `Search` *(Instant Dig: Catalog + Soulseek + Paste Spotify/Apple/Deezer URL)*
  3. `Library` *(Offline-cached Albums & Artists)*
  4. `Downloads` *(Live progress, suspect approvals, offline queue when PC sleeps)*
- **Sane Haptics Policy:**
  - Trigger light/medium haptics ONLY on: (1) Download queued confirmation, (2) Pull-to-refresh threshold, (3) Destructive action confirm.
  - **ZERO vibration** on normal tab switches, list taps, or back navigation!

---

## 11. Locked Component Library Contract (`src/ui/`)

All pages must build exclusively from these locked primitives (zero raw `<select>`, zero native `<input type="checkbox">`, zero inline ad-hoc radii/heights):
- `Button` (`primary` pill, `secondary` tonal, `ghost`, `danger`; heights `sm`/`md`/`lg`)
- `IconButton` (locked `32px`/`38px`/`44px` square or circle)
- `Select` (frosted popover menu, `Rethink Sans`, keyboard nav)
- `Segmented` (smooth sliding thumb pill, matched control height)
- `Toggle` & `ToggleRow` (M3E-inspired tactile switch with spring thumb)
- `Input` & `SearchInput` (locked height, clean focus ring, `.selectable`, sleek `28-32px` clear `X` on Desktop vs `44x44px` strictly on Mobile)
- `RowList`, `RowDivider`, `TrackRow`, `ListRow` & `EqualizerBars` (mandatory `16px` `p-2` container, hover-hiding standalone `1px` separators, `density="standard"` default with `32x32` ghost actions and `12px` timer gap vs `density="compact"` with `24x24` micro-actions, universal playing equalizer -> Pause/Play hover contract)
- `Card` & `HighlightCard` (`16px` tonal surfaces, zero border soup)
- `Badge` (calm semantic pill chips with `tabular-nums`)
- `ContextMenu` (dynamic frosted menu host)
- `Modal` & `Sheet` (frosted backdrop + spring entrance)
- `CoverImage` (atomic fallback + retry + aspect lock)
- `EmptyState` & `Skeleton`

**Static Enforcement (`pnpm ui-check`):** `scripts/ui-audit.mjs` runs in `<600ms` with zero external dependencies and fails on any `font-mono`/monospace usage, native `<select>`/`type="checkbox"`/`type="number"`/`title=`, legacy icon imports, same-element `rounded-*` + `border-b` collisions, `divide-y` in production `src/`, 4th-tier radii (`--r-md`, `--r-xl`, `rounded-[12px]`, `rounded-[14px]`, `rounded-xl`), unsafe DOM/eval sinks (`dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `eval(`), `<pre>` tags lacking `var(--pd-font-ui)`, banned copy leaks, or em dashes in production `src/` and authoritative docs.

---

## 12. Soulseek Power Roadmap (Replacing Any Soulseek Client)

- **Crate 2.0 (Included in Redesign):**
  - **Raw Manual Soulseek Search + Pro Filters** cleanly tucked inside `Search` (filter by codec, bit depth, free slots, speed, folder match) without cluttering casual catalog search.
- **Crate 2.1+ (Planned Architecture Room Left Open):**
  - **Browse Peer Shared Folders** (right-click peer -> browse full shared tree & grab albums)
  - **Uploads & Share Health Tab** inside `Downloads`
  - **Persistent Auto-Hunt Wishlist** (background watches for rare/unreleased tracks)
  - **Soulseek Chat Rooms / Direct Messages** (optional toggle)