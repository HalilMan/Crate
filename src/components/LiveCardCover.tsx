import { useCallback, useEffect, useRef, useState } from 'react';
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
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setIsVisible(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setIsVisible(entry.isIntersecting);
      },
      { rootMargin: '120px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const liveMedia = useLiveMedia({
    kind: 'album',
    localAlbumId: localAlbumId ?? null,
    artist: artist ?? null,
    album: album ?? null,
    enabled: isVisible && Boolean(localAlbumId || (artist?.trim() && album?.trim())),
  });
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [liveMedia.url]);

  const handleFallback = useCallback(() => setFailed(true), []);
  const showLive = Boolean(isVisible && liveMedia.active && liveMedia.url && !failed);

  if (!showLive) {
    return (
      <div ref={hostRef} className={coverProps.className ?? 'h-full w-full'}>
        <CoverImage {...coverProps} />
      </div>
    );
  }

  return (
    <div ref={hostRef} className={coverProps.className ?? 'h-full w-full'}>
      <LiveMediaSurface
        url={liveMedia.url}
        mediaKind={liveMedia.mediaKind}
        active={showLive}
        poster={coverProps.src ?? coverProps.fallbackSrc ?? null}
        alt={coverProps.alt}
        onFallback={handleFallback}
        className="h-full w-full"
        mediaClassName="pd-live-video h-full w-full object-cover"
        fallback={<CoverImage {...coverProps} />}
      />
    </div>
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
