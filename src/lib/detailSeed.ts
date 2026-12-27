export interface AlbumDetailSeed {
  title?: string | null;
  artistName?: string | null;
  coverUrl?: string | null;
  year?: string | null;
  releaseType?: string | null;
  trackCount?: number | null;
}

export interface ArtistDetailSeed {
  name?: string | null;
  imageUrl?: string | null;
}
