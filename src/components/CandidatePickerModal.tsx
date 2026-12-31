import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { DownloadJob, SoulseekCandidate } from '../api/types';
import { useCandidatePickerStore } from '../state/candidatePicker';
import { useUiPrefsStore } from '../state/uiPrefs';
import { Badge, Button, Card, EmptyState, Modal, SearchInput, Skeleton } from '../ui';

function fmtBytes(n: number): string {
  if (!n || n <= 0) return '—';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / 1024).toFixed(0)} KB`;
}

function fmtSpeed(bps: number): string {
  if (!bps || bps <= 0) return '0 KB/s';
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${(bps / 1024).toFixed(0)} KB/s`;
}

function fmtSec(s?: number | null): string {
  if (!s || s <= 0) return '—';
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;
}

export function sanitizeSoulseekQuery(q: string): string {
  return q
    .replace(/[\(\[][^)\]]*[\)\]]/g, ' ')
    .replace(/['’`"“”]/g, '')
    .replace(/[,?!;:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildBroaderQueryChips(job: DownloadJob): string[] {
  const artistClean = sanitizeSoulseekQuery(job.target_artist);
  const trackClean = sanitizeSoulseekQuery(job.target_track);
  const albumClean = sanitizeSoulseekQuery(job.target_album);
  const artistWords = artistClean.split(' ').filter(Boolean);
  const chips: string[] = [];

  if (artistClean && trackClean && !artistClean.toLowerCase().includes('soulseek direct')) {
    chips.push(`${artistClean} ${trackClean}`);
  }
  if (trackClean) chips.push(trackClean);
  if (artistWords.length >= 2 && trackClean) {
    const lastMeaningful = [...artistWords]
      .reverse()
      .find((w) => w.length >= 4 && !['feat', 'with', 'the', 'and'].includes(w.toLowerCase()));
    if (lastMeaningful) chips.push(`${lastMeaningful} ${trackClean}`);
  }
  if (albumClean && albumClean.toLowerCase() !== trackClean.toLowerCase()) {
    chips.push(albumClean);
  }
  return Array.from(new Set(chips));
}

function CandidatePickerContent({
  job,
  closePicker,
}: {
  job: DownloadJob;
  closePicker: () => void;
}) {
  const qc = useQueryClient();
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);

  const defaultQuery = sanitizeSoulseekQuery(
    job.target_artist.toLowerCase() === 'soulseek direct'
      ? job.target_track
      : `${job.target_artist} ${job.target_track}`,
  );
  const [input, setInput] = useState(defaultQuery);
  const [activeQuery, setActiveQuery] = useState('');
  const [refreshNonce, setRefreshNonce] = useState(0);

  const { data, isFetching, isError, error, refetch } = useQuery({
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
      closePicker();
    },
  });

  const broaderChips = useMemo(() => buildBroaderQueryChips(job), [job]);
  const candidates = data?.candidates ?? [];

  const triggerQuery = (q: string) => {
    const clean = sanitizeSoulseekQuery(q) || q.trim();
    setInput(clean);
    setActiveQuery(clean);
    setRefreshNonce((n) => n + 1);
  };

  return (
    <Modal
      open
      onClose={closePicker}
      title={job.target_track}
      subtitle={`${job.target_artist}${job.target_album ? ` · ${job.target_album}` : ''}${
        job.target_duration_ms ? ` · Target ${fmtSec(Math.round(job.target_duration_ms / 1000))}` : ''
      }`}
      maxWidth="lg"
    >
      <div className="space-y-4">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            triggerQuery(input);
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <div className="min-w-[200px] flex-1">
            <SearchInput
              size="md"
              value={input}
              onValueChange={setInput}
              placeholder="Edit Soulseek search query…"
            />
          </div>
          <Button
            type="submit"
            size="md"
            variant="primary"
            icon="search"
            loading={isFetching}
            disabled={input.trim().length < 2}
          >
            Search
          </Button>
          <Button
            type="button"
            size="md"
            variant="secondary"
            icon="refresh"
            disabled={isFetching}
            onClick={() => {
              setActiveQuery('');
              setRefreshNonce((n) => n + 1);
            }}
          >
            Refresh
          </Button>
        </form>

        <div className="pd-caption pd-tabular flex flex-wrap items-center justify-between gap-2 text-[var(--pd-ink-2)]">
          {studioTelemetry ? (
            <span>
              Swarm ceiling:{' '}
              <strong className="text-[var(--pd-hires)]">
                {data?.swarm_ceiling_label ?? (isFetching ? 'Scanning peers…' : '—')}
              </strong>
            </span>
          ) : (
            <span>
              {isFetching ? 'Searching available sources…' : 'Available sources'}
            </span>
          )}
          <span>
            {isFetching
              ? 'Searching…'
              : `${candidates.length} ${candidates.length === 1 ? 'source' : 'sources'}${data?.from_cache ? ' (saved)' : ''}`}
          </span>
        </div>

        {(isError || selectMut.error) ? (
          <Card padding="md" surface="surface-1">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="pd-body-sm font-medium text-[var(--pd-err)]">
                  Could not load Soulseek sources
                </p>
                <p className="selectable pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                  {((error || selectMut.error) as Error)?.message || 'The search request failed.'}
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                icon="refresh"
                loading={isFetching}
                onClick={() => void refetch()}
              >
                Retry
              </Button>
            </div>
          </Card>
        ) : isFetching && candidates.length === 0 ? (
          <Card padding="none" surface="surface-1" className="overflow-hidden">
            {Array.from({ length: 4 }).map((_, idx) => (
              <div key={idx}>
                {idx > 0 && <div aria-hidden="true" className="mx-4 h-px bg-[var(--pd-hairline)]" />}
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1 space-y-2">
                    <Skeleton className="h-4 w-3/5" radius="sm" />
                    <Skeleton className="h-3 w-2/5" radius="sm" />
                  </div>
                  <Skeleton className="h-8 w-20 shrink-0" radius="pill" />
                </div>
              </div>
            ))}
          </Card>
        ) : candidates.length === 0 ? (
          <EmptyState
            icon="search_off"
            title={`No candidates matched "${activeQuery || input}"`}
            description="Soulseek matches all words strictly. Try dropping extra words or punctuation."
            action={
              broaderChips.length > 0 ? (
                <div className="flex flex-wrap justify-center gap-2">
                  {broaderChips.map((chip) => (
                    <Button
                      key={chip}
                      size="sm"
                      variant="secondary"
                      icon="search"
                      onClick={() => triggerQuery(chip)}
                    >
                      Try &ldquo;{chip}&rdquo;
                    </Button>
                  ))}
                </div>
              ) : undefined
            }
          />
        ) : (
          <Card padding="none" surface="surface-1" className="overflow-hidden">
            <div>
              {candidates.map((c, idx) => {
                const fileBase = c.filename.split(/[\\/]/).pop() ?? c.filename;
                const folderHint = c.directory.split(/[\\/]/).slice(-2).join(' / ');
                const isCurrent =
                  job.chosen_peer === c.username && job.chosen_remote_path === c.filename;
                const isLossless = !c.is_lossy;

                return (
                  <div key={`${c.username}-${c.filename}-${idx}`}>
                    {idx > 0 && (
                      <div aria-hidden="true" className="mx-4 h-px bg-[var(--pd-hairline)]" />
                    )}
                    <div
                      style={{
                        backgroundColor: isCurrent
                          ? 'color-mix(in srgb, var(--pd-accent) 10%, transparent)'
                          : undefined,
                      }}
                      className="flex flex-wrap items-center gap-3 px-4 py-3 transition-colors hover:bg-[var(--pd-surface-3)]/50"
                    >
                      <div className="min-w-[200px] flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <p className="pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                            {fileBase}
                          </p>
                          {!studioTelemetry && (
                            <Badge tone={isLossless ? 'ok' : 'neutral'}>
                              {isLossless ? 'Lossless' : 'Lossy'}
                            </Badge>
                          )}
                          {c.is_outlier_suspect && (
                            <Badge tone="warn" icon="warning">
                              Outlier
                            </Badge>
                          )}
                          {c.peer_on_cooldown && (
                            <Badge tone="err" icon="schedule">
                              Cooldown
                            </Badge>
                          )}
                          {c.artist_match === false && <Badge tone="warn">Artist?</Badge>}
                          {c.is_fallback_match && <Badge tone="neutral">Fallback</Badge>}
                          {isCurrent && <Badge tone="accent">Active</Badge>}
                        </div>
                        {studioTelemetry && folderHint && (
                          <p className="selectable pd-caption truncate text-[var(--pd-ink-3)]">
                            {folderHint}
                          </p>
                        )}
                        {studioTelemetry ? (
                          <div className="pd-caption pd-tabular mt-1 flex flex-wrap items-center gap-2 text-[var(--pd-ink-2)]">
                            <span className="font-semibold text-[var(--pd-ink-1)]">
                              {c.codec.toUpperCase()}
                              {c.bit_depth ? ` ${c.bit_depth}-bit` : ''}
                              {c.sample_rate ? ` / ${(c.sample_rate / 1000).toFixed(1)} kHz` : ''}
                              {c.bitrate_kbps ? ` ${c.bitrate_kbps} kbps` : ''}
                            </span>
                            <span>· {fmtSec(c.duration_sec)}</span>
                            {c.duration_diff_sec != null && c.duration_diff_sec > 10 && (
                              <span className="text-[var(--pd-warn-ink)]">(±{c.duration_diff_sec}s)</span>
                            )}
                            <span>· {fmtBytes(c.size)}</span>
                            <span className="selectable">· {c.username}</span>
                            {c.has_free_slot ? (
                              <span className="text-[var(--pd-ok-ink)]">Free slot</span>
                            ) : (
                              <span className="text-[var(--pd-warn-ink)]">Queue {c.queue_length}</span>
                            )}
                            <span>· {fmtSpeed(c.upload_speed_bps)}</span>
                          </div>
                        ) : (
                          <div className="pd-caption pd-tabular mt-1 flex flex-wrap items-center gap-2 text-[var(--pd-ink-2)]">
                            {c.has_free_slot ? (
                              <span className="text-[var(--pd-ok-ink)]">Free slot</span>
                            ) : (
                              <span className="text-[var(--pd-warn-ink)]">Queued</span>
                            )}
                            {c.duration_sec ? <span>· {fmtSec(c.duration_sec)}</span> : null}
                            <span>· Score {Math.round(c.score)}</span>
                          </div>
                        )}
                      </div>

                      <Button
                        size="sm"
                        variant="secondary"
                        icon="download"
                        loading={selectMut.isPending}
                        onClick={() => selectMut.mutate(c)}
                      >
                        Grab
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>
        )}
      </div>
    </Modal>
  );
}

export function CandidatePickerModal() {
  const { job, closePicker } = useCandidatePickerStore();
  if (!job) return null;
  return <CandidatePickerContent key={job.id} job={job} closePicker={closePicker} />;
}
