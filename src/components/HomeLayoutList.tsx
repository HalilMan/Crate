import { useRef, useState } from 'react';
import type { HomeSectionId } from '../state/uiPrefs';
import { Icon, Toggle } from '../ui';

export interface HomeLayoutRowMeta<T extends string = HomeSectionId> {
  id: T;
  label: string;
  icon: string;
  desc?: string;
}

export interface HomeLayoutListProps<T extends string = HomeSectionId> {
  items: HomeLayoutRowMeta<T>[];
  hiddenIds: T[];
  disabledToggleIds?: T[];
  onReorder: (nextIds: T[]) => void;
  onToggleVisible: (id: T, visible: boolean) => void;
  compact?: boolean;
  toggleAriaContext?: string;
  reorderDisabled?: boolean;
  reorderDisabledReason?: string;
}

export function HomeLayoutList<T extends string = HomeSectionId>({
  items,
  hiddenIds,
  disabledToggleIds = [],
  onReorder,
  onToggleVisible,
  compact = false,
  toggleAriaContext = 'on Home',
  reorderDisabled = false,
  reorderDisabledReason,
}: HomeLayoutListProps<T>) {
  const [draggingId, setDraggingId] = useState<T | null>(null);
  const [hoveredId, setHoveredId] = useState<T | null>(null);
  const [dragOffsetY, setDragOffsetY] = useState(0);

  const rowRefs = useRef<Map<T, HTMLDivElement>>(new Map());
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const dragStateRef = useRef<{
    id: T;
    pointerId: number;
    originY: number;
  } | null>(null);

  const moveByIndex = (fromIdx: number, toIdx: number) => {
    const cur = itemsRef.current;
    if (fromIdx < 0 || toIdx < 0 || fromIdx >= cur.length || toIdx >= cur.length || fromIdx === toIdx) {
      return;
    }
    const nextIds = cur.map((item) => item.id);
    const [moved] = nextIds.splice(fromIdx, 1);
    nextIds.splice(toIdx, 0, moved);
    onReorder(nextIds);
  };

  const endDrag = (el: HTMLButtonElement | null, pointerId: number) => {
    if (el) {
      try {
        if (el.hasPointerCapture(pointerId)) {
          el.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore if pointer capture was already released
      }
    }
    dragStateRef.current = null;
    setDraggingId(null);
    setDragOffsetY(0);
  };

  return (
    <div className="flex flex-col">
      {reorderDisabled && (
        <div
          style={{
            borderRadius: 'var(--r-sm)',
            backgroundColor: 'color-mix(in srgb, var(--pd-accent) 10%, var(--pd-surface-2))',
          }}
          className="mb-2 flex items-center gap-2 px-3 py-2 text-[var(--pd-ink-2)]"
        >
          <Icon
            name="schedule"
            size={16}
            filled
            className="shrink-0"
            style={{ color: 'var(--pd-accent)' }}
          />
          <span className="pd-caption">
            {reorderDisabledReason ??
              'Manual drag-and-drop is paused while Adaptive Time-of-Day Order is ON. Visibility toggles still apply.'}
          </span>
        </div>
      )}
      {items.map((item, idx) => {
        const toggleDisabled = disabledToggleIds.includes(item.id);
        const visible = toggleDisabled || !hiddenIds.includes(item.id);
        const isDragging = draggingId === item.id;
        const isHovered = hoveredId === item.id && draggingId === null;
        const prevId = idx > 0 ? items[idx - 1].id : null;
        const hideTopSeparator =
          isDragging ||
          isHovered ||
          (prevId !== null && (draggingId === prevId || (hoveredId === prevId && draggingId === null)));

        return (
          <div key={item.id}>
            {idx > 0 && (
              <div
                aria-hidden="true"
                style={{
                  backgroundColor: 'var(--pd-hairline)',
                  opacity: hideTopSeparator ? 0 : 1,
                }}
                className={`h-px transition-opacity ${compact ? 'mx-2.5' : 'mx-3'}`}
              />
            )}
            <div
              ref={(node) => {
                if (node) rowRefs.current.set(item.id, node);
                else rowRefs.current.delete(item.id);
              }}
              onMouseEnter={() => setHoveredId(item.id)}
              onMouseLeave={() => setHoveredId((cur) => (cur === item.id ? null : cur))}
              style={
                isDragging
                  ? {
                      transform: `translateY(${dragOffsetY}px) scale(1.01)`,
                      backgroundColor: 'var(--pd-surface-2)',
                      borderRadius: 'var(--r-sm)',
                      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.28)',
                      position: 'relative',
                      zIndex: 20,
                    }
                  : {
                      borderRadius: 'var(--r-sm)',
                      backgroundColor: isHovered
                        ? 'color-mix(in srgb, var(--pd-surface-3) 55%, transparent)'
                        : undefined,
                    }
              }
              className={`flex items-center justify-between transition-[background-color,box-shadow] ${
                compact ? 'min-h-[52px] gap-2.5 px-2.5 py-2' : 'gap-4 px-3 py-2.5'
              }`}
            >
              <div className={`flex min-w-0 flex-1 items-center ${compact ? 'gap-2.5' : 'gap-3'}`}>
                <button
                  type="button"
                  disabled={reorderDisabled}
                  aria-label={
                    reorderDisabled
                      ? `Reordering ${item.label} is paused while Adaptive Order is enabled`
                      : `Drag to reorder ${item.label}. Press Arrow Up or Arrow Down to move.`
                  }
                  style={{ touchAction: 'none' }}
                  className={`flex shrink-0 items-center justify-center rounded-[var(--r-sm)] text-[var(--pd-ink-3)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--pd-accent)] ${
                    reorderDisabled
                      ? 'cursor-not-allowed opacity-35'
                      : 'cursor-grab hover:text-[var(--pd-ink-1)] active:cursor-grabbing'
                  } ${compact ? 'h-11 w-11' : 'h-9 w-9'}`}
                onPointerDown={(e) => {
                  if (reorderDisabled) return;
                  if (e.pointerType === 'mouse' && e.button !== 0) return;
                  e.preventDefault();
                  e.currentTarget.setPointerCapture(e.pointerId);
                  dragStateRef.current = {
                    id: item.id,
                    pointerId: e.pointerId,
                    originY: e.clientY,
                  };
                  setDraggingId(item.id);
                  setDragOffsetY(0);
                }}
                onPointerMove={(e) => {
                  const st = dragStateRef.current;
                  if (!st || st.id !== item.id || st.pointerId !== e.pointerId) return;

                  const curItems = itemsRef.current;
                  const curIdx = curItems.findIndex((entry) => entry.id === item.id);
                  if (curIdx < 0) return;

                  const dy = e.clientY - st.originY;

                  if (dy < 0 && curIdx > 0) {
                    const prevId = curItems[curIdx - 1].id;
                    const prevRect = rowRefs.current.get(prevId)?.getBoundingClientRect();
                    if (prevRect && e.clientY < prevRect.top + prevRect.height / 2) {
                      moveByIndex(curIdx, curIdx - 1);
                      st.originY -= prevRect.height;
                    }
                  } else if (dy > 0 && curIdx < curItems.length - 1) {
                    const nextId = curItems[curIdx + 1].id;
                    const nextRect = rowRefs.current.get(nextId)?.getBoundingClientRect();
                    if (nextRect && e.clientY > nextRect.top + nextRect.height / 2) {
                      moveByIndex(curIdx, curIdx + 1);
                      st.originY += nextRect.height;
                    }
                  }

                  setDragOffsetY(e.clientY - st.originY);
                }}
                onPointerUp={(e) => {
                  if (dragStateRef.current?.pointerId === e.pointerId) {
                    endDrag(e.currentTarget, e.pointerId);
                  }
                }}
                onPointerCancel={(e) => {
                  if (dragStateRef.current?.pointerId === e.pointerId) {
                    endDrag(e.currentTarget, e.pointerId);
                  }
                }}
                onKeyDown={(e) => {
                  if (reorderDisabled) return;
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    moveByIndex(idx, idx - 1);
                  } else if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    moveByIndex(idx, idx + 1);
                  } else if (e.key === 'Home') {
                    e.preventDefault();
                    moveByIndex(idx, 0);
                  } else if (e.key === 'End') {
                    e.preventDefault();
                    moveByIndex(idx, items.length - 1);
                  }
                }}
              >
                <Icon name="drag_indicator" size={20} />
              </button>

              {compact ? (
                <>
                  <Icon
                    name={item.icon}
                    size={20}
                    filled={visible}
                    className="shrink-0 text-[var(--pd-ink-2)]"
                  />
                  <span className="pd-body-sm whitespace-nowrap font-medium text-[var(--pd-ink-1)]">
                    {item.label}
                  </span>
                </>
              ) : (
                <>
                  <div
                    style={{
                      backgroundColor: 'var(--pd-surface-3)',
                      borderRadius: 'var(--r-sm)',
                    }}
                    className="flex h-9 w-9 shrink-0 items-center justify-center text-[var(--pd-ink-2)]"
                  >
                    <Icon name={item.icon} size={20} filled={visible} />
                  </div>
                  <div className="min-w-0">
                    <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">{item.label}</p>
                    {item.desc && (
                      <p className="pd-caption truncate text-[var(--pd-ink-2)]">{item.desc}</p>
                    )}
                  </div>
                </>
              )}
            </div>

              <div className="flex shrink-0 items-center">
                <Toggle
                  checked={visible}
                  disabled={toggleDisabled}
                  onChange={(next) => onToggleVisible(item.id, next)}
                  aria-label={`Show ${item.label} ${toggleAriaContext}`}
                />
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
