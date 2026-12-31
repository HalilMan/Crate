import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { GenreStat } from '../api/types';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { Badge, Button, EmptyState, Icon, IconButton, Input, Modal } from '../ui';
import { MobileSheet } from '../mobile/MobileSheet';

export interface GenreAliasModalProps {
  open: boolean;
  onClose: () => void;
  observedGenres?: GenreStat[];
  mobile?: boolean;
}

export function GenreAliasModal({
  open,
  onClose,
  observedGenres = [],
  mobile = false,
}: GenreAliasModalProps) {
  const qc = useQueryClient();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);

  const [rawGenre, setRawGenre] = useState('');
  const [canonicalGenre, setCanonicalGenre] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const { data: aliases = [], isLoading } = useQuery({
    queryKey: ['stats', 'genre-aliases'],
    queryFn: () => api.getGenreAliases(),
    enabled: open,
  });

  const saveMut = useMutation({
    mutationFn: ({ raw, canonical }: { raw: string; canonical: string }) =>
      api.saveGenreAlias(raw, canonical),
    onSuccess: (_data, vars) => {
      setRawGenre('');
      setCanonicalGenre('');
      setErrorMsg(null);
      void qc.invalidateQueries({ queryKey: ['stats'] });
      pushToast({
        title: 'Genre alias saved',
        subtitle: `${vars.raw} -> ${vars.canonical}`,
        tone: 'success',
      });
    },
    onError: (err) => {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save alias');
    },
  });

  const deleteMut = useMutation({
    mutationFn: (raw: string) => api.deleteGenreAlias(raw),
    onSuccess: (_data, raw) => {
      void qc.invalidateQueries({ queryKey: ['stats'] });
      pushToast({
        title: 'Genre alias removed',
        subtitle: raw,
        tone: 'default',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Could not remove alias',
        subtitle: err instanceof Error ? err.message : 'Unknown error',
        tone: 'error',
      });
    },
  });

  // Quick suggestions: raw tags observed in the library that aren't already aliased
  const aliasedRawSet = useMemo(
    () => new Set(aliases.map((a) => a.raw_genre.trim().toLowerCase())),
    [aliases],
  );

  const unaliasedTags = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const g of observedGenres) {
      for (const variant of g.raw_variants) {
        const clean = variant.trim();
        const key = clean.toLowerCase();
        if (!clean || aliasedRawSet.has(key) || seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
      }
    }
    return out.slice(0, 10);
  }, [observedGenres, aliasedRawSet]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const r = rawGenre.trim();
    const c = canonicalGenre.trim();
    if (!r || !c) {
      setErrorMsg('Enter both a raw tag and a canonical genre name.');
      return;
    }
    if (r.toLowerCase() === c.toLowerCase()) {
      setErrorMsg('Raw tag and canonical genre should be different.');
      return;
    }
    setErrorMsg(null);
    saveMut.mutate({ raw: r, canonical: c });
  };

  const controlSize = mobile ? 'lg' : 'md';
  const body = (
    <div className="space-y-5">
      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label
              htmlFor="crate-genre-raw"
              className="pd-caption block text-[var(--pd-ink-2)]"
            >
              Raw tag variant
            </label>
            <Input
              id="crate-genre-raw"
              size={controlSize}
              value={rawGenre}
              onChange={(e) => setRawGenre(e.target.value)}
              placeholder="e.g. Hip-Hop/Rap"
              autoComplete="off"
            />
          </div>
          <div className="space-y-1.5">
            <label
              htmlFor="crate-genre-canonical"
              className="pd-caption block text-[var(--pd-ink-2)]"
            >
              Canonical genre
            </label>
            <Input
              id="crate-genre-canonical"
              size={controlSize}
              value={canonicalGenre}
              onChange={(e) => setCanonicalGenre(e.target.value)}
              placeholder="e.g. Hip-Hop"
              autoComplete="off"
            />
          </div>
        </div>

        {errorMsg && (
          <p className="pd-caption text-[var(--pd-err)]">{errorMsg}</p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="pd-caption text-[var(--pd-ink-3)]">
            Changes apply instantly to Stats &amp; Wrapped without modifying audio files.
          </span>
          <Button
            type="submit"
            variant="primary"
            size={controlSize}
            fullWidth={mobile}
            icon="add"
            loading={saveMut.isPending}
            disabled={!rawGenre.trim() || !canonicalGenre.trim()}
          >
            Save Alias
          </Button>
        </div>
      </form>

      {unaliasedTags.length > 0 && (
        <div className="space-y-2">
          <p className="pd-caption text-[var(--pd-ink-2)]">
            Detected library tags (tap to populate)
          </p>
          <div className="flex flex-wrap gap-1.5">
            {unaliasedTags.map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => setRawGenre(tag)}
                style={{ borderRadius: 'var(--r-pill)' }}
                className={`pd-press pd-caption inline-flex cursor-pointer items-center gap-1.5 bg-[var(--pd-surface-3)] px-3 text-[var(--pd-ink-1)] transition-colors hover:bg-[var(--pd-accent-soft)] hover:text-[var(--pd-accent)] ${
                  mobile ? 'min-h-[44px]' : 'h-8'
                }`}
              >
                <Icon name="sell" size={14} />
                <span>{tag}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
            Active Aliases
          </h3>
          <Badge tone="neutral">{aliases.length}</Badge>
        </div>

        {isLoading ? (
          <div className="py-6 text-center pd-caption text-[var(--pd-ink-3)]">
            Loading aliases…
          </div>
        ) : aliases.length === 0 ? (
          <EmptyState
            icon="sell"
            title="No genre aliases yet"
            description="Map tag variants like Alt-Rock or Hip-Hop/Rap into unified canonical genres."
            className="py-6"
          />
        ) : (
          <div
            style={{ borderRadius: 'var(--r-lg)' }}
            className="bg-[var(--pd-surface-1)] p-2"
          >
            <div className="pd-scrollbar-none max-h-[260px] overflow-y-auto pr-1">
              {aliases.map((entry, idx) => (
                <div key={entry.raw_genre}>
                  {idx > 0 && (
                    <div
                      aria-hidden="true"
                      className="mx-2 h-px bg-[var(--pd-hairline)]"
                    />
                  )}
                  <div
                    style={{ borderRadius: 'var(--r-sm)' }}
                    className="flex min-h-[44px] items-center justify-between gap-3 px-2.5 py-2 transition-colors hover:bg-[var(--pd-surface-2)]"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="pd-body-sm selectable truncate font-medium text-[var(--pd-ink-1)]">
                        {entry.raw_genre}
                      </span>
                      <Icon
                        name="arrow_forward"
                        size={16}
                        className="shrink-0 text-[var(--pd-ink-3)]"
                      />
                      <Badge tone="accent">{entry.canonical_genre}</Badge>
                    </div>
                    <IconButton
                      icon="delete"
                      size={mobile ? 'lg' : 'sm'}
                      variant="ghost"
                      pill
                      label={`Remove alias ${entry.raw_genre}`}
                      disabled={deleteMut.isPending}
                      onClick={() => deleteMut.mutate(entry.raw_genre)}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {mobile && (
        <div
          style={{ borderTop: '1px solid var(--pd-hairline)' }}
          className="pt-3"
        >
          <Button variant="secondary" size="lg" fullWidth onClick={onClose}>
            Done
          </Button>
        </div>
      )}
    </div>
  );

  if (mobile) {
    return (
      <MobileSheet
        open={open}
        onClose={onClose}
        title="Genre Aliases"
        subtitle="Merge messy tag variants into clean canonical genres"
      >
        {body}
      </MobileSheet>
    );
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Genre Aliases"
      subtitle="Merge messy tag variants into clean canonical genres across Stats"
      maxWidth="md"
      footer={
        <Button variant="secondary" size="md" onClick={onClose}>
          Done
        </Button>
      }
    >
      {body}
    </Modal>
  );
}
