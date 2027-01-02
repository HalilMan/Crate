import { useRef } from 'react';
import { useEffectivePlayback } from '../lib/playerConnect';
import type { PlayerTrack } from '../state/playerStore';
import { usePresence } from '../ui';
import { AudioEngine } from './AudioEngine';
import { DesktopMiniPlayer } from './DesktopMiniPlayer';
import { MobileMiniPlayer } from './MobileMiniPlayer';

export {
  isSamePlayerTrack,
  seekPlayer,
  useHasActivePlayer,
  usePlayerStore,
  type PlayerTrack,
} from '../state/playerStore';
export { handoffPlayback, useEffectivePlayback } from '../lib/playerConnect';
export { OutputDeviceSwitcher } from './OutputDeviceSwitcher';

/**
 * PD1 Floating Frosted Mini Player Capsule Facade
 * - Keeps <AudioEngine /> mounted at a fixed root position across hidden/mounted/compact changes
 *   so opening or swiping down MobilePlayerSheet NEVER unmounts or pauses playback.
 * - Delegates visual rendering to MobileMiniPlayer (compact) or DesktopMiniPlayer.
 */
export function MiniPlayerBar({
  onOpenAlbum,
  onOpenArtist,
  onExpand,
  compact = false,
  hidden = false,
}: {
  onOpenAlbum?: (track: PlayerTrack) => void;
  onOpenArtist?: (track: PlayerTrack) => void;
  onExpand?: () => void;
  compact?: boolean;
  hidden?: boolean;
} = {}) {
  const lastTrackRef = useRef<PlayerTrack | null>(null);
  const { current } = useEffectivePlayback({ tickProgress: false });

  if (current) {
    lastTrackRef.current = current;
  }
  const { mounted, closing } = usePresence(Boolean(current), 180);
  const displayTrack = current ?? lastTrackRef.current;

  return (
    <>
      <AudioEngine />
      {!hidden && mounted && displayTrack ? (
        compact ? (
          <MobileMiniPlayer
            displayTrack={displayTrack}
            closing={closing}
            onExpand={onExpand}
          />
        ) : (
          <DesktopMiniPlayer
            displayTrack={displayTrack}
            closing={closing}
            onOpenAlbum={onOpenAlbum}
            onOpenArtist={onOpenArtist}
            onExpand={onExpand}
          />
        )
      ) : null}
    </>
  );
}
