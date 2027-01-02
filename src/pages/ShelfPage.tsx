import type { RefObject } from 'react';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import type { ShelfViewMode } from '../state/uiPrefs';
import { CollectionTab } from './shelf/CollectionTab';
import { MasteringLabTab } from './shelf/MasteringLabTab';
import { WantedTab } from './shelf/WantedTab';
import type { AlbumSortMode, CollectionFilter } from './shelf/shared';

export function ShelfPage({
  scrollRef,
  subTab,
  collectionView,
  albumSort,
  collectionScope,
  searchText,
  decadeFilter = null,
  onClearDecadeFilter,
  onChangeCollectionView,
  onPatchCollectionState,
  onOpenLocalAlbum,
  onOpenCatalogAlbum,
  onOpenLocalArtist,
}: {
  scrollRef?: RefObject<HTMLElement | null>;
  subTab: 'collection' | 'wanted' | 'lab';
  collectionView?: ShelfViewMode;
  albumSort?: AlbumSortMode;
  collectionScope?: CollectionFilter;
  searchText?: string;
  decadeFilter?: number | null;
  onClearDecadeFilter?: () => void;
  onChangeSubTab?: (t: 'collection' | 'wanted' | 'lab') => void;
  onChangeCollectionView?: (v: ShelfViewMode) => void;
  onPatchCollectionState?: (patch: {
    albumSort?: AlbumSortMode;
    collectionScope?: CollectionFilter;
    searchText?: string;
  }) => void;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenCatalogAlbum?: (
    provider: string,
    id: string,
    localAlbumId?: number | null,
    seed?: AlbumDetailSeed,
  ) => void;
  onOpenLocalArtist: (id: number, seed?: ArtistDetailSeed) => void;
}) {
  if (subTab === 'wanted') {
    return (
      <WantedTab
        onOpenLocalAlbum={onOpenLocalAlbum}
        onOpenCatalogAlbum={onOpenCatalogAlbum}
        onOpenLocalArtist={onOpenLocalArtist}
      />
    );
  }

  if (subTab === 'lab') {
    return <MasteringLabTab onOpenLocalAlbum={onOpenLocalAlbum} />;
  }

  return (
    <CollectionTab
      scrollRef={scrollRef}
      collectionView={collectionView}
      albumSort={albumSort}
      collectionScope={collectionScope}
      searchText={searchText}
      decadeFilter={decadeFilter}
      onClearDecadeFilter={onClearDecadeFilter}
      onChangeCollectionView={onChangeCollectionView}
      onPatchCollectionState={onPatchCollectionState}
      onOpenLocalAlbum={onOpenLocalAlbum}
      onOpenLocalArtist={onOpenLocalArtist}
    />
  );
}
