import { create } from 'zustand';

export type DesktopCatalogSectionFilter =
  | 'all'
  | 'artists'
  | 'albums'
  | 'singles_eps'
  | 'tracks';
export type DesktopCatalogSort = 'relevance' | 'newest' | 'title';

interface DesktopSearchUiState {
  catalogSection: DesktopCatalogSectionFilter;
  catalogSort: DesktopCatalogSort;
  scrollTop: number;
  setCatalogSection: (section: DesktopCatalogSectionFilter) => void;
  setCatalogSort: (sort: DesktopCatalogSort) => void;
  setScrollTop: (top: number) => void;
}

export const useDesktopSearchStore = create<DesktopSearchUiState>((set) => ({
  catalogSection: 'all',
  catalogSort: 'relevance',
  scrollTop: 0,
  setCatalogSection: (catalogSection) => set({ catalogSection }),
  setCatalogSort: (catalogSort) => set({ catalogSort }),
  setScrollTop: (scrollTop) => set({ scrollTop }),
}));
