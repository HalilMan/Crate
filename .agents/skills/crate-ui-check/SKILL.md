---
name: crate-ui-check
description: Enforces locked Crate Platter 1 Dynamic (P1D, Desktop) and Platter 1 Adaptive (P1A, Mobile) design system rules and pre-commit browser verification whenever adding or editing React components in src/ or src/mobile/.
---

# Crate UI Consistency & Non-Negotiable Rules (P1D + P1A)

Authoritative specs: **`DESIGN_SYSTEM.md`** (Desktop P1D) and **`PLATTER_ADAPTIVE.md`** (Mobile P1A).

## 1. Non-Negotiable Locked Choices (Zero Regressions)
- **Circular Artist Avatars:** Strictly `aspect-square rounded-full` everywhere on Desktop and Mobile.
- **Square Lightbox:** `ArtworkLightbox` is strictly `shape="square"`.
- **Mobile Long-Press Rows (Zero `⋮` Buttons):** Mobile track, download, and library rows allow at most **1 primary inline action** (`44×44px`) plus **Long-Press (`450ms`)** opening an opaque `MobileSheet` action menu. **Zero `⋮` / `more_vert` buttons** on track or download rows.
- **Mobile Settings Chrome:** Opening `Settings` on Mobile MUST hide both the Bottom Navigation Bar and the floating Mobile Mini Player (full-page `< Back` + `"Settings"` view).
- **Mobile Now Playing (`MobilePlayerSheet`):** Hide the volume slider; center the primary transport cluster (`Prev | Play | Next` centered, `Certificate` left, borderless `Stop` right).
- **Desktop Mini Player (`MiniPlayerBar`):** Keep the square `Stop` button alongside `Prev / Play-Pause / Next` in the floating `.pd-glass` capsule (`h-14`, `max-w-[820px]`, `--r-pill`), with wheel-scrollable Mute + Volume.
- **Zero Native Browser Controls / Tooltips:**
  - Zero native `<select>`, `<input type="checkbox">`, or `<input type="number">` spinners anywhere in `src/` or `src/mobile/`.
  - Zero native HTML `title=` tooltips (use custom P1D tooltips or `aria-label`).
  - Suppress native browser context menus outside editable inputs/selectable text.
- **Dedicated Right-Aligned Status Badges (No Inline Row Title Badges):** Never place inline status badges next to row titles (`Suspect`, `Upgrade`, `Owned`, `3/17`) — always place badges cleanly in a dedicated right-aligned column, and keep badge icon usage consistent (either all status badges in a group use an icon or none do).

## 2. Zero Truncation & Tight Geometry
- **Zero `...` Truncation on Controls:** Never allow `...` ellipsis truncation or clipping on buttons, tabs, segmented controls, or filter pills at **`900px` desktop** or **`360px` mobile**.
- **Highlights Cards:** Borderless `16px` (`--r-lg`) cover-tinted tonal gradient cards (cover-extracted ambient gradient with calm contrast-clamped dark/light fallbacks and `16px` padding).
- **Concentric Card Radii:** Strictly enforce `outer_radius = inner_radius + padding` on all nested rounded containers (e.g., `8px` item + `8px` pad = `16px` outer).
- **Radius & Height Tokens:**
  - Radii: `--r-sm` (`8px`), `--r-md` (`12px`), `--r-lg` (`16px`), `--r-xl` (`20px`), `--r-pill` (`9999px`).
  - Control heights: `sm` (`32px`), `md` (`38px`), `lg` (`44px`). Sibling controls on the same horizontal row/toolbar MUST share the exact same height token, vertical center alignment, and uniform `gap-2` (`8px`) or `gap-3` (`12px`).
  - Reserve solid `--pd-accent` fill strictly for **one** primary CTA per view/section; repeated row actions stay secondary/ghost.
- **Desktop `TrackRow` Duration:** Duration MUST sit flush far-right (`tabular-nums`, `Rethink Sans`).
- **Mobile Detail Top Bars:** Transparent at scroll `y = 0` over hero artwork, transitioning cleanly on scroll (`scrollTop > 4`).
- **Hover Guard:** All `:hover` visual styles MUST be gated behind `@media (hover: hover) and (pointer: fine)` so touch devices never get sticky hover states.

## 3. Telemetry, Typography, Icons & Surfaces
- **`studioTelemetry` Gate:** Codec, bitrate, bit depth/kHz, transfer speed, and peer details MUST be strictly gated behind `studioTelemetry` (Layer 1 calm by default: only actionable states like `Missing`, `Upgrade`, `Suspect` appear; Layer 2 1-click Mastering Certificate; Layer 3 `studioTelemetry` / `Shift+I`).
- **Typography (2 Voices, Zero Monospace in UI):**
  - Display: `Cabinet Grotesk`; UI/buttons/rows/numeric specs: `Rethink Sans` with `font-variant-numeric: tabular-nums`.
  - Monospace is banned from standard UI badges, counts, durations, and telemetry (reserved strictly for raw copyable filesystem paths and expandable diagnostic logs).
  - Sentence Case or Title Case on buttons/tabs — never `ALL CAPS` buttons.
  - Global `user-select: none` on UI chrome (`.selectable` only on copyable text/paths/errors).
- **Single Icon Library (`Material Symbols Rounded`):**
  - Variable font exclusively (`FILL 0 -> 1` morphing on active nav/Play/Pause/Heart). Zero `lucide-react`, `@phosphor-icons/react`, or legacy v1 SVGs (keep only official vinyl assets `Icon1`-`Icon4`).
  - Sizes: `18px` (`sm`), `20px` (`md` & sidebar), `22px–24px` (`lg` & mobile bottom nav).
- **Locked Primitives (`src/ui/`):** Compose pages exclusively from `src/ui/` (`Button`, `IconButton`, `Select`, `Segmented`, `Toggle`, `ToggleRow`, `Input`, `SearchInput`, `Card`, `HighlightCard`, `Badge`, `ContextMenu`, `Modal`, `Sheet`, `CoverImage`, `EmptyState`, `Skeleton`).
- **Surfaces & Frosted Glass:** Main scrolling content and `MobileSheet` stay 100% opaque tonal surfaces (`--pd-surface-0`..`3`). Apply `.pd-glass` strictly to floating chrome (Desktop Mini Player capsule, Context Menus, Dropdown Popovers, Modals/Sheets, Mobile Bottom Nav, Mobile Mini Player). Never override protected semantic tokens (`--pd-ok`, `--pd-warn`, `--pd-err`, `--pd-hires`) with accent/Dynamic Color.

## 4. Shell, Platform Split & Mobile Touch Ergonomics
- **Locked Viewport Frame:** Desktop `h-screen w-screen overflow-hidden flex`; Mobile `h-[100dvh] w-full overflow-hidden flex flex-col relative`. Never scroll `html` or `body` (scrollbar never slides behind the `48px` desktop top strip; mobile `<main>` uses `.pd-scrollbar-none` with dynamic bottom clearance for nav + mini player).
- **Strict Platform Split:** Switch Desktop vs Mobile strictly via `Capacitor.isNativePlatform()` (plus `?mobile=1` dev preview) — never via CSS media queries or viewport width. Below `960px` desktop auto-collapses sidebar to `68px` icon rail.
- **Mobile Touch Floor & Haptics:** Every tappable mobile control has `>= 44px` hit area (`min-h-[44px]`, `gap-2` separation). Trigger haptics ONLY on (1) download queued confirm, (2) pull-to-refresh threshold, (3) destructive confirm — zero vibration on regular taps/navigation. Honor `Reduce Motion`.

## 5. Mandatory Pre-Commit Gate (Every UI Commit)
Before **ANY** UI commit in `src/` or `src/mobile/`:
1. Run `pnpm typecheck` and `pnpm build`.
2. Visually inspect all modified screens in the live browser at:
   - Desktop: **`1280×800`** and **`900×720`** (`http://localhost:5173`)
   - Mobile: **`360×780`** (`http://localhost:5173/?mobile=1`)
3. Run a rendered DOM check verifying:
   - Zero horizontal overflow (`scrollWidth <= clientWidth`)
   - Zero clipped text or `...` truncation on buttons, tabs, segmented controls, or filter pills
   - Consistent sibling control heights, margins, and vertical/horizontal alignment
   - Zero regressions against Section 1 locked choices.
