import { create } from 'zustand';
import type { LocalTrack } from '../api/types';

const DISMISSED_STORAGE_KEY = 'crate.mastering.dismissed.v1';

function loadDismissed(): Record<number, true> {
  try {
    const raw = localStorage.getItem(DISMISSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const out: Record<number, true> = {};
    for (const id of parsed) {
      if (typeof id === 'number' && Number.isFinite(id)) out[id] = true;
    }
    return out;
  } catch {
    return {};
  }
}

function saveDismissed(map: Record<number, true>) {
  try {
    const ids = Object.keys(map)
      .map((k) => Number(k))
      .filter((n) => Number.isFinite(n));
    localStorage.setItem(DISMISSED_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage errors
  }
}

interface MasteringUiState {
  dismissedIds: Record<number, true>;
  dismissTrack: (id: number) => void;
  restoreTrack: (id: number) => void;
  restoreAll: () => void;
}

export const useMasteringUiStore = create<MasteringUiState>((set) => ({
  dismissedIds: loadDismissed(),
  dismissTrack: (id) =>
    set((s) => {
      const next: Record<number, true> = { ...s.dismissedIds, [id]: true };
      saveDismissed(next);
      return { dismissedIds: next };
    }),
  restoreTrack: (id) =>
    set((s) => {
      if (!s.dismissedIds[id]) return s;
      const next = { ...s.dismissedIds };
      delete next[id];
      saveDismissed(next);
      return { dismissedIds: next };
    }),
  restoreAll: () =>
    set(() => {
      saveDismissed({});
      return { dismissedIds: {} };
    }),
}));

export type MasteringIssueKind = 'corrupted' | 'suspect' | 'lossy';
export type MasteringFilter = 'corrupted' | 'suspect' | 'lossy' | 'all';
export type MasteringViewMode = 'album' | 'tracks';

export interface MasteringIssueItem {
  track: LocalTrack;
  kind: MasteringIssueKind;
}

export interface MasteringAlbumGroup {
  key: string;
  albumId: number;
  albumTitle: string;
  artistName: string;
  items: MasteringIssueItem[];
  corruptedCount: number;
  suspectCount: number;
  lossyCount: number;
}

export function isTrackCorrupted(t: LocalTrack): boolean {
  const st = (t.integrity_status ?? '').toLowerCase();
  return st === 'corrupt' || st === 'md5_mismatch' || st === 'truncated';
}

export function formatCorruptedLabel(t: LocalTrack): string {
  const st = (t.integrity_status ?? '').toLowerCase();
  if (st === 'md5_mismatch') return 'MD5 Mismatch';
  if (st === 'truncated') return 'Truncated';
  return 'Corrupted';
}

export function buildMasteringIssues({
  corruptedTracks = [],
  suspectTracks,
  lossyTracks,
  dismissedIds,
  filter,
  query,
}: {
  corruptedTracks?: LocalTrack[];
  suspectTracks: LocalTrack[];
  lossyTracks: LocalTrack[];
  dismissedIds: Record<number, true>;
  filter: MasteringFilter;
  query: string;
}): {
  activeCorruptedCount: number;
  activeSuspectCount: number;
  activeLossyCount: number;
  dismissedCount: number;
  flatItems: MasteringIssueItem[];
  albumGroups: MasteringAlbumGroup[];
} {
  const q = query.trim().toLowerCase();

  let dismissedCount = 0;
  const seenIds = new Set<number>();

  const activeCorrupted: LocalTrack[] = [];
  for (const t of corruptedTracks) {
    if (seenIds.has(t.id)) continue;
    if (dismissedIds[t.id]) {
      dismissedCount += 1;
      seenIds.add(t.id);
      continue;
    }
    seenIds.add(t.id);
    activeCorrupted.push(t);
  }

  const activeSuspect: LocalTrack[] = [];
  for (const t of suspectTracks) {
    if (seenIds.has(t.id)) continue;
    if (isTrackCorrupted(t)) {
      if (dismissedIds[t.id]) {
        dismissedCount += 1;
        seenIds.add(t.id);
        continue;
      }
      seenIds.add(t.id);
      activeCorrupted.push(t);
      continue;
    }
    if (dismissedIds[t.id]) {
      dismissedCount += 1;
      seenIds.add(t.id);
      continue;
    }
    seenIds.add(t.id);
    activeSuspect.push(t);
  }

  const activeLossy: LocalTrack[] = [];
  for (const t of lossyTracks) {
    if (seenIds.has(t.id)) continue;
    if (isTrackCorrupted(t)) {
      if (dismissedIds[t.id]) {
        dismissedCount += 1;
        seenIds.add(t.id);
        continue;
      }
      seenIds.add(t.id);
      activeCorrupted.push(t);
      continue;
    }
    if (dismissedIds[t.id]) {
      dismissedCount += 1;
      continue;
    }
    activeLossy.push(t);
  }

  const matchesQuery = (t: LocalTrack) => {
    if (!q) return true;
    return (
      (t.title ?? '').toLowerCase().includes(q) ||
      (t.artist_name ?? '').toLowerCase().includes(q) ||
      (t.album_title ?? '').toLowerCase().includes(q)
    );
  };

  const flatItems: MasteringIssueItem[] = [];
  if (filter === 'corrupted' || filter === 'all') {
    for (const track of activeCorrupted) {
      if (matchesQuery(track)) flatItems.push({ track, kind: 'corrupted' });
    }
  }
  if (filter === 'suspect' || filter === 'all') {
    for (const track of activeSuspect) {
      if (matchesQuery(track)) flatItems.push({ track, kind: 'suspect' });
    }
  }
  if (filter === 'lossy' || filter === 'all') {
    for (const track of activeLossy) {
      if (matchesQuery(track)) flatItems.push({ track, kind: 'lossy' });
    }
  }

  const groupMap = new Map<string, MasteringAlbumGroup>();
  for (const item of flatItems) {
    const key =
      item.track.album_id > 0
        ? `alb:${item.track.album_id}`
        : `name:${(item.track.artist_name ?? '').toLowerCase()}::${(item.track.album_title ?? '').toLowerCase()}`;
    let group = groupMap.get(key);
    if (!group) {
      group = {
        key,
        albumId: item.track.album_id,
        albumTitle: item.track.album_title,
        artistName: item.track.artist_name,
        items: [],
        corruptedCount: 0,
        suspectCount: 0,
        lossyCount: 0,
      };
      groupMap.set(key, group);
    }
    group.items.push(item);
    if (item.kind === 'corrupted') group.corruptedCount += 1;
    else if (item.kind === 'suspect') group.suspectCount += 1;
    else group.lossyCount += 1;
  }

  const albumGroups = Array.from(groupMap.values());
  for (const g of albumGroups) {
    g.items.sort((a, b) => {
      const da = a.track.disc_number ?? 1;
      const db = b.track.disc_number ?? 1;
      if (da !== db) return da - db;
      const ta = a.track.track_number ?? 9999;
      const tb = b.track.track_number ?? 9999;
      if (ta !== tb) return ta - tb;
      return (a.track.title ?? '').localeCompare(b.track.title ?? '', undefined, {
        sensitivity: 'base',
      });
    });
  }
  albumGroups.sort((a, b) => {
    if ((b.corruptedCount > 0) !== (a.corruptedCount > 0)) {
      return b.corruptedCount > 0 ? 1 : -1;
    }
    if (b.items.length !== a.items.length) return b.items.length - a.items.length;
    const artCmp = (a.artistName ?? '').localeCompare(b.artistName ?? '', undefined, {
      sensitivity: 'base',
    });
    if (artCmp !== 0) return artCmp;
    return (a.albumTitle ?? '').localeCompare(b.albumTitle ?? '', undefined, {
      sensitivity: 'base',
    });
  });

  return {
    activeCorruptedCount: activeCorrupted.length,
    activeSuspectCount: activeSuspect.length,
    activeLossyCount: activeLossy.length,
    dismissedCount,
    flatItems,
    albumGroups,
  };
}
