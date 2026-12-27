import { useCallback, useEffect, useState } from 'react';
import { useLiveMedia } from '../lib/liveMedia';
import { useUiPrefsStore } from '../state/uiPrefs';
import { CoverImage, LiveMediaSurface, type CoverImageProps } from '../ui';

export interface LiveCardCoverProps extends CoverImageProps {
  localAlbumId?: number | null;
  artist?: string | null;
  album?: string | null;
}

function LiveCardCoverActive({
  localAlbumId,
  artist,
  album,
  ...coverProps
}: LiveCardCoverProps) {
  const liveMedia = useLiveMedia({
    kind: 'album',
    localAlbumId: localAlbumId ?? null,
    artist: artist ?? null,
    album: album ?? null,
    enabled: Boolean(localAlbumId || (artist?.trim() && album?.trim())),
  });
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [liveMedia.url]);

  const handleFallback = useCallback(() => setFailed(true), []);
  const showLive = Boolean(liveMedia.active && liveMedia.url && !failed);

  if (!showLive) {
    return <CoverImage {...coverProps} />;
  }

  return (
    <LiveMediaSurface
      url={liveMedia.url}
      mediaKind={liveMedia.mediaKind}
      active={showLive}
      poster={coverProps.src ?? coverProps.fallbackSrc ?? null}
      alt={coverProps.alt}
      onFallback={handleFallback}
      className={coverProps.className ?? 'h-full w-full'}
      mediaClassName="pd-live-video h-full w-full object-cover"
      fallback={<CoverImage {...coverProps} />}
    />
  );
}

/**
 * Opt-in animated cover wrapper for Home & Library cards.
 * When `liveCoversOnCards` is OFF (default), renders static `CoverImage` with zero queries.
 */
export function LiveCardCover(props: LiveCardCoverProps) {
  const enabled = useUiPrefsStore((s) => s.liveCoversOnCards);
  if (!enabled) {
    const { localAlbumId: _l, artist: _a, album: _al, ...coverProps } = props;
    return <CoverImage {...coverProps} />;
  }
  return <LiveCardCoverActive {...props} />;
}
