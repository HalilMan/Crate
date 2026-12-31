import { createPortal } from 'react-dom';
import { Button, IconButton } from '../ui';
import { useHasActivePlayer } from './MiniPlayerBar';

export function BatchLibraryBar({
  selectedCount,
  itemLabel,
  busy = false,
  onEditTags,
  onMoveToTrash,
  onClear,
}: {
  selectedCount: number;
  itemLabel: string;
  busy?: boolean;
  onEditTags: () => void;
  onMoveToTrash: () => void;
  onClear: () => void;
}) {
  const playerActive = useHasActivePlayer();
  if (selectedCount <= 0 || typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="region"
      aria-label="Library batch actions"
      data-testid="batch-library-bar"
      className={`pointer-events-none fixed inset-x-0 z-[95] flex justify-center px-4 transition-[bottom] duration-200 ${
        playerActive ? 'bottom-[88px]' : 'bottom-6'
      }`}
    >
      <div
        style={{
          borderRadius: 'var(--r-pill)',
          boxShadow: 'var(--pd-shadow-lg)',
        }}
        className="pd-glass pd-pop-in pointer-events-auto flex max-w-[calc(100vw-2rem)] items-center gap-2 py-1.5 pl-4 pr-2"
      >
        <div className="flex items-center gap-2 pr-1">
          <span
            aria-hidden="true"
            style={{ backgroundColor: 'var(--pd-accent)' }}
            className="inline-flex h-6 min-w-[24px] items-center justify-center rounded-full px-1.5 text-[12px] font-semibold text-white pd-tabular"
          >
            {selectedCount}
          </span>
          <span className="pd-body-sm whitespace-nowrap font-medium text-[var(--pd-ink-1)]">
            {selectedCount === 1 ? itemLabel : `${itemLabel}s`} selected
          </span>
        </div>

        <span aria-hidden="true" className="h-5 w-px shrink-0 bg-[var(--pd-hairline-strong)]" />

        <Button
          size="sm"
          variant="secondary"
          icon="sell"
          disabled={busy}
          onClick={onEditTags}
          className="whitespace-nowrap"
        >
          Edit Tags
        </Button>

        <Button
          size="sm"
          variant="danger"
          icon="delete_outline"
          loading={busy}
          onClick={onMoveToTrash}
          className="whitespace-nowrap"
        >
          Move to Trash
        </Button>

        <IconButton
          size="sm"
          variant="ghost"
          icon="close"
          pill
          label="Clear selection"
          disabled={busy}
          onClick={onClear}
        />
      </div>
    </div>,
    document.body,
  );
}
