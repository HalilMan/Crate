import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Group } from '@visx/group';
import { ParentSize } from '@visx/responsive';
import { scaleBand, scaleLinear } from '@visx/scale';
import { AreaClosed, Bar, LinePath } from '@visx/shape';
import { api } from '../api/client';
import type {
  BpmHourStat,
  EraDecadeStat,
  ListeningHourBucket,
  LocalAlbum,
  StatsExportFormat,
  StatsRange,
} from '../api/types';
const CrateWrappedModal = lazy(() =>
  import('../components/CrateWrappedModal').then((m) => ({ default: m.CrateWrappedModal })),
);
import { GenreAliasModal } from '../components/GenreAliasModal';
import type { AlbumDetailSeed, ArtistDetailSeed } from '../lib/detailSeed';
import { resolveArtistPortrait } from '../lib/releaseNormalize';
import { mediaUrl } from '../state/connection';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { useUiPrefsStore } from '../state/uiPrefs';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  EmptyState,
  HorizontalRail,
  Icon,
  IconButton,
  Segmented,
  Skeleton,
} from '../ui';

export interface StatsPageProps {
  isMobile?: boolean;
  onOpenLocalArtist: (id: number, seed?: ArtistDetailSeed) => void;
  onOpenLocalAlbum: (id: number, seed?: AlbumDetailSeed) => void;
  onOpenLibraryDecade: (decade: number) => void;
  onOpenMastering: () => void;
}

type TopTab = 'artists' | 'albums' | 'tracks';

const RANGE_OPTIONS: Array<{ value: StatsRange; label: string }> = [
  { value: '7d', label: '7D' },
  { value: '30d', label: '30D' },
  { value: 'year', label: 'Year' },
  { value: 'all', label: 'All' },
];

const TOP_TAB_OPTIONS: Array<{ value: TopTab; label: string }> = [
  { value: 'artists', label: 'Artists' },
  { value: 'albums', label: 'Albums' },
  { value: 'tracks', label: 'Tracks' },
];

function formatDuration(minutes: number): string {
  if (minutes < 1) return '0m';
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hrs = minutes / 60;
  if (hrs >= 100) return `${Math.round(hrs).toLocaleString()}h`;
  return `${hrs.toFixed(1)}h`;
}

function formatHourLabel(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  if (h === 0) return '12a';
  if (h < 12) return `${h}a`;
  if (h === 12) return '12p';
  return `${h - 12}p`;
}

function formatHourFull(hour: number): string {
  const h = ((hour % 24) + 24) % 24;
  if (h === 0) return '12:00 AM';
  if (h < 12) return `${h}:00 AM`;
  if (h === 12) return '12:00 PM';
  return `${h - 12}:00 PM`;
}

function formatMonthLabel(ym: string): string {
  const [y, m] = ym.split('-');
  const idx = Number(m) - 1;
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  if (!y || idx < 0 || idx > 11) return ym;
  return `${names[idx]} '${y.slice(-2)}`;
}

function formatRelativeDate(ts: number): string {
  if (!ts) return '';
  const diffDays = Math.max(0, Math.floor((Date.now() / 1000 - ts) / 86400));
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (diffDays < 30) return `${diffDays}d ago`;
  const d = new Date(ts * 1000);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function dr14TasteProfile(avgDr14: number | null): {
  label: string;
  tone: 'ok' | 'warn' | 'neutral';
  hint: string;
} {
  if (avgDr14 == null) {
    return {
      label: 'Unmeasured',
      tone: 'neutral',
      hint: 'Run Mastering scans to measure DR14 & LUFS across your vault.',
    };
  }
  if (avgDr14 >= 10.5) {
    return {
      label: 'Dynamic Audiophile',
      tone: 'ok',
      hint: 'Wide dynamic range, so your library breathes with natural headroom.',
    };
  }
  if (avgDr14 >= 8.0) {
    return {
      label: 'Balanced Studio',
      tone: 'ok',
      hint: 'Modern punch with preserved transients across genres.',
    };
  }
  return {
    label: 'Loudness Warrior',
    tone: 'warn',
    hint: 'Hot, compressed masters dominate your rotation.',
  };
}

function ListeningClockChart({ hours }: { hours: ListeningHourBucket[] }) {
  const [hoveredHour, setHoveredHour] = useState<number | null>(null);
  const fullHours = useMemo(() => {
    const map = new Map<number, ListeningHourBucket>();
    for (const h of hours) map.set(h.hour, h);
    return Array.from({ length: 24 }, (_, hour) =>
      map.get(hour) ?? { hour, plays: 0, total_duration_ms: 0, total_minutes: 0 },
    );
  }, [hours]);

  const maxPlays = useMemo(
    () => Math.max(...fullHours.map((h) => h.plays), 0),
    [fullHours],
  );
  const peakBucket = useMemo(
    () => [...fullHours].sort((a, b) => b.plays - a.plays)[0] ?? null,
    [fullHours],
  );
  const activeBucket =
    hoveredHour != null ? fullHours[hoveredHour] : peakBucket;

  if (maxPlays === 0) {
    return (
      <div className="flex h-[176px] flex-col items-center justify-center text-center">
        <Icon name="schedule" size={26} className="text-[var(--pd-ink-3)]" />
        <p className="pd-body-sm mt-2 font-medium text-[var(--pd-ink-2)]">
          No listening clock data yet
        </p>
        <p className="pd-caption mt-0.5 text-[var(--pd-ink-3)]">
          Play local tracks in Crate or sync Noctis to map your 24-hour rhythm.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <span className="pd-caption text-[var(--pd-ink-2)]">
          {hoveredHour != null ? 'Selected hour' : 'Peak hour'}
        </span>
        {activeBucket && (
          <span className="pd-caption pd-tabular font-semibold text-[var(--pd-ink-1)]">
            {formatHourFull(activeBucket.hour)} · {activeBucket.plays.toLocaleString()} plays ·{' '}
            {formatDuration(activeBucket.total_minutes)}
          </span>
        )}
      </div>

      <div className="h-[156px] w-full">
        <ParentSize debounceTime={40}>
          {({ width, height }) => {
            if (width < 40 || height < 40) return null;
            const margin = { top: 8, right: 4, bottom: 24, left: 4 };
            const innerW = Math.max(10, width - margin.left - margin.right);
            const innerH = Math.max(10, height - margin.top - margin.bottom);

            const xScale = scaleBand<number>({
              domain: fullHours.map((d) => d.hour),
              range: [0, innerW],
              padding: 0.24,
            });
            const yScale = scaleLinear<number>({
              domain: [0, Math.max(1, maxPlays)],
              range: [innerH, 0],
            });
            const barW = Math.max(3, xScale.bandwidth());

            return (
              <svg
                width={width}
                height={height}
                role="img"
                aria-label="24-hour listening clock bar chart"
                className="overflow-visible select-none"
                onMouseLeave={() => setHoveredHour(null)}
              >
                <Group left={margin.left} top={margin.top}>
                  {fullHours.map((d) => {
                    const x = xScale(d.hour) ?? 0;
                    const y = yScale(d.plays);
                    const h = d.plays > 0 ? Math.max(4, innerH - y) : 2;
                    const barRadius =
                      d.plays > 0 ? Math.min(4, barW / 2, h / 2) : 0;
                    const isPeak = peakBucket && d.hour === peakBucket.hour && d.plays > 0;
                    const isHovered = hoveredHour === d.hour;
                    const fill =
                      isHovered || isPeak
                        ? 'var(--pd-accent)'
                        : d.plays > 0
                          ? 'color-mix(in srgb, var(--pd-accent) 44%, var(--pd-surface-3))'
                          : 'var(--pd-surface-3)';
                    return (
                      <Bar
                        key={d.hour}
                        x={x}
                        y={innerH - h}
                        width={barW}
                        height={h}
                        rx={barRadius}
                        ry={barRadius}
                        fill={fill}
                        className="cursor-pointer transition-[fill,opacity] duration-150"
                        onMouseEnter={() => setHoveredHour(d.hour)}
                        onClick={() => setHoveredHour(d.hour)}
                      />
                    );
                  })}

                  {[0, 6, 12, 18, 23].map((h) => {
                    const x = (xScale(h) ?? 0) + barW / 2;
                    return (
                      <text
                        key={h}
                        x={x}
                        y={innerH + 17}
                        textAnchor={h === 0 ? 'start' : h === 23 ? 'end' : 'middle'}
                        fill="var(--pd-ink-3)"
                        fontSize={11}
                        fontFamily="var(--pd-font-ui)"
                        style={{ fontVariantNumeric: 'tabular-nums' }}
                      >
                        {formatHourLabel(h)}
                      </text>
                    );
                  })}
                </Group>
              </svg>
            );
          }}
        </ParentSize>
      </div>
    </div>
  );
}

function EraDecadeChart({
  eras,
  onSelectDecade,
}: {
  eras: EraDecadeStat[];
  onSelectDecade: (decade: number) => void;
}) {
  const [hovered, setHovered] = useState<EraDecadeStat | null>(null);
  const sorted = useMemo(
    () => [...eras].sort((a, b) => a.decade - b.decade),
    [eras],
  );
  const usePlays = useMemo(() => sorted.some((e) => e.play_count > 0), [sorted]);
  const metric = (e: EraDecadeStat) => (usePlays ? e.play_count : e.album_count);
  const maxVal = useMemo(() => Math.max(...sorted.map(metric), 0), [sorted, usePlays]);

  if (sorted.length === 0 || maxVal === 0) {
    return (
      <div className="flex h-[176px] flex-col items-center justify-center text-center">
        <Icon name="history" size={26} className="text-[var(--pd-ink-3)]" />
        <p className="pd-body-sm mt-2 font-medium text-[var(--pd-ink-2)]">
          No release decade data yet
        </p>
        <p className="pd-caption mt-0.5 text-[var(--pd-ink-3)]">
          Albums with release years automatically build your era curve.
        </p>
      </div>
    );
  }

  const featured =
    hovered ??
    [...sorted].sort((a, b) => metric(b) - metric(a))[0] ??
    sorted[0];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="pd-caption text-[var(--pd-ink-2)]">
          Click any bar to filter Library
        </span>
        {featured && (
          <span className="pd-caption pd-tabular font-semibold text-[var(--pd-ink-1)]">
            {featured.label} · {featured.album_count.toLocaleString()}{' '}
            {featured.album_count === 1 ? 'album' : 'albums'}
            {featured.play_count > 0 ? ` · ${featured.play_count.toLocaleString()} plays` : ''}
          </span>
        )}
      </div>

      <div className="h-[156px] w-full">
        <ParentSize debounceTime={40}>
          {({ width, height }) => {
            if (width < 40 || height < 40) return null;
            const margin = { top: 8, right: 6, bottom: 24, left: 6 };
            const innerW = Math.max(10, width - margin.left - margin.right);
            const innerH = Math.max(10, height - margin.top - margin.bottom);

            const xScale = scaleBand<string>({
              domain: sorted.map((d) => d.label),
              range: [0, innerW],
              padding: 0.28,
            });
            const yScale = scaleLinear<number>({
              domain: [0, Math.max(1, maxVal)],
              range: [innerH, 0],
            });
            const barW = Math.max(10, Math.min(44, xScale.bandwidth()));

            return (
              <svg
                width={width}
                height={height}
                role="img"
                aria-label="Era and decade distribution bar chart"
                className="overflow-visible select-none"
                onMouseLeave={() => setHovered(null)}
              >
                <Group left={margin.left} top={margin.top}>
                  {sorted.map((d) => {
                    const bandX = xScale(d.label) ?? 0;
                    const x = bandX + (xScale.bandwidth() - barW) / 2;
                    const val = metric(d);
                    const y = yScale(val);
                    const h = val > 0 ? Math.max(6, innerH - y) : 2;
                    const barRadius = val > 0 ? Math.min(6, barW / 2, h / 2) : 0;
                    const isActive = featured?.decade === d.decade;
                    return (
                      <g
                        key={d.decade}
                        role="button"
                        tabIndex={0}
                        aria-label={`Open ${d.label} albums in Library (${d.album_count} albums)`}
                        onClick={() => onSelectDecade(d.decade)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectDecade(d.decade);
                          }
                        }}
                        onMouseEnter={() => setHovered(d)}
                        className="cursor-pointer outline-none"
                      >
                        <Bar
                          x={x}
                          y={innerH - h}
                          width={barW}
                          height={h}
                          rx={barRadius}
                          ry={barRadius}
                          fill={
                            val === 0
                              ? 'var(--pd-surface-3)'
                              : isActive
                                ? 'var(--pd-accent)'
                                : 'color-mix(in srgb, var(--pd-accent) 42%, var(--pd-surface-3))'
                          }
                          className="transition-[fill] duration-150"
                        />
                        <text
                          x={bandX + xScale.bandwidth() / 2}
                          y={innerH + 17}
                          textAnchor="middle"
                          fill={isActive ? 'var(--pd-ink-1)' : 'var(--pd-ink-3)'}
                          fontSize={11}
                          fontWeight={isActive ? 600 : 500}
                          fontFamily="var(--pd-font-ui)"
                          style={{ fontVariantNumeric: 'tabular-nums' }}
                        >
                          {d.label}
                        </text>
                      </g>
                    );
                  })}
                </Group>
              </svg>
            );
          }}
        </ParentSize>
      </div>
    </div>
  );
}

function BpmEnergyArcChart({ data }: { data: BpmHourStat[] }) {
  const valid = useMemo(
    () =>
      data
        .filter((d): d is BpmHourStat & { avg_bpm: number } => d.avg_bpm != null && d.sample_count > 0)
        .sort((a, b) => a.hour - b.hour),
    [data],
  );

  if (valid.length < 2) return null;

  const minBpm = Math.max(50, Math.floor(Math.min(...valid.map((d) => d.avg_bpm)) - 10));
  const maxBpm = Math.ceil(Math.max(...valid.map((d) => d.avg_bpm)) + 10);

  return (
    <div className="space-y-2 pt-3" style={{ borderTop: '1px solid var(--pd-hairline)' }}>
      <div className="flex items-center justify-between gap-2">
        <span className="pd-caption font-medium text-[var(--pd-ink-2)]">
          Hourly BPM Energy Arc
        </span>
        <span className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
          {Math.round(Math.min(...valid.map((d) => d.avg_bpm)))}–
          {Math.round(Math.max(...valid.map((d) => d.avg_bpm)))} BPM
        </span>
      </div>
      <div className="h-[84px] w-full">
        <ParentSize debounceTime={40}>
          {({ width, height }) => {
            if (width < 40 || height < 30) return null;
            const margin = { top: 6, right: 6, bottom: 18, left: 6 };
            const innerW = Math.max(10, width - margin.left - margin.right);
            const innerH = Math.max(10, height - margin.top - margin.bottom);

            const xScale = scaleLinear<number>({
              domain: [0, 23],
              range: [0, innerW],
            });
            const yScale = scaleLinear<number>({
              domain: [minBpm, maxBpm],
              range: [innerH, 0],
            });

            return (
              <svg
                width={width}
                height={height}
                role="img"
                aria-label="Hourly BPM energy arc"
                className="overflow-visible select-none"
              >
                <defs>
                  <linearGradient id="crate-bpm-grad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="var(--pd-accent)" stopOpacity={0.32} />
                    <stop offset="100%" stopColor="var(--pd-accent)" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <Group left={margin.left} top={margin.top}>
                  <AreaClosed
                    data={valid}
                    x={(d) => xScale(d.hour)}
                    y={(d) => yScale(d.avg_bpm)}
                    yScale={yScale}
                    fill="url(#crate-bpm-grad)"
                  />
                  <LinePath
                    data={valid}
                    x={(d) => xScale(d.hour)}
                    y={(d) => yScale(d.avg_bpm)}
                    stroke="var(--pd-accent)"
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  {valid.map((d) => (
                    <circle
                      key={d.hour}
                      cx={xScale(d.hour)}
                      cy={yScale(d.avg_bpm)}
                      r={2.5}
                      fill="var(--pd-accent)"
                    />
                  ))}
                  {[0, 6, 12, 18, 23].map((h) => (
                    <text
                      key={h}
                      x={xScale(h)}
                      y={innerH + 14}
                      textAnchor={h === 0 ? 'start' : h === 23 ? 'end' : 'middle'}
                      fill="var(--pd-ink-3)"
                      fontSize={10}
                      fontFamily="var(--pd-font-ui)"
                      style={{ fontVariantNumeric: 'tabular-nums' }}
                    >
                      {formatHourLabel(h)}
                    </text>
                  ))}
                </Group>
              </svg>
            );
          }}
        </ParentSize>
      </div>
    </div>
  );
}

export function StatsPage({
  isMobile = false,
  onOpenLocalArtist,
  onOpenLocalAlbum,
  onOpenLibraryDecade,
  onOpenMastering,
}: StatsPageProps) {
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);

  const [range, setRange] = useState<StatsRange>('all');
  const [topTab, setTopTab] = useState<TopTab>('artists');
  const [wrappedOpen, setWrappedOpen] = useState(false);
  const [genreModalOpen, setGenreModalOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<StatsExportFormat | null>(null);
  const exportMenuRef = useRef<HTMLDivElement | null>(null);

  const {
    data: stats,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: ['stats', 'overview', range],
    queryFn: () => api.getStatsOverview(range),
    staleTime: 30_000,
  });

  // Reuse warm library queries to render real circular portraits & album covers
  const { data: localArtists = [] } = useQuery({
    queryKey: ['library', 'artists', ''],
    queryFn: () => api.getArtists(),
    staleTime: 60_000,
  });
  const { data: localAlbums = [] } = useQuery({
    queryKey: ['library', 'albums', 'recent'],
    queryFn: () => api.getAlbums({ sort: 'recent' }),
    staleTime: 60_000,
  });

  const artistById = useMemo(() => {
    const map = new Map<number, (typeof localArtists)[number]>();
    for (const a of localArtists) map.set(a.id, a);
    return map;
  }, [localArtists]);

  const artistByName = useMemo(() => {
    const map = new Map<string, (typeof localArtists)[number]>();
    for (const a of localArtists) {
      map.set(a.display_name.trim().toLowerCase(), a);
    }
    return map;
  }, [localArtists]);

  const albumById = useMemo(() => {
    const map = new Map<number, (typeof localAlbums)[number]>();
    for (const al of localAlbums) map.set(al.id, al);
    return map;
  }, [localAlbums]);

  useEffect(() => {
    if (!exportMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExportMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [exportMenuOpen]);

  const handleExport = async (format: StatsExportFormat) => {
    setExportMenuOpen(false);
    if (exportingFormat) return;
    setExportingFormat(format);
    try {
      const { blob, filename } = await api.exportStats(format);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      pushToast({
        title: 'Export downloaded',
        subtitle: filename,
        tone: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Export failed',
        subtitle: err instanceof Error ? err.message : 'Unknown error',
        tone: 'error',
      });
    } finally {
      setExportingFormat(null);
    }
  };

  const resolveArtistMeta = (id: number | null, name: string) => {
    const found =
      (id != null ? artistById.get(id) : undefined) ??
      artistByName.get(name.trim().toLowerCase());
    const portrait = found
      ? resolveArtistPortrait({
          localArtistId: found.id,
          bannerPath: found.banner_path,
          localImageUrl: found.image_url,
          size: 128,
        }).primary
      : null;
    return {
      id: found?.id ?? id,
      portrait,
      seed: found
        ? ({
            name: found.display_name,
            imageUrl: portrait,
          } satisfies ArtistDetailSeed)
        : ({ name } satisfies ArtistDetailSeed),
    };
  };

  const albumByKey = useMemo(() => {
    const m = new Map<string, LocalAlbum>();
    for (const a of localAlbums) {
      const k = `${a.artist_name.trim().toLowerCase()}::${a.title.trim().toLowerCase()}`;
      if (!m.has(k)) m.set(k, a);
    }
    return m;
  }, [localAlbums]);

  const formatListeningStyle = (raw?: string | null): string => {
    switch ((raw ?? '').trim().toLowerCase()) {
      case 'full_album':
        return 'Full-Album Listener';
      case 'track_jumper':
        return 'Track Jumper';
      case 'balanced':
        return 'Balanced';
      case 'insufficient_data':
      case '':
        return 'Not enough sessions yet';
      default:
        return raw!
          .replace(/_/g, ' ')
          .replace(/\b\w/g, (ch) => ch.toUpperCase());
    }
  };

  const resolveAlbumMeta = (
    id: number | null,
    title: string,
    artistName: string,
    coverUrl?: string | null,
  ) => {
    const found =
      (id != null ? albumById.get(id) : undefined) ??
      albumByKey.get(`${artistName.trim().toLowerCase()}::${title.trim().toLowerCase()}`);
    const resolvedId = found?.id ?? id;
    const cover =
      resolvedId != null
        ? mediaUrl(`/api/v1/artwork/album/${resolvedId}?size=160`)
        : coverUrl
          ? mediaUrl(coverUrl)
          : null;
    return {
      id: resolvedId,
      cover,
      seed: {
        title: found?.title ?? title,
        artistName: found?.artist_name ?? artistName,
        coverUrl: cover,
        year: found?.release_year ? String(found.release_year) : null,
      } satisfies AlbumDetailSeed,
    };
  };

  const controlSize = isMobile ? 'lg' : 'sm';

  return (
    <div className={isMobile ? 'space-y-4 pb-4' : 'space-y-6'}>
      {/* Header Toolbar */}
      <header className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        {!isMobile && (
          <div className="min-w-0">
            <h1 className="pd-display-md text-[var(--pd-ink-1)]">Stats</h1>
            <p className="pd-body-sm mt-0.5 text-[var(--pd-ink-2)]">
              Local-first listening history, mastering profile, and collector milestones
            </p>
          </div>
        )}

        <div className={isMobile ? 'flex flex-col gap-2.5' : 'flex flex-wrap items-center gap-2'}>
          <Segmented
            value={range}
            onChange={setRange}
            options={RANGE_OPTIONS}
            size={isMobile ? 'lg' : 'sm'}
            fullWidth={isMobile}
            aria-label="Stats time range"
          />

          <div
            className={
              isMobile
                ? 'flex w-full min-w-0 items-center gap-2'
                : 'flex flex-wrap items-center gap-2'
            }
          >
            {isMobile ? (
              <IconButton
                variant="secondary"
                size="lg"
                pill
                icon="sell"
                label="Genres"
                onClick={() => setGenreModalOpen(true)}
                className="shrink-0"
              />
            ) : (
              <Button
                variant="secondary"
                size={controlSize}
                icon="sell"
                onClick={() => setGenreModalOpen(true)}
              >
                Genres
              </Button>
            )}

            <div ref={exportMenuRef} className={isMobile ? 'relative min-w-0 flex-1' : 'relative'}>
              <Button
                variant="secondary"
                size={controlSize}
                icon="download"
                fullWidth={isMobile}
                loading={exportingFormat !== null}
                aria-haspopup="menu"
                aria-expanded={exportMenuOpen}
                style={isMobile ? { paddingLeft: '12px', paddingRight: '12px' } : undefined}
                className={isMobile ? 'whitespace-nowrap' : undefined}
                onClick={() => setExportMenuOpen((v) => !v)}
              >
                Export
              </Button>

              {exportMenuOpen && (
                <div
                  role="menu"
                  aria-label="Export listening history"
                  style={{ borderRadius: 'var(--r-lg)' }}
                  className="pd-glass pd-pop-in absolute right-0 top-[calc(100%+6px)] z-50 min-w-[210px] p-2"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleExport('listenbrainz_json')}
                    style={{ borderRadius: 'var(--r-sm)' }}
                    className="pd-press flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 px-2.5 text-left text-[13px] font-medium text-[var(--pd-ink-1)] transition-colors hover:bg-[var(--pd-surface-3)]"
                  >
                    <Icon name="data_object" size={18} className="text-[var(--pd-accent)]" />
                    <span>ListenBrainz JSON</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleExport('csv')}
                    style={{ borderRadius: 'var(--r-sm)' }}
                    className="pd-press flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 px-2.5 text-left text-[13px] font-medium text-[var(--pd-ink-1)] transition-colors hover:bg-[var(--pd-surface-3)]"
                  >
                    <Icon name="table_chart" size={18} className="text-[var(--pd-ink-2)]" />
                    <span>CSV Spreadsheet</span>
                  </button>
                </div>
              )}
            </div>

            <Button
              variant="primary"
              size={controlSize}
              icon="auto_awesome"
              fullWidth={isMobile}
              disabled={!stats}
              style={isMobile ? { paddingLeft: '12px', paddingRight: '12px' } : undefined}
              className={isMobile ? 'min-w-0 flex-1 whitespace-nowrap' : undefined}
              onClick={() => setWrappedOpen(true)}
            >
              Wrapped
            </Button>
          </div>
        </div>
      </header>

      {/* Loading Skeleton */}
      {isLoading && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3.5 xl:grid-cols-4">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} radius="lg" className="h-[104px] w-full" />
            ))}
          </div>
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-4">
            <Skeleton radius="lg" className="h-[290px] w-full xl:col-span-2" />
            <Skeleton radius="lg" className="h-[290px] w-full xl:col-span-2" />
            <Skeleton radius="lg" className="h-[260px] w-full xl:col-span-2" />
            <Skeleton radius="lg" className="h-[260px] w-full xl:col-span-2" />
          </div>
        </div>
      )}

      {/* Error State */}
      {!isLoading && isError && (
        <EmptyState
          icon="monitoring"
          title="Could not load stats"
          description="Make sure Crate's local engine is running and try again."
          action={
            <Button variant="secondary" size="md" icon="refresh" onClick={() => void refetch()}>
              Retry
            </Button>
          }
        />
      )}

      {/* Main Editorial Bento Grid */}
      {!isLoading && stats && (
        <>
          {/* 1. Hero Metrics Row */}
          <section
            aria-label="Key listening and collector metrics"
            data-testid="stats-kpi-grid"
            className={
              isMobile
                ? 'grid grid-cols-2 gap-2.5'
                : 'grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4'
            }
          >
            <Card
              surface="surface-2"
              padding={isMobile ? 'sm' : 'md'}
              className={`flex min-w-0 flex-col justify-between ${isMobile ? 'min-h-[112px] p-3.5' : ''}`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="pd-caption truncate text-[var(--pd-ink-2)]">Listening Time</span>
                <Icon name="headphones" size={17} className="shrink-0 text-[var(--pd-accent)]" />
              </div>
              <p
                className={`pd-tabular font-bold tracking-tight text-[var(--pd-ink-1)] ${
                  isMobile ? 'mt-2 text-[22px] leading-tight' : 'pd-display-md mt-2'
                }`}
                style={isMobile ? { fontFamily: 'var(--pd-font-display)' } : undefined}
              >
                {formatDuration(stats.listening.total_listening_minutes)}
              </p>
              <p
                className={`pd-tabular mt-1 text-[var(--pd-ink-3)] ${
                  isMobile ? 'pd-micro leading-snug' : 'pd-caption truncate'
                }`}
              >
                {stats.listening.unique_artists.toLocaleString()} artists ·{' '}
                {stats.listening.unique_albums.toLocaleString()} albums
              </p>
            </Card>

            <Card
              surface="surface-2"
              padding={isMobile ? 'sm' : 'md'}
              className={`flex min-w-0 flex-col justify-between ${isMobile ? 'min-h-[112px] p-3.5' : ''}`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="pd-caption truncate text-[var(--pd-ink-2)]">Total Plays</span>
                <Icon name="play_circle" size={17} className="shrink-0 text-[var(--pd-accent)]" />
              </div>
              <p
                className={`pd-tabular font-bold tracking-tight text-[var(--pd-ink-1)] ${
                  isMobile ? 'mt-2 text-[22px] leading-tight' : 'pd-display-md mt-2'
                }`}
                style={isMobile ? { fontFamily: 'var(--pd-font-display)' } : undefined}
              >
                {stats.listening.total_plays.toLocaleString()}
              </p>
              <p
                className={`pd-tabular mt-1 text-[var(--pd-ink-3)] ${
                  isMobile ? 'pd-micro leading-snug' : 'pd-caption truncate'
                }`}
              >
                {stats.listening.recorded_plays.toLocaleString()}{' '}
                {isMobile ? 'local' : 'Crate'}
                {stats.listening.external_plays > 0
                  ? ` · ${stats.listening.external_plays.toLocaleString()} Noctis`
                  : ''}
              </p>
            </Card>

            <button
              type="button"
              onClick={onOpenMastering}
              style={{ borderRadius: 'var(--r-lg)' }}
              className={`pd-press group flex min-w-0 flex-col justify-between bg-[var(--pd-surface-2)] text-left transition-colors hover:bg-[var(--pd-surface-3)] cursor-pointer ${
                isMobile ? 'min-h-[112px] p-3.5' : 'p-4'
              }`}
            >
              <div className="flex w-full items-center justify-between gap-1.5">
                <span className="pd-caption truncate text-[var(--pd-ink-2)]">
                  {isMobile ? 'Upgrades' : 'Upgrades Completed'}
                </span>
                <Icon name="upgrade" size={17} className="shrink-0 text-[var(--pd-ok)]" />
              </div>
              <p
                className={`pd-tabular font-bold tracking-tight text-[var(--pd-ink-1)] ${
                  isMobile ? 'mt-2 text-[22px] leading-tight' : 'pd-display-md mt-2'
                }`}
                style={isMobile ? { fontFamily: 'var(--pd-font-display)' } : undefined}
              >
                {stats.collector.upgrades_completed.total_upgrades.toLocaleString()}
              </p>
              <p
                className={`mt-1 flex items-center gap-1 truncate text-[var(--pd-ink-3)] group-hover:text-[var(--pd-ink-2)] ${
                  isMobile ? 'pd-micro' : 'pd-caption'
                }`}
              >
                <span className="truncate">{isMobile ? 'To FLAC' : 'MP3 to Verified FLAC'}</span>
                <Icon name="arrow_forward" size={13} className="shrink-0" />
              </p>
            </button>

            <button
              type="button"
              onClick={onOpenMastering}
              style={{ borderRadius: 'var(--r-lg)' }}
              className={`pd-press group flex min-w-0 flex-col justify-between bg-[var(--pd-surface-2)] text-left transition-colors hover:bg-[var(--pd-surface-3)] cursor-pointer ${
                isMobile ? 'min-h-[112px] p-3.5' : 'p-4'
              }`}
            >
              <div className="flex w-full items-center justify-between gap-1.5">
                <span className="pd-caption truncate text-[var(--pd-ink-2)]">Vault Shield</span>
                <Icon name="verified_user" size={17} className="shrink-0 text-[var(--pd-warn)]" />
              </div>
              <p
                className={`pd-tabular font-bold tracking-tight text-[var(--pd-ink-1)] ${
                  isMobile ? 'mt-2 text-[22px] leading-tight' : 'pd-display-md mt-2'
                }`}
                style={isMobile ? { fontFamily: 'var(--pd-font-display)' } : undefined}
              >
                {(
                  stats.collector.fakes_blocked.total_fakes_blocked +
                  stats.collector.corrupted_files_healed.healed_count
                ).toLocaleString()}
              </p>
              <p
                className={`pd-tabular mt-1 text-[var(--pd-ink-3)] group-hover:text-[var(--pd-ink-2)] ${
                  isMobile ? 'pd-micro leading-snug' : 'pd-caption truncate'
                }`}
              >
                {stats.collector.fakes_blocked.total_fakes_blocked} blocked ·{' '}
                {stats.collector.corrupted_files_healed.healed_count} healed
              </p>
            </button>
          </section>

          {/* 2. Primary Bento Grid */}
          <div
            className={
              isMobile
                ? 'grid grid-cols-1 gap-3.5'
                : 'grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4'
            }
          >
            {/* Top Artists / Albums / Tracks */}
            <Card
              surface="surface-2"
              padding="md"
              className={isMobile ? '' : 'md:col-span-2 xl:col-span-2'}
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Top Rotation</h2>
                  <p className="pd-caption text-[var(--pd-ink-3)]">
                    Click any item to jump straight in
                  </p>
                </div>
                <Segmented
                  value={topTab}
                  onChange={setTopTab}
                  options={TOP_TAB_OPTIONS}
                  size={isMobile ? 'lg' : 'sm'}
                  fullWidth={isMobile}
                  aria-label="Top rotation category"
                />
              </div>

              {topTab === 'artists' &&
                (stats.listening.top_artists.length === 0 ? (
                  <EmptyState
                    className="py-6"
                    icon="person"
                    title="No top artists yet"
                    description="Play music in Crate or sync Noctis plays to populate your chart."
                  />
                ) : (
                  <div>
                    {stats.listening.top_artists.slice(0, 6).map((item, idx) => {
                      const meta = resolveArtistMeta(item.local_artist_id, item.artist_name);
                      const clickable = meta.id != null;
                      return (
                        <div key={item.artist_key}>
                          {idx > 0 && (
                            <div aria-hidden="true" className="mx-2 h-px bg-[var(--pd-hairline)]" />
                          )}
                          <button
                            type="button"
                            disabled={!clickable}
                            onClick={() => {
                              if (meta.id != null) onOpenLocalArtist(meta.id, meta.seed);
                            }}
                            style={{ borderRadius: 'var(--r-sm)' }}
                            className={`flex min-h-[52px] w-full items-center gap-3 px-2 py-2 text-left transition-colors ${
                              clickable
                                ? 'pd-press cursor-pointer hover:bg-[var(--pd-surface-3)]'
                                : 'cursor-default'
                            }`}
                          >
                            <span className="pd-caption pd-tabular w-5 shrink-0 text-center font-semibold text-[var(--pd-ink-3)]">
                              {idx + 1}
                            </span>
                            <div className="aspect-square h-10 w-10 shrink-0 overflow-hidden rounded-full bg-[var(--pd-surface-3)]">
                              <CoverImage
                                src={meta.portrait}
                                alt={item.artist_name}
                                radius="pill"
                                fallbackIconName="person"
                                className="aspect-square h-full w-full rounded-full object-cover"
                              />
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {item.artist_name}
                              </p>
                              <p className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
                                {formatDuration(item.total_minutes)} listened
                              </p>
                            </div>
                            <span className="pd-caption pd-tabular shrink-0 font-semibold text-[var(--pd-ink-2)]">
                              {item.play_count.toLocaleString()} plays
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))}

              {topTab === 'albums' &&
                (stats.listening.top_albums.length === 0 ? (
                  <EmptyState
                    className="py-6"
                    icon="album"
                    title="No top albums yet"
                    description="Spin a few records to rank your favorite albums."
                  />
                ) : (
                  <div>
                    {stats.listening.top_albums.slice(0, 6).map((item, idx) => {
                      const meta = resolveAlbumMeta(
                        item.album_id,
                        item.album_title,
                        item.artist_name,
                        item.cover_url,
                      );
                      const clickable = meta.id != null;
                      return (
                        <div key={item.album_key}>
                          {idx > 0 && (
                            <div aria-hidden="true" className="mx-2 h-px bg-[var(--pd-hairline)]" />
                          )}
                          <button
                            type="button"
                            disabled={!clickable}
                            onClick={() => {
                              if (meta.id != null) onOpenLocalAlbum(meta.id, meta.seed);
                            }}
                            style={{ borderRadius: 'var(--r-sm)' }}
                            className={`flex min-h-[52px] w-full items-center gap-3 px-2 py-2 text-left transition-colors ${
                              clickable
                                ? 'pd-press cursor-pointer hover:bg-[var(--pd-surface-3)]'
                                : 'cursor-default'
                            }`}
                          >
                            <span className="pd-caption pd-tabular w-5 shrink-0 text-center font-semibold text-[var(--pd-ink-3)]">
                              {idx + 1}
                            </span>
                            <CoverImage
                              src={meta.cover}
                              alt={item.album_title}
                              radius="sm"
                              className="h-10 w-10 shrink-0"
                            />
                            <div className="min-w-0 flex-1">
                              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {item.album_title}
                              </p>
                              <p className="pd-caption truncate text-[var(--pd-ink-3)]">
                                {item.artist_name}
                              </p>
                            </div>
                            <span className="pd-caption pd-tabular shrink-0 font-semibold text-[var(--pd-ink-2)]">
                              {item.play_count.toLocaleString()} plays
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))}

              {topTab === 'tracks' &&
                (stats.listening.top_tracks.length === 0 ? (
                  <EmptyState
                    className="py-6"
                    icon="music_note"
                    title="No top tracks yet"
                    description="Your most replayed songs will appear here."
                  />
                ) : (
                  <div>
                    {stats.listening.top_tracks.slice(0, 6).map((item, idx) => {
                      const meta = resolveAlbumMeta(
                        item.album_id,
                        item.album_title,
                        item.artist_name,
                        item.cover_url,
                      );
                      const clickable = meta.id != null;
                      return (
                        <div key={`${item.artist_name}-${item.track_title}-${idx}`}>
                          {idx > 0 && (
                            <div aria-hidden="true" className="mx-2 h-px bg-[var(--pd-hairline)]" />
                          )}
                          <button
                            type="button"
                            disabled={!clickable}
                            onClick={() => {
                              if (meta.id != null) onOpenLocalAlbum(meta.id, meta.seed);
                            }}
                            style={{ borderRadius: 'var(--r-sm)' }}
                            className={`flex min-h-[52px] w-full items-center gap-3 px-2 py-2 text-left transition-colors ${
                              clickable
                                ? 'pd-press cursor-pointer hover:bg-[var(--pd-surface-3)]'
                                : 'cursor-default'
                            }`}
                          >
                            <span className="pd-caption pd-tabular w-5 shrink-0 text-center font-semibold text-[var(--pd-ink-3)]">
                              {idx + 1}
                            </span>
                            <CoverImage
                              src={meta.cover}
                              alt={item.album_title || item.track_title}
                              radius="sm"
                              className="h-10 w-10 shrink-0"
                            />
                            <div className="min-w-0 flex-1">
                              <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {item.track_title}
                              </p>
                              <p className="pd-caption truncate text-[var(--pd-ink-3)]">
                                {item.artist_name}
                                {item.album_title ? ` · ${item.album_title}` : ''}
                              </p>
                            </div>
                            <span className="pd-caption pd-tabular shrink-0 font-semibold text-[var(--pd-ink-2)]">
                              {item.play_count.toLocaleString()} plays
                            </span>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))}
            </Card>

            {/* Listening Clock (24h @visx) */}
            <Card
              surface="surface-2"
              padding="md"
              className={isMobile ? '' : 'md:col-span-2 xl:col-span-2'}
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <div>
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Listening Clock</h2>
                  <p className="pd-caption text-[var(--pd-ink-3)]">
                    24-hour activity profile across your local timezone
                  </p>
                </div>
                <Icon name="schedule" size={20} className="text-[var(--pd-ink-3)]" />
              </div>
              <ListeningClockChart hours={stats.listening.hours} />
            </Card>

            {/* Era / Decade Curve (@visx clickable drill-down) */}
            <Card
              surface="surface-2"
              padding="md"
              className={isMobile ? '' : 'md:col-span-2 xl:col-span-2'}
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <div>
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Era &amp; Decade Curve</h2>
                  <p className="pd-caption text-[var(--pd-ink-3)]">
                    Your collection &amp; spins mapped across decades
                  </p>
                </div>
                <Icon name="bar_chart" size={20} className="text-[var(--pd-ink-3)]" />
              </div>
              <EraDecadeChart
                eras={stats.collector.era_curve}
                onSelectDecade={onOpenLibraryDecade}
              />
            </Card>

            {/* Sound & Mastering Profile */}
            <Card
              surface="surface-2"
              padding="md"
              className={isMobile ? '' : 'md:col-span-2 xl:col-span-2'}
            >
              {(() => {
                const sonic = stats.collector.sonic_averages;
                const drProfile = dr14TasteProfile(sonic.avg_dr14);
                const ratio = stats.listening.album_vs_track_ratio;
                return (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                          Sound &amp; Mastering Profile
                        </h2>
                        <p className="pd-caption text-[var(--pd-ink-3)]">{drProfile.hint}</p>
                      </div>
                      <Badge tone={drProfile.tone}>{drProfile.label}</Badge>
                    </div>

                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <div
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="bg-[var(--pd-surface-1)] p-3"
                      >
                        <p className="pd-micro text-[var(--pd-ink-3)]">Avg DR14</p>
                        <p className="pd-heading-sm pd-tabular mt-1 text-[var(--pd-ink-1)]">
                          {sonic.avg_dr14 != null ? `DR${sonic.avg_dr14.toFixed(1)}` : '—'}
                        </p>
                      </div>
                      <div
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="bg-[var(--pd-surface-1)] p-3"
                      >
                        <p className="pd-micro text-[var(--pd-ink-3)]">Avg LUFS</p>
                        <p className="pd-heading-sm pd-tabular mt-1 text-[var(--pd-ink-1)]">
                          {sonic.avg_lufs != null ? `${sonic.avg_lufs.toFixed(1)}` : '—'}
                        </p>
                      </div>
                      <div
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="bg-[var(--pd-surface-1)] p-3"
                      >
                        <p className="pd-micro text-[var(--pd-ink-3)]">Lossless</p>
                        <p className="pd-heading-sm pd-tabular mt-1 text-[var(--pd-ok)]">
                          {Math.round(sonic.lossless_pct)}%
                        </p>
                      </div>
                      <div
                        style={{ borderRadius: 'var(--r-sm)' }}
                        className="bg-[var(--pd-surface-1)] p-3"
                      >
                        <p className="pd-micro text-[var(--pd-ink-3)]">Hi-Res</p>
                        <p className="pd-heading-sm pd-tabular mt-1 text-[var(--pd-hires)]">
                          {Math.round(sonic.hires_pct)}%
                        </p>
                      </div>
                    </div>

                    {/* Full-Album Listener vs Track-Jumper Bar */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="pd-caption font-medium text-[var(--pd-ink-2)]">
                          Listening Style · {formatListeningStyle(ratio.classification)}
                        </span>
                        <span className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                          {Math.round(ratio.full_album_ratio_pct)}% Full Album ·{' '}
                          {Math.round(ratio.track_jumper_ratio_pct)}% Track Jumper
                        </span>
                      </div>
                      <div
                        style={{ borderRadius: 'var(--r-pill)' }}
                        className="flex h-2.5 w-full overflow-hidden bg-[var(--pd-surface-1)]"
                      >
                        <div
                          style={{
                            width: `${Math.max(0, Math.min(100, ratio.full_album_ratio_pct))}%`,
                            backgroundColor: 'var(--pd-accent)',
                          }}
                          className="h-full transition-[width] duration-300"
                        />
                        <div
                          style={{
                            width: `${Math.max(0, Math.min(100, ratio.track_jumper_ratio_pct))}%`,
                            backgroundColor:
                              'color-mix(in srgb, var(--pd-ink-2) 45%, var(--pd-surface-3))',
                          }}
                          className="h-full transition-[width] duration-300"
                        />
                      </div>
                    </div>

                    {/* Hourly BPM Energy Arc (when Noctis BPM data exists) */}
                    {stats.collector.has_bpm_data ? (
                      <BpmEnergyArcChart data={stats.collector.bpm_energy_by_hour} />
                    ) : (
                      <p className="pd-caption text-[var(--pd-ink-3)]">
                        Connect Noctis BPM analysis to unlock your hourly tempo energy arc.
                      </p>
                    )}
                  </div>
                );
              })()}
            </Card>

            {/* Monthly #1 Artist Timeline + Rising Obsessions & Recently Forgotten */}
            <Card
              surface="surface-2"
              padding="md"
              className={isMobile ? '' : 'md:col-span-2 xl:col-span-2'}
            >
              <div className="space-y-5">
                <div>
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                    Monthly #1 Artist Timeline
                  </h2>
                  <p className="pd-caption text-[var(--pd-ink-3)]">
                    Who owned your speakers each month
                  </p>

                  {stats.listening.monthly_top_artists.length === 0 ? (
                    <p className="pd-caption mt-3 text-[var(--pd-ink-3)]">
                      Monthly leaders will appear as your local play history grows.
                    </p>
                  ) : (
                    <div className="mt-3">
                      <HorizontalRail
                        itemCount={stats.listening.monthly_top_artists.slice(-6).length}
                        showArrows={false}
                        gapClassName="gap-2"
                      >
                        {stats.listening.monthly_top_artists.slice(-6).map((m) => {
                          const meta = resolveArtistMeta(m.local_artist_id, m.artist_name);
                          return (
                            <button
                              key={m.month}
                              type="button"
                              disabled={meta.id == null}
                              onClick={() => {
                                if (meta.id != null) onOpenLocalArtist(meta.id, meta.seed);
                              }}
                              style={{ borderRadius: 'var(--r-sm)' }}
                              className={`flex min-w-[126px] shrink-0 flex-col bg-[var(--pd-surface-1)] p-2.5 text-left transition-colors ${
                                meta.id != null
                                  ? 'pd-press cursor-pointer hover:bg-[var(--pd-surface-3)]'
                                  : 'cursor-default'
                              }`}
                            >
                              <span className="pd-micro pd-tabular text-[var(--pd-accent)]">
                                {formatMonthLabel(m.month)}
                              </span>
                              <span className="pd-body-sm mt-1 truncate font-semibold text-[var(--pd-ink-1)]">
                                {m.artist_name}
                              </span>
                              <span className="pd-micro pd-tabular mt-0.5 text-[var(--pd-ink-3)]">
                                {m.play_count.toLocaleString()} plays
                              </span>
                            </button>
                          );
                        })}
                      </HorizontalRail>
                    </div>
                  )}
                </div>

                <div
                  style={{ borderTop: '1px solid var(--pd-hairline)' }}
                  className="grid grid-cols-1 gap-4 pt-4 sm:grid-cols-2"
                >
                  {/* Rising Obsessions */}
                  <div className="space-y-2">
                    <div className="flex items-center gap-1.5">
                      <Icon name="trending_up" size={16} className="text-[var(--pd-ok)]" />
                      <h3 className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                        Rising Obsessions
                      </h3>
                    </div>
                    {stats.listening.rising_obsessions.length === 0 ? (
                      <p className="pd-caption text-[var(--pd-ink-3)]">
                        No artists above 200% 14-day velocity right now.
                      </p>
                    ) : (
                      <div className="space-y-1">
                        {stats.listening.rising_obsessions.slice(0, 4).map((obs) => {
                          const meta = resolveArtistMeta(obs.local_artist_id, obs.artist_name);
                          return (
                            <button
                              key={obs.artist_key}
                              type="button"
                              disabled={meta.id == null}
                              onClick={() => {
                                if (meta.id != null) onOpenLocalArtist(meta.id, meta.seed);
                              }}
                              style={{ borderRadius: 'var(--r-sm)' }}
                              className={`flex min-h-[44px] w-full items-center justify-between gap-2 px-2 py-1.5 text-left transition-colors ${
                                meta.id != null
                                  ? 'pd-press cursor-pointer hover:bg-[var(--pd-surface-3)]'
                                  : 'cursor-default'
                              }`}
                            >
                              <span className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {obs.artist_name}
                              </span>
                              <Badge tone="ok">+{Math.round(obs.velocity_pct)}%</Badge>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Recently Forgotten */}
                  <div className="space-y-2">
                    <div className="flex items-center gap-1.5">
                      <Icon name="history" size={16} className="text-[var(--pd-warn)]" />
                      <h3 className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                        Recently Forgotten
                      </h3>
                    </div>
                    {stats.listening.recently_forgotten.length === 0 ? (
                      <p className="pd-caption text-[var(--pd-ink-3)]">
                        Your past favorites are still in active rotation.
                      </p>
                    ) : (
                      <div className="space-y-1">
                        {stats.listening.recently_forgotten.slice(0, 4).map((f) => {
                          const meta = resolveArtistMeta(f.local_artist_id, f.artist_name);
                          return (
                            <button
                              key={f.artist_key}
                              type="button"
                              disabled={meta.id == null}
                              onClick={() => {
                                if (meta.id != null) onOpenLocalArtist(meta.id, meta.seed);
                              }}
                              style={{ borderRadius: 'var(--r-sm)' }}
                              className={`flex min-h-[44px] w-full items-center justify-between gap-2 px-2 py-1.5 text-left transition-colors ${
                                meta.id != null
                                  ? 'pd-press cursor-pointer hover:bg-[var(--pd-surface-3)]'
                                  : 'cursor-default'
                              }`}
                            >
                              <span className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {f.artist_name}
                              </span>
                              <span className="pd-micro pd-tabular shrink-0 text-[var(--pd-ink-3)]">
                                {f.days_since_last_play}d ago
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </Card>

            {/* Canonical Top Genres + Collaborator MVP */}
            <Card
              surface="surface-2"
              padding="md"
              className={isMobile ? '' : 'md:col-span-2 xl:col-span-2'}
            >
              <div className="space-y-5">
                {/* Canonical Top Genres */}
                <div>
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <div>
                      <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Canonical Genres</h2>
                      <p className="pd-caption text-[var(--pd-ink-3)]">
                        Unified via your genre alias rules
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      size={isMobile ? 'lg' : 'sm'}
                      icon="tune"
                      onClick={() => setGenreModalOpen(true)}
                    >
                      Aliases
                    </Button>
                  </div>

                  {stats.collector.top_genres.length === 0 ? (
                    <p className="pd-caption text-[var(--pd-ink-3)]">
                      No genre tags found in your library yet.
                    </p>
                  ) : (
                    <div className="space-y-2.5">
                      {(() => {
                        const topGenres = stats.collector.top_genres.slice(0, 6);
                        const maxTracks = Math.max(...topGenres.map((g) => g.track_count), 1);
                        return topGenres.map((g) => (
                          <div key={g.genre} className="space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                {g.genre}
                              </span>
                              <span className="pd-micro pd-tabular shrink-0 text-[var(--pd-ink-3)]">
                                {g.track_count.toLocaleString()} tracks
                                {g.raw_variants.length > 1 ? ` · ${g.raw_variants.length} tags` : ''}
                              </span>
                            </div>
                            <div
                              style={{ borderRadius: 'var(--r-pill)' }}
                              className="h-2 w-full overflow-hidden bg-[var(--pd-surface-1)]"
                            >
                              <div
                                style={{
                                  width: `${Math.max(6, (g.track_count / maxTracks) * 100)}%`,
                                  backgroundColor: 'var(--pd-accent)',
                                  borderRadius: 'var(--r-pill)',
                                }}
                                className="h-full"
                              />
                            </div>
                          </div>
                        ));
                      })()}
                    </div>
                  )}
                </div>

                {/* Collaborator MVP */}
                <div
                  style={{ borderTop: '1px solid var(--pd-hairline)' }}
                  className="pt-4"
                >
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <h3 className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                      Collaborator MVPs
                    </h3>
                    <span className="pd-micro text-[var(--pd-ink-3)]">
                      Most featured across your vault
                    </span>
                  </div>

                  {stats.collector.collaborator_mvp.length === 0 ? (
                    <p className="pd-caption text-[var(--pd-ink-3)]">
                      Featured guest appearances will be ranked here.
                    </p>
                  ) : (
                    <div>
                      {stats.collector.collaborator_mvp.slice(0, 4).map((c, idx) => {
                        const meta = resolveArtistMeta(c.local_artist_id, c.artist);
                        return (
                          <div key={c.artist_key}>
                            {idx > 0 && (
                              <div aria-hidden="true" className="mx-2 h-px bg-[var(--pd-hairline)]" />
                            )}
                            <button
                              type="button"
                              disabled={meta.id == null}
                              onClick={() => {
                                if (meta.id != null) onOpenLocalArtist(meta.id, meta.seed);
                              }}
                              style={{ borderRadius: 'var(--r-sm)' }}
                              className={`flex min-h-[48px] w-full items-center gap-3 px-2 py-1.5 text-left transition-colors ${
                                meta.id != null
                                  ? 'pd-press cursor-pointer hover:bg-[var(--pd-surface-3)]'
                                  : 'cursor-default'
                              }`}
                            >
                              <div className="aspect-square h-8 w-8 shrink-0 overflow-hidden rounded-full bg-[var(--pd-surface-3)]">
                                <CoverImage
                                  src={meta.portrait ?? (c.image_url ? mediaUrl(c.image_url) : null)}
                                  alt={c.artist}
                                  radius="pill"
                                  fallbackIconName="person"
                                  className="aspect-square h-full w-full rounded-full object-cover"
                                />
                              </div>
                              <div className="min-w-0 flex-1">
                                <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                                  {c.artist}
                                </p>
                                {c.co_credited_with.length > 0 && (
                                  <p className="pd-micro truncate text-[var(--pd-ink-3)]">
                                    with {c.co_credited_with.slice(0, 3).join(', ')}
                                  </p>
                                )}
                              </div>
                              <span className="pd-micro pd-tabular shrink-0 font-semibold text-[var(--pd-ink-2)]">
                                {c.collaboration_tracks} feats
                              </span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </Card>

            {/* Upgrades Completed Ledger */}
            <Card
              surface="surface-2"
              padding="md"
              className={isMobile ? '' : 'md:col-span-2 xl:col-span-4'}
            >
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                    Upgrades Completed Ledger
                  </h2>
                  <p className="pd-caption text-[var(--pd-ink-3)]">
                    Recent lossy tracks replaced with verified lossless masters
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size={isMobile ? 'lg' : 'sm'}
                  iconRight="arrow_forward"
                  onClick={onOpenMastering}
                >
                  Open Mastering
                </Button>
              </div>

              {stats.collector.upgrades_completed.recent_ledger.length === 0 ? (
                <EmptyState
                  className="py-6"
                  icon="verified"
                  title="No completed upgrades yet"
                  description="Upgrade lossy tracks in Mastering to build your verified FLAC ledger."
                />
              ) : (
                <div>
                  {stats.collector.upgrades_completed.recent_ledger.slice(0, 8).map((entry, idx) => {
                    const meta = resolveAlbumMeta(entry.album_id, entry.album, entry.artist);
                    const specLabel =
                      studioTelemetry && entry.bit_depth && entry.sample_rate
                        ? `${(entry.codec ?? 'FLAC').toUpperCase()} ${entry.bit_depth}/${(entry.sample_rate / 1000).toFixed(1).replace(/\.0$/, '')}`
                        : 'Verified FLAC';
                    return (
                      <div key={entry.job_id}>
                        {idx > 0 && (
                          <div aria-hidden="true" className="mx-2 h-px bg-[var(--pd-hairline)]" />
                        )}
                        <button
                          type="button"
                          disabled={meta.id == null}
                          onClick={() => {
                            if (meta.id != null) onOpenLocalAlbum(meta.id, meta.seed);
                          }}
                          style={{ borderRadius: 'var(--r-sm)' }}
                          className={`flex min-h-[52px] w-full items-center gap-3 px-2 py-2 text-left transition-colors ${
                            meta.id != null
                              ? 'pd-press cursor-pointer hover:bg-[var(--pd-surface-3)]'
                              : 'cursor-default'
                          }`}
                        >
                          <CoverImage
                            src={meta.cover}
                            alt={entry.album}
                            radius="sm"
                            className="h-10 w-10 shrink-0"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                              {entry.title}
                            </p>
                            <p className="pd-caption truncate text-[var(--pd-ink-3)]">
                              {entry.artist} · {entry.album}
                            </p>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <Badge tone="ok">{specLabel}</Badge>
                            {!isMobile && (
                              <span className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                                {formatRelativeDate(entry.imported_at)}
                              </span>
                            )}
                          </div>
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          </div>

          {wrappedOpen && (
            <Suspense fallback={null}>
              <CrateWrappedModal
                open={wrappedOpen}
                onClose={() => setWrappedOpen(false)}
                stats={stats}
                range={range}
                isMobile={isMobile}
              />
            </Suspense>
          )}
        </>
      )}

      <GenreAliasModal
        open={genreModalOpen}
        onClose={() => setGenreModalOpen(false)}
        observedGenres={stats?.collector.top_genres ?? []}
        mobile={isMobile}
      />
    </div>
  );
}
