import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { LiveMediaKind } from '../api/types';

export interface LiveMediaSurfaceProps {
  url: string | null;
  mediaKind?: LiveMediaKind | null;
  active?: boolean;
  poster?: string | null;
  alt?: string;
  className?: string;
  mediaClassName?: string;
  style?: CSSProperties;
  fallback?: ReactNode;
  onFallback?: () => void;
}

/**
 * Shared looping live-media renderer for Desktop WebView2 and Android Capacitor WebView.
 * Enforces `defaultMuted = true; muted = true` via ref on mount and falls back cleanly
 * to `fallback` (static artwork) if `.play()` rejects or media fails to decode.
 */
export function LiveMediaSurface({
  url,
  mediaKind = 'video',
  active = true,
  poster,
  alt = '',
  className = '',
  mediaClassName = 'h-full w-full object-cover',
  style,
  fallback,
  onFallback,
}: LiveMediaSurfaceProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const onFallbackRef = useRef(onFallback);
  onFallbackRef.current = onFallback;
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setFailed(false);
    setReady(false);
  }, [url, mediaKind, active]);

  const tryPlay = (el: HTMLVideoElement) => {
    el.defaultMuted = true;
    el.muted = true;
    el.playsInline = true;
    const playPromise = el.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err: unknown) => {
        // Ignore transient AbortError when React re-mounts or media is still loading
        const name =
          err && typeof err === 'object' && 'name' in err
            ? String((err as { name?: unknown }).name)
            : '';
        if (name === 'AbortError') return;
        setFailed(true);
        onFallbackRef.current?.();
      });
    }
  };

  useEffect(() => {
    if (!active || !url || mediaKind === 'gif' || failed) return;
    const el = videoRef.current;
    if (!el) return;
    if (!el.paused) return;
    tryPlay(el);
  }, [active, url, mediaKind, failed]);

  const showLive = Boolean(active && url && !failed);

  return (
    <div className={`relative overflow-hidden ${className}`} style={style}>
      {fallback}
      {showLive &&
        (mediaKind === 'gif' ? (
          <img
            src={url!}
            alt={alt}
            onLoad={() => setReady(true)}
            onError={() => {
              setFailed(true);
              onFallbackRef.current?.();
            }}
            className={`absolute inset-0 transition-opacity duration-300 ${ready ? 'opacity-100' : 'opacity-0'} ${mediaClassName}`}
          />
        ) : (
          <video
            ref={videoRef}
            src={url!}
            poster={poster ?? undefined}
            autoPlay
            loop
            muted
            playsInline
            preload="auto"
            onCanPlay={() => {
              const el = videoRef.current;
              if (el && el.paused) {
                tryPlay(el);
              }
            }}
            onPlaying={() => setReady(true)}
            onError={() => {
              setFailed(true);
              onFallbackRef.current?.();
            }}
            className={`absolute inset-0 transition-opacity duration-300 ${ready ? 'opacity-100' : 'opacity-0'} ${mediaClassName}`}
          />
        ))}
    </div>
  );
}
