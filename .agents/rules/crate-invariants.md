---
description: Core architecture invariants, reverse proxy setup, and Noctis library safety rules for Crate.
---

# Crate - Core Invariants & Safety Rules

## 1. Core Stack & Architecture
- **Desktop:** Tauri v2 (`src-tauri/`) + Rust + Axum 0.8 local HTTP/WS server (`127.0.0.1:48120`) + SQLite (`rusqlite`, WAL + FTS5) + React 19 + TypeScript + Tailwind CSS v4 + Vite (`src/`).
- **Android Companion:** Capacitor 7 Android (`android/`) connecting to the desktop Axum server.
- **Soulseek Engine:** Managed `slskd` daemon (`src-tauri/src/soulseek/`) with Rust UPnP (`igd-next`), query sanitization, `PeerCoordinator` per-peer serialized transfer lanes + album batch semaphore, `TransferSnapshotHub`, and FFT/Symphonia forensics verification.
- **Windows Dev Environment:** PowerShell 5.1 (use `;`, never `&&` or `||`). Prepend `$env:Path = "$env:USERPROFILE\.cargo\bin;C:\Users\roblo\scoop\apps\gcc\current\bin;$env:Path"` before `cargo` commands if `cargo` or `gcc` is not on PATH.

## 2. Reverse Proxy (Caddy)
- **Public Companion Endpoint:** `crate.noctis.mywire.org` -> `127.0.0.1:48120` via Caddy.
- Loopback direct requests bypass auth; remote clients require bearer token auth and are blocked (`403`) on host-sensitive settings mutations.

## 3. Noctis Library Safety Rules (Strict)
- **Never permanently delete music files.** Any removal/cleanup MUST move files to `.trash/` via shared safe helpers rather than unlinking them.
- **Never overwrite `.lrc` or `.elrc` lyrics files.** Existing synced lyrics alongside audio files must always be preserved (`OpenOptions::create_new`).
- **Keep `C:\Users\roblo\Music` strictly untouched** during development, testing, and automated runs.

## 4. Repo & Security Hygiene
- **Never commit** secrets, `.keystore`, `.key`, `*.db`, `config.toml`, `dist/`, `release/`, or `app/` (keep `android/app/`).
- **UI & Design System:** **Platter 1 Dynamic (P1D)** on Desktop (`DESIGN_SYSTEM.md`) and **Platter 1 Adaptive (P1A)** on Mobile (`PLATTER_ADAPTIVE.md`): `Cabinet Grotesk` + `Rethink Sans` (`tabular-nums`, zero `font-mono` anywhere in UI), `Material Symbols Rounded`, zero native `<select>`/checkbox/number-spinner/`title=` leaks, circular artist avatars, square `ArtworkLightbox`, mobile long-press rows (zero `⋮`). Before any UI commit, check `.agents/skills/crate-ui-check/SKILL.md`, sweep every matching pattern app-wide, and run a live browser + DOM audit at `1280x800`, `900x720`, and `360x780` (`?mobile=1`).