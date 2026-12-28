<div align="center">
  <img src="src-tauri/icons/128x128@2x.png" width="112" height="112" alt="Crate icon" />
  <h1>Crate</h1>
  <p><strong>Local-first Hi-Fi music library manager, FFT mastering auditor, and smart Soulseek downloader.</strong></p>

  <p>
    <a href="https://github.com/HalilMan/crate/releases/latest">
      <img src="https://img.shields.io/badge/release-v2.3.0-e84855?style=flat-square" alt="Release v2.3.0" />
    </a>
    <img src="https://img.shields.io/badge/platforms-Windows%20%C2%B7%20Linux%20%C2%B7%20Android-27272a?style=flat-square" alt="Platforms: Windows, Linux, Android" />
    <a href="#legal-notice">
      <img src="https://img.shields.io/badge/license-see%20notice-52525b?style=flat-square" alt="License: See Notice" />
    </a>
  </p>

  <p>
    <a href="#highlights">Highlights</a> &nbsp;&middot;&nbsp;
    <a href="#screenshots">Screenshots</a> &nbsp;&middot;&nbsp;
    <a href="#download--install">Download &amp; Install</a> &nbsp;&middot;&nbsp;
    <a href="#tech-stack">Tech Stack</a> &nbsp;&middot;&nbsp;
    <a href="#legal-notice">Legal Notice</a>
  </p>
</div>

<br />

<p align="center">
  <img src="docs/screenshots/desktop-home.png" width="100%" alt="Crate desktop Home view in Obsidian Dark showing Highlights, Recommended For You, and Recently Added" />
</p>

---

## Highlights

- **Lossless Soulseek `PeerCoordinator`**: Serialized per-peer transfer lanes, automatic 429 backoff, progressive query relaxation with Latin transliteration, whole-album pack failover, post-download tag identity gating, auto-resume, and real IGD UPnP port mapping via a managed `slskd` sidecar.
- **FFT Mastering Forensics**: Decodes FLAC, WAV, ALAC (`.m4a`), AIFF, and Ogg/Vorbis locally with `symphonia` and inspects spectra with `rustfft`. Flags zero-padded 24-bit containers, ultrasonic upsamples, and 128k MP3 transcodes, backed by an interactive **Mastering Certificate** spectrogram, Smart vs. Strict policy, and 1-click **Lossy Upgrade Hunt**.
- **Live Apple Music Artwork & Instant Discographies**: Supports animated Apple Music album covers, full-bleed artist video banners, 1-click **Fix Match / Apple Music Link** overrides locked across rescans, 150ms hover prefetch, and a SQLite SWR discography engine that merges iTunes and Deezer metadata instantly.
- **Two-Way Android Companion**: Pairs via QR code over Caddy HTTPS reverse proxy with Phone and PC **Connect** handoff, offline Shelf browsing cache, offline catalog queue, live Mini Player, full-screen player sheet, swipe gestures, haptics, and New Drops alerts.
- **Noctis Companion Plugin**: Exposes a local Noctis Bridge API (`/api/v1/bridge/*` and `track_imported` WebSocket events) with the included C# **Noctis.Plugins.Crate** (`v1.0.0`) plugin for lossless verification and sync.
- **Obsidian Dark & Paper Light with OKLCH Dynamic Color**: Paired **Cabinet Grotesk** display typography and **Rethink Sans** UI with tabular numerals, Material Symbols Rounded variable icons, contrast-clamped OKLCH accent colors derived from album artwork, curated swatches, and comfortable or compact density.

Additional desk essentials include a live filesystem watcher, SQLite FTS5 indexing (non-destructive, never moving your folders), Spotify/Apple Music/Deezer playlist diff importing, automatic synced `.lrc` lyrics via LRCLIB, New Drops Radar for followed artists, and signed in-app auto-updates.

---

## Screenshots

### Now Playing
Full-pane desktop stage with blurred ambient cover wash, mathematically centered transport controls, active equalizer indicator, device switcher, Mastering Certificate shortcut, and collapsible **Up Next** queue.

<p align="center">
  <img src="docs/screenshots/desktop-now-playing.png" width="100%" alt="Crate desktop Now Playing showing Tame Impala Currents with ambient cover wash and Up Next queue" />
</p>

### Mastering & Library Health
Proportional **Library Health** strip (Hi-Res, Verified Lossless, Lossy Upgrades, and Suspect counts) paired with a grouped **By Album** accordion for batch upgrades and spectral checks.

<p align="center">
  <img src="docs/screenshots/desktop-mastering.png" width="100%" alt="Crate desktop Mastering page with Library Health bar and expanded album upgrade group" />
</p>

### Downloads (Grouped Mode)
Live FLAC transfer tracking, inline FFT verification states, and collapsed completed album groups with subtle blurred ambient cover strips.

<p align="center">
  <img src="docs/screenshots/desktop-downloads.png" width="100%" alt="Crate desktop Downloads in Grouped Mode showing active FLAC progress and collapsed completed album strips" />
</p>

### Paper Light Theme
Calibrated daylight palette with artwork-tinted Dynamic Color, artist discography tracking, green owned checkmarks, missing-track counts, and inline album transfer progress.

<p align="center">
  <img src="docs/screenshots/desktop-light.png" width="100%" alt="Crate desktop Paper Light theme on Radiohead Artist Detail with owned checkmarks and missing track badge" />
</p>

### Android Companion
Native-feeling mobile shell designed for one-handed digging, offline shelf browsing, and seamless playback handoff with your desktop.

<table align="center">
  <tr>
    <td align="center" width="33%">
      <img src="docs/screenshots/mobile-home.png" width="100%" alt="Crate mobile Home view" />
      <br />
      <sub><strong>Home</strong></sub>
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
1. Download `Crate_2.3.0_x64-setup.exe` (or the latest `Crate_<version>_x64-setup.exe`).
2. Run the NSIS installer and complete the First-Run Setup wizard to select your music library folder and Soulseek credentials.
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

## Tech Stack

- **Desktop Core & Backend**: Rust, Tauri v2 (`linux-ksni` tray, updater, autostart, single-instance), Axum + WebSockets, SQLite (`rusqlite` with WAL + FTS5), `symphonia`, `rustfft`, `lofty`, `notify`, `igd-next`, managed `slskd` sidecar.
- **Frontend & Mobile**: React 19, TypeScript, Tailwind CSS v4, TanStack Query, Zustand, Capacitor 7 (Android).
- **Companion Plugin**: C# / .NET 10 (`Noctis.Plugins.Crate`).

### Local Development

```bash
# Install dependencies, typecheck, audit UI rules, and build
pnpm install
pnpm typecheck
pnpm ui-check
pnpm build

# Optional: run the standalone showcase mock server (generic sample dataset)
node scripts/showcase-mock.mjs

# Backend Rust tests and desktop release build
cd src-tauri
cargo test
cargo build --release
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
