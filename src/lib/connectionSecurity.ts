export const PUBLIC_HTTP_ERROR =
  'Public domains require HTTPS. Only local LAN addresses may use HTTP.';

export const INVALID_URL_ERROR =
  'Enter a valid HTTPS URL (or HTTP for a local LAN address).';

export const UNSUPPORTED_SCHEME_ERROR =
  'Unsupported URL scheme. Only HTTPS (and HTTP for local LAN addresses) are allowed.';

export type ServerUrlValidationResult =
  | { ok: true; url: string; isLocal: boolean; protocol: 'http:' | 'https:' }
  | { ok: false; error: string };

function parseIpv4Octets(hostname: string): [number, number, number, number] | null {
  const parts = hostname.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0], nums[1], nums[2], nums[3]];
}

export function isLocalOrPrivateHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return false;

  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
    return true;
  }

  if (
    (host.endsWith('.local') && host.length > '.local'.length) ||
    (host.endsWith('.lan') && host.length > '.lan'.length) ||
    (host.endsWith('.home.arpa') && host.length > '.home.arpa'.length)
  ) {
    return true;
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    const [a, b] = ipv4;
    // Loopback 127.0.0.0/8
    if (a === 127) return true;
    // RFC 1918: 10.0.0.0/8
    if (a === 10) return true;
    // RFC 1918: 172.16.0.0/12 (172.16.0.0 - 172.31.255.255)
    if (a === 172 && b >= 16 && b <= 31) return true;
    // RFC 1918: 192.168.0.0/16
    if (a === 192 && b === 168) return true;
    // Tailscale / RFC 6598 CGNAT: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
    if (a === 100 && b >= 64 && b <= 127) return true;
  }

  return false;
}

function hasExplicitScheme(input: string): { scheme: string } | null {
  // Check for scheme://
  const slashMatch = input.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (slashMatch) {
    return { scheme: `${slashMatch[1].toLowerCase()}:` };
  }
  // Check for scheme: without // (e.g. javascript:alert(1), file:/etc/passwd, data:text/html,...)
  // Distinguish from host:port (e.g. localhost:48120 or mybox.local:48120)
  const colonIdx = input.indexOf(':');
  if (colonIdx > 0) {
    const beforeColon = input.slice(0, colonIdx);
    const afterColon = input.slice(colonIdx + 1);
    const hasSlashBeforeColon = /[/?#]/.test(beforeColon);
    if (!hasSlashBeforeColon && /^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(beforeColon)) {
      const looksLikePort = /^\d{1,5}(?:[/?#]|$)/.test(afterColon);
      if (!looksLikePort) {
        return { scheme: `${beforeColon.toLowerCase()}:` };
      }
    }
  }
  return null;
}

export function validateServerBaseUrl(raw: string): ServerUrlValidationResult {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: false, error: INVALID_URL_ERROR };
  }

  // Reject control characters or whitespace inside URL
  if (/[\u0000-\u001F\u007F\s]/.test(trimmed)) {
    return { ok: false, error: INVALID_URL_ERROR };
  }

  let candidate = trimmed;
  const explicit = hasExplicitScheme(trimmed);
  if (explicit) {
    if (explicit.scheme !== 'http:' && explicit.scheme !== 'https:') {
      return { ok: false, error: UNSUPPORTED_SCHEME_ERROR };
    }
  } else {
    // No explicit scheme: extract bare host to decide default scheme (http for local LAN, https for public)
    const bareHost = trimmed.split(/[/?#]/, 1)[0].replace(/:\d+$/, '');
    const defaultProto = isLocalOrPrivateHost(bareHost) ? 'http://' : 'https://';
    candidate = `${defaultProto}${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, error: INVALID_URL_ERROR };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: UNSUPPORTED_SCHEME_ERROR };
  }

  if (!parsed.hostname || parsed.username || parsed.password) {
    return { ok: false, error: INVALID_URL_ERROR };
  }

  const local = isLocalOrPrivateHost(parsed.hostname);
  if (parsed.protocol === 'http:' && !local) {
    return { ok: false, error: PUBLIC_HTTP_ERROR };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const normalized = cleanPath ? `${parsed.origin}${cleanPath}` : parsed.origin;
  return {
    ok: true,
    url: normalized,
    isLocal: local,
    protocol: parsed.protocol,
  };
}

export function normalizeBaseUrl(raw: string): string {
  const res = validateServerBaseUrl(raw);
  return res.ok ? res.url : '';
}
