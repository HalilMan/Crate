import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { ByokProviderId, ByokProviderStatus } from '../api/types';
import { openExternalUrl } from '../lib/externalUrl';
import { useEffectiveReduceMotion } from '../lib/liveMedia';
import { useDownloadsUiStore } from '../state/downloadsUi';
import { Badge, Button, Card, Icon, Input, Toggle } from '../ui';
import { GenreAliasModal } from './GenreAliasModal';

interface ByokProviderMeta {
  id: ByokProviderId;
  name: string;
  icon: string;
  subtitle: string;
  explanation: string;
  docsUrl: string;
  docsLabel: string;
  placeholder: string;
}

const BYOK_PROVIDERS: ByokProviderMeta[] = [
  {
    id: 'fanart_tv',
    name: 'Fanart.tv',
    icon: 'photo_library',
    subtitle: 'High-resolution artist portraits & album artwork fallbacks',
    explanation: 'Stored locally in your OS keychain, never written to plain-text config files.',
    docsUrl: 'https://fanart.tv/get-an-api-key/',
    docsLabel: 'Get a free Fanart.tv key',
    placeholder: 'Paste your Fanart.tv personal API key',
  },
  {
    id: 'lastfm',
    name: 'Last.fm',
    icon: 'podcasts',
    subtitle: 'Similar artists, tags & discovery metadata',
    explanation: 'Stored locally in your OS keychain for optional Last.fm API enrichment.',
    docsUrl: 'https://www.last.fm/api/account/create',
    docsLabel: 'Create a free Last.fm API account',
    placeholder: 'Paste your Last.fm API key',
  },
  {
    id: 'genius',
    name: 'Genius',
    icon: 'lyrics',
    subtitle: 'Fallback song lyrics & editorial annotations',
    explanation: 'Stored locally in your OS keychain for optional lyrics fallback when LRCLIB misses.',
    docsUrl: 'https://genius.com/api-clients',
    docsLabel: 'Create a free Genius access token',
    placeholder: 'Paste your Genius client access token',
  },
  {
    id: 'listenbrainz',
    name: 'ListenBrainz',
    icon: 'neurology',
    subtitle: 'Open-source similar artists & scrobble sync',
    explanation: 'Stored locally in your OS keychain. Your raw token is never exposed after saving.',
    docsUrl: 'https://listenbrainz.org/settings/',
    docsLabel: 'Copy your ListenBrainz user token',
    placeholder: 'Paste your ListenBrainz user token',
  },
];

interface ByokRowProps {
  meta: ByokProviderMeta;
  status: ByokProviderStatus | undefined;
  reduceMotion: boolean;
  isFirst: boolean;
  isLast: boolean;
  onRefresh: () => void;
}

function ByokProviderRow({ meta, status, reduceMotion, isFirst, isLast, onRefresh }: ByokRowProps) {
  const pushToast = useDownloadsUiStore((s) => s.pushToast);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const enabled = Boolean(status?.enabled);
  const hasKey = Boolean(status?.has_key);
  const maskedHint = status?.masked_hint ?? null;

  const [expanded, setExpanded] = useState(enabled);
  const [focusNonce, setFocusNonce] = useState(0);
  const [draftKey, setDraftKey] = useState('');
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (enabled) setExpanded(true);
  }, [enabled]);

  useEffect(() => {
    if (focusNonce === 0 || !expanded) return;
    let t2 = 0;
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      t2 = window.setTimeout(() => {
        inputRef.current?.focus();
      }, reduceMotion ? 30 : 220);
    });
    return () => {
      window.cancelAnimationFrame(raf);
      if (t2) window.clearTimeout(t2);
    };
  }, [focusNonce, expanded, reduceMotion]);

  const updateMut = useMutation({
    mutationFn: (patch: { enabled?: boolean; api_key?: string }) =>
      api.updateByokProvider(meta.id, patch),
    onSuccess: (res, vars) => {
      onRefresh();
      if (vars.api_key) {
        setDraftKey('');
        pushToast({
          title: `${meta.name} key saved`,
          subtitle: res.masked_hint ? `Stored securely (${res.masked_hint})` : 'Stored in OS keychain',
          tone: 'success',
        });
      }
    },
    onError: (err) => {
      pushToast({
        title: `Could not update ${meta.name}`,
        subtitle: err instanceof Error ? err.message : 'Keychain operation failed',
        tone: 'error',
      });
    },
  });

  const removeMut = useMutation({
    mutationFn: () => api.deleteByokProvider(meta.id),
    onSuccess: () => {
      setDraftKey('');
      setTestResult(null);
      setExpanded(false);
      onRefresh();
      pushToast({
        title: `${meta.name} key removed`,
        subtitle: 'Deleted from OS keychain',
      });
    },
    onError: (err) => {
      pushToast({
        title: `Could not remove ${meta.name} key`,
        subtitle: err instanceof Error ? err.message : 'Unknown error',
        tone: 'error',
      });
    },
  });

  const testMut = useMutation({
    mutationFn: () => api.testByokProvider(meta.id, draftKey.trim() || undefined),
    onSuccess: (res) => {
      setTestResult(res);
    },
    onError: (err) => {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : 'Connection test failed',
      });
    },
  });

  const handleToggle = (nextEnabled: boolean) => {
    setTestResult(null);
    setExpanded(nextEnabled);
    updateMut.mutate({ enabled: nextEnabled });
    if (nextEnabled) {
      setFocusNonce((n) => n + 1);
    }
  };

  const canSave = draftKey.trim().length > 0;
  const canTest = draftKey.trim().length > 0 || hasKey;

  return (
    <div
      data-byok-row={meta.id}
      className={`${isFirst ? 'pt-1' : 'pt-4'} ${isLast ? 'pb-1' : 'pb-4'}`}
    >
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
        >
          <span
            style={{
              borderRadius: 'var(--r-sm)',
              backgroundColor: enabled ? 'var(--pd-accent-soft)' : 'var(--pd-surface-3)',
              color: enabled ? 'var(--pd-accent)' : 'var(--pd-ink-2)',
            }}
            className="flex h-9 w-9 shrink-0 items-center justify-center"
          >
            <Icon name={meta.icon} size={19} filled={enabled} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">{meta.name}</p>
              {hasKey && (
                <Badge tone={enabled ? 'ok' : 'neutral'} icon="key">
                  {maskedHint ? `Key ${maskedHint}` : 'Key saved'}
                </Badge>
              )}
            </div>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">{meta.subtitle}</p>
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          <Toggle
            checked={enabled}
            onChange={handleToggle}
            disabled={updateMut.isPending}
            aria-label={`Enable ${meta.name}`}
          />
        </div>
      </div>

      {/* Smoothly expandable masked API key panel */}
      <div
        style={{
          transition: reduceMotion
            ? 'none'
            : 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
        }}
        className={`grid ${expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
      >
        <div className="overflow-hidden">
          <div
            style={{
              borderRadius: 'var(--r-lg)',
              backgroundColor: 'var(--pd-surface-1)',
              border: '1px solid var(--pd-hairline)',
            }}
            className="mt-3.5 mb-1 space-y-3 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="pd-caption text-[var(--pd-ink-2)]">{meta.explanation}</p>
              <button
                type="button"
                onClick={() => void openExternalUrl(meta.docsUrl)}
                className="pd-caption inline-flex shrink-0 cursor-pointer items-center gap-1 font-medium text-[var(--pd-accent)] hover:underline"
              >
                <span>{meta.docsLabel}</span>
                <Icon name="open_in_new" size={14} />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-[220px] flex-1">
                <Input
                  ref={inputRef}
                  size="md"
                  type="password"
                  autoComplete="off"
                  value={draftKey}
                  onChange={(e) => {
                    setDraftKey(e.target.value);
                    if (testResult) setTestResult(null);
                  }}
                  placeholder={
                    hasKey && maskedHint
                      ? `Saved (${maskedHint}), enter a new key to replace`
                      : meta.placeholder
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && canSave) {
                      updateMut.mutate({ enabled: true, api_key: draftKey.trim() });
                    }
                  }}
                />
              </div>

              <Button
                size="md"
                variant="secondary"
                icon="verified_user"
                disabled={!canTest}
                loading={testMut.isPending}
                onClick={() => testMut.mutate()}
              >
                Test Connection
              </Button>

              <Button
                size="md"
                variant="primary"
                icon="save"
                disabled={!canSave}
                loading={updateMut.isPending}
                onClick={() => updateMut.mutate({ enabled: true, api_key: draftKey.trim() })}
              >
                Save Key
              </Button>

              {hasKey && (
                <Button
                  size="md"
                  variant="ghost"
                  icon="delete"
                  loading={removeMut.isPending}
                  onClick={() => removeMut.mutate()}
                >
                  Remove Key
                </Button>
              )}
            </div>

            {testResult && (
              <div
                style={{
                  borderRadius: 'var(--r-sm)',
                  backgroundColor: testResult.ok
                    ? 'color-mix(in srgb, var(--pd-ok) 12%, transparent)'
                    : 'color-mix(in srgb, var(--pd-err) 12%, transparent)',
                  color: testResult.ok ? 'var(--pd-ok)' : 'var(--pd-err)',
                }}
                className="pd-caption flex items-center gap-2 px-3 py-2 font-medium"
              >
                <Icon
                  name={testResult.ok ? 'check_circle' : 'error'}
                  size={16}
                  filled
                  className="shrink-0"
                />
                <span className="selectable min-w-0 break-words">{testResult.message}</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function ByokIntegrationsSection() {
  const qc = useQueryClient();
  const reduceMotion = useEffectiveReduceMotion();
  const [genreAliasOpen, setGenreAliasOpen] = useState(false);

  const { data: byokData, isError } = useQuery({
    queryKey: ['byok-providers'],
    queryFn: api.listByokProviders,
  });

  const { data: onboardingDetect } = useQuery({
    queryKey: ['onboarding-detect'],
    queryFn: api.getOnboardingDetect,
    staleTime: 60_000,
  });

  const statusMap = new Map(
    (byokData?.providers ?? []).map((p) => [p.provider, p]),
  );

  const enabledCount = (byokData?.providers ?? []).filter((p) => p.enabled).length;

  return (
    <div className="space-y-5">
      {/* Noctis Companion Bridge Card */}
      <Card radius="xl" padding="lg" className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <span
              style={{
                borderRadius: 'var(--r-sm)',
                backgroundColor: onboardingDetect?.noctis_detected
                  ? 'color-mix(in srgb, var(--pd-ok) 14%, transparent)'
                  : 'var(--pd-surface-3)',
                color: onboardingDetect?.noctis_detected ? 'var(--pd-ok)' : 'var(--pd-accent)',
              }}
              className="flex h-10 w-10 shrink-0 items-center justify-center"
            >
              <Icon name="hub" size={20} filled />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Noctis Companion Bridge</h2>
                <Badge tone={onboardingDetect?.noctis_detected ? 'ok' : 'neutral'}>
                  {onboardingDetect?.noctis_detected ? 'Detected on this PC' : 'Loopback Ready'}
                </Badge>
              </div>
              <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">
                Syncs scrobbles, live import events, playlists, and lossless upgrade triggers locally with Noctis on loopback, with zero cloud account needed.
              </p>
            </div>
          </div>

          <Button
            size="md"
            variant="secondary"
            icon="sell"
            onClick={() => setGenreAliasOpen(true)}
          >
            Genre Aliases
          </Button>
        </div>

        <div
          style={{
            borderRadius: 'var(--r-lg)',
            backgroundColor: 'var(--pd-surface-1)',
          }}
          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
        >
          <div className="min-w-0">
            <p className="pd-body-sm font-medium text-[var(--pd-ink-1)]">
              Genre Tag Normalization
            </p>
            <p className="pd-caption text-[var(--pd-ink-2)]">
              Merge messy library tag variants into clean canonical genres across Collector Stats and Wrapped.
            </p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            iconRight="arrow_forward"
            onClick={() => setGenreAliasOpen(true)}
          >
            Manage Aliases
          </Button>
        </div>
      </Card>

      {/* BYOK Keychain Integrations */}
      <Card radius="xl" padding="lg" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
              Optional Integrations (OS Keychain)
            </h2>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Bring your own free API keys. Keys are stored strictly in your operating system keychain and never leave this desktop.
            </p>
          </div>
          <Badge tone={enabledCount > 0 ? 'accent' : 'neutral'}>
            {enabledCount} active
          </Badge>
        </div>

        {isError ? (
          <div
            style={{
              borderRadius: 'var(--r-lg)',
              backgroundColor: 'var(--pd-surface-1)',
            }}
            className="pd-caption px-4 py-3 text-[var(--pd-ink-2)]"
          >
            BYOK keychain integrations are only accessible from the local Crate desktop host.
          </div>
        ) : (
          <div>
            {BYOK_PROVIDERS.map((meta, idx) => (
              <div key={meta.id}>
                {idx > 0 && <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />}
                <ByokProviderRow
                  meta={meta}
                  status={statusMap.get(meta.id)}
                  reduceMotion={reduceMotion}
                  isFirst={idx === 0}
                  isLast={idx === BYOK_PROVIDERS.length - 1}
                  onRefresh={() => void qc.invalidateQueries({ queryKey: ['byok-providers'] })}
                />
              </div>
            ))}
          </div>
        )}
      </Card>

      <GenreAliasModal open={genreAliasOpen} onClose={() => setGenreAliasOpen(false)} />
    </div>
  );
}
