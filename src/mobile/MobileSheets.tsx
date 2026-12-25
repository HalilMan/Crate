import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { DownloadJob, ForensicsReport, SoulseekCandidate } from '../api/types';
import { sanitizeSoulseekQuery } from '../components/CandidatePickerModal';
import { formatMediaCacheBytes, useEffectiveReduceMotion } from '../lib/liveMedia';
import { useConnectionStore } from '../state/connection';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { useOfflineQueueStore } from '../state/offlineQueue';
import {
  CURATED_ACCENT_SWATCHES,
  SURFACE_THEMES,
  useUiPrefsStore,
  type HomeRecentCols,
  type HomeSectionId,
  type PdDynamicColorMode,
} from '../state/uiPrefs';
import { APP_VERSION, useUpdaterStore } from '../state/updater';
import {
  Badge,
  Button,
  Card,
  CoverImage,
  Icon,
  IconButton,
  SearchInput,
  Segmented,
  Toggle,
  ToggleRow,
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
  title: string;
  artist?: string;
  album?: string;
  peerSource?: string | null;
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
  if (!cert) return null;
  const { report } = cert;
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
          <Badge
            tone={
              report.verdict === 'Pass' ? 'ok' : report.verdict === 'Suspect' ? 'warn' : 'err'
            }
            icon="verified"
          >
            {report.verdict}
          </Badge>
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
            <p className="pd-caption text-[var(--pd-ink-3)]">FLAC MD5 / LSB</p>
            <p className="pd-body-md mt-0.5 font-medium text-[var(--pd-ink-1)]">
              {report.md5_valid === false
                ? 'Mismatch'
                : report.md5_valid
                  ? 'Verified OK'
                  : 'Checked'}
            </p>
          </Card>
        </div>

        {cert.peerSource && (
          <p className="pd-caption text-[var(--pd-ink-3)]">
            Peer Source: <span className="selectable text-[var(--pd-ink-2)]">{cert.peerSource}</span>
          </p>
        )}
      </div>
    </MobileSheet>
  );
}

export function MobileSettingsPage({
  onClose,
}: {
  onClose: () => void;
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
    studioTelemetry,
    setStudioTelemetry,
    autoCheckUpdates,
    setAutoCheckUpdates,
    reduceMotion,
    setReduceMotion,
    liveCoversInPlayer,
    setLiveCoversInPlayer,
    animatedArtistBanners,
    setAnimatedArtistBanners,
    homeSectionOrder,
    homeSectionHidden,
    homeRecentCols,
    moveHomeSection,
    setHomeSectionVisible,
    setHomeRecentCols,
    resetHomeCustomization,
    startTour,
    openWhatsNew,
  } = useUiPrefsStore();
  const offlineCount = useOfflineQueueStore((s) => s.items.length);
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const { androidChecking, androidUpdate, androidError, checkAndroid } = useUpdaterStore();
  const [repairing, setRepairing] = useState(false);
  const [appIcon, setAppIcon] = useState<MobileAppIconId>(() => readStoredMobileAppIcon());
  const [switchingIcon, setSwitchingIcon] = useState(false);

  useEffect(() => {
    void getMobileAppIcon().then(setAppIcon);
  }, []);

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
    enabled: isOnline,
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

  if (repairing) {
    return (
      <div className="space-y-4 pb-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Update Pairing</h2>
            <p className="pd-caption text-[var(--pd-ink-2)]">Scan QR or enter Caddy URL</p>
          </div>
          <Button variant="ghost" size="md" onClick={() => setRepairing(false)}>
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

  return (
    <div className="space-y-5 pb-4">
      <Card surface="surface-1" radius="xl" padding="md" className="space-y-3">
        <div
          style={{
            borderRadius: 'var(--r-md)',
            backgroundColor: `color-mix(in srgb, ${statusToneColor} 12%, transparent)`,
            border: `1px solid color-mix(in srgb, ${statusToneColor} 26%, transparent)`,
          }}
          className="flex min-h-[52px] items-center justify-between gap-2.5 px-3 py-2"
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
            size="md"
            style={{
              height: '44px',
              minHeight: '44px',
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

        <div className="grid grid-cols-2 gap-2">
          <Button
            variant="primary"
            size="md"
            icon="qr_code_scanner"
            fullWidth
            style={{
              height: 'var(--pd-h-lg)',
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
            size="md"
            icon="link_off"
            fullWidth
            style={{
              height: 'var(--pd-h-lg)',
              paddingLeft: '10px',
              paddingRight: '10px',
              gap: '6px',
            }}
            onClick={() => {
              hapticMedium();
              void clearConnection();
              onClose();
            }}
          >
            Disconnect
          </Button>
        </div>
      </Card>

      {isOnline && (
        <Card surface="surface-1" radius="xl" padding="md" className="space-y-2.5">
          <p className="pd-caption font-semibold text-[var(--pd-ink-2)]">Desktop Controls</p>
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="secondary"
              size="md"
              icon={slskd?.paused_by_user ? 'play_arrow' : 'pause'}
              fullWidth
              style={{
                height: 'var(--pd-h-lg)',
                paddingLeft: '10px',
                paddingRight: '10px',
                gap: '6px',
              }}
              onClick={() => pauseMut.mutate()}
            >
              {slskd?.paused_by_user ? 'Resume' : 'Pause'}
            </Button>
            <Button
              variant="secondary"
              size="md"
              icon="refresh"
              fullWidth
              style={{
                height: 'var(--pd-h-lg)',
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
      )}

      <Card surface="surface-1" radius="xl" padding="md" className="space-y-4">
        <div className="space-y-2">
          <span className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Theme</span>
          <div className="grid grid-cols-2 gap-2">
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
                  className="pd-press flex min-h-[44px] items-center justify-between gap-1.5 px-2.5 text-left"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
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

        <div className="space-y-2">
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
          <div className="space-y-2">
            <span className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
              Accent Swatch
            </span>
            <div className="grid grid-cols-6 gap-2">
              {CURATED_ACCENT_SWATCHES.map((sw) => {
                const selected = accentSwatch === sw.id;
                return (
                  <button
                    key={sw.id}
                    type="button"
                    aria-label={sw.label}
                    aria-pressed={selected}
                    onClick={() => setAccentSwatch(sw.id)}
                    className="pd-press flex h-11 w-full items-center justify-center rounded-full"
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

        <div className="space-y-2.5">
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
                  className="pd-press flex min-h-[78px] flex-col items-center justify-start gap-2 pt-1 text-center cursor-pointer"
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

        <div
          style={{ borderTop: '1px solid var(--pd-hairline)' }}
          className="space-y-1 pt-2"
        >
          <ToggleRow
            title="Studio Telemetry"
            description="Show inline bit depth, kHz, and transfer speeds"
            icon="monitoring"
            checked={studioTelemetry}
            onChange={setStudioTelemetry}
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

        <div
          style={{ borderTop: '1px solid var(--pd-hairline)' }}
          className="pd-caption pd-tabular flex items-center justify-between pt-3 text-[var(--pd-ink-2)]"
        >
          <span>Offline Queue</span>
          <span className="inline-flex items-center gap-1 text-[var(--pd-ink-1)]">
            <Icon name="check" size={16} className="text-[var(--pd-ok)]" />
            {offlineCount} waiting
          </span>
        </div>
      </Card>

      <Card surface="surface-1" radius="xl" padding="md" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Audio &amp; Studio</p>
            <p className="pd-caption text-[var(--pd-ink-2)]">
              Live album covers, artist video banners &amp; media cache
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
          className="space-y-1 pt-2.5"
        >
          <p className="pd-caption px-1.5 font-medium text-[var(--pd-ink-2)]">
            Audio &amp; DSP Preferences {isOnline ? '' : '(PC offline)'}
          </p>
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
          <div className="space-y-2 px-1.5 pt-2">
            <div>
              <p className="pd-body-sm font-medium text-[var(--pd-ink-1)]">
                FFT Forensics Strictness
              </p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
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

        <div
          style={{ borderTop: '1px solid var(--pd-hairline)' }}
          className="space-y-1 pt-2.5"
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
          <div className="min-w-0">
            <p className="pd-body-sm font-medium text-[var(--pd-ink-1)]">Local Media Cache</p>
            <p className="pd-caption pd-tabular truncate text-[var(--pd-ink-2)]">
              {!isOnline
                ? 'Connect to PC to manage cache'
                : mediaCacheStats
                  ? mediaCacheStats.file_count > 0
                    ? `${formatMediaCacheBytes(mediaCacheStats.total_bytes)} · ${mediaCacheStats.file_count} ${mediaCacheStats.file_count === 1 ? 'file' : 'files'}`
                    : 'Empty'
                  : 'Checking…'}
            </p>
          </div>
          <Button
            variant="secondary"
            size="lg"
            icon="delete_sweep"
            disabled={!isOnline}
            loading={clearMediaCacheMut.isPending}
            onClick={() => clearMediaCacheMut.mutate()}
          >
            Clear Media Cache
          </Button>
        </div>
      </Card>

      <Card surface="surface-1" radius="xl" padding="md" className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Home Layout</p>
            <p className="pd-caption text-[var(--pd-ink-2)]">
              Reorder sections &amp; Recently Added columns
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            style={{ minHeight: '44px' }}
            onClick={resetHomeCustomization}
          >
            Reset
          </Button>
        </div>

        <div className="space-y-2">
          <span className="pd-caption font-medium text-[var(--pd-ink-2)]">
            Recently Added Columns
          </span>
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

        <div className="divide-y divide-[var(--pd-hairline)]">
          {homeSectionOrder.map((id: HomeSectionId, idx: number) => {
            const meta: Record<HomeSectionId, { label: string; icon: string }> = {
              highlights: { label: 'Highlights', icon: 'auto_awesome' },
              recent: { label: 'Recently Added', icon: 'album' },
              recommended: { label: 'Recommended For You', icon: 'explore' },
              finish: { label: 'Finish These Records', icon: 'library_add_check' },
              drops: { label: 'New Drops', icon: 'podcasts' },
              imports: { label: 'Recent Imports', icon: 'verified' },
            };
            const info = meta[id];
            const visible = !homeSectionHidden.includes(id);
            return (
              <div
                key={id}
                className="flex min-h-[52px] items-center justify-between gap-2 py-1.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <Icon
                    name={info.icon}
                    size={20}
                    filled={visible}
                    className="shrink-0 text-[var(--pd-ink-2)]"
                  />
                  <span className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                    {info.label}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <IconButton
                    size="lg"
                    variant="ghost"
                    icon="arrow_upward"
                    label={`Move ${info.label} up`}
                    disabled={idx === 0}
                    onClick={() => moveHomeSection(id, -1)}
                  />
                  <IconButton
                    size="lg"
                    variant="ghost"
                    icon="arrow_downward"
                    label={`Move ${info.label} down`}
                    disabled={idx === homeSectionOrder.length - 1}
                    onClick={() => moveHomeSection(id, 1)}
                  />
                  <Toggle
                    checked={visible}
                    onChange={(next) => setHomeSectionVisible(id, next)}
                    aria-label={`Show ${info.label} on Home`}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      <Card surface="surface-1" radius="xl" padding="md" className="space-y-3">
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

        <div style={{ borderTop: '1px solid var(--pd-hairline)' }} className="pt-1.5">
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

        <div
          style={{ borderTop: '1px solid var(--pd-hairline)' }}
          className="grid grid-cols-2 gap-2 pt-2.5"
        >
          <Button
            variant="secondary"
            size="lg"
            fullWidth
            onClick={() => {
              onClose();
              startTour(0);
            }}
          >
            Quick Tour
          </Button>
          <Button
            variant="secondary"
            size="lg"
            fullWidth
            onClick={() => {
              onClose();
              openWhatsNew();
            }}
          >
            What&apos;s New
          </Button>
        </div>
      </Card>
    </div>
  );
}
