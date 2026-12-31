import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { BatchTagsResponse } from '../api/types';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { Badge, Button, Card, Icon, Input, Modal } from '../ui';

export function BatchTagEditModal({
  open,
  onClose,
  trackIds,
  albumIds,
  selectionSummary,
  onApplied,
}: {
  open: boolean;
  onClose: () => void;
  trackIds: number[];
  albumIds: number[];
  selectionSummary: string;
  onApplied?: () => void;
}) {
  const qc = useQueryClient();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);

  const [genre, setGenre] = useState('');
  const [yearStr, setYearStr] = useState('');
  const [albumArtist, setAlbumArtist] = useState('');
  const [preview, setPreview] = useState<BatchTagsResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setGenre('');
      setYearStr('');
      setAlbumArtist('');
      setPreview(null);
      setErrorMsg(null);
    }
  }, [open]);

  const parsedYear = (() => {
    const clean = yearStr.trim();
    if (!clean) return null;
    if (!/^\d{4}$/.test(clean)) return NaN;
    const n = Number(clean);
    return n >= 1000 && n <= 2999 ? n : NaN;
  })();

  const hasValidYear = parsedYear === null || !Number.isNaN(parsedYear);
  const hasAnyField =
    genre.trim().length > 0 ||
    albumArtist.trim().length > 0 ||
    (parsedYear !== null && !Number.isNaN(parsedYear));

  const buildPayload = (dryRun: boolean) => ({
    track_ids: trackIds,
    album_ids: albumIds,
    genre: genre.trim() || null,
    year: parsedYear !== null && !Number.isNaN(parsedYear) ? parsedYear : null,
    album_artist: albumArtist.trim() || null,
    dry_run: dryRun,
  });

  const previewMut = useMutation({
    mutationFn: () => api.batchEditTags(buildPayload(true)),
    onSuccess: (res) => {
      setErrorMsg(null);
      setPreview(res);
    },
    onError: (err) => {
      setErrorMsg((err as Error).message || 'Dry-run preview failed');
    },
  });

  const applyMut = useMutation({
    mutationFn: () => api.batchEditTags(buildPayload(false)),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['audit'] });
      qc.invalidateQueries({ queryKey: ['catalog'] });
      qc.invalidateQueries({ queryKey: ['missing'] });
      qc.invalidateQueries({ queryKey: ['stats'] });
      pushToast({
        title: `Updated tags on ${res.updated_count} ${res.updated_count === 1 ? 'track' : 'tracks'}`,
        subtitle:
          res.failed_count > 0
            ? `${res.failed_count} failed — cover art and lyrics preserved`
            : 'Cover art and .lrc lyrics preserved untouched',
        tone: res.failed_count > 0 ? 'default' : 'success',
      });
      onApplied?.();
      onClose();
    },
    onError: (err) => {
      setErrorMsg((err as Error).message || 'Could not update tags');
    },
  });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Batch Edit Tags"
      subtitle={`${selectionSummary} · Cover art and .lrc lyrics stay untouched.`}
      maxWidth="md"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <Button
            size="md"
            variant="ghost"
            disabled={previewMut.isPending || applyMut.isPending}
            onClick={onClose}
          >
            Cancel
          </Button>
          <div className="flex items-center gap-2">
            <Button
              size="md"
              variant="secondary"
              icon="visibility"
              disabled={!hasAnyField || !hasValidYear || applyMut.isPending}
              loading={previewMut.isPending}
              onClick={() => previewMut.mutate()}
            >
              Dry-Run Preview
            </Button>
            <Button
              size="md"
              variant="primary"
              icon="check"
              disabled={!hasAnyField || !hasValidYear || previewMut.isPending}
              loading={applyMut.isPending}
              onClick={() => applyMut.mutate()}
            >
              Apply Tags
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <p className="pd-caption text-[var(--pd-ink-2)]">
          Leave any field blank to keep its existing value on each file.
        </p>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label
              htmlFor="batch-tag-genre"
              className="pd-caption block font-medium text-[var(--pd-ink-2)]"
            >
              Genre
            </label>
            <Input
              id="batch-tag-genre"
              size="md"
              value={genre}
              onChange={(e) => {
                setGenre(e.target.value);
                setPreview(null);
              }}
              placeholder="e.g. Alternative Rock"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="batch-tag-year"
              className="pd-caption block font-medium text-[var(--pd-ink-2)]"
            >
              Release Year
            </label>
            <Input
              id="batch-tag-year"
              type="text"
              inputMode="numeric"
              size="md"
              maxLength={4}
              value={yearStr}
              onChange={(e) => {
                setYearStr(e.target.value.replace(/[^\d]/g, '').slice(0, 4));
                setPreview(null);
              }}
              placeholder="e.g. 2007"
            />
            {!hasValidYear && (
              <p className="pd-micro text-[var(--pd-err)]">Enter a 4-digit year (1000–2999).</p>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <label
            htmlFor="batch-tag-album-artist"
            className="pd-caption block font-medium text-[var(--pd-ink-2)]"
          >
            Album Artist
          </label>
          <Input
            id="batch-tag-album-artist"
            size="md"
            value={albumArtist}
            onChange={(e) => {
              setAlbumArtist(e.target.value);
              setPreview(null);
            }}
            placeholder="e.g. Radiohead"
          />
        </div>

        {errorMsg && (
          <Card
            surface="surface-1"
            padding="sm"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--pd-err) 10%, var(--pd-surface-1))',
            }}
            className="flex items-center gap-2 text-[var(--pd-err)]"
          >
            <Icon name="error_outline" size={18} />
            <span className="pd-caption">{errorMsg}</span>
          </Card>
        )}

        {preview && (
          <Card surface="surface-1" padding="md" className="space-y-2.5" data-testid="batch-tag-preview">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Icon name="fact_check" size={18} className="text-[var(--pd-ok)]" />
                <span className="pd-body-sm pd-tabular font-semibold text-[var(--pd-ink-1)]">
                  Dry-Run Ready · {preview.track_count}{' '}
                  {preview.track_count === 1 ? 'track' : 'tracks'}
                </span>
              </div>
              <Badge tone="ok">Safe Write</Badge>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {preview.fields.map((f) => (
                <Badge key={f} tone="neutral">
                  {f}
                </Badge>
              ))}
            </div>

            {preview.sample_titles.length > 0 && (
              <div className="space-y-1 pt-1">
                {preview.sample_titles.map((line, i) => (
                  <p key={i} className="pd-caption truncate text-[var(--pd-ink-2)]">
                    {line}
                  </p>
                ))}
                {preview.track_count > preview.sample_titles.length && (
                  <p className="pd-micro pd-tabular text-[var(--pd-ink-3)]">
                    +{preview.track_count - preview.sample_titles.length} more tracks
                  </p>
                )}
              </div>
            )}
          </Card>
        )}
      </div>
    </Modal>
  );
}
