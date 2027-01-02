import { canonicalReleaseTitle, normalizeReleaseTypeLabel } from '../../lib/releaseNormalize';

export interface MobileHeaderActionConfig {
  label: string;
  onPress: () => void;
}

export function rgbTripletToHex(rgb: string | null): string | null {
  if (!rgb) return null;
  const parts = rgb.split(',').map((p) => Number.parseInt(p.trim(), 10));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const toHex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${toHex(parts[0])}${toHex(parts[1])}${toHex(parts[2])}`.toUpperCase();
}

export function fmtMs(ms?: number | null): string {
  if (!ms) return '-';
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

export function fmtTotalDuration(totalMs: number): string | null {
  if (!Number.isFinite(totalMs) || totalMs <= 0) return null;
  const totalMinutes = Math.round(totalMs / 60_000);
  if (totalMinutes < 1) return '< 1 min';
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (hours > 0) return mins > 0 ? `${hours} hr ${mins} min` : `${hours} hr`;
  return `${totalMinutes} min`;
}

export function formatReleaseType(
  raw?: string | null,
  title?: string | null,
  trackCount?: number | null,
): string {
  return normalizeReleaseTypeLabel(raw, title, trackCount);
}

export function normalizeReleaseTitle(raw: string): string {
  return canonicalReleaseTitle(raw);
}
