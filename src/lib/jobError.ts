import type { DownloadJob } from '../api/types';

export interface HumanizedJobError {
  summary: string;
  raw: string;
  showDetails: boolean;
}

export interface HumanizeJobErrorOptions {
  studioTelemetry?: boolean;
  chosenPeer?: string | null;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubPeerUsernames(text: string, chosenPeer?: string | null): string {
  let out = text;
  if (chosenPeer && chosenPeer.trim()) {
    const peerRe = new RegExp(`\\b${escapeRegExp(chosenPeer.trim())}\\b`, 'gi');
    out = out.replace(peerRe, 'peer');
  }
  // Scrub common Soulseek/slskd error phrasings that include a raw peer handle
  out = out
    .replace(/\b(?:from|on|by|with)\s+peer\s+[A-Za-z0-9._-]{3,}/gi, 'from peer')
    .replace(/\bpeer\s+[A-Za-z0-9._-]{3,}(?=\s*[:(\-]|\s+(?:rejected|failed|timed|went|aborted|disconnected|offline|closed|busy|refused|stalled|dropped|errored|reset|unreachable|cancelled|canceled))/gi, 'Peer')
    .replace(/\buser\s+[A-Za-z0-9._-]{3,}\b/gi, 'peer')
    .replace(/\[[A-Za-z0-9._-]{3,}\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return out;
}

export function humanizeJobError(
  raw: string,
  status: DownloadJob['status'],
  opts?: HumanizeJobErrorOptions,
): HumanizedJobError {
  const studioTelemetry = Boolean(opts?.studioTelemetry);
  const chosenPeer = opts?.chosenPeer ?? null;
  const cleaned = raw.trim();
  const safeRaw = studioTelemetry ? cleaned : scrubPeerUsernames(cleaned, chosenPeer);
  const cutoffMatch = cleaned.match(/SUSPECT[_\s-](\d+)(?:[_\.](\d+))?KHZ[_\s-]?CUTOFF/i);
  if (cutoffMatch) {
    const khz = cutoffMatch[2] ? `${cutoffMatch[1]}.${cutoffMatch[2]}` : cutoffMatch[1];
    return {
      summary: `Possible 320k transcode (~${khz} kHz cutoff)`,
      raw: safeRaw,
      showDetails: studioTelemetry,
    };
  }

  const lower = cleaned.toLowerCase();
  let summary: string | null = null;

  if (lower.includes('only one concurrent operation') || lower.includes('concurrent operation')) {
    summary = 'Peer busy, try again shortly';
  } else if (lower.includes('timed out') || lower.includes('timeout')) {
    summary = 'Connection timed out — try again or pick another peer';
  } else if (
    lower.includes('no matching') ||
    lower.includes('no candidates') ||
    lower.includes('no results') ||
    lower.includes('not found on soulseek')
  ) {
    summary = 'No matching lossless source found';
  } else if (lower.includes('queue') && (lower.includes('full') || lower.includes('limit'))) {
    summary = 'Peer queue is full';
  } else if (
    lower.includes('transfer rejected') ||
    lower.includes('rejected') ||
    lower.includes('aborted')
  ) {
    summary = 'Peer declined the transfer';
  } else if (
    lower.includes('offline') ||
    lower.includes('disconnected') ||
    lower.includes('connection refused') ||
    lower.includes('connection reset') ||
    lower.includes('unreachable')
  ) {
    summary = 'Peer went offline';
  } else if (
    lower.includes('upsamp') ||
    lower.includes('fake lossless') ||
    lower.includes('transcod')
  ) {
    summary = 'Possible lossy transcode detected';
  } else if (lower.includes('clipping')) {
    summary = 'Audio clipping detected during check';
  } else if (
    lower.includes('corrupt') ||
    lower.includes('decode error') ||
    lower.includes('invalid flac')
  ) {
    summary = 'File appears corrupted or unreadable';
  } else if (
    lower.includes('permission denied') ||
    lower.includes('access denied') ||
    lower.includes('read-only')
  ) {
    summary = 'Could not write file to library folder';
  } else if (lower.includes('no space') || lower.includes('disk full')) {
    summary = 'Not enough disk space';
  } else if (lower.includes('suspect_')) {
    summary =
      status === 'needs_review'
        ? 'Flagged for spectral review'
        : 'Verification flagged this file';
  } else if (
    lower.includes('slskd') &&
    (lower.includes('500') ||
      lower.includes('502') ||
      lower.includes('503') ||
      lower.includes('exception'))
  ) {
    summary = 'Soulseek service returned an error';
  }

  if (summary) {
    return {
      summary,
      raw: safeRaw,
      showDetails: studioTelemetry && cleaned !== summary,
    };
  }

  // Strip common verbose exception prefixes (and peer usernames when Studio Telemetry is OFF)
  const firstLine = safeRaw.split(/\r?\n/)[0] ?? safeRaw;
  const withoutPrefix = firstLine.replace(/^[A-Za-z0-9_.]*Exception:\s*/i, '').trim();
  const isLong = withoutPrefix.length > 84 || safeRaw.includes('\n');
  const shortened = isLong ? `${withoutPrefix.slice(0, 81).trimEnd()}…` : withoutPrefix;
  return {
    summary: shortened || 'Transfer failed — try again or pick another source',
    raw: safeRaw,
    showDetails: studioTelemetry && (isLong || withoutPrefix !== cleaned),
  };
}
