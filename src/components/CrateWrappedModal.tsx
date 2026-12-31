import { useMemo, useRef, useState } from 'react';
import { toPng } from 'html-to-image';
import type { StatsOverviewResponse, StatsRange } from '../api/types';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { Badge, Button, Icon, Modal } from '../ui';

export interface CrateWrappedModalProps {
  open: boolean;
  onClose: () => void;
  stats: StatsOverviewResponse;
  range: StatsRange;
  isMobile?: boolean;
}

const RANGE_LABELS: Record<StatsRange, string> = {
  '7d': 'Last 7 Days',
  '30d': 'Last 30 Days',
  year: 'Past Year',
  all: 'All-Time Vault',
};

function formatListeningHours(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hrs = minutes / 60;
  return hrs >= 100 ? `${Math.round(hrs).toLocaleString()} hrs` : `${hrs.toFixed(1)} hrs`;
}

function formatPeakHour(hour: number | null): string {
  if (hour == null) return 'Anytime';
  const h = ((hour % 24) + 24) % 24;
  if (h === 0) return '12 AM';
  if (h < 12) return `${h} AM`;
  if (h === 12) return '12 PM';
  return `${h - 12} PM`;
}

function dr14TasteLabel(avgDr14: number | null): string {
  if (avgDr14 == null) return 'Unmeasured Vault';
  if (avgDr14 >= 10.5) return 'Dynamic Audiophile';
  if (avgDr14 >= 8.0) return 'Balanced Studio';
  return 'Loudness Warrior';
}

function derivePersona(stats: StatsOverviewResponse): { title: string; tagline: string } {
  const peak = [...stats.listening.hours].sort((a, b) => b.plays - a.plays)[0];
  const peakHour = peak && peak.plays > 0 ? peak.hour : null;
  const fullAlbumPct = stats.listening.album_vs_track_ratio.full_album_ratio_pct;
  const avgDr = stats.collector.sonic_averages.avg_dr14;
  const losslessPct = stats.collector.sonic_averages.lossless_pct;

  if (peakHour != null && (peakHour >= 22 || peakHour <= 4)) {
    return {
      title: 'Midnight Crate Digger',
      tagline:
        fullAlbumPct >= 55
          ? 'Front-to-back nocturnal album sessions'
          : 'After-hours curator chasing deep cuts',
    };
  }
  if (avgDr != null && avgDr >= 10.5 && losslessPct >= 80) {
    return {
      title: 'Dynamic Audiophile',
      tagline: 'Wide dynamic range & verified lossless masters',
    };
  }
  if (fullAlbumPct >= 60) {
    return {
      title: 'Full-Record Purist',
      tagline: 'Listens the way the mastering engineer sequenced it',
    };
  }
  if (stats.collector.upgrades_completed.total_upgrades >= 10) {
    return {
      title: 'Lossless Archivist',
      tagline: 'Relentlessly replacing lossy rips with verified FLAC',
    };
  }
  return {
    title: 'Crate Collector',
    tagline: 'Building a local-first library that lasts forever',
  };
}

function PrivacyPill({
  active,
  icon,
  label,
  mobile = false,
  onClick,
}: {
  active: boolean;
  icon: string;
  label: string;
  mobile?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      style={{
        borderRadius: 'var(--r-pill)',
        backgroundColor: active ? 'var(--pd-accent-soft)' : 'var(--pd-surface-2)',
        color: active ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
        border: active
          ? '1px solid color-mix(in srgb, var(--pd-accent) 42%, transparent)'
          : '1px solid var(--pd-hairline)',
      }}
      className={`pd-press pd-caption inline-flex cursor-pointer items-center gap-1.5 px-3 font-medium transition-colors hover:text-[var(--pd-ink-1)] ${
        mobile ? 'min-h-[44px]' : 'h-8'
      }`}
    >
      <Icon name={icon} size={16} filled={active} />
      <span>{label}</span>
    </button>
  );
}

export function CrateWrappedModal({
  open,
  onClose,
  stats,
  range,
  isMobile = false,
}: CrateWrappedModalProps) {
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const cardRef = useRef<HTMLDivElement | null>(null);

  const [hideNames, setHideNames] = useState(false);
  const [hideHours, setHideHours] = useState(false);
  const [hideCollectorCounts, setHideCollectorCounts] = useState(false);
  const [exporting, setExporting] = useState(false);

  const topArtist = stats.listening.top_artists[0] ?? null;
  const topAlbum = stats.listening.top_albums[0] ?? null;
  const topGenre = stats.collector.top_genres[0] ?? null;
  const topEra = useMemo(
    () =>
      [...stats.collector.era_curve].sort(
        (a, b) => b.play_count - a.play_count || b.album_count - a.album_count,
      )[0] ?? null,
    [stats.collector.era_curve],
  );
  const peakHour = useMemo(() => {
    const sorted = [...stats.listening.hours].sort((a, b) => b.plays - a.plays);
    return sorted[0] && sorted[0].plays > 0 ? sorted[0].hour : null;
  }, [stats.listening.hours]);

  const persona = useMemo(() => derivePersona(stats), [stats]);
  const drLabel = dr14TasteLabel(stats.collector.sonic_averages.avg_dr14);
  const currentYear = new Date().getFullYear();

  const handleSavePng = async () => {
    const node = cardRef.current;
    if (!node || exporting) return;
    setExporting(true);
    try {
      const dataUrl = await toPng(node, {
        pixelRatio: 2,
        cacheBust: true,
        backgroundColor: getComputedStyle(document.documentElement)
          .getPropertyValue('--pd-surface-0')
          .trim() || '#09090B',
      });
      const link = document.createElement('a');
      link.download = `crate-wrapped-${range}-${currentYear}.png`;
      link.href = dataUrl;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      pushToast({
        title: 'Crate Wrapped saved',
        subtitle: `Exported crate-wrapped-${range}-${currentYear}.png locally`,
        tone: 'success',
      });
    } catch (err) {
      pushToast({
        title: 'Could not export PNG',
        subtitle: err instanceof Error ? err.message : 'Canvas capture failed',
        tone: 'error',
      });
    } finally {
      setExporting(false);
    }
  };

  const blurStyle = (hidden: boolean) =>
    hidden ? { filter: 'blur(7px)', userSelect: 'none' as const } : undefined;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Crate Wrapped"
      subtitle="Privacy-aware local snapshot, rendered on your device with zero cloud calls"
      maxWidth="lg"
      closeButtonSize={isMobile ? 'lg' : 'sm'}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="pd-caption text-[var(--pd-ink-3)]">
            2× retina PNG · OKLCH theme matched
          </span>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size={isMobile ? 'lg' : 'md'} onClick={onClose}>
              Close
            </Button>
            <Button
              variant="primary"
              size={isMobile ? 'lg' : 'md'}
              icon="download"
              loading={exporting}
              onClick={() => void handleSavePng()}
            >
              Save PNG
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Privacy Toggle Layer */}
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <Icon name="visibility_off" size={16} className="text-[var(--pd-ink-2)]" />
            <span className="pd-caption font-semibold text-[var(--pd-ink-2)]">
              Privacy Redaction (applied before PNG export)
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            <PrivacyPill
              mobile={isMobile}
              active={hideNames}
              icon={hideNames ? 'visibility_off' : 'person'}
              label={hideNames ? 'Artist & Album Blurred' : 'Blur Artist & Album'}
              onClick={() => setHideNames((v) => !v)}
            />
            <PrivacyPill
              mobile={isMobile}
              active={hideHours}
              icon={hideHours ? 'visibility_off' : 'schedule'}
              label={hideHours ? 'Hours & Plays Blurred' : 'Blur Hours & Plays'}
              onClick={() => setHideHours((v) => !v)}
            />
            <PrivacyPill
              mobile={isMobile}
              active={hideCollectorCounts}
              icon={hideCollectorCounts ? 'visibility_off' : 'shield'}
              label={hideCollectorCounts ? 'Collector Counts Blurred' : 'Blur Collector Counts'}
              onClick={() => setHideCollectorCounts((v) => !v)}
            />
          </div>
        </div>

        {/* Shareable Editorial Story Card */}
        <div
          ref={cardRef}
          style={{
            borderRadius: 'var(--r-lg)',
            background:
              'radial-gradient(120% 90% at 100% 0%, color-mix(in srgb, var(--pd-accent) 24%, var(--pd-surface-2)) 0%, var(--pd-surface-1) 58%, var(--pd-surface-0) 100%)',
            border: '1px solid var(--pd-hairline-strong)',
          }}
          className="relative overflow-hidden p-6 sm:p-7"
        >
          {/* Header Strip */}
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="pd-micro uppercase tracking-wider text-[var(--pd-accent)]">
                Crate Wrapped · {RANGE_LABELS[range]}
              </p>
              <h3 className="pd-display-lg mt-1 text-[var(--pd-ink-1)]">
                {persona.title}
              </h3>
              <p className="pd-body-sm mt-1 text-[var(--pd-ink-2)]">
                {persona.tagline}
              </p>
            </div>
            <Badge tone="accent">{currentYear}</Badge>
          </div>

          {/* Primary Story Grid */}
          <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div
              style={{ borderRadius: 'var(--r-lg)' }}
              className="bg-[var(--pd-surface-2)]/90 p-4"
            >
              <p className="pd-caption text-[var(--pd-ink-2)]">Top Artist</p>
              <p
                style={blurStyle(hideNames)}
                className="pd-display-md mt-1 truncate text-[var(--pd-ink-1)] transition-[filter] duration-150"
              >
                {hideNames ? 'Redacted Artist' : topArtist?.artist_name ?? 'Still Discovering'}
              </p>
              <p
                style={blurStyle(hideHours)}
                className="pd-caption pd-tabular mt-1 text-[var(--pd-ink-3)] transition-[filter] duration-150"
              >
                {topArtist
                  ? `${topArtist.play_count.toLocaleString()} plays · ${formatListeningHours(topArtist.total_minutes)}`
                  : 'Play local tracks to crown #1'}
              </p>
            </div>

            <div
              style={{ borderRadius: 'var(--r-lg)' }}
              className="bg-[var(--pd-surface-2)]/90 p-4"
            >
              <p className="pd-caption text-[var(--pd-ink-2)]">Most Played Record</p>
              <p
                style={blurStyle(hideNames)}
                className="pd-display-md mt-1 truncate text-[var(--pd-ink-1)] transition-[filter] duration-150"
              >
                {hideNames ? 'Redacted Record' : topAlbum?.album_title ?? 'No album leader yet'}
              </p>
              <p
                style={blurStyle(hideNames)}
                className="pd-caption truncate mt-1 text-[var(--pd-ink-3)] transition-[filter] duration-150"
              >
                {hideNames
                  ? 'Artist hidden'
                  : topAlbum
                    ? topAlbum.artist_name
                    : 'Listen across full albums'}
              </p>
            </div>
          </div>

          {/* 4-Tile Snapshot Strip */}
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div
              style={{ borderRadius: 'var(--r-sm)' }}
              className="bg-[var(--pd-surface-2)]/85 p-3"
            >
              <p className="pd-micro text-[var(--pd-ink-3)]">Listening Time</p>
              <p
                style={blurStyle(hideHours)}
                className="pd-heading-sm pd-tabular mt-1 text-[var(--pd-ink-1)]"
              >
                {formatListeningHours(stats.listening.total_listening_minutes)}
              </p>
            </div>
            <div
              style={{ borderRadius: 'var(--r-sm)' }}
              className="bg-[var(--pd-surface-2)]/85 p-3"
            >
              <p className="pd-micro text-[var(--pd-ink-3)]">Top Genre</p>
              <p className="pd-heading-sm mt-1 truncate text-[var(--pd-ink-1)]">
                {topGenre?.genre ?? 'Eclectic'}
              </p>
            </div>
            <div
              style={{ borderRadius: 'var(--r-sm)' }}
              className="bg-[var(--pd-surface-2)]/85 p-3"
            >
              <p className="pd-micro text-[var(--pd-ink-3)]">Signature Era</p>
              <p className="pd-heading-sm pd-tabular mt-1 text-[var(--pd-ink-1)]">
                {topEra?.label ?? 'Timeless'}
              </p>
            </div>
            <div
              style={{ borderRadius: 'var(--r-sm)' }}
              className="bg-[var(--pd-surface-2)]/85 p-3"
            >
              <p className="pd-micro text-[var(--pd-ink-3)]">Peak Hour</p>
              <p className="pd-heading-sm pd-tabular mt-1 text-[var(--pd-ink-1)]">
                {formatPeakHour(peakHour)}
              </p>
            </div>
          </div>

          {/* Collector Milestones Footer Strip */}
          <div
            style={{ borderRadius: 'var(--r-lg)' }}
            className="mt-4 bg-[var(--pd-surface-2)]/90 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="pd-caption font-semibold text-[var(--pd-ink-2)]">
                Collector Milestones &amp; Mastering Profile
              </span>
              <span className="pd-caption font-medium text-[var(--pd-ok)]">
                {drLabel}
                {stats.collector.sonic_averages.avg_dr14 != null
                  ? ` · DR${stats.collector.sonic_averages.avg_dr14.toFixed(1)}`
                  : ''}
              </span>
            </div>

            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div>
                <p
                  style={blurStyle(hideCollectorCounts)}
                  className="pd-heading-sm pd-tabular text-[var(--pd-ink-1)]"
                >
                  {stats.collector.upgrades_completed.total_upgrades.toLocaleString()}
                </p>
                <p className="pd-micro text-[var(--pd-ink-3)]">Upgrades to FLAC</p>
              </div>
              <div>
                <p
                  style={blurStyle(hideCollectorCounts)}
                  className="pd-heading-sm pd-tabular text-[var(--pd-warn)]"
                >
                  {stats.collector.fakes_blocked.total_fakes_blocked.toLocaleString()}
                </p>
                <p className="pd-micro text-[var(--pd-ink-3)]">Fakes Blocked</p>
              </div>
              <div>
                <p
                  style={blurStyle(hideCollectorCounts)}
                  className="pd-heading-sm pd-tabular text-[var(--pd-ok)]"
                >
                  {stats.collector.corrupted_files_healed.healed_count.toLocaleString()}
                </p>
                <p className="pd-micro text-[var(--pd-ink-3)]">Corrupted Healed</p>
              </div>
              <div>
                <p className="pd-heading-sm pd-tabular text-[var(--pd-hires)]">
                  {Math.round(stats.collector.sonic_averages.lossless_pct)}%
                </p>
                <p className="pd-micro text-[var(--pd-ink-3)]">
                  Lossless · {Math.round(stats.collector.sonic_averages.hires_pct)}% Hi-Res
                </p>
              </div>
            </div>
          </div>

          {/* Subtle Brand Footer */}
          <div className="mt-4 flex items-center justify-between">
            <span className="pd-micro text-[var(--pd-ink-3)]">
              Local-First Library Telemetry · Crate
            </span>
            <span
              style={blurStyle(hideHours)}
              className="pd-micro pd-tabular text-[var(--pd-ink-3)]"
            >
              {stats.listening.total_plays.toLocaleString()} plays ·{' '}
              {stats.collector.library_growth.total_albums.toLocaleString()} albums
            </span>
          </div>
        </div>
      </div>
    </Modal>
  );
}
