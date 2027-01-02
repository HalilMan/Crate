<div align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="112" height="112" alt="Crate icon" />
  <h1>Crate</h1>
  <p><strong>Local-first Hi-Fi music library manager, FFT mastering auditor, and smart Soulseek downloader.</strong></p>

  <p>
    <a href="https://github.com/HalilMan/crate/releases/latest">
      <img src="https://img.shields.io/badge/release-v2.5.4-e84855?style=flat-square" alt="Release v2.5.4" />
    </a>
    <img src="https://img.shields.io/badge/platforms-Windows%20%C2%B7%20Linux%20%C2%B7%20Android-27272a?style=flat-square" alt="Platforms: Windows, Linux, Android" />
    <a href="https://discord.gg/xnfAFuZFQu">
      <img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Join Crate on Discord" />
    </a>
    <a href="#legal-notice">
      <img src="https://img.shields.io/badge/license-see%20notice-52525b?style=flat-square" alt="License: See Notice" />
    </a>
  </p>

  <p>
    <a href="#highlights">Highlights</a> &nbsp;&middot;&nbsp;
    <a href="#screenshots">Screenshots</a> &nbsp;&middot;&nbsp;
    <a href="#download--install">Download &amp; Install</a> &nbsp;&middot;&nbsp;
    <a href="#community--feedback">Community</a> &nbsp;&middot;&nbsp;
    <a href="SECURITY.md">Security</a> &nbsp;&middot;&nbsp;
    <a href="#tech-stack">Tech Stack</a> &nbsp;&middot;&nbsp;
    <a href="#legal-notice">Legal Notice</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/screenshots/desktop-home.png" width="100%" alt="Crate desktop Home view in Obsidian Dark showing Separated Rounded Panels, editorial Highlights hero rail, and Recently Added" />
</p>

---

## Highlights

- **Sub-150ms Progressive NDJSON Search & Noctis-First Affinity Ranking**: Streams local SQLite FTS5 trigram and Levenshtein typo-tolerant results alongside Deezer and iTunes lookups in real time. Combines **Noctis-First Listening Affinity** scoring (with strict relevance guardrails), Quick Dig, direct Spotify/Apple Music/Deezer URL resolution, and race-streaming Artist Discographies backed by persistent provider maps.
- **5-Template Editorial Home Hero**: Separated 16px rounded panels frame a rotating 5-template editorial Hero rail, **Recommended For You**, a balanced zero-orphan **Recently Added** grid, and optional adaptive time-of-day section ordering.
- **Mastering Forensics & Smart Soulseek Acquisition**: Decodes FLAC, WAV, ALAC (`.m4a`), AIFF, and Ogg/Vorbis locally with `symphonia` and analyzes spectra with Blackman-Harris windowed FFT (`rustfft`). Adds batch **FLAC MD5 & CRC integrity sweeps**, LUFS/LRA/True Peak/DR14 measurements, interactive **Mastering Certificate** spectrograms, a serialized `PeerCoordinator`, and an objective swap matrix with automatic `.trash/` rollback, peer strikes, and shadow-banning.
- **Library Power-Up**: Live filesystem watcher (non-destructive, never moving your folders), keyset-paginated 60fps virtualized **Songs** view, automatic **Edition Stacking**, dynamic shelves, a pure-Rust **Chromaprint Acoustic Duplicate Finder** with 1-click undoable `.trash/` cleanup, and batch tag editing.
- **Collector's Stats & `Crate Wrapped`**: Local-first SQLite telemetry powers listening charts, **Canonical Genres** (with user-defined aliasing), **Collaborator MVPs**, a **Privacy Blur** toggle, and crisp local `2x` PNG **Crate Wrapped** exports.
- **Settings Overhaul & 60-Second Onboarding**: Searchable settings organized across clear sections, OS-Keychain BYOK integrations, portable `.cratebak` backup and restore, **Obsidian Dark**, **Paper Light**, and **OLED True-Black** themes, **Incognito Listening**, curated font presets, sanitized diagnostics, and a streamlined v2 onboarding flow.
- **Android Companion & Local Noctis Bridge**: Pairs over Caddy HTTPS with QR code, featuring a **5-tab `Home | Search | Library | Studio | Downloads`** bottom bar, a **New Drops** Bell inbox, mobile A-Z jump rail, hidden-at-rest scrubber, two-way Phone and PC playback handoff, and the local Noctis Bridge API (`/api/v1/bridge/*`) with **`Noctis.Plugins.Crate`**.

Additional essentials include animated Apple Music album covers and artist video banners, 1-click **Fix Match / Apple Music Link** overrides, automatic synced `.lrc` lyrics via LRCLIB, New Drops Radar for followed artists, and signed in-app auto-updates.

---

## Screenshots

### Search (`Dig`)
Aligned **Top Result** and **Songs** bento powered by sub-150ms NDJSON streaming, Noctis-first affinity ranking, and a fading **Albums & Releases** rail.

<p align="center">
  <img src="docs/screenshots/desktop-search.png" width="100%" alt="Crate desktop Search view showing aligned Top Result and Songs bento with fading Albums and Releases rail" />
</p>

### Mastering & Library Health
Proportional **Library Health** strip (Hi-Res, Verified Lossless, Lossy Upgrades, and Suspect counts), Blackman-Harris DSP and FLAC MD5/CRC integrity sweeps, and unified **By Album** groups for batch upgrades.

<p align="center">
  <img src="docs/screenshots/desktop-mastering.png" width="100%" alt="Crate desktop Mastering page with Library Health bar and expanded album upgrade group" />
</p>

### Collector's Stats
Local-first SQLite listening telemetry with activity charts, Top Rotation, Listening Clock, **Canonical Genres** (with alias rules), **Collaborator MVPs**, Monthly #1 Artist Timeline, Rising Obsessions, and `Crate Wrapped` local `2x` PNG export with Privacy Blur.

<p align="center">
  <img src="docs/screenshots/desktop-stats.png" width="100%" alt="Crate desktop Collector's Stats view showing listening KPIs, Top Rotation, and Listening Clock" />
</p>
<p align="center">
  <img src="docs/screenshots/desktop-stats-genres.png" width="100%" alt="Crate desktop Collector's Stats showing Canonical Genres, Collaborator MVPs, Monthly #1 Artist Timeline, and Rising Obsessions" />
</p>

### Downloads (Grouped Mode)
Live FLAC transfer tracking, inline FFT verification states, share health status, and collapsed completed album groups with subtle blurred ambient cover strips.

<p align="center">
  <img src="docs/screenshots/desktop-downloads.png" width="100%" alt="Crate desktop Downloads in Grouped Mode showing active FLAC progress and collapsed completed album strips" />
</p>

### Now Playing
Full-pane desktop stage with blurred ambient cover wash, centered transport controls, active equalizer indicator, device switcher, Mastering Certificate shortcut, and collapsible **Up Next** panel.

<p align="center">
  <img src="docs/screenshots/desktop-now-playing.png" width="100%" alt="Crate desktop Now Playing showing Tame Impala Currents with ambient cover wash and Up Next queue" />
</p>

### Paper Light Theme
Calibrated daylight palette with artwork-tinted OKLCH Dynamic Color, artist discography tracking, green owned checkmarks, and missing-track indicators.

<p align="center">
  <img src="docs/screenshots/desktop-light.png" width="100%" alt="Crate desktop Paper Light theme on Radiohead Artist Detail with owned checkmarks and discography tracking" />
</p>

### Android Companion
Native-feeling mobile shell designed for one-handed digging, featuring the **5-tab `Home | Search | Library | Studio | Downloads`** navigation bar, **New Drops** Bell inbox, album detail view, and full-screen player sheet.

<table align="center">
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/mobile-home.png" width="100%" alt="Crate mobile Home view with 5-tab navigation bar, Home Hero, and New Drops Bell inbox" />
      <br />
      <sub><strong>Home (5-Tab Nav)</strong></sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/mobile-album.png" width="100%" alt="Crate mobile Album Detail view" />
      <br />
      <sub><strong>Album Detail</strong></sub>
    </td>
    <td align="center" width="33%">
      <img src="docs/screenshots/mobile-player.png" width="100%" alt="Crate mobile full-screen Player sheet" />
      <br />
      <sub><strong>Now Playing Sheet</strong></sub>
    </td>
  </tr>
</table>

---

## Download & Install

Grab the latest builds from **[GitHub Releases](https://github.com/HalilMan/crate/releases/latest)**:

### Windows 11 Desktop
1. Download `Crate_2.5.4_x64-setup.exe` (or the latest `Crate_<version>_x64-setup.exe`).
2. Run the NSIS installer and complete the 60-second Onboarding wizard to select your music library folder and Soulseek credentials.
3. Future releases notify automatically inside Crate with 1-click **Install & Restart**.

> Note: Soulseek permits one active session per account. Use **Pause for Nicotine+** in Settings or the System Tray before switching clients.

### Ubuntu / Linux Desktop
1. Download `Crate_<version>_amd64.deb` or `Crate_<version>_amd64.AppImage`.
2. Install the `.deb` package:
   ```bash
   sudo apt install ./Crate_<version>_amd64.deb
   ```
   Or run the AppImage directly:
   ```bash
   chmod +x Crate_<version>_amd64.AppImage
   ./Crate_<version>_amd64.AppImage
   ```
3. On first launch, Crate automatically downloads the matching `slskd` binary (`x86_64` or `aarch64`) into `~/.config/music-manager/bin/`. Linux builds use Tauri's `linux-ksni` tray backend for reliable GNOME menus and `PR_SET_PDEATHSIG` for clean child-process shutdown.

### Android Companion
1. Download `Crate-<version>-android.apk` onto your Android device.
2. Expose Crate's local server (`127.0.0.1:48120`) over HTTPS with Caddy:
   ```caddyfile
   crate.your-domain.example {
       reverse_proxy 127.0.0.1:48120
   }
   ```
   Loopback requests bypass auth; proxied remote requests require Crate's bearer token.
3. In desktop Crate, open **Settings > Phone & Remote**, enter your HTTPS URL, and scan the QR code from the Android app.

### Noctis Companion Plugin
Crate includes **`Noctis.Plugins.Crate`** (`v1.0.0`) under [`noctis-plugin/`](noctis-plugin/). It connects Noctis (`1.7.4+`, plugin API `1.10`) to Crate's local server (`http://127.0.0.1:48120`) for scrobble sync, auto-import of verified downloads, favorite artist following, and import notices.

---

## Community & Feedback

- **Discord**: Join the Crate community for releases, tips, setup help, and feature discussion at **[discord.gg/xnfAFuZFQu](https://discord.gg/xnfAFuZFQu)**.
- **Bug Reports & Feature Requests**: Open an issue on **[GitHub Issues](https://github.com/HalilMan/crate/issues)** with your OS, Crate version, and sanitized diagnostics report from Settings when applicable.
- **Security Policy**: Review Crate's security architecture or report vulnerabilities privately via **[SECURITY.md](SECURITY.md)**.

---

## Tech Stack

- **Desktop Core & Backend**: Rust, Tauri v2 (`linux-ksni` tray, updater, autostart, single-instance), Axum + WebSockets, SQLite (`rusqlite` with WAL + FTS5), `symphonia`, `rustfft`, `ebur128`, `chromaprint-next`, `lofty`, `keyring`, `notify`, `igd-next`, managed `slskd` sidecar.
- **Frontend & Mobile**: React 19, TypeScript, Tailwind CSS v4, TanStack Query, TanStack Virtual, Visx, Zustand, Capacitor 7 (Android).
- **Companion Plugin**: C# / .NET 10 (`Noctis.Plugins.Crate`).

### Local Development

```bash
# Install dependencies, typecheck, audit UI rules, and build
pnpm install
pnpm typecheck
pnpm ui-check
pnpm build

# Run frontend unit assertions
node scripts/test-home-hero.ts
node scripts/test-edition-stacking.ts
node scripts/test-search-affinity.ts

# Optional: run the standalone showcase mock server (generic sample dataset)
node scripts/showcase-mock.mjs

# Backend Rust tests and desktop release build
cargo test --manifest-path src-tauri/Cargo.toml --offline
cargo build --manifest-path src-tauri/Cargo.toml --release
```

To build platform bundles locally:

```bash
# Windows installer
pnpm tauri build --bundles nsis

# Linux packages (.deb & .AppImage)
pnpm tauri build --bundles deb,appimage
```

---

## Legal Notice

Crate is an independent, local-first music library management and audio verification tool. It does not host, bundle, index, or distribute copyrighted audio files, artwork, or third-party media streams.

Any metadata lookups, artwork URLs, lyrics fetches, or peer-to-peer transfers are initiated solely by the user against external services or networks under the user's own accounts. Users are solely responsible for ensuring they have the legal right to access, download, store, and manage any content processed with Crate, and for complying with applicable copyright laws and third-party terms of service.

Showcase screenshots in this repository use a standalone mock server (`scripts/showcase-mock.mjs`) with generic placeholder paths and publicly served album metadata solely for interface demonstration. All trademarks, album titles, artist names, and cover artwork belong to their respective rights holders.
