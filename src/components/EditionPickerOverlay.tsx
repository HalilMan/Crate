import type { LocalAlbumSummary } from '../api/types';
import type { AlbumDetailSeed } from '../lib/detailSeed';
import type { StackedAlbumEntry } from '../lib/editionStacking';
import { mediaUrl } from '../state/connection';
import { useUiPrefsStore } from '../state/uiPrefs';
import { Badge, CoverImage, Icon, Modal } from '../ui';
import { MobileSheet } from '../mobile/MobileSheet';

export interface EditionPickerOverlayProps {
  stack: StackedAlbumEntry | null;
  mobile?: boolean;
  onClose: () => void;
  onSelectEdition: (album: LocalAlbumSummary, seed: AlbumDetailSeed) => void;
}

function buildSeed(alb: LocalAlbumSummary): AlbumDetailSeed {
  return {
    title: alb.title,
    artistName: alb.artist_name,
    coverUrl: mediaUrl(`/api/v1/artwork/album/${alb.id}?size=320`) ?? alb.cover_url,
    year: alb.release_year ? String(alb.release_year) : null,
    releaseType: alb.release_type,
    trackCount: alb.expected_tracks ?? alb.effective_owned_tracks,
  };
}

/**
 * Compact, tactile Edition Picker for stacked local albums.
 * - Desktop: portaled `Modal` (document.body)
 * - Mobile: portaled opaque `MobileSheet`
 * Uses standalone 1px separators between rows (zero rounded-* + border-b collisions).
 */
export function EditionPickerOverlay({
  stack,
  mobile = false,
  onClose,
  onSelectEdition,
}: EditionPickerOverlayProps) {
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);

  const listContent = stack ? (
    <div>
      {stack.editions.map((alb, idx) => {
        const label = stack.editionLabels[alb.id] ?? 'Standard';
        const isLossy = alb.mp3_count > 0 && alb.flac_count === 0;
        const metaParts = [
          label,
          alb.release_year ? String(alb.release_year) : null,
          `${alb.owned_tracks} ${alb.owned_tracks === 1 ? 'track' : 'tracks'}`,
        ].filter(Boolean);

        return (
          <div key={alb.id}>
            {idx > 0 && (
              <div
                aria-hidden="true"
                style={{ backgroundColor: 'var(--pd-hairline)' }}
                className="mx-2 h-px"
              />
            )}
            <button
              type="button"
              onClick={() => {
                onClose();
                onSelectEdition(alb, buildSeed(alb));
              }}
              style={{ borderRadius: 'var(--r-sm)' }}
              className={`pd-press group flex w-full cursor-pointer items-center gap-3 px-2 text-left transition-colors hover:bg-[var(--pd-surface-3)]/70 ${
                mobile ? 'min-h-[64px] py-2.5' : 'min-h-[58px] py-2'
              }`}
            >
              <div
                style={{ borderRadius: 'var(--r-sm)' }}
                className="h-12 w-12 shrink-0 overflow-hidden bg-[var(--pd-surface-3)]"
              >
                <CoverImage
                  src={mediaUrl(`/api/v1/artwork/album/${alb.id}?size=160`)}
                  fallbackSrc={alb.cover_url}
                  alt={alb.title}
                  radius="sm"
                  className="h-full w-full object-cover"
                />
              </div>

              <div className="min-w-0 flex-1">
                <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
                  {alb.title}
                </p>
                <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                  {metaParts.join(' · ')}
                </p>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {isLossy ? (
                  <Badge tone="warn">Upgrade</Badge>
                ) : studioTelemetry && alb.quality_summary ? (
                  <Badge tone={alb.hires_count > 0 ? 'hires' : 'ok'}>
                    {alb.quality_summary}
                  </Badge>
                ) : null}
                <Icon
                  name="chevron_right"
                  size={20}
                  className="text-[var(--pd-ink-3)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--pd-ink-1)]"
                />
              </div>
            </button>
          </div>
        );
      })}
    </div>
  ) : null;

  if (mobile) {
    return (
      <MobileSheet
        open={stack !== null}
        onClose={onClose}
        title={stack ? stack.displayTitle : 'Editions'}
        subtitle={
          stack
            ? `${stack.primary.artist_name} · ${stack.editions.length} editions in your library`
            : undefined
        }
      >
        {listContent}
      </MobileSheet>
    );
  }

  return (
    <Modal
      open={stack !== null}
      onClose={onClose}
      title={stack ? stack.displayTitle : 'Editions'}
      subtitle={
        stack
          ? `${stack.primary.artist_name} · ${stack.editions.length} owned editions`
          : undefined
      }
      maxWidth="sm"
    >
      {listContent}
    </Modal>
  );
}
