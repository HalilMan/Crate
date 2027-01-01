# Security Policy

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately using GitHub Private Vulnerability Reporting:

- **Report privately:** https://github.com/HalilMan/crate/security/advisories/new

Do not open a public GitHub issue or Discord message for unpatched security vulnerabilities. Include reproduction steps, affected version and platform (Windows, Linux, or Android), and any proof-of-concept details.

## Supported Versions

Security fixes are shipped on the latest `2.5.x` release line.

| Version | Supported |
| ------- | --------- |
| 2.5.x   | Yes       |
| < 2.5.0 | No        |

## Scope

### In Scope
- Remote code execution (RCE) in the desktop Tauri/Axum backend, updater flow, or Android WebView
- Authentication, CSRF, CSWSH, or DNS-rebinding bypasses against the local Axum HTTP/WebSocket server
- Path traversal or arbitrary file read/write/delete outside intended library, staging, or app-data directories
- Subprocess argument injection (for example `slskd`, file reveal, or external tool invocations)
- Credential or Bearer token leakage (OS Keychain, Android Keystore, logs, diagnostics exports, or URL query strings)

### Out of Scope
- Attacks requiring an unlocked physical device or pre-existing local malware/root access on the host OS
- Provenance, copyright, or content integrity of third-party files obtained over the Soulseek network
- Local resource exhaustion or denial of service by an already-authenticated user against their own machine
- Social engineering or phishing

## Security Architecture Overview

Crate is designed as a local-first application with defense in depth across Desktop and Android:

- **Loopback-Only Host Guards:** The Axum HTTP/WebSocket server binds to `127.0.0.1:48120` with strict `Host` header validation (DNS-rebinding protection), CSRF/Origin checks, and loopback-only guards on host-sensitive routes (settings mutations, trash cleanup, backups, and the local Noctis Bridge API).
- **WebSocket & Ephemeral Media Auth:** Remote WebSocket connections authenticate via `Sec-WebSocket-Protocol` (`crate-auth`), and `<img src>` / `<audio src>` requests use short-lived, route-scoped ephemeral media tickets rather than placing long-lived Bearer tokens in URLs.
- **Pinned Sidecar Integrity:** Managed `slskd` binaries are verified against pinned SHA-256 digests before execution.
- **OS Keychain & Android Keystore:** Desktop secrets (BYOK keys and credentials) are stored in the OS Keychain (`keyring`). On Android, the remote Bearer token is encrypted with hardware-backed `AndroidKeyStore` AES-256-GCM and backups/device transfers are disabled (`allowBackup="false"`).
- **Transport Enforcement:** The Android companion enforces HTTPS for all public hostnames while allowing plaintext HTTP strictly for verified local LAN and private network addresses (`localhost`, `127.0.0.1`, `*.local`, `*.lan`, `*.home.arpa`, RFC 1918 ranges, and Tailscale CGNAT `100.64.0.0/10`).
- **Release Integrity:** GitHub Actions workflows use least-privilege permissions, SHA-pinned third-party actions, published `SHA256SUMS.txt` checksums, and SLSA build provenance attestations.
