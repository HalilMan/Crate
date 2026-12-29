import { create } from 'zustand';
import type { SoulseekSearchResponse } from '../api/types';

export type MobileCatalogSectionFilter = 'all' | 'artists' | 'albums' | 'singles_eps' | 'tracks';
export type MobileCatalogReleaseFilter = 'all' | 'album' | 'single_ep';
export type MobileCatalogSort = 'relevance' | 'newest' | 'title';
export type MobilePeerCodecFilter = 'all' | 'flac' | 'hires' | 'lossy';
export type MobilePeerSort = 'best' | 'speed' | 'size';

type Setter<T> = T | ((prev: T) => T);
const resolveSetter = <T,>(next: Setter<T>, prev: T): T =>
  typeof next === 'function' ? (next as (p: T) => T)(prev) : next;

interface MobileSearchState {
  mode: 'catalog' | 'peers';
  input: string;
  submitted: string;
  digLayout: 'grid' | 'list';
  catalogSection: MobileCatalogSectionFilter;
  catalogReleaseType: MobileCatalogReleaseFilter;
  catalogSort: MobileCatalogSort;
  peerCodec: MobilePeerCodecFilter;
  peerOpenOnly: boolean;
  peerMinSpeedKbps: 0 | 500 | 1000 | 5000;
  peerFolderMatch: string;
  peerSort: MobilePeerSort;
  peerResponse: SoulseekSearchResponse | null;
  scrollTop: number;
  setMode: (next: Setter<'catalog' | 'peers'>) => void;
  setInput: (next: Setter<string>) => void;
  setSubmitted: (next: Setter<string>) => void;
  setDigLayout: (next: Setter<'grid' | 'list'>) => void;
  setCatalogSection: (next: Setter<MobileCatalogSectionFilter>) => void;
  setCatalogReleaseType: (next: Setter<MobileCatalogReleaseFilter>) => void;
  setCatalogSort: (next: Setter<MobileCatalogSort>) => void;
  setPeerCodec: (next: Setter<MobilePeerCodecFilter>) => void;
  setPeerOpenOnly: (next: Setter<boolean>) => void;
  setPeerMinSpeedKbps: (next: Setter<0 | 500 | 1000 | 5000>) => void;
  setPeerFolderMatch: (next: Setter<string>) => void;
  setPeerSort: (next: Setter<MobilePeerSort>) => void;
  setPeerResponse: (next: Setter<SoulseekSearchResponse | null>) => void;
  setScrollTop: (top: number) => void;
}

export const useMobileSearchStore = create<MobileSearchState>((set) => ({
  mode: 'catalog',
  input: '',
  submitted: '',
  digLayout: 'grid',
  catalogSection: 'all',
  catalogReleaseType: 'all',
  catalogSort: 'relevance',
  peerCodec: 'all',
  peerOpenOnly: false,
  peerMinSpeedKbps: 0,
  peerFolderMatch: '',
  peerSort: 'best',
  peerResponse: null,
  scrollTop: 0,
  setMode: (next) => set((s) => ({ mode: resolveSetter(next, s.mode) })),
  setInput: (next) => set((s) => ({ input: resolveSetter(next, s.input) })),
  setSubmitted: (next) => set((s) => ({ submitted: resolveSetter(next, s.submitted) })),
  setDigLayout: (next) => set((s) => ({ digLayout: resolveSetter(next, s.digLayout) })),
  setCatalogSection: (next) =>
    set((s) => ({ catalogSection: resolveSetter(next, s.catalogSection) })),
  setCatalogReleaseType: (next) =>
    set((s) => ({ catalogReleaseType: resolveSetter(next, s.catalogReleaseType) })),
  setCatalogSort: (next) => set((s) => ({ catalogSort: resolveSetter(next, s.catalogSort) })),
  setPeerCodec: (next) => set((s) => ({ peerCodec: resolveSetter(next, s.peerCodec) })),
  setPeerOpenOnly: (next) => set((s) => ({ peerOpenOnly: resolveSetter(next, s.peerOpenOnly) })),
  setPeerMinSpeedKbps: (next) =>
    set((s) => ({ peerMinSpeedKbps: resolveSetter(next, s.peerMinSpeedKbps) })),
  setPeerFolderMatch: (next) =>
    set((s) => ({ peerFolderMatch: resolveSetter(next, s.peerFolderMatch) })),
  setPeerSort: (next) => set((s) => ({ peerSort: resolveSetter(next, s.peerSort) })),
  setPeerResponse: (next) => set((s) => ({ peerResponse: resolveSetter(next, s.peerResponse) })),
  setScrollTop: (scrollTop) => set({ scrollTop }),
}));
