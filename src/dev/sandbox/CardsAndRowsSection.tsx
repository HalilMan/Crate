import { Fragment, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  HighlightCard,
  Icon,
  IconButton,
  MissingCoverBadge,
  OwnedCoverBadge,
  Segmented,
  Toggle,
  TrackRow,
} from '../../ui';
import { SAMPLE_ALBUMS, SAMPLE_ARTISTS, SAMPLE_TRACKS } from './sampleData';

interface CardsAndRowsSectionProps {
  studioTelemetry: boolean;
  onActionFeedback: (msg: string) => void;
}

interface ReorderRowItem {
  id: string;
  label: string;
  icon: string;
  visible: boolean;
}

const INITIAL_REORDER_ITEMS: ReorderRowItem[] = [
  { id: 'highlights', label: 'Crate Highlights', icon: 'auto_awesome', visible: true },
  { id: 'recent', label: 'Recently Added', icon: 'album', visible: true },
  { id: 'recommended', label: 'Recommended For You', icon: 'explore', visible: true },
  { id: 'finish', label: 'Finish These Records', icon: 'playlist_add_check', visible: false },
];

export function CardsAndRowsSection({
  studioTelemetry,
  onActionFeedback,
}: CardsAndRowsSectionProps) {
  const [headerView, setHeaderView] = useState<'grid' | 'list'>('grid');
  const [artistState, setArtistState] = useState<
    Record<string, { following: boolean; ignored: boolean }>
  >(() =>
    Object.fromEntries(
      SAMPLE_ARTISTS.map((a) => [a.id, { following: a.following, ignored: a.ignored }]),
    ),
  );

  // Interactive track rows state
  const [activeTrackId, setActiveTrackId] = useState<string>('tr-2');
  const [hoveredTrackIdx, setHoveredTrackIdx] = useState<number | null>(null);

  // Interactive drag-reorder rows state
  const [reorderItems, setReorderItems] = useState<ReorderRowItem[]>(INITIAL_REORDER_ITEMS);
  const [hoveredReorderIdx, setHoveredReorderIdx] = useState<number | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);

  const moveReorder = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= reorderItems.length) return;
    setReorderItems((prev) => {
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const handleDropOn = (targetId: string) => {
    if (!draggingId || draggingId === targetId) return;
    setReorderItems((prev) => {
      const fromIdx = prev.findIndex((x) => x.id === draggingId);
      const toIdx = prev.findIndex((x) => x.id === targetId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
    setDraggingId(null);
  };

  const ram = SAMPLE_ALBUMS[0];
  const inRainbows = SAMPLE_ALBUMS[1];
  const currents = SAMPLE_ALBUMS[3];

  return (
    <section id="cards-rows" className="scroll-mt-32 space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="pd-micro text-[var(--pd-accent)]">Section 4 · Cards & Dividers</p>
          <h2 className="pd-display-md mt-0.5 text-[var(--pd-ink-1)]">
            Section Headers, Card Archetypes & Standalone Dividers
          </h2>
        </div>
        <Badge tone="ok" icon="horizontal_rule">
          Zero rounded-* + border-b Collisions
        </Badge>
      </div>

      {/* Unified 17px Section Header + 32px Right Controls */}
      <Card radius="xl" padding="lg" surface="surface-1" className="space-y-3">
        <div className="pd-micro text-[var(--pd-ink-3)]">
          Unified 17px (`pd-heading-sm`) Section Header + Locked `sm (32px)` Right Controls
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">Recommended For You</h3>
            <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">12 records</span>
          </div>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              onClick={() => onActionFeedback('Refreshed recommendations')}
            >
              Refresh
            </Button>
            <Button
              size="sm"
              variant="ghost"
              iconRight="arrow_forward"
              onClick={() => onActionFeedback('Opened See all')}
            >
              See all
            </Button>
            <Segmented
              size="sm"
              value={headerView}
              onChange={setHeaderView}
              aria-label="Section layout toggle"
              options={[
                { value: 'grid', icon: 'grid_view', tooltip: 'Grid view', ariaLabel: 'Grid view' },
                { value: 'list', icon: 'view_list', tooltip: 'List view', ariaLabel: 'List view' },
              ]}
            />
          </div>
        </div>
      </Card>

      {/* All 4 Card Archetypes Side-by-Side */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        {/* 1. CTA-free HighlightCard */}
        <div className="space-y-2">
          <div className="pd-micro text-[var(--pd-ink-3)]">1. CTA-Free HighlightCard (16px)</div>
          <HighlightCard
            eyebrow="Vault Spotlight"
            title={ram.title}
            subtitle={`${ram.artist} · ${ram.year} · ${ram.trackCount} tracks`}
            gradient={ram.gradient}
            accentDot="#FBBF24"
            role="button"
            tabIndex={0}
            onClick={() => onActionFeedback(`Opened ${ram.title}`)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onActionFeedback(`Opened ${ram.title}`);
              }
            }}
            className="h-[214px] cursor-pointer"
            artwork={
              <div className="relative h-28 w-28">
                <img
                  src={SAMPLE_ALBUMS[2].coverSvg}
                  alt=""
                  aria-hidden="true"
                  style={{ borderRadius: 'var(--r-sm)' }}
                  className="absolute right-5 top-3 h-20 w-20 -rotate-6 object-cover opacity-75 shadow-lg"
                />
                <img
                  src={ram.coverSvg}
                  alt=""
                  aria-hidden="true"
                  style={{ borderRadius: 'var(--r-sm)' }}
                  className="absolute right-0 top-0 h-24 w-24 rotate-3 object-cover shadow-2xl ring-1 ring-white/20"
                />
              </div>
            }
          />
        </div>

        {/* 2. Recommended Card (20px = 12px + 8px concentric) */}
        <div className="space-y-2">
          <div className="pd-micro text-[var(--pd-ink-3)]">
            2. Recommended Card (20px = 12px + 8px)
          </div>
          <Card
            radius="xl"
            padding="none"
            surface="surface-2"
            interactive
            onClick={() => onActionFeedback(`Opened ${currents.title}`)}
            className="group flex h-[214px] flex-col p-2"
          >
            <div className="relative flex-1 min-h-0 overflow-hidden" style={{ borderRadius: 'var(--r-md)' }}>
              <CoverImage
                src={currents.coverSvg}
                alt={currents.title}
                radius="md"
                ratio="none"
                className="h-full w-full object-cover"
              />
              <OwnedCoverBadge corner="top-right" size="sm" />
              <div className="absolute bottom-2 right-2 opacity-0 transition-opacity group-hover:opacity-100">
                <IconButton
                  size="sm"
                  variant="primary"
                  pill
                  icon="play_arrow"
                  filled
                  label={`Play ${currents.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onActionFeedback(`Playing ${currents.title}`);
                  }}
                />
              </div>
            </div>
            <div className="px-1.5 pt-2 pb-1">
              <div className="pd-body-sm truncate font-semibold text-[var(--pd-ink-1)]">
                {currents.title}
              </div>
              <div className="pd-caption truncate text-[var(--pd-ink-2)]">
                {currents.artist} · {currents.year}
              </div>
            </div>
          </Card>
        </div>

        {/* 3. Circular Artist Card (aspect-square rounded-full + inline Following/Ignored) */}
        <div className="space-y-2">
          <div className="pd-micro text-[var(--pd-ink-3)]">
            3. Circular Artist Card (Inline Follow/Ignore)
          </div>
          <Card
            radius="xl"
            padding="md"
            surface="surface-2"
            className="flex h-[214px] flex-col items-center justify-between text-center"
          >
            <div className="flex flex-col items-center">
              <div className="h-20 w-20 shrink-0 overflow-hidden rounded-full ring-1 ring-[var(--pd-hairline-strong)]">
                <CoverImage
                  src={SAMPLE_ARTISTS[1].avatar}
                  alt={SAMPLE_ARTISTS[1].name}
                  radius="pill"
                  className="h-20 w-20"
                />
              </div>
              <div className="pd-body-md mt-2.5 font-semibold text-[var(--pd-ink-1)]">
                {SAMPLE_ARTISTS[1].name}
              </div>
              <div className="pd-caption text-[var(--pd-ink-2)]">{SAMPLE_ARTISTS[1].meta}</div>
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant={artistState.radiohead.following ? 'primary' : 'secondary'}
                icon="favorite"
                iconFilled={artistState.radiohead.following}
                onClick={() =>
                  setArtistState((prev) => ({
                    ...prev,
                    radiohead: { following: !prev.radiohead.following, ignored: false },
                  }))
                }
              >
                {artistState.radiohead.following ? 'Following' : 'Follow'}
              </Button>
              <Button
                size="sm"
                variant={artistState.radiohead.ignored ? 'danger' : 'ghost'}
                icon="block"
                onClick={() =>
                  setArtistState((prev) => ({
                    ...prev,
                    radiohead: { following: false, ignored: !prev.radiohead.ignored },
                  }))
                }
              >
                {artistState.radiohead.ignored ? 'Ignored' : 'Ignore'}
              </Button>
            </div>
          </Card>
        </div>

        {/* 4. Finish These Records Card */}
        <div className="space-y-2">
          <div className="pd-micro text-[var(--pd-ink-3)]">4. Finish These Records Card</div>
          <Card
            radius="xl"
            padding="md"
            surface="surface-2"
            className="flex h-[214px] flex-col justify-between"
          >
            <div className="flex items-center gap-3">
              <div className="relative h-16 w-16 shrink-0">
                <CoverImage
                  src={inRainbows.coverSvg}
                  alt={inRainbows.title}
                  radius="sm"
                  className="h-16 w-16"
                />
                <MissingCoverBadge count={3} corner="top-right" size="sm" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="pd-body-md truncate font-semibold text-[var(--pd-ink-1)]">
                  {inRainbows.title}
                </div>
                <div className="pd-caption truncate text-[var(--pd-ink-2)]">
                  {inRainbows.artist} · {inRainbows.year}
                </div>
                <div className="pd-caption pd-tabular mt-1 text-[var(--pd-warn)] font-medium">
                  7 of 10 tracks owned · 3 missing
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div
                style={{ backgroundColor: 'var(--pd-surface-3)' }}
                className="h-1.5 w-full overflow-hidden rounded-full"
              >
                <div
                  style={{ width: '70%', backgroundColor: 'var(--pd-warn)' }}
                  className="h-full rounded-full"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="pd-micro text-[var(--pd-ink-3)]">
                  {studioTelemetry ? 'Target: FLAC 16/44.1+' : 'Ready to complete'}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  icon="download"
                  onClick={() => onActionFeedback(`Queued 3 missing tracks from ${inRainbows.title}`)}
                >
                  Complete (3)
                </Button>
              </div>
            </div>
          </Card>
        </div>
      </div>

      {/* Standalone 1px Divider Demos: Track Rows + Drag-Reorder Rows */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Interactive Track Rows */}
        <Card radius="xl" padding="sm" surface="surface-2" className="lg:col-span-7">
          <div className="flex items-center justify-between gap-2 px-3 pt-1 pb-2.5">
            <span className="pd-heading-sm text-[var(--pd-ink-1)]">
              Track Rows (Standalone 1px Dividers)
            </span>
            <span className="pd-caption text-[var(--pd-ink-3)]">
              Hover or select — adjacent hairlines vanish cleanly
            </span>
          </div>

          <div className="flex flex-col" onMouseLeave={() => setHoveredTrackIdx(null)}>
            {SAMPLE_TRACKS.map((tr, idx) => {
              const isActive = tr.id === activeTrackId;
              const prev = idx > 0 ? SAMPLE_TRACKS[idx - 1] : null;
              const hideDivider =
                idx === 0 ||
                isActive ||
                prev?.id === activeTrackId ||
                hoveredTrackIdx === idx ||
                hoveredTrackIdx === idx - 1;

              return (
                <Fragment key={tr.id}>
                  {idx > 0 && (
                    <div
                      aria-hidden="true"
                      style={{
                        backgroundColor: 'var(--pd-hairline)',
                        opacity: hideDivider ? 0 : 1,
                      }}
                      className="mx-3 h-px transition-opacity duration-150"
                    />
                  )}
                  <div onMouseEnter={() => setHoveredTrackIdx(idx)}>
                    <TrackRow
                      trackNumber={tr.num}
                      title={tr.title}
                      subtitle={
                        studioTelemetry
                          ? `${tr.artist} · ${tr.codec} ${tr.bitSpec} · ${tr.bitrate}`
                          : tr.artist
                      }
                      duration={tr.duration}
                      active={isActive}
                      onPlay={() => setActiveTrackId(tr.id)}
                      onClick={() => setActiveTrackId(tr.id)}
                      className="rounded-[12px]"
                      actions={
                        <div className="flex items-center gap-2">
                          {tr.status === 'upgrade' && (
                            <Badge tone="warn" icon="upgrade">
                              Upgrade
                            </Badge>
                          )}
                          {tr.status === 'suspect' && (
                            <Badge tone="err" icon="warning">
                              Suspect
                            </Badge>
                          )}
                          {studioTelemetry && tr.status === 'verified' && tr.isHiRes && (
                            <Badge tone="hires">24/88.2</Badge>
                          )}
                          <IconButton
                            size="sm"
                            variant="ghost"
                            icon="graphic_eq"
                            label={`Inspect ${tr.title}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onActionFeedback(`Inspecting ${tr.title}`);
                            }}
                          />
                        </div>
                      }
                    />
                  </div>
                </Fragment>
              );
            })}
          </div>
        </Card>

        {/* Drag-Reorder Rows (Settings / Home Layout archetype) */}
        <Card radius="xl" padding="sm" surface="surface-2" className="lg:col-span-5">
          <div className="flex items-center justify-between gap-2 px-3 pt-1 pb-2.5">
            <span className="pd-heading-sm text-[var(--pd-ink-1)]">Drag-Reorder Rows</span>
            <span className="pd-caption text-[var(--pd-ink-3)]">Drag or nudge arrows</span>
          </div>

          <div className="flex flex-col" onMouseLeave={() => setHoveredReorderIdx(null)}>
            {reorderItems.map((item, idx) => {
              const isDragging = draggingId === item.id;
              const prev = idx > 0 ? reorderItems[idx - 1] : null;
              const hideDivider =
                idx === 0 ||
                isDragging ||
                prev?.id === draggingId ||
                hoveredReorderIdx === idx ||
                hoveredReorderIdx === idx - 1;

              return (
                <Fragment key={item.id}>
                  {idx > 0 && (
                    <div
                      aria-hidden="true"
                      style={{
                        backgroundColor: 'var(--pd-hairline)',
                        opacity: hideDivider ? 0 : 1,
                      }}
                      className="mx-3 h-px transition-opacity duration-150"
                    />
                  )}
                  <div
                    draggable
                    onDragStart={() => setDraggingId(item.id)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => handleDropOn(item.id)}
                    onDragEnd={() => setDraggingId(null)}
                    onMouseEnter={() => setHoveredReorderIdx(idx)}
                    style={{
                      borderRadius: 'var(--r-md)',
                      backgroundColor: isDragging ? 'var(--pd-accent-soft)' : undefined,
                    }}
                    className={`flex items-center justify-between gap-3 px-3 py-2.5 transition-colors ${
                      isDragging ? '' : 'hover:bg-[var(--pd-surface-3)]/60'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <Icon
                        name="drag_indicator"
                        size={18}
                        className="cursor-grab text-[var(--pd-ink-3)] active:cursor-grabbing"
                      />
                      <Icon
                        name={item.icon}
                        size={18}
                        filled={item.visible}
                        className={item.visible ? 'text-[var(--pd-accent)]' : 'text-[var(--pd-ink-3)]'}
                      />
                      <span
                        className={`pd-body-sm truncate font-medium ${
                          item.visible ? 'text-[var(--pd-ink-1)]' : 'text-[var(--pd-ink-3)]'
                        }`}
                      >
                        {item.label}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <IconButton
                        size="sm"
                        variant="ghost"
                        icon="arrow_upward"
                        label={`Move ${item.label} up`}
                        disabled={idx === 0}
                        onClick={() => moveReorder(idx, -1)}
                      />
                      <IconButton
                        size="sm"
                        variant="ghost"
                        icon="arrow_downward"
                        label={`Move ${item.label} down`}
                        disabled={idx === reorderItems.length - 1}
                        onClick={() => moveReorder(idx, 1)}
                      />
                      <Toggle
                        checked={item.visible}
                        onChange={(checked) =>
                          setReorderItems((prev) =>
                            prev.map((row) =>
                              row.id === item.id ? { ...row, visible: checked } : row,
                            ),
                          )
                        }
                        aria-label={`Show ${item.label}`}
                      />
                    </div>
                  </div>
                </Fragment>
              );
            })}
          </div>
        </Card>
      </div>
    </section>
  );
}
