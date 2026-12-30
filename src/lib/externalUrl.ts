import { api } from '../api/client';
import { isNativeMobile } from '../state/connection';

function fallbackWindowOpen(url: string): void {
  if (typeof window === 'undefined') return;
  const opened = window.open(url, '_blank', 'noopener,noreferrer');
  if (!opened) {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    link.remove();
  }
}

/**
 * Launches a validated external http/https URL in the user's default system browser.
 * On Desktop (Tauri v2 / local loopback host), routes through the loopback Rust opener endpoint
 * so WebView2 / WebKitGTK actually launches Windows/Linux default browsers instead of swallowing `_blank`.
 * Falls back cleanly to `window.open` on web or remote/mobile sessions.
 */
export async function openExternalUrl(rawUrl: string): Promise<void> {
  const url = rawUrl.trim();
  if (!/^https?:\/\//i.test(url)) return;

  if (!isNativeMobile()) {
    try {
      const win = window as unknown as {
        __CRATE_TAURI__?: boolean;
        __TAURI_INTERNALS__?: unknown;
      };
      const isLocalHost =
        typeof window !== 'undefined' &&
        (window.location.hostname === '127.0.0.1' ||
          window.location.hostname === 'localhost' ||
          Boolean(win.__CRATE_TAURI__) ||
          Boolean(win.__TAURI_INTERNALS__));
      if (isLocalHost) {
        await api.openExternalUrl(url);
        return;
      }
    } catch {
      // Fall through cleanly to browser window.open
    }
  }

  fallbackWindowOpen(url);
}
