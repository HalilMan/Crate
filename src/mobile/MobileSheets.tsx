import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { DownloadJob, ForensicsReport, SoulseekCandidate } from '../api/types';
import { AppearancePreviewCard } from '../components/AppearancePreviewCard';
import { sanitizeSoulseekQuery } from '../components/CandidatePickerModal';
import {
  extractApiErrorMessage,
  invalidateCatalogOverrideQueries,
  validateAppleMusicUrl,
  type FixMatchTarget,
} from '../components/FixMatchModal';
import { GenreAliasModal } from '../components/GenreAliasModal';
import { HomeLayoutList } from '../components/HomeLayoutList';
import { CHANGELOG_RELEASES } from '../data/changelog';
import { formatMediaCacheBytes, useEffectiveReduceMotion } from '../lib/liveMedia';
import { useConnectionStore } from '../state/connection';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { useOfflineQueueStore } from '../state/offlineQueue';
import {
  CURATED_ACCENT_SWATCHES,
  DISPLAY_FONT_PRESETS,
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  SURFACE_THEMES,
  UI_FONT_PRESETS,
  useUiPrefsStore,
  type HomeRecentCols,
  type HomeSectionId,
  type MobileLiveCoversPolicy,
  type NotificationLevel,
  type PdDynamicColorMode,
} from '../state/uiPrefs';
import { APP_VERSION, useUpdaterStore } from '../state/updater';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  Icon,
  Input,
  SearchInput,
  Segmented,
  Slider,
  ToggleRow,
  type BadgeTone,
} from '../ui';
import {
  MOBILE_APP_ICON_OPTIONS,
  getMobileAppIcon,
  hapticMedium,
  readStoredMobileAppIcon,
  setMobileAppIcon,
  type MobileAppIconId,
} from './mobileNative';
import { MobileSheet } from './MobileSheet';
import { PairingScreen } from './PairingScreen';

export interface MobileCertPayload {
  localTrackId?: number | null;
  title: string;
  artist?: string;
  album?: string;
  peerSource?: string | null;
  masterCeiling?: string | null;
  masterCeilingSource?: string | null;
  onPickSource?: () => void;
  onDismiss?: () => void;
  report: ForensicsReport;
}

export interface MobileActionSheetItem {
  label: string;
  icon: string;
  destructive?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export function MobileActionSheet({
  open,
  onClose,
  title,
  subtitle,
  coverUrl,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  coverUrl?: string | null;
  actions: MobileActionSheetItem[];
}) {
  const normalActions = actions.filter((a) => !a.destructive);
  const destructiveActions = actions.filter((a) => a.destructive);

  return (
    <MobileSheet open={open} onClose={onClose} title={title} subtitle={subtitle}>
      <div className="space-y-3">
        {coverUrl !== undefined && (
          <div className="flex items-center gap-3 pb-1">
            <CoverImage
              src={coverUrl}
              alt={title}
              radius="sm"
              className="h-12 w-12 shrink-0"
            />
            <div className="min-w-0 flex-1">
              <p className="pd-body-md truncate font-semibold text-[var(--pd-ink-1)]">{title}</p>
              {subtitle && (
                <p className="pd-caption truncate text-[var(--pd-ink-2)]">{subtitle}</p>
              )}
            </div>
          </div>
        )}

        <div className="space-y-1">
          {normalActions.map((act) => (
            <button
              key={act.label}
              type="button"
              disabled={act.disabled}
              onClick={() => {
                onClose();
                act.onSelect();
              }}
              style={{ borderRadius: 'var(--r-md)' }}
              className="pd-press flex min-h-[48px] w-full items-center gap-3.5 px-3 text-left text-[var(--pd-ink-1)] transition-colors active:bg-[var(--pd-surface-3)] disabled:opacity-45"
            >
              <Icon name={act.icon} size={22} className="text-[var(--pd-ink-2)]" />
              <span className="pd-body-md font-medium">{act.label}</span>
            </button>
          ))}
        </div>

        {destructiveActions.length > 0 && (
          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="space-y-1 pt-2"
          >
            {destructiveActions.map((act) => (
              <button
                key={act.label}
                type="button"
                disabled={act.disabled}
                onClick={() => {
                  hapticMedium();
                  onClose();
                  act.onSelect();
                }}
                style={{ borderRadius: 'var(--r-md)' }}
                className="pd-press flex min-h-[48px] w-full items-center gap-3.5 px-3 text-left text-[var(--pd-err)] transition-colors active:bg-[var(--pd-surface-3)] disabled:opacity-45"
              >
                <Icon name={act.icon} size={22} className="text-[var(--pd-err)]" />
                <span className="pd-body-md font-medium">{act.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </MobileSheet>
  );
}

export function MobilePickSourceSheet({
  job,
  onClose,
}: {
  job: DownloadJob | null;
  onClose: () => void;
}) {
  if (!job) return null;
  return (
    <MobileSheet
      open={true}
      onClose={onClose}
      title={job.target_track}
      subtitle={`${job.target_artist} · Pick Soulseek source`}
    >
      <PickSourceBody key={job.id} job={job} onClose={onClose} />
    </MobileSheet>
  );
}

function PickSourceBody({ job, onClose }: { job: DownloadJob; onClose: () => void }) {
  const qc = useQueryClient();
  const defaultQ = sanitizeSoulseekQuery(
    job.target_artist.toLowerCase() === 'soulseek direct'
      ? job.target_track
      : `${job.target_artist} ${job.target_track}`,
  );
  const [input, setInput] = useState(defaultQ);
  const [activeQuery, setActiveQuery] = useState('');
  const [refreshNonce, setRefreshNonce] = useState(0);

  const { data, isFetching } = useQuery({
    queryKey: ['download-candidates', job.id, activeQuery, refreshNonce],
    queryFn: () =>
      api.getJobCandidates(job.id, {
        q: activeQuery || undefined,
        refresh: refreshNonce > 0 || !!activeQuery,
      }),
    staleTime: 0,
  });

  const selectMut = useMutation({
    mutationFn: (c: SoulseekCandidate) =>
      api.selectJobCandidate(job.id, {
        username: c.username,
        filename: c.filename,
        size: c.size,
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['downloads'] });
      onClose();
    },
  });

  const candidates = data?.candidates ?? [];

  return (
    <div className="space-y-3">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const cleaned = sanitizeSoulseekQuery(input);
          if (cleaned) {
            setActiveQuery(cleaned);
            setRefreshNonce((n) => n + 1);
          }
        }}
        className="flex w-full min-w-0 items-center gap-2"
      >
        <SearchInput
          size="lg"
          value={input}
          onValueChange={setInput}
          wrapperClassName="min-w-0 flex-1"
        />
        <Button type="submit" variant="primary" size="lg" className="shrink-0">
          Search
        </Button>
      </form>

      {isFetching ? (
        <div className="flex items-center justify-center gap-2 py-8 text-[var(--pd-ink-2)]">
          <Icon name="progress_activity" size={20} className="animate-spin text-[var(--pd-accent)]" />
          <span className="pd-body-sm">Searching Soulseek peers…</span>
        </div>
      ) : candidates.length === 0 ? (
        <p className="pd-body-sm py-6 text-center text-[var(--pd-ink-2)]">
          No candidates yet — try editing the query above (strip punctuation or artist).
        </p>
      ) : (
        <div className="space-y-2">
          {candidates.map((c, idx) => (
            <Card
              key={`${c.username}-${c.filename}-${idx}`}
              surface="surface-1"
              padding="sm"
              interactive
              onClick={() => {
                if (selectMut.isPending) return;
                hapticMedium();
                selectMut.mutate(c);
              }}
              className="flex min-h-[52px] w-full items-center justify-between gap-3 text-left"
            >
              <div className="min-w-0 flex-1">
                <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                  {c.filename.split(/[/\\]/).pop()}
                </p>
                <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
                  {c.username} · {c.codec.toUpperCase()}
                  {c.bit_depth ? ` ${c.bit_depth}b` : ''}
                  {c.sample_rate ? `/${Math.round(c.sample_rate / 1000)}k` : ''} ·{' '}
                  {c.has_free_slot ? 'Open' : `Q${c.queue_length}`} ·{' '}
                  {c.upload_speed_bps >= 1048576
                    ? `${(c.upload_speed_bps / 1048576).toFixed(1)} MB/s`
                    : `${Math.round(c.upload_speed_bps / 1024)} KB/s`}
                </p>
              </div>
              <Badge tone="accent">Pick</Badge>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

export function MobileCertSheet({
  cert,
  onClose,
}: {
  cert: MobileCertPayload | null;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const [ceilingOverride, setCeilingOverride] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    setCeilingOverride(undefined);
  }, [cert]);

  const lockBestMut = useMutation({
    mutationFn: (trackId: number) => api.lockTrackBestAvailable(trackId, 'confirmed_best'),
    onSuccess: (res) => {
      setCeilingOverride(res.master_ceiling);
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      pushToast({
        title: 'Marked as Best Available',
        subtitle: cert ? `${cert.title} will stay quiet in upgrade checks` : undefined,
        tone: 'success',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Could not lock track',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  const unlockBestMut = useMutation({
    mutationFn: (trackId: number) => api.unlockTrackBestAvailable(trackId),
    onSuccess: () => {
      setCeilingOverride(null);
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      pushToast({
        title: 'Unlocked upgrade checks',
        subtitle: cert ? `${cert.title} can be upgraded again` : undefined,
        tone: 'default',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Could not unlock track',
        subtitle: (err as Error).message,
        tone: 'error',
      });
    },
  });

  if (!cert) return null;
  const { report } = cert;
  const effectiveCeiling = ceilingOverride !== undefined ? ceilingOverride : cert.masterCeiling;
  const isCeilingLocked =
    effectiveCeiling === 'confirmed_best' || effectiveCeiling === 'lossy_best';
  const ceilingBadgeLabel =
    effectiveCeiling === 'lossy_best' ? 'Swarm Ceiling' : 'Best Available';
  const integrityText =
    report.integrity_status === 'md5_mismatch'
      ? 'MD5 Mismatch'
      : report.integrity_status === 'corrupt'
        ? 'Corrupt CRC'
        : report.integrity_status === 'truncated'
          ? 'Truncated'
          : report.integrity_status === 'no_md5_crc_ok'
            ? 'CRC OK (No MD5)'
            : report.md5_valid === false
              ? 'MD5 Fail'
              : report.md5_valid
                ? 'MD5 OK'
                : report.integrity_status === 'ok'
                  ? 'Decode OK'
                  : 'Checked';
  const hasM1Metrics =
    report.lufs != null ||
    report.true_peak_db != null ||
    report.dr_score != null ||
    report.fake_24bit ||
    report.upsampled ||
    report.soft_high_end;
  const bins = report.spectrum_bins_db.length ? report.spectrum_bins_db : [-110];
  const w = 360;
  const h = 150;
  const padL = 32;
  const padB = 20;
  const padT = 10;
  const padR = 8;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const dbToY = (db: number) => padT + (-Math.max(-110, Math.min(0, db)) / 110) * plotH;
  const pts = bins
    .map(
      (db, i) =>
        `${(padL + (i / Math.max(1, bins.length - 1)) * plotW).toFixed(1)},${dbToY(db).toFixed(1)}`,
    )
    .join(' ');
  const cutoffX =
    report.detected_cutoff_hz && report.max_freq_hz > 0
      ? padL + Math.min(1, report.detected_cutoff_hz / report.max_freq_hz) * plotW
      : null;

  return (
    <MobileSheet open={true} onClose={onClose} title={cert.title} subtitle="Mastering Certificate">
      <div className="space-y-4">
        <Card surface="surface-1" padding="sm" className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="pd-body-md truncate font-medium text-[var(--pd-ink-1)]">
              {cert.artist ?? '—'} {cert.album ? `· ${cert.album}` : ''}
            </p>
            <p className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
              {report.codec.toUpperCase()}
              {report.bit_depth ? ` · ${report.bit_depth}-bit` : ''}
              {report.sample_rate ? ` / ${(report.sample_rate / 1000).toFixed(1)} kHz` : ''}
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1.5">
            <Badge
              tone={
                report.verdict === 'Pass' ? 'ok' : report.verdict === 'Suspect' ? 'warn' : 'err'
              }
              icon="verified"
            >
              {report.verdict}
            </Badge>
            {isCeilingLocked && (
              <Badge tone="neutral" icon="lock">
                {ceilingBadgeLabel}
              </Badge>
            )}
          </div>
        </Card>

        <div
          style={{
            borderRadius: 'var(--r-lg)',
            border: '1px solid var(--pd-hairline)',
            backgroundColor: 'var(--pd-surface-0)',
          }}
          className="p-2.5"
        >
          <svg viewBox={`0 0 ${w} ${h}`} className="w-full">
            <polyline fill="none" stroke="var(--pd-warn)" strokeWidth="1.8" points={pts} />
            {cutoffX !== null && (
              <line
                x1={cutoffX}
                x2={cutoffX}
                y1={padT}
                y2={h - padB}
                stroke="var(--pd-accent)"
                strokeDasharray="3 3"
                strokeWidth="1.3"
              />
            )}
          </svg>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <Card surface="surface-1" padding="sm">
            <p className="pd-caption text-[var(--pd-ink-3)]">Cutoff Frequency</p>
            <p className="pd-body-md pd-tabular mt-0.5 font-medium text-[var(--pd-ink-1)]">
              {report.detected_cutoff_hz
                ? `${(report.detected_cutoff_hz / 1000).toFixed(1)} kHz`
                : 'Full Band'}
            </p>
          </Card>
          <Card surface="surface-1" padding="sm">
            <p className="pd-caption text-[var(--pd-ink-3)]">Integrity / LSB</p>
            <p className="pd-body-md pd-tabular mt-0.5 font-medium text-[var(--pd-ink-1)]">
              {integrityText}
              {report.zero_padded_ratio !== null
                ? ` · ${(report.zero_padded_ratio * 100).toFixed(1)}% Z`
                : ''}
            </p>
          </Card>
        </div>

        {hasM1Metrics && (
          <div className="grid grid-cols-2 gap-2.5">
            <Card surface="surface-1" padding="sm">
              <p className="pd-caption text-[var(--pd-ink-3)]">Loudness</p>
              <p className="pd-body-md pd-tabular mt-0.5 font-medium text-[var(--pd-ink-1)]">
                {report.lufs != null ? `${report.lufs.toFixed(1)} LUFS` : '—'}
              </p>
            </Card>
            <Card surface="surface-1" padding="sm">
              <p className="pd-caption text-[var(--pd-ink-3)]">True Peak</p>
              <p
                className={`pd-body-md pd-tabular mt-0.5 font-medium ${
                  report.clipping_detected ? 'text-[var(--pd-warn)]' : 'text-[var(--pd-ink-1)]'
                }`}
              >
                {report.true_peak_db != null ? `${report.true_peak_db.toFixed(2)} dBTP` : '—'}
                {report.clipping_detected ? ' · Clip' : ''}
              </p>
            </Card>
            <Card surface="surface-1" padding="sm">
              <p className="pd-caption text-[var(--pd-ink-3)]">Dynamic Range</p>
              <p className="pd-body-md pd-tabular mt-0.5 font-medium text-[var(--pd-ink-1)]">
                {report.dr_score != null ? `DR${Math.round(report.dr_score)}` : '—'}
                {report.lra != null ? ` · LRA ${report.lra.toFixed(1)}` : ''}
              </p>
            </Card>
            <Card surface="surface-1" padding="sm">
              <p className="pd-caption text-[var(--pd-ink-3)]">Audit Notes</p>
              <p className="pd-body-md mt-0.5 font-medium text-[var(--pd-ink-1)]">
                {report.fake_24bit
                  ? 'Fake 24-bit'
                  : report.upsampled
                    ? 'Upsampled'
                    : report.soft_high_end
                      ? 'Soft High End'
                      : report.clipping_detected
                        ? 'Intersample Clip'
                        : 'Clean Master'}
              </p>
            </Card>
          </div>
        )}

        {cert.peerSource && (
          <p className="pd-caption text-[var(--pd-ink-3)]">
            Peer Source: <span className="selectable text-[var(--pd-ink-2)]">{cert.peerSource}</span>
          </p>
        )}

        {(cert.localTrackId != null || cert.onPickSource || cert.onDismiss) && (
          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="flex flex-col gap-2 pt-3"
          >
            {cert.localTrackId != null && (
              isCeilingLocked ? (
                <Button
                  size="lg"
                  variant="ghost"
                  icon="lock_open"
                  loading={unlockBestMut.isPending}
                  className="w-full"
                  onClick={() => unlockBestMut.mutate(cert.localTrackId!)}
                >
                  Unlock Upgrade Checks
                </Button>
              ) : (
                <Button
                  size="lg"
                  variant="secondary"
                  icon="lock"
                  loading={lockBestMut.isPending}
                  className="w-full"
                  onClick={() => lockBestMut.mutate(cert.localTrackId!)}
                >
                  Mark as Best Available
                </Button>
              )
            )}
            {(cert.onPickSource || cert.onDismiss) && (
              <div className="flex flex-wrap items-center gap-2">
                {cert.onPickSource && (
                  <Button
                    size="lg"
                    variant="secondary"
                    icon="tune"
                    className="min-w-0 flex-1"
                    onClick={() => {
                      const pick = cert.onPickSource;
                      onClose();
                      pick?.();
                    }}
                  >
                    Pick Source
                  </Button>
                )}
                {cert.onDismiss && (
                  <Button
                    size="lg"
                    variant="ghost"
                    icon="check_circle"
                    className="min-w-0 flex-1"
                    onClick={() => {
                      cert.onDismiss?.();
                      onClose();
                    }}
                  >
                    Mark Verified
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </MobileSheet>
  );
}

export type MobileSettingsSection =
  | 'connection'
  | 'appearance'
  | 'home'
  | 'audio'
  | 'about';

const MOBILE_HOME_SECTION_META: Record<HomeSectionId, { label: string; icon: string }> = {
  highlights: { label: 'Highlights', icon: 'auto_awesome' },
  recent: { label: 'Recently Added', icon: 'album' },
  recommended: { label: 'Recommended For You', icon: 'explore' },
  finish: { label: 'Finish These Records', icon: 'library_add_check' },
  drops: { label: 'New Drops', icon: 'podcasts' },
  imports: { label: 'Recent Imports', icon: 'verified' },
};

function mobileChangelogCategoryTone(cat: string): BadgeTone {
  switch (cat) {
    case 'Design':
      return 'hires';
    case 'Speed & Engine':
      return 'ok';
    case 'Fixes':
      return 'warn';
    default:
      return 'accent';
  }
}

export function MobileSettingsPage({
  section,
  onSelectSection,
  onExitSettings,
}: {
  section?: MobileSettingsSection;
  onSelectSection: (section: MobileSettingsSection) => void;
  onExitSettings: () => void;
}) {
  const qc = useQueryClient();
  const { serverBaseUrl, pcStatus, clearConnection, checkHealth } = useConnectionStore();
  const effectiveReduceMotion = useEffectiveReduceMotion();
  const {
    theme,
    setTheme,
    dynamicColorMode,
    setDynamicColorMode,
    accentSwatch,
    setAccentSwatch,
    displayFont,
    setDisplayFont,
    uiFont,
    setUiFont,
    fontScale,
    setFontScale,
    contrastBoost,
    setContrastBoost,
    incognitoListening,
    setIncognitoListening,
    mobileLiveCoversPolicy,
    setMobileLiveCoversPolicy,
    notificationLevel,
    setNotificationLevel,
    studioTelemetry,
    setStudioTelemetry,
    autoCheckUpdates,
    setAutoCheckUpdates,
    reduceMotion,
    setReduceMotion,
    liveCoversInPlayer,
    setLiveCoversInPlayer,
    liveCoversOnCards,
    setLiveCoversOnCards,
    animatedArtistBanners,
    setAnimatedArtistBanners,
    homeSectionOrder,
    homeSectionHidden,
    homeRecentCols,
    setHomeSectionOrder,
    setHomeSectionVisible,
    setHomeRecentCols,
    resetHomeCustomization,
    startTour,
  } = useUiPrefsStore();
  const offlineCount = useOfflineQueueStore((s) => s.items.length);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const { androidChecking, androidUpdate, androidError, checkAndroid } = useUpdaterStore();
  const [repairing, setRepairing] = useState(false);
  const [genreAliasOpen, setGenreAliasOpen] = useState(false);
  const [appIcon, setAppIcon] = useState<MobileAppIconId>(() => readStoredMobileAppIcon());
  const [switchingIcon, setSwitchingIcon] = useState(false);
  const [expandedReleases, setExpandedReleases] = useState<Set<string>>(() => {
    const latest = CHANGELOG_RELEASES[0]?.version;
    return latest ? new Set([latest]) : new Set();
  });

  useEffect(() => {
    void getMobileAppIcon().then(setAppIcon);
  }, []);

  useEffect(() => {
    if (section !== 'connection' && repairing) {
      setRepairing(false);
    }
  }, [section, repairing]);

  const toggleReleaseExpanded = (version: string) => {
    setExpandedReleases((prev) => {
      const next = new Set(prev);
      if (next.has(version)) next.delete(version);
      else next.add(version);
      return next;
    });
  };

  const handleSelectAppIcon = async (nextId: MobileAppIconId) => {
    if (switchingIcon || nextId === appIcon) return;
    setAppIcon(nextId);
    setSwitchingIcon(true);
    try {
      const res = await setMobileAppIcon(nextId);
      const opt = MOBILE_APP_ICON_OPTIONS.find((o) => o.id === res.icon);
      pushToast({
        title: `App icon set to ${opt?.label ?? res.icon}`,
        subtitle: res.nativeApplied
          ? 'Android launcher icon updated'
          : 'Saved for Android launcher',
        tone: 'success',
      });
    } finally {
      setSwitchingIcon(false);
    }
  };

  const isOnline = pcStatus === 'online';
  const { data: slskd } = useQuery({
    queryKey: ['slskd'],
    queryFn: api.getSlskdStatus,
    enabled: isOnline,
  });
  const { data: pcSettings } = useQuery({
    queryKey: ['settings'],
    queryFn: api.getSettings,
    enabled: isOnline,
  });
  const { data: mediaCacheStats } = useQuery({
    queryKey: ['media-cache-stats'],
    queryFn: api.getMediaCacheStats,
    enabled: isOnline && section === 'appearance',
  });
  const { data: byokData } = useQuery({
    queryKey: ['byok-providers'],
    queryFn: api.listByokProviders,
    enabled: isOnline && section === 'connection',
    retry: false,
  });

  const copyDiagnosticsMut = useMutation({
    mutationFn: api.getSystemDiagnostics,
    onSuccess: async (res) => {
      try {
        await navigator.clipboard.writeText(res.markdown);
        pushToast({
          title: 'Diagnostic report copied',
          subtitle: 'Sanitized Markdown copied to clipboard',
          tone: 'success',
        });
      } catch {
        pushToast({
          title: 'Diagnostic report ready',
          subtitle: 'Clipboard permission unavailable',
        });
      }
    },
    onError: (err) => {
      pushToast({
        title: 'Diagnostics unavailable',
        subtitle: err instanceof Error ? err.message : 'Connect to PC first',
        tone: 'error',
      });
    },
  });

  const patchSettingsMut = useMutation({
    mutationFn: (patch: Parameters<typeof api.updateSettings>[0]) => api.updateSettings(patch),
    onSuccess: (data) => {
      qc.setQueryData(['settings'], data);
      qc.invalidateQueries({ queryKey: ['live-media'] });
    },
  });

  const clearMediaCacheMut = useMutation({
    mutationFn: api.clearMediaCache,
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['media-cache-stats'] });
      qc.invalidateQueries({ queryKey: ['live-media'] });
      pushToast({
        title: 'Media cache cleared',
        subtitle: `Removed ${res.removed_files} item(s), freed ${formatMediaCacheBytes(res.freed_bytes)}`,
        tone: 'success',
      });
    },
  });

  const pauseMut = useMutation({
    mutationFn: () => (slskd?.paused_by_user ? api.resumeSlskd() : api.pauseSlskd()),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['slskd'] }),
  });

  const scanMut = useMutation({
    mutationFn: api.triggerLibraryScan,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['library'] }),
  });

  if (section === 'connection' && repairing) {
    return (
      <div className="space-y-4 pb-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Update Pairing</h2>
            <p className="pd-caption text-[var(--pd-ink-2)]">Scan QR or enter Caddy URL</p>
          </div>
          <Button variant="ghost" size="lg" onClick={() => setRepairing(false)}>
            Cancel
          </Button>
        </div>
        <PairingScreen isModal onCancel={() => setRepairing(false)} />
      </div>
    );
  }

  const statusToneColor = isOnline ? 'var(--pd-ok)' : 'var(--pd-warn)';
  const connectionOrigin = serverBaseUrl
    ? serverBaseUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
    : isOnline
      ? 'local origin'
      : 'no server saved';

  // ── SETTINGS INDEX ──
  if (!section) {
    const visibleHomeCount = homeSectionOrder.filter((id) => !homeSectionHidden.includes(id)).length;
    const dynamicSummary =
      dynamicColorMode === 'off'
        ? 'Custom Accent'
        : dynamicColorMode === 'accent'
          ? 'Dynamic Accent'
          : 'Full Tint';
    const indexItems: Array<{
      id: MobileSettingsSection;
      icon: string;
      iconColor?: string;
      title: string;
      subtitle: string;
    }> = [
      {
        id: 'connection',
        icon: isOnline ? 'wifi' : 'cloud_off',
        iconColor: statusToneColor,
        title: 'Connection & PC',
        subtitle: `${isOnline ? 'PC Connected' : 'PC Offline'}${
          offlineCount > 0
            ? ` · ${offlineCount} queued`
            : slskd?.paused_by_user
              ? ' · Soulseek paused'
              : ''
        }`,
      },
      {
        id: 'appearance',
        icon: 'palette',
        title: 'Appearance & Live Media',
        subtitle: `${theme === 'obsidian' ? 'Dark' : 'Light'} · ${dynamicSummary}${
          liveCoversInPlayer || animatedArtistBanners ? ' · Live Media' : ''
        }`,
      },
      {
        id: 'home',
        icon: 'dashboard_customize',
        title: 'Home Layout',
        subtitle: `${homeRecentCols === 'standard' ? '2 columns' : '3 columns'} · ${visibleHomeCount} of ${homeSectionOrder.length} sections`,
      },
      {
        id: 'audio',
        icon: 'graphic_eq',
        title: 'Audio & Mastering',
        subtitle: `${pcSettings?.prefer_hires_24bit === false ? '16-Bit' : '24-Bit Hi-Res'} · ${
          pcSettings?.forensics_mode === 'strict' ? 'Strict FFT' : 'Smart FFT'
        }${studioTelemetry ? ' · Telemetry' : ''}`,
      },
      {
        id: 'about',
        icon: 'info',
        title: 'About & Updates',
        subtitle: androidUpdate
          ? `v${androidUpdate.version} available`
          : `v${APP_VERSION} · Up to date`,
      },
    ];

    return (
      <div className="space-y-4 pb-6">
        <Card surface="surface-1" radius="xl" padding="none" className="overflow-hidden">
          <div className="divide-y divide-[var(--pd-hairline)]">
            {indexItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectSection(item.id)}
                className="pd-press flex min-h-[68px] w-full items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors"
              >
                <div className="flex min-w-0 flex-1 items-center gap-3.5">
                  <span
                    style={{
                      borderRadius: 'var(--r-md)',
                      backgroundColor: item.iconColor
                        ? `color-mix(in srgb, ${item.iconColor} 14%, transparent)`
                        : 'var(--pd-surface-2)',
                      color: item.iconColor ?? 'var(--pd-ink-1)',
                    }}
                    className="flex h-10 w-10 shrink-0 items-center justify-center"
                  >
                    <Icon name={item.icon} size={20} filled={item.id === 'connection'} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="pd-body-md font-semibold text-[var(--pd-ink-1)]">{item.title}</p>
                    <p className="pd-caption mt-0.5 truncate text-[var(--pd-ink-2)]">
                      {item.subtitle}
                    </p>
                  </div>
                </div>
                <Icon
                  name="chevron_right"
                  size={20}
                  className="shrink-0 text-[var(--pd-ink-3)]"
                />
              </button>
            ))}
          </div>
        </Card>
      </div>
    );
  }

  // ── 1. CONNECTION & PC ──
  if (section === 'connection') {
    return (
      <div className="space-y-4 pb-6">
        <Card surface="surface-1" radius="xl" padding="md" className="space-y-3.5">
          <div
            style={{
              borderRadius: 'var(--r-md)',
              backgroundColor: `color-mix(in srgb, ${statusToneColor} 12%, transparent)`,
              border: `1px solid color-mix(in srgb, ${statusToneColor} 26%, transparent)`,
            }}
            className="flex min-h-[56px] items-center justify-between gap-2.5 px-3 py-2"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <Icon
                name={isOnline ? 'wifi' : 'cloud_off'}
                size={20}
                filled
                style={{ color: statusToneColor }}
                className="shrink-0"
              />
              <div className="min-w-0 flex-1">
                <p className="pd-body-sm font-semibold leading-tight text-[var(--pd-ink-1)]">
                  <span style={{ color: statusToneColor }}>
                    {isOnline ? 'PC Connected' : 'PC Offline'}
                  </span>
                  {!serverBaseUrl && (
                    <span className="font-normal text-[var(--pd-ink-2)]"> · {connectionOrigin}</span>
                  )}
                </p>
                {serverBaseUrl && (
                  <p className="pd-caption selectable mt-0.5 truncate text-[var(--pd-ink-2)]">
                    {connectionOrigin}
                  </p>
                )}
              </div>
            </div>
            <Button
              variant="ghost"
              size="lg"
              style={{
                paddingLeft: '14px',
                paddingRight: '14px',
                borderRadius: 'var(--r-pill)',
                backgroundColor: `color-mix(in srgb, ${statusToneColor} 18%, rgba(255, 255, 255, 0.08))`,
                border: `1px solid color-mix(in srgb, ${statusToneColor} 32%, transparent)`,
                color: 'var(--pd-ink-1)',
              }}
              className="shrink-0 font-medium"
              onClick={() => void checkHealth()}
            >
              Ping
            </Button>
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <Button
              variant="primary"
              size="lg"
              icon="qr_code_scanner"
              fullWidth
              style={{
                paddingLeft: '10px',
                paddingRight: '10px',
                gap: '6px',
              }}
              onClick={() => setRepairing(true)}
            >
              Reconnect
            </Button>
            <Button
              variant="danger"
              size="lg"
              icon="link_off"
              fullWidth
              style={{
                paddingLeft: '10px',
                paddingRight: '10px',
                gap: '6px',
              }}
              onClick={() => {
                hapticMedium();
                void clearConnection();
                onExitSettings();
              }}
            >
              Disconnect
            </Button>
          </div>
        </Card>

        <Card surface="surface-1" radius="xl" padding="md" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Desktop Controls</p>
            {!isOnline && <span className="pd-caption text-[var(--pd-ink-3)]">PC offline</span>}
          </div>
          <div className="grid grid-cols-[minmax(0,1.32fr)_minmax(0,0.88fr)] gap-2">
            <Button
              variant="secondary"
              size="lg"
              icon={slskd?.paused_by_user ? 'play_arrow' : 'pause'}
              fullWidth
              disabled={!isOnline}
              style={{
                paddingLeft: '10px',
                paddingRight: '10px',
                gap: '6px',
              }}
              onClick={() => pauseMut.mutate()}
            >
              {slskd?.paused_by_user ? 'Resume Soulseek' : 'Pause Soulseek'}
            </Button>
            <Button
              variant="secondary"
              size="lg"
              icon="refresh"
              fullWidth
              disabled={!isOnline}
              style={{
                paddingLeft: '10px',
                paddingRight: '10px',
                gap: '6px',
              }}
              onClick={() => scanMut.mutate()}
            >
              Scan Disk
            </Button>
          </div>
        </Card>

        <Card surface="surface-1" radius="xl" padding="md">
          <div className="pd-body-sm pd-tabular flex min-h-[32px] items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="font-medium text-[var(--pd-ink-1)]">Offline Queue</p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                Auto-syncs to your PC when back online
              </p>
            </div>
            <span className="pd-caption inline-flex shrink-0 items-center gap-1.5 font-medium text-[var(--pd-ink-1)]">
              <Icon
                name={offlineCount > 0 ? 'schedule' : 'check'}
                size={16}
                className={offlineCount > 0 ? 'text-[var(--pd-warn)]' : 'text-[var(--pd-ok)]'}
              />
              {offlineCount} waiting
            </span>
          </div>
        </Card>

        <Card surface="surface-1" radius="xl" padding="md" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                Integrations &amp; Keychain
              </p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                BYOK API keys are stored strictly in Desktop OS keychain
              </p>
            </div>
            <Badge tone="neutral">
              {byokData
                ? `${byokData.providers.filter((p) => p.enabled).length} active`
                : 'Desktop'}
            </Badge>
          </div>
          <Button
            variant="secondary"
            size="lg"
            icon="sell"
            fullWidth
            disabled={!isOnline}
            onClick={() => setGenreAliasOpen(true)}
          >
            Manage Genre Aliases
          </Button>
          <GenreAliasModal open={genreAliasOpen} onClose={() => setGenreAliasOpen(false)} />
        </Card>
      </div>
    );
  }

  // ── 2. APPEARANCE & LIVE MEDIA ──
  if (section === 'appearance') {
    const cacheStatusText = !isOnline
      ? 'Connect to PC'
      : mediaCacheStats
        ? mediaCacheStats.file_count > 0
          ? `${formatMediaCacheBytes(mediaCacheStats.total_bytes)} · ${mediaCacheStats.file_count} ${mediaCacheStats.file_count === 1 ? 'file' : 'files'}`
          : 'Empty'
        : 'Checking…';

    return (
      <div className="space-y-4 pb-6">
        <Card surface="surface-1" radius="xl" padding="md" className="space-y-5">
          <div className="space-y-3">
            <span className="pd-body-sm block font-semibold text-[var(--pd-ink-1)]">Theme</span>
            <div className="grid grid-cols-2 gap-2.5">
              {SURFACE_THEMES.map((t) => {
                const active = theme === t.id;
                const themeLabel = t.id === 'obsidian' ? 'Dark' : 'Light';
                return (
                  <button
                    key={t.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setTheme(t.id)}
                    style={{
                      borderRadius: 'var(--r-md)',
                      border: active
                        ? '1px solid var(--pd-accent)'
                        : '1px solid var(--pd-hairline)',
                      backgroundColor: active ? 'var(--pd-accent-soft)' : 'var(--pd-surface-2)',
                    }}
                    className="pd-press flex min-h-[46px] items-center justify-between gap-1.5 px-3 text-left"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span
                        className="h-3.5 w-3.5 shrink-0 rounded-[4px] border border-black/20"
                        style={{ backgroundColor: t.canvas }}
                      />
                      <span className="pd-body-sm whitespace-nowrap font-medium text-[var(--pd-ink-1)]">
                        {themeLabel}
                      </span>
                    </span>
                    {active && (
                      <Icon
                        name="check"
                        size={16}
                        className="shrink-0 text-[var(--pd-accent)]"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                Dynamic Color
              </span>
              <span className="pd-caption text-[var(--pd-ink-3)]">From artwork</span>
            </div>
            <Segmented<PdDynamicColorMode>
              size="lg"
              fullWidth
              value={dynamicColorMode}
              onChange={setDynamicColorMode}
              options={[
                { value: 'off', label: 'Off' },
                { value: 'accent', label: 'Accent Only' },
                { value: 'full-tint', label: 'Full Tint' },
              ]}
            />
          </div>

          {dynamicColorMode === 'off' && (
            <div className="space-y-3">
              <span className="pd-body-sm block font-semibold text-[var(--pd-ink-1)]">
                Accent Swatch
              </span>
              <div className="flex flex-wrap items-center justify-between gap-1">
                {CURATED_ACCENT_SWATCHES.map((sw) => {
                  const selected = accentSwatch === sw.id;
                  return (
                    <button
                      key={sw.id}
                      type="button"
                      aria-label={sw.label}
                      aria-pressed={selected}
                      onClick={() => setAccentSwatch(sw.id)}
                      className="pd-press flex h-11 w-11 min-h-[44px] min-w-[44px] items-center justify-center rounded-full"
                    >
                      <span
                        style={{
                          backgroundColor: sw.hex,
                          boxShadow: selected
                            ? `0 0 0 2px var(--pd-surface-1), 0 0 0 4px ${sw.hex}`
                            : undefined,
                        }}
                        className="flex h-8 w-8 items-center justify-center rounded-full transition-transform"
                      >
                        {selected && (
                          <Icon name="check" size={16} className="text-white" />
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">App Icon</span>
              <span className="pd-caption text-[var(--pd-ink-3)]">Launcher icon</span>
            </div>
            <div className="grid grid-cols-4 gap-2 pt-0.5">
              {MOBILE_APP_ICON_OPTIONS.map((opt) => {
                const selected = appIcon === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={switchingIcon}
                    aria-label={`Use ${opt.label} app icon`}
                    aria-pressed={selected}
                    onClick={() => void handleSelectAppIcon(opt.id)}
                    className="pd-press flex min-h-[78px] cursor-pointer flex-col items-center justify-start gap-2 pt-1 text-center"
                  >
                    <span
                      style={{
                        boxShadow: selected
                          ? '0 0 0 2px var(--pd-surface-1), 0 0 0 4px var(--pd-accent), 0 8px 18px rgba(0, 0, 0, 0.32)'
                          : '0 2px 8px rgba(0, 0, 0, 0.22)',
                      }}
                      className={`relative block h-[52px] w-[52px] shrink-0 overflow-hidden rounded-[22%] transition-transform ${
                        selected ? 'scale-[1.03]' : 'opacity-85 hover:opacity-100'
                      }`}
                    >
                      <img
                        src={opt.src}
                        alt={opt.label}
                        className="h-full w-full scale-[1.04] object-cover"
                      />
                    </span>
                    <span
                      className={`pd-caption whitespace-nowrap leading-none ${
                        selected ? 'font-semibold text-[var(--pd-accent)]' : 'text-[var(--pd-ink-2)]'
                      }`}
                    >
                      {opt.shortLabel}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div style={{ borderTop: '1px solid var(--pd-hairline)' }} className="pt-2">
            <ToggleRow
              title="OLED Contrast Boost"
              description="Pure #000000 black surfaces in Dark mode"
              icon="contrast"
              checked={contrastBoost}
              onChange={setContrastBoost}
              className="!px-1.5"
            />
            <div className="mx-1.5 h-px bg-[var(--pd-hairline)]" />
            <ToggleRow
              title="Reduce Motion"
              description="Collapse spring animations to quick fades"
              icon="animation"
              checked={reduceMotion}
              onChange={setReduceMotion}
              className="!px-1.5"
            />
          </div>
        </Card>

        {/* Typography, Live Preview & Font Scale */}
        <Card surface="surface-1" radius="xl" padding="md" className="space-y-4">
          <div>
            <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
              Typography &amp; Scale
            </p>
            <p className="pd-caption text-[var(--pd-ink-2)]">
              Curated bundled fonts updating live across Crate
            </p>
          </div>

          <AppearancePreviewCard
            displayFont={displayFont}
            uiFont={uiFont}
            fontScale={fontScale}
            contrastBoost={contrastBoost}
            compact
          />

          <div className="space-y-2">
            <span className="pd-caption block font-semibold text-[var(--pd-ink-2)]">
              Display Font
            </span>
            <div className="space-y-1.5">
              {DISPLAY_FONT_PRESETS.map((preset) => {
                const active = displayFont === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setDisplayFont(preset.id)}
                    style={{
                      borderRadius: 'var(--r-md)',
                      border: active
                        ? '1px solid var(--pd-accent)'
                        : '1px solid var(--pd-hairline)',
                      backgroundColor: active ? 'var(--pd-accent-soft)' : 'var(--pd-surface-2)',
                    }}
                    className="pd-press flex min-h-[46px] w-full items-center justify-between gap-2 px-3 py-2 text-left"
                  >
                    <div className="min-w-0">
                      <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                        {preset.label}
                      </p>
                      <p className="pd-caption text-[var(--pd-ink-2)]">{preset.tagline}</p>
                    </div>
                    {active && (
                      <Icon name="check" size={18} className="shrink-0 text-[var(--pd-accent)]" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <span className="pd-caption block font-semibold text-[var(--pd-ink-2)]">UI Font</span>
            <div className="space-y-1.5">
              {UI_FONT_PRESETS.map((preset) => {
                const active = uiFont === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setUiFont(preset.id)}
                    style={{
                      borderRadius: 'var(--r-md)',
                      border: active
                        ? '1px solid var(--pd-accent)'
                        : '1px solid var(--pd-hairline)',
                      backgroundColor: active ? 'var(--pd-accent-soft)' : 'var(--pd-surface-2)',
                    }}
                    className="pd-press flex min-h-[46px] w-full items-center justify-between gap-2 px-3 py-2 text-left"
                  >
                    <div className="min-w-0">
                      <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                        {preset.label}
                      </p>
                      <p className="pd-caption text-[var(--pd-ink-2)]">{preset.tagline}</p>
                    </div>
                    {active && (
                      <Icon name="check" size={18} className="shrink-0 text-[var(--pd-accent)]" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          <div style={{ borderTop: '1px solid var(--pd-hairline)' }} className="space-y-3 pt-3">
            <div className="flex items-center justify-between gap-2">
              <span className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Font Scale</span>
              <div className="flex items-center gap-2">
                <Badge tone={fontScale !== 1 ? 'accent' : 'neutral'}>
                  {Math.round(fontScale * 100)}%
                </Badge>
                {fontScale !== 1 && (
                  <Button
                    size="sm"
                    variant="ghost"
                    style={{ minHeight: '44px', height: '44px' }}
                    onClick={() => setFontScale(1)}
                  >
                    Reset
                  </Button>
                )}
              </div>
            </div>
            <div className="flex min-h-[44px] items-center gap-3 px-1">
              <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">85%</span>
              <Slider
                aria-label="Font Scale"
                min={FONT_SCALE_MIN}
                max={FONT_SCALE_MAX}
                step={0.05}
                value={fontScale}
                onChange={setFontScale}
                style={{ minHeight: '44px' }}
                className="flex-1"
              />
              <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">125%</span>
            </div>
          </div>
        </Card>

        {/* Mobile Bandwidth & Notifications */}
        <Card surface="surface-1" radius="xl" padding="md" className="space-y-4">
          <div className="space-y-2.5">
            <div>
              <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Live Covers</p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                Bandwidth policy for looping artwork on mobile
              </p>
            </div>
            <Segmented<MobileLiveCoversPolicy>
              size="lg"
              fullWidth
              value={mobileLiveCoversPolicy}
              onChange={setMobileLiveCoversPolicy}
              options={[
                { value: 'wifi', label: 'Wi-Fi Only' },
                { value: 'always', label: 'Always' },
                { value: 'never', label: 'Never' },
              ]}
            />
          </div>

          <div style={{ borderTop: '1px solid var(--pd-hairline)' }} className="space-y-2.5 pt-3.5">
            <div>
              <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Notifications</p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                Control download and import alerts
              </p>
            </div>
            <Segmented<NotificationLevel>
              size="lg"
              fullWidth
              value={notificationLevel}
              onChange={setNotificationLevel}
              options={[
                { value: 'all', label: 'All' },
                { value: 'errors', label: 'Errors Only' },
                { value: 'silent', label: 'Silent' },
              ]}
            />
          </div>
        </Card>

        <Card surface="surface-1" radius="xl" padding="md" className="space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Live Media</p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                Looping album covers, artist video banners &amp; cache
              </p>
            </div>
            {effectiveReduceMotion && <Badge tone="warn">Paused</Badge>}
          </div>

          <div className="space-y-1">
            <ToggleRow
              title="Live Covers & Videos in Player"
              description="Full-bleed looping covers in Now Playing"
              icon="movie"
              checked={liveCoversInPlayer}
              onChange={setLiveCoversInPlayer}
              className="!px-1.5"
            />
            <div className="mx-1.5 h-px bg-[var(--pd-hairline)]" />
            <ToggleRow
              title="Live Covers on Home & Library"
              description="Subtle animated covers on Home & Library cards (off by default)"
              icon="auto_awesome_motion"
              checked={liveCoversOnCards}
              onChange={setLiveCoversOnCards}
              className="!px-1.5"
            />
            <div className="mx-1.5 h-px bg-[var(--pd-hairline)]" />
            <ToggleRow
              title="Animated Artist Banners"
              description="Subtle looping video behind Artist Detail headers"
              icon="wallpaper"
              checked={animatedArtistBanners}
              onChange={setAnimatedArtistBanners}
              className="!px-1.5"
            />
          </div>

          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="space-y-1 pt-3"
          >
            <p className="pd-caption px-1.5 font-medium text-[var(--pd-ink-2)]">
              Media Sources {isOnline ? '' : '(PC offline)'}
            </p>
            <ToggleRow
              title="Local Library Media"
              description="Detect cover.mp4/.webm/.gif & banner.mp4 in folders"
              icon="folder_open"
              disabled={!isOnline}
              checked={pcSettings?.live_media_local_enabled ?? true}
              onChange={(v) => patchSettingsMut.mutate({ live_media_local_enabled: v })}
              className="!px-1.5"
            />
            <div className="mx-1.5 h-px bg-[var(--pd-hairline)]" />
            <ToggleRow
              title="Apple Music Animated Artwork"
              description="Fetch & cache public animated album & artist loops"
              icon="auto_awesome"
              disabled={!isOnline}
              checked={pcSettings?.live_media_apple_enabled ?? true}
              onChange={(v) => patchSettingsMut.mutate({ live_media_apple_enabled: v })}
              className="!px-1.5"
            />
            <div className="mx-1.5 h-px bg-[var(--pd-hairline)]" />
            <ToggleRow
              title="Music Video Backdrops (yt-dlp)"
              description={
                mediaCacheStats
                  ? mediaCacheStats.ytdlp_available
                    ? 'Optional backdrops via PC yt-dlp (installed)'
                    : 'Optional via PC yt-dlp (not installed on PC)'
                  : 'Optional muted backdrops via local yt-dlp'
              }
              icon="smart_display"
              disabled={!isOnline}
              checked={pcSettings?.live_media_ytdlp_enabled ?? false}
              onChange={(v) => patchSettingsMut.mutate({ live_media_ytdlp_enabled: v })}
              className="!px-1.5"
            />
          </div>

          <div
            style={{ borderTop: '1px solid var(--pd-hairline)' }}
            className="flex items-center justify-between gap-3 pt-3"
          >
            <div className="min-w-0 flex-1">
              <p className="pd-body-sm pd-tabular truncate font-medium text-[var(--pd-ink-1)]">
                Local Media Cache{' '}
                <span className="font-normal text-[var(--pd-ink-2)]">· {cacheStatusText}</span>
              </p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              icon="delete_sweep"
              disabled={!isOnline}
              loading={clearMediaCacheMut.isPending}
              style={{
                borderRadius: 'var(--r-pill)',
                minHeight: '44px',
                height: '44px',
                paddingLeft: '14px',
                paddingRight: '14px',
              }}
              onClick={() => clearMediaCacheMut.mutate()}
            >
              Clear
            </Button>
          </div>
        </Card>
      </div>
    );
  }

  // ── 3. HOME LAYOUT ──
  if (section === 'home') {
    const mobileHomeItems = homeSectionOrder.map((id) => ({
      id,
      label: MOBILE_HOME_SECTION_META[id].label,
      icon: MOBILE_HOME_SECTION_META[id].icon,
    }));

    return (
      <div className="space-y-4 pb-6">
        <Card surface="surface-1" radius="xl" padding="md" className="space-y-5">
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                Recently Added Columns
              </span>
              <Button
                variant="ghost"
                size="sm"
                style={{ minHeight: '44px', height: '44px' }}
                onClick={resetHomeCustomization}
              >
                Reset
              </Button>
            </div>
            <Segmented<'standard' | 'three-col'>
              size="lg"
              fullWidth
              value={homeRecentCols === 'standard' ? 'standard' : 'three-col'}
              onChange={(v) => setHomeRecentCols(v as HomeRecentCols)}
              options={[
                { value: 'standard', label: '2 Columns' },
                { value: 'three-col', label: '3 Columns' },
              ]}
            />
          </div>

          <div style={{ borderTop: '1px solid var(--pd-hairline)' }} className="space-y-2 pt-4">
            <div>
              <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Sections</p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                Drag handle to reorder, toggle to show or hide
              </p>
            </div>
            <HomeLayoutList
              compact
              items={mobileHomeItems}
              hiddenIds={homeSectionHidden}
              onReorder={setHomeSectionOrder}
              onToggleVisible={setHomeSectionVisible}
            />
          </div>
        </Card>
      </div>
    );
  }

  // ── 4. AUDIO & MASTERING ──
  if (section === 'audio') {
    return (
      <div className="space-y-4 pb-6">
        <Card
          surface="surface-1"
          radius="xl"
          padding="md"
          style={
            incognitoListening
              ? { boxShadow: 'inset 0 0 0 1px rgba(148, 163, 184, 0.36)' }
              : undefined
          }
          className="space-y-1"
        >
          <ToggleRow
            title="Incognito Listening"
            description="Pause scrobbling and Stats recording quietly"
            icon="visibility_off"
            checked={incognitoListening}
            onChange={setIncognitoListening}
            className="!px-1.5"
          />
          <div className="mx-1.5 h-px bg-[var(--pd-hairline)]" />
          <ToggleRow
            title="Studio Telemetry"
            description="Show inline bit depth, kHz, and transfer speeds"
            icon="monitoring"
            checked={studioTelemetry}
            onChange={setStudioTelemetry}
            className="!px-1.5"
          />
        </Card>

        <Card surface="surface-1" radius="xl" padding="md" className="space-y-3">
          <div>
            <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
              Mastering &amp; DSP {isOnline ? '' : '(PC offline)'}
            </p>
            <p className="pd-caption text-[var(--pd-ink-2)]">
              Synced with your paired desktop Crate instance
            </p>
          </div>

          <div className="space-y-1">
            <ToggleRow
              title="Prefer 24-Bit Hi-Res"
              description="Rank verified 24-bit FLAC above 16-bit CD rips"
              icon="high_quality"
              disabled={!isOnline}
              checked={pcSettings?.prefer_hires_24bit ?? true}
              onChange={(v) => patchSettingsMut.mutate({ prefer_hires_24bit: v })}
              className="!px-1.5"
            />
            <div className="mx-1.5 h-px bg-[var(--pd-hairline)]" />
            <ToggleRow
              title="Allow Lossy Fallback"
              description="Fall back to 320k MP3 only when zero lossless peers exist"
              icon="music_note"
              disabled={!isOnline}
              checked={pcSettings?.allow_lossy_fallback ?? false}
              onChange={(v) => patchSettingsMut.mutate({ allow_lossy_fallback: v })}
              className="!px-1.5"
            />
            <div className="mx-1.5 h-px bg-[var(--pd-hairline)]" />
            <ToggleRow
              title="Manual Source Selection"
              description="Always open the Soulseek picker before downloading"
              icon="tune"
              disabled={!isOnline}
              checked={pcSettings?.manual_source_selection ?? false}
              onChange={(v) => patchSettingsMut.mutate({ manual_source_selection: v })}
              className="!px-1.5"
            />
            <div className="mx-1.5 h-px bg-[var(--pd-hairline)]" />
            <div className="space-y-3 px-1.5 pt-3">
              <div>
                <p className="pd-body-sm font-medium text-[var(--pd-ink-1)]">
                  FFT Forensics Strictness
                </p>
                <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                  Smart allows warm vintage masters; Strict flags any shelf below 19 kHz
                </p>
              </div>
              <Segmented<'smart' | 'strict'>
                size="lg"
                fullWidth
                value={pcSettings?.forensics_mode ?? 'smart'}
                onChange={(v) => {
                  if (!isOnline) return;
                  patchSettingsMut.mutate({ forensics_mode: v });
                }}
                options={[
                  { value: 'smart', label: 'Smart' },
                  { value: 'strict', label: 'Strict' },
                ]}
              />
            </div>
          </div>
        </Card>
      </div>
    );
  }

  // ── 5. ABOUT & UPDATES ──
  return (
    <div className="space-y-4 pb-6">
      <Card surface="surface-1" radius="xl" padding="md" className="space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
              Crate Android{' '}
              <span className="pd-tabular text-[var(--pd-accent)]">v{APP_VERSION}</span>
            </p>
            <p className="pd-caption text-[var(--pd-ink-2)]">
              {androidUpdate
                ? `v${androidUpdate.version} available on GitHub`
                : androidError
                  ? androidError
                  : 'Up to date'}
            </p>
          </div>
          <Button
            variant="secondary"
            size="lg"
            icon="refresh"
            loading={androidChecking}
            onClick={() => void checkAndroid(true)}
          >
            Check
          </Button>
        </div>

        <div style={{ borderTop: '1px solid var(--pd-hairline)' }} className="pt-2">
          <ToggleRow
            title="Auto-check updates on launch"
            icon="system_update"
            checked={autoCheckUpdates}
            onChange={setAutoCheckUpdates}
            className="!px-1.5"
          />
        </div>

        {androidUpdate && (
          <a
            href={androidUpdate.apkUrl}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              height: 'var(--pd-h-lg)',
              borderRadius: 'var(--r-pill)',
              backgroundColor: 'var(--pd-accent)',
              color: 'var(--pd-accent-ink)',
            }}
            className="pd-press pd-body-sm flex w-full items-center justify-center gap-1.5 font-medium"
          >
            <Icon name="download" size={20} /> Download &amp; Install v{androidUpdate.version}
          </a>
        )}

        <div style={{ borderTop: '1px solid var(--pd-hairline)' }} className="space-y-2.5 pt-3">
          <Button
            variant="secondary"
            size="lg"
            icon="content_copy"
            fullWidth
            disabled={!isOnline}
            loading={copyDiagnosticsMut.isPending}
            onClick={() => copyDiagnosticsMut.mutate()}
          >
            Copy Diagnostic Report
          </Button>
          <Button
            variant="secondary"
            size="lg"
            icon="help"
            fullWidth
            onClick={() => {
              onExitSettings();
              startTour(0);
            }}
          >
            Replay Quick Tour
          </Button>
        </div>
      </Card>

      <Card surface="surface-1" radius="xl" padding="md" className="space-y-3">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <h2 className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">What&apos;s New</h2>
            <p className="pd-caption text-[var(--pd-ink-2)]">
              Release highlights across Crate versions
            </p>
          </div>
          <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">v{APP_VERSION}</span>
        </div>

        <div className="divide-y divide-[var(--pd-hairline)]">
          {CHANGELOG_RELEASES.map((rel, index) => {
            const isLatest = index === 0;
            const expanded = expandedReleases.has(rel.version);
            return (
              <div key={rel.version} className="py-2 first:pt-0 last:pb-0">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => toggleReleaseExpanded(rel.version)}
                  className="flex min-h-[48px] w-full items-center justify-between gap-2 py-1 text-left"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Badge tone={isLatest ? 'accent' : 'neutral'}>v{rel.version}</Badge>
                    <span className="pd-body-sm min-w-0 truncate font-semibold text-[var(--pd-ink-1)]">
                      {rel.headline}
                    </span>
                  </div>
                  <Icon
                    name="expand_more"
                    size={20}
                    className={`shrink-0 text-[var(--pd-ink-3)] transition-transform duration-200 ${
                      expanded ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {expanded && (
                  <div className="mt-2 space-y-3 pb-2">
                    <p className="pd-caption text-[var(--pd-ink-2)]">{rel.summary}</p>
                    <div className="space-y-2.5">
                      {rel.sections.map((sec) => (
                        <div key={sec.category} className="space-y-1.5">
                          <Badge tone={mobileChangelogCategoryTone(sec.category)}>
                            {sec.category}
                          </Badge>
                          <ul className="space-y-1 pl-0.5">
                            {sec.items.map((item, idx) => (
                              <li
                                key={idx}
                                className="pd-caption flex items-start gap-2 text-[var(--pd-ink-1)]"
                              >
                                <span
                                  style={{ backgroundColor: 'var(--pd-accent)' }}
                                  className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full opacity-80"
                                />
                                <span>{item}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}

export function MobileFixMatchSheet({
  open,
  onClose,
  kind,
  artist,
  album,
  initialUrl,
}: FixMatchTarget & {
  open: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const [urlValue, setUrlValue] = useState(initialUrl ?? '');
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setUrlValue(initialUrl ?? '');
      setTouched(false);
      setServerError(null);
    }
  }, [open, initialUrl, artist, album, kind]);

  const validation = validateAppleMusicUrl(urlValue, kind);
  const showInlineError = Boolean(
    serverError || ((touched || urlValue.trim().length > 0) && !validation.valid),
  );
  const errorText = serverError ?? (showInlineError ? validation.error : null);
  const entityLabel = kind === 'album' && album ? `${artist} · ${album}` : artist;

  const saveMut = useMutation({
    mutationFn: () =>
      api.saveCatalogOverride({
        kind,
        artist,
        album: kind === 'album' ? (album ?? null) : null,
        apple_music_url: validation.normalizedUrl ?? urlValue.trim(),
      }),
    onSuccess: () => {
      invalidateCatalogOverrideQueries(qc, kind);
      pushToast({
        title: 'Apple Music match saved',
        subtitle: entityLabel,
        tone: 'success',
      });
      onClose();
    },
    onError: (err) => {
      setServerError(extractApiErrorMessage(err));
    },
  });

  const resetMut = useMutation({
    mutationFn: () =>
      api.deleteCatalogOverride({
        kind,
        artist,
        album: kind === 'album' ? (album ?? null) : null,
      }),
    onSuccess: (res) => {
      invalidateCatalogOverrideQueries(qc, kind);
      pushToast({
        title: res.removed ? 'Match override reset' : 'No custom override was saved',
        subtitle: entityLabel,
        tone: 'default',
      });
      onClose();
    },
    onError: (err) => {
      setServerError(extractApiErrorMessage(err));
    },
  });

  const busy = saveMut.isPending || resetMut.isPending;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setServerError(null);
    if (!validation.valid || busy) return;
    saveMut.mutate();
  };

  return (
    <MobileSheet
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title="Fix Match / Apple Music Link"
      subtitle={entityLabel}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <p className="pd-body-sm text-[var(--pd-ink-2)]">
          {kind === 'artist'
            ? 'Paste an Apple Music artist link to lock discography matching and animated artist artwork.'
            : 'Paste an Apple Music album link to lock catalog metadata and animated cover artwork.'}
        </p>

        <div className="space-y-1.5">
          <label
            htmlFor="mobile-fix-match-apple-url"
            className="pd-caption block font-medium text-[var(--pd-ink-1)]"
          >
            Apple Music Link
          </label>
          <Input
            id="mobile-fix-match-apple-url"
            size="lg"
            icon="link"
            type="url"
            autoComplete="off"
            spellCheck={false}
            placeholder={
              kind === 'artist'
                ? 'https://music.apple.com/us/artist/...'
                : 'https://music.apple.com/us/album/...'
            }
            value={urlValue}
            error={Boolean(errorText)}
            disabled={busy}
            onChange={(e) => {
              setUrlValue(e.target.value);
              if (serverError) setServerError(null);
            }}
            onBlur={() => setTouched(true)}
          />
          {errorText ? (
            <p role="alert" className="pd-caption text-[var(--pd-err)]">
              {errorText}
            </p>
          ) : (
            <p className="pd-caption text-[var(--pd-ink-3)]">
              Example: https://music.apple.com/us/{kind}/name/123456789
            </p>
          )}
        </div>

        <div className="space-y-2 pt-1">
          <Button
            type="submit"
            size="lg"
            variant="primary"
            icon="check"
            fullWidth
            loading={saveMut.isPending}
            disabled={busy || !validation.valid}
          >
            Save Match
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="lg"
              variant="secondary"
              icon="restart_alt"
              className="flex-1"
              loading={resetMut.isPending}
              disabled={busy}
              onClick={() => {
                setServerError(null);
                resetMut.mutate();
              }}
            >
              Reset Override
            </Button>
            <Button
              type="button"
              size="lg"
              variant="ghost"
              className="shrink-0"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </Button>
          </div>
        </div>
      </form>
    </MobileSheet>
  );
}
