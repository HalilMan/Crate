import { useEffect, useState } from 'react';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { Button, Input, Modal } from '../ui';

export interface FixMatchTarget {
  kind: 'artist' | 'album';
  artist: string;
  album?: string | null;
  initialUrl?: string | null;
}

export interface AppleMusicValidationResult {
  valid: boolean;
  error: string | null;
  normalizedUrl: string | null;
  itunesId: string | null;
}

/**
 * Mirrors backend `validate_and_parse_apple_music_url` in `src-tauri/src/db/provider_map.rs`.
 * Accepts only `https://music.apple.com/.../{artist|album}/.../{numeric_id}` with no
 * credentials and no custom port.
 */
export function validateAppleMusicUrl(
  raw: string,
  expectedKind: 'artist' | 'album',
): AppleMusicValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: `Paste an Apple Music ${expectedKind} link (https://music.apple.com/...)`,
      normalizedUrl: null,
      itunesId: null,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      error: 'Enter a valid HTTPS Apple Music link starting with https://music.apple.com/',
      normalizedUrl: null,
      itunesId: null,
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'Link must use HTTPS (https://music.apple.com/...)',
      normalizedUrl: null,
      itunesId: null,
    };
  }
  if (parsed.username || parsed.password || parsed.port) {
    return {
      valid: false,
      error: 'Link must be a standard https://music.apple.com/ URL without credentials or custom port',
      normalizedUrl: null,
      itunesId: null,
    };
  }
  if (parsed.hostname.toLowerCase() !== 'music.apple.com') {
    return {
      valid: false,
      error: 'Link must be from https://music.apple.com/',
      normalizedUrl: null,
      itunesId: null,
    };
  }

  const segs = parsed.pathname.split('/').filter(Boolean);
  let kindIdx = -1;
  let parsedKind: 'artist' | 'album' | null = null;

  if (segs.length >= 2 && /^[a-zA-Z]{2}$/.test(segs[0]!)) {
    const seg = segs[1]!.toLowerCase();
    if (seg === 'artist' || seg === 'album') {
      kindIdx = 1;
      parsedKind = seg;
    }
  } else if (segs.length >= 1) {
    const seg = segs[0]!.toLowerCase();
    if (seg === 'artist' || seg === 'album') {
      kindIdx = 0;
      parsedKind = seg;
    }
  }

  if (!parsedKind || kindIdx < 0) {
    return {
      valid: false,
      error: `Expected an Apple Music ${expectedKind} link (https://music.apple.com/.../${expectedKind}/...)`,
      normalizedUrl: null,
      itunesId: null,
    };
  }

  if (parsedKind !== expectedKind) {
    return {
      valid: false,
      error: `This looks like an Apple Music ${parsedKind} link. Please paste an ${expectedKind} link.`,
      normalizedUrl: null,
      itunesId: null,
    };
  }

  const idSeg = segs[kindIdx + 2] ?? segs[kindIdx + 1];
  if (!idSeg || !/^\d+$/.test(idSeg)) {
    return {
      valid: false,
      error: `Apple Music ${expectedKind} link is missing its numeric ID at the end.`,
      normalizedUrl: null,
      itunesId: null,
    };
  }

  return {
    valid: true,
    error: null,
    normalizedUrl: parsed.toString(),
    itunesId: idSeg,
  };
}

export function extractApiErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Request failed');
  try {
    const parsed = JSON.parse(raw) as { error?: string };
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    // plain text error
  }
  return raw;
}

export function invalidateCatalogOverrideQueries(
  qc: QueryClient,
  kind: 'artist' | 'album',
): void {
  if (kind === 'artist') {
    void qc.invalidateQueries({ queryKey: ['catalog', 'artist'] });
    void qc.invalidateQueries({ queryKey: ['catalog', 'resolve-artist'] });
    void qc.invalidateQueries({ queryKey: ['library', 'artist'] });
    void qc.invalidateQueries({ queryKey: ['live-media', 'artist'] });
  } else {
    void qc.invalidateQueries({ queryKey: ['catalog', 'album'] });
    void qc.invalidateQueries({ queryKey: ['library', 'album'] });
    void qc.invalidateQueries({ queryKey: ['live-media', 'album'] });
  }
}

export function FixMatchModal({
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
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      title="Fix Match / Apple Music Link"
      subtitle={entityLabel}
      maxWidth="sm"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <Button
            size="sm"
            variant="secondary"
            icon="restart_alt"
            loading={resetMut.isPending}
            disabled={busy}
            onClick={() => {
              setServerError(null);
              resetMut.mutate();
            }}
          >
            Reset Override
          </Button>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon="check"
              loading={saveMut.isPending}
              disabled={busy || !validation.valid}
              onClick={() => {
                setTouched(true);
                setServerError(null);
                if (!validation.valid) return;
                saveMut.mutate();
              }}
            >
              Save Match
            </Button>
          </div>
        </div>
      }
    >
      <form onSubmit={handleSubmit} className="space-y-3">
        <p className="pd-body-sm text-[var(--pd-ink-2)]">
          {kind === 'artist'
            ? 'Paste an Apple Music artist link to lock discography matching and animated artist artwork.'
            : 'Paste an Apple Music album link to lock catalog metadata and animated cover artwork.'}
        </p>

        <div className="space-y-1.5">
          <label
            htmlFor="fix-match-apple-url"
            className="pd-caption block font-medium text-[var(--pd-ink-1)]"
          >
            Apple Music Link
          </label>
          <Input
            id="fix-match-apple-url"
            size="md"
            icon="link"
            type="url"
            autoFocus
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
      </form>
    </Modal>
  );
}
