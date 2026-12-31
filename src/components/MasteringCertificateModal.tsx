import { useEffect, useState } from 'react';
import { create } from 'zustand';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { ForensicsReport } from '../api/types';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { Badge, Button, Card, Modal, Segmented, type BadgeTone } from '../ui';

export interface CertificateTarget {
  localTrackId?: number | null;
  title: string;
  artist?: string;
  album?: string;
  peerSource?: string | null;
  approveJobId?: string | null;
  masterCeiling?: string | null;
  masterCeilingSource?: string | null;
  onPickSource?: () => void;
  onDismiss?: () => void;
  report: ForensicsReport;
}

interface CertModalState {
  target: CertificateTarget | null;
  loading: boolean;
  error: string | null;
  openFromReport: (target: CertificateTarget) => void;
  openForLocalTrack: (opts: {
    localTrackId: number;
    title: string;
    artist?: string;
    album?: string;
    existingAuditJson?: string | null;
    peerSource?: string | null;
    masterCeiling?: string | null;
    masterCeilingSource?: string | null;
    onPickSource?: () => void;
    onDismiss?: () => void;
  }) => Promise<void>;
  close: () => void;
}

export const useCertificateModalStore = create<CertModalState>((set) => ({
  target: null,
  loading: false,
  error: null,
  openFromReport: (target) => set({ target, loading: false, error: null }),
  openForLocalTrack: async ({
    localTrackId,
    title,
    artist,
    album,
    existingAuditJson,
    peerSource,
    masterCeiling,
    masterCeilingSource,
    onPickSource,
    onDismiss,
  }) => {
    if (existingAuditJson) {
      try {
        const parsed = JSON.parse(existingAuditJson) as ForensicsReport;
        set({
          target: {
            localTrackId,
            title,
            artist,
            album,
            peerSource,
            masterCeiling,
            masterCeilingSource,
            onPickSource,
            onDismiss,
            report: parsed,
          },
          loading: false,
          error: null,
        });
        return;
      } catch {
        // re-audit if cached JSON malformed
      }
    }
    set({
      target: {
        localTrackId,
        title,
        artist,
        album,
        peerSource,
        masterCeiling,
        masterCeilingSource,
        onPickSource,
        onDismiss,
        report: {
          verdict: 'Pass',
          reason: null,
          codec: 'flac',
          bit_depth: null,
          sample_rate: null,
          md5_valid: null,
          zero_padded_ratio: null,
          detected_cutoff_hz: null,
          cliff_drop_db: null,
          upper_floor_db: null,
          spectrum_bins_db: [],
          max_freq_hz: 22050,
        },
      },
      loading: true,
      error: null,
    });
    try {
      const res = await api.auditLocalTrack(localTrackId);
      set({
        target: {
          localTrackId,
          title,
          artist,
          album,
          peerSource,
          masterCeiling: res.track?.master_ceiling ?? masterCeiling,
          masterCeilingSource: res.track?.master_ceiling_source ?? masterCeilingSource,
          onPickSource,
          onDismiss,
          report: res.report,
        },
        loading: false,
        error: null,
      });
    } catch (err) {
      set({ loading: false, error: (err as Error).message });
    }
  },
  close: () => set({ target: null, loading: false, error: null }),
}));

export function MasteringCertificateModal() {
  const qc = useQueryClient();
  const { target, loading, error, close } = useCertificateModalStore();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const [cutoffZoom, setCutoffZoom] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    setHoverIdx(null);
    setCutoffZoom(false);
  }, [target]);

  const approveMut = useMutation({
    mutationFn: (jobId: string) => api.approveSuspectJob(jobId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['downloads'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
      pushToast({
        title: 'Suspect track approved & imported',
        subtitle: target
          ? `${target.artist ? `${target.artist} — ` : ''}${target.title}`
          : undefined,
      });
      close();
    },
  });

  const lockBestMut = useMutation({
    mutationFn: (trackId: number) => api.lockTrackBestAvailable(trackId, 'confirmed_best'),
    onSuccess: (res) => {
      useCertificateModalStore.setState((s) =>
        s.target
          ? {
              target: {
                ...s.target,
                masterCeiling: res.master_ceiling,
                masterCeilingSource: res.master_ceiling_source,
              },
            }
          : s,
      );
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      pushToast({
        title: 'Marked as Best Available',
        subtitle: target ? `${target.title} will stay quiet in upgrade checks` : undefined,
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
      useCertificateModalStore.setState((s) =>
        s.target
          ? {
              target: {
                ...s.target,
                masterCeiling: null,
                masterCeilingSource: null,
              },
            }
          : s,
      );
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      pushToast({
        title: 'Unlocked upgrade checks',
        subtitle: target ? `${target.title} can be upgraded again` : undefined,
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

  if (!target) return null;

  const isCeilingLocked =
    target.masterCeiling === 'confirmed_best' || target.masterCeiling === 'lossy_best';
  const ceilingBadgeLabel =
    target.masterCeiling === 'lossy_best' ? 'Swarm Ceiling' : 'Best Available';

  const { report } = target;
  const bins = report.spectrum_bins_db.length ? report.spectrum_bins_db : [-110];
  const width = 640;
  const height = 228;
  const padL = 42;
  const padB = 26;
  const padT = 16;
  const padR = 14;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const maxFreqHz = Math.max(1000, report.max_freq_hz || 22050);
  const isHiResBand = maxFreqHz > 25000;
  const viewMinHz = cutoffZoom ? (isHiResBand ? 16000 : 12000) : 0;
  const viewMaxHz = cutoffZoom
    ? Math.min(maxFreqHz, isHiResBand ? 48000 : 24000)
    : maxFreqHz;
  const spanHz = Math.max(1000, viewMaxHz - viewMinHz);

  const startBin = Math.max(0, Math.floor((viewMinHz / maxFreqHz) * Math.max(0, bins.length - 1)));
  const endBin = Math.min(
    bins.length - 1,
    Math.max(startBin + 1, Math.ceil((viewMaxHz / maxFreqHz) * Math.max(0, bins.length - 1))),
  );
  const viewBins = bins.slice(startBin, endBin + 1);

  const dbToY = (db: number) => {
    const clamped = Math.max(-110, Math.min(0, db));
    return padT + (-clamped / 110) * plotH;
  };
  const freqToX = (hz: number) => padL + ((hz - viewMinHz) / spanHz) * plotW;

  const points = viewBins
    .map((db, i) => {
      const freqHz = ((startBin + i) / Math.max(1, bins.length - 1)) * maxFreqHz;
      const x = freqToX(Math.max(viewMinHz, Math.min(viewMaxHz, freqHz)));
      const y = dbToY(db);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');

  const areaPoints =
    viewBins.length > 0
      ? `${padL},${padT + plotH} ${points} ${padL + plotW},${padT + plotH}`
      : '';

  const cutoffX =
    report.detected_cutoff_hz &&
    report.detected_cutoff_hz >= viewMinHz &&
    report.detected_cutoff_hz <= viewMaxHz
      ? freqToX(report.detected_cutoff_hz)
      : null;

  const refMarkers = [16000, 20000, 22050, ...(isHiResBand ? [24000, 44100] : [])].filter(
    (hz) => hz > viewMinHz + 300 && hz < viewMaxHz - 300,
  );

  const hoverPoint =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < viewBins.length
      ? (() => {
          const freqHz = ((startBin + hoverIdx) / Math.max(1, bins.length - 1)) * maxFreqHz;
          const db = viewBins[hoverIdx];
          return {
            freqHz,
            db,
            x: freqToX(Math.max(viewMinHz, Math.min(viewMaxHz, freqHz))),
            y: dbToY(db),
          };
        })()
      : null;

  const isHiRes =
    report.verdict === 'Pass' &&
    ((report.bit_depth ?? 16) >= 24 || (report.sample_rate ?? 44100) > 48000);

  const verdictTone: BadgeTone =
    report.verdict === 'Fail'
      ? 'err'
      : report.verdict === 'Suspect'
        ? 'warn'
        : isHiRes
          ? 'hires'
          : 'ok';

  const verdictLabel = loading
    ? 'Measuring…'
    : report.verdict === 'Pass'
      ? isHiRes
        ? '24-Bit Hi-Res Master'
        : 'Verified Lossless'
      : report.verdict;

  const handleClose = () => {
    qc.invalidateQueries({ queryKey: ['audit'] });
    qc.invalidateQueries({ queryKey: ['library'] });
    close();
  };

  return (
    <Modal
      open
      onClose={handleClose}
      title={target.title}
      subtitle={[target.artist, target.album].filter(Boolean).join(' — ') || 'Mastering Certificate'}
      maxWidth="lg"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={verdictTone} icon="verified">
              {verdictLabel}
            </Badge>
            {isCeilingLocked && (
              <Badge tone="neutral" icon="lock">
                {ceilingBadgeLabel}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {target.localTrackId != null && !loading && (
              isCeilingLocked ? (
                <Button
                  size="md"
                  variant="ghost"
                  icon="lock_open"
                  loading={unlockBestMut.isPending}
                  onClick={() => unlockBestMut.mutate(target.localTrackId!)}
                >
                  Unlock Upgrade Checks
                </Button>
              ) : (
                <Button
                  size="md"
                  variant="secondary"
                  icon="lock"
                  loading={lockBestMut.isPending}
                  onClick={() => lockBestMut.mutate(target.localTrackId!)}
                >
                  Mark as Best Available
                </Button>
              )
            )}
            {target.onDismiss && !loading && (
              <Button
                size="md"
                variant="ghost"
                icon="check_circle"
                onClick={() => {
                  target.onDismiss?.();
                  close();
                }}
              >
                Mark Verified
              </Button>
            )}
            {target.onPickSource && !loading && (
              <Button
                size="md"
                variant="secondary"
                icon="tune"
                onClick={() => {
                  const pick = target.onPickSource;
                  close();
                  pick?.();
                }}
              >
                Pick Source
              </Button>
            )}
            {target.approveJobId && !loading && (
              <Button
                size="md"
                variant="primary"
                icon="check_circle"
                loading={approveMut.isPending}
                onClick={() => approveMut.mutate(target.approveJobId!)}
              >
                Approve &amp; Import
              </Button>
            )}
            <Button size="md" variant="secondary" onClick={handleClose}>
              Close
            </Button>
          </div>
        </div>
      }
    >
      {loading ? (
        <div className="pd-body-sm py-14 text-center text-[var(--pd-ink-2)]">
          Running FFT spectral cutoff &amp; 24-bit LSB integrity audit…
        </div>
      ) : error ? (
        <Card padding="md" surface="surface-1">
          <p className="selectable pd-body-sm text-[var(--pd-err)]">DSP audit error: {error}</p>
        </Card>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <Card padding="sm" surface="surface-1">
              <p className="pd-caption text-[var(--pd-ink-3)]">Format</p>
              <p className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ink-1)]">
                {report.codec.toUpperCase()} {report.bit_depth ?? '?'}-bit /{' '}
                {report.sample_rate ? `${(report.sample_rate / 1000).toFixed(1)} kHz` : '?'}
              </p>
            </Card>
            <Card padding="sm" surface="surface-1">
              <p className="pd-caption text-[var(--pd-ink-3)]">Spectral Cutoff</p>
              <p className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ink-1)]">
                {report.detected_cutoff_hz
                  ? `${(report.detected_cutoff_hz / 1000).toFixed(1)} kHz (${report.cliff_drop_db?.toFixed(0) ?? '?'} dB)`
                  : 'Full Band'}
              </p>
            </Card>
            <Card padding="sm" surface="surface-1">
              <p className="pd-caption text-[var(--pd-ink-3)]">Integrity / LSB</p>
              <p className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ink-1)]">
                {report.integrity_status === 'md5_mismatch'
                  ? 'MD5 Mismatch'
                  : report.integrity_status === 'corrupt'
                    ? 'Corrupt CRC'
                    : report.integrity_status === 'truncated'
                      ? 'Truncated'
                      : report.integrity_status === 'no_md5_crc_ok'
                        ? 'CRC OK (No MD5)'
                        : report.md5_valid === null
                          ? report.integrity_status === 'ok'
                            ? 'Decode OK'
                            : 'N/A'
                          : report.md5_valid
                            ? 'MD5 OK'
                            : 'MD5 Fail'}
                {report.zero_padded_ratio !== null
                  ? ` · ${(report.zero_padded_ratio * 100).toFixed(1)}% Z`
                  : ''}
              </p>
            </Card>
            <Card padding="sm" surface="surface-1">
              <p className="pd-caption text-[var(--pd-ink-3)]">Source</p>
              <p className="selectable pd-body-sm mt-0.5 truncate font-semibold text-[var(--pd-ink-1)]">
                {target.peerSource || 'Local Library'}
              </p>
            </Card>
          </div>

          {(report.lufs != null ||
            report.true_peak_db != null ||
            report.dr_score != null ||
            report.fake_24bit ||
            report.upsampled ||
            report.soft_high_end) && (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <Card padding="sm" surface="surface-1">
                <p className="pd-caption text-[var(--pd-ink-3)]">Loudness</p>
                <p className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ink-1)]">
                  {report.lufs != null ? `${report.lufs.toFixed(1)} LUFS` : '—'}
                </p>
              </Card>
              <Card padding="sm" surface="surface-1">
                <p className="pd-caption text-[var(--pd-ink-3)]">True Peak</p>
                <p
                  className={`pd-body-sm pd-tabular mt-0.5 font-semibold ${
                    report.clipping_detected ? 'text-[var(--pd-warn)]' : 'text-[var(--pd-ink-1)]'
                  }`}
                >
                  {report.true_peak_db != null ? `${report.true_peak_db.toFixed(2)} dBTP` : '—'}
                  {report.clipping_detected ? ' · Clip' : ''}
                </p>
              </Card>
              <Card padding="sm" surface="surface-1">
                <p className="pd-caption text-[var(--pd-ink-3)]">Dynamic Range</p>
                <p className="pd-body-sm pd-tabular mt-0.5 font-semibold text-[var(--pd-ink-1)]">
                  {report.dr_score != null ? `DR${Math.round(report.dr_score)}` : '—'}
                  {report.lra != null ? ` · LRA ${report.lra.toFixed(1)}` : ''}
                </p>
              </Card>
              <Card padding="sm" surface="surface-1">
                <p className="pd-caption text-[var(--pd-ink-3)]">Audit Notes</p>
                <p className="pd-body-sm mt-0.5 font-semibold text-[var(--pd-ink-1)]">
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

          {report.reason && (
            <Card padding="sm" surface="surface-1">
              <p className="pd-caption text-[var(--pd-ink-1)]">
                <span
                  className={
                    report.verdict === 'Pass'
                      ? 'font-semibold text-[var(--pd-ok)]'
                      : 'font-semibold text-[var(--pd-warn)]'
                  }
                >
                  Note:{' '}
                </span>
                {report.reason}
              </p>
            </Card>
          )}

          <Card padding="sm" surface="surface-2">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
              <Segmented<'full' | 'zoom'>
                size="sm"
                value={cutoffZoom ? 'zoom' : 'full'}
                onChange={(v) => {
                  setCutoffZoom(v === 'zoom');
                  setHoverIdx(null);
                }}
                options={[
                  { value: 'full', label: 'Full Band' },
                  { value: 'zoom', label: isHiResBand ? '16–48 kHz' : '12–24 kHz' },
                ]}
              />
              <span className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                {hoverPoint
                  ? `${(hoverPoint.freqHz / 1000).toFixed(2)} kHz · ${hoverPoint.db.toFixed(1)} dBFS`
                  : 'Hover curve to inspect frequency & floor'}
              </span>
            </div>

            <svg
              viewBox={`0 0 ${width} ${height}`}
              className="w-full cursor-crosshair select-none"
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                if (!rect.width || viewBins.length < 2) return;
                const svgX = ((e.clientX - rect.left) / rect.width) * width;
                const rel = Math.max(0, Math.min(1, (svgX - padL) / plotW));
                setHoverIdx(Math.round(rel * (viewBins.length - 1)));
              }}
              onMouseLeave={() => setHoverIdx(null)}
            >
              {[-20, -40, -60, -80, -100].map((db) => {
                const y = dbToY(db);
                return (
                  <g key={db}>
                    <line
                      x1={padL}
                      y1={y}
                      x2={padL + plotW}
                      y2={y}
                      stroke="var(--pd-hairline)"
                    />
                    <text x={4} y={y + 3} fill="var(--pd-ink-3)" fontSize="10">
                      {db}dB
                    </text>
                  </g>
                );
              })}
              {(() => {
                let lastLabelX = -Infinity;
                return refMarkers.map((hz) => {
                  const rx = freqToX(hz);
                  const label = hz === 22050 ? '22.05k' : `${(hz / 1000).toFixed(0)}k`;
                  const collidesPrev = rx - lastLabelX < 40;
                  const collidesCutoff = cutoffX !== null && Math.abs(rx - cutoffX) < 42;
                  const showLabel = !collidesPrev && !collidesCutoff && rx < width - 34;
                  if (showLabel) lastLabelX = rx;
                  return (
                    <g key={hz}>
                      <line
                        x1={rx}
                        y1={padT}
                        x2={rx}
                        y2={padT + plotH}
                        stroke="var(--pd-hires)"
                        strokeOpacity="0.35"
                        strokeDasharray="2 3"
                        strokeWidth="1"
                      />
                      {showLabel && (
                        <text x={rx + 3} y={padT + plotH - 6} fill="var(--pd-hires)" fontSize="9">
                          {label}
                        </text>
                      )}
                    </g>
                  );
                });
              })()}
              <polygon
                points={areaPoints}
                fill={isHiRes ? 'var(--pd-hires)' : 'var(--pd-ink-1)'}
                fillOpacity="0.14"
              />
              <polyline
                fill="none"
                stroke={isHiRes ? 'var(--pd-hires)' : 'var(--pd-ink-1)'}
                strokeWidth="1.75"
                points={points}
              />
              {cutoffX !== null && (() => {
                const anchorEnd = cutoffX > width - 124;
                return (
                  <g>
                    <line
                      x1={cutoffX}
                      y1={padT}
                      x2={cutoffX}
                      y2={padT + plotH}
                      stroke="var(--pd-accent)"
                      strokeDasharray="4 4"
                      strokeWidth="1.5"
                    />
                    <text
                      x={anchorEnd ? cutoffX - 5 : cutoffX + 5}
                      y={padT - 4}
                      textAnchor={anchorEnd ? 'end' : 'start'}
                      fill="var(--pd-accent)"
                      fontSize="10"
                      fontWeight="600"
                    >
                      Cutoff {((report.detected_cutoff_hz ?? 0) / 1000).toFixed(1)} kHz
                    </text>
                  </g>
                );
              })()}
              {hoverPoint && (
                <g>
                  <line
                    x1={hoverPoint.x}
                    y1={padT}
                    x2={hoverPoint.x}
                    y2={padT + plotH}
                    stroke="var(--pd-ink-2)"
                    strokeOpacity="0.5"
                    strokeWidth="1"
                  />
                  <circle
                    cx={hoverPoint.x}
                    cy={hoverPoint.y}
                    r="4"
                    fill="var(--pd-accent)"
                    stroke="var(--pd-ink-1)"
                    strokeWidth="1.5"
                  />
                </g>
              )}
              {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                const x = padL + frac * plotW;
                const khz = ((viewMinHz + spanHz * frac) / 1000).toFixed(1);
                return (
                  <text key={frac} x={x - 10} y={height - 6} fill="var(--pd-ink-3)" fontSize="10">
                    {khz}k
                  </text>
                );
              })}
            </svg>
          </Card>
        </div>
      )}
    </Modal>
  );
}
