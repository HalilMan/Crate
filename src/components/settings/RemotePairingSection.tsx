import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import QRCode from 'qrcode';
import { api } from '../../api/client';
import type { AppSettings } from '../../api/types';
import { Button, Card, IconButton, Input, ToggleRow } from '../../ui';
import type { PatchSettingsFn } from './shared';

export function RemotePairingSection({
  isOpen,
  settings,
  patchSettings,
  patchPending,
}: {
  isOpen: boolean;
  settings: AppSettings | undefined;
  patchSettings: PatchSettingsFn;
  patchPending: boolean;
}) {
  const qc = useQueryClient();

  const [remotePublicUrl, setRemotePublicUrl] = useState('');
  const [remoteAccessEnabled, setRemoteAccessEnabled] = useState(true);
  const [showToken, setShowToken] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copiedKey, setCopiedKey] = useState<'caddy' | 'code' | 'token' | null>(null);

  useEffect(() => {
    if (!settings) return;
    setRemotePublicUrl(settings.remote_public_url);
    setRemoteAccessEnabled(settings.remote_access_enabled);
  }, [settings]);

  const { data: pairing } = useQuery({
    queryKey: ['remote-pairing'],
    queryFn: api.getRemotePairing,
    enabled: isOpen,
  });

  const regenTokenMut = useMutation({
    mutationFn: api.regenerateRemoteToken,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['remote-pairing'] }),
  });

  const effectiveRemoteUrl = (remotePublicUrl || pairing?.url || '').trim().replace(/\/+$/, '');
  const pairingPayload = pairing
    ? JSON.stringify({
        url: effectiveRemoteUrl || `http://127.0.0.1:${pairing.server_port}`,
        token: pairing.token,
      })
    : '';

  useEffect(() => {
    if (!pairingPayload) {
      setQrDataUrl('');
      return;
    }
    let alive = true;
    QRCode.toDataURL(pairingPayload, {
      margin: 1,
      width: 512,
      color: { dark: '#0e0d0c', light: '#ffffff' },
    })
      .then((url) => {
        if (alive) setQrDataUrl(url);
      })
      .catch(() => {
        if (alive) setQrDataUrl('');
      });
    return () => {
      alive = false;
    };
  }, [pairingPayload]);

  const remoteUrlDirty = useMemo(() => {
    if (!settings) return false;
    return remotePublicUrl.trim() !== (settings.remote_public_url ?? '').trim();
  }, [settings, remotePublicUrl]);

  const copyText = (key: 'caddy' | 'code' | 'token', text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(null), 1800);
  };

  const caddyHost = (() => {
    if (!effectiveRemoteUrl) return 'crate.your-domain.example';
    try {
      return new URL(effectiveRemoteUrl).host || 'crate.your-domain.example';
    } catch {
      return effectiveRemoteUrl.replace(/^https?:\/\//i, '');
    }
  })();

  const caddySnippet = `${caddyHost} {\n    reverse_proxy 127.0.0.1:${settings?.server_port ?? 48120}\n}`;

  return (
    <Card padding="lg" className="space-y-5">
      <div>
        <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Android Companion &amp; Remote Access</h2>
        <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
          Pair your Android phone to dig, queue downloads, and monitor your PC from anywhere.
        </p>
      </div>

      <ToggleRow
        title="Enable Remote Companion API"
        description="Allow paired mobile devices to connect to this PC over LAN or reverse proxy."
        checked={remoteAccessEnabled}
        onChange={(v) => {
          setRemoteAccessEnabled(v);
          patchSettings({ remote_access_enabled: v, _section: 'remote' });
        }}
      />

      <div className="space-y-2">
        <p className="pd-caption text-[var(--pd-ink-2)]">
          Public HTTPS URL (optional, for away-from-home access via Caddy / Tailscale)
        </p>
        <Input
          size="md"
          value={remotePublicUrl}
          onChange={(e) => setRemotePublicUrl(e.target.value)}
          placeholder="https://crate.yourdomain.com"
        />
        <div
          style={{
            transition: 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
          }}
          className={`grid ${remoteUrlDirty ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
        >
          <div className="overflow-hidden">
            <div
              style={{
                borderRadius: 'var(--r-sm)',
                backgroundColor: 'var(--pd-surface-3)',
              }}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
            >
              <span className="pd-body-sm text-[var(--pd-ink-1)]">
                Unsaved public URL
              </span>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setRemotePublicUrl(settings?.remote_public_url ?? '')}
                >
                  Discard
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon="save"
                  loading={patchPending}
                  onClick={() =>
                    patchSettings({
                      remote_public_url: remotePublicUrl.trim(),
                      _section: 'remote',
                    })
                  }
                >
                  Save URL
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {pairing && (
        <div className="flex flex-col items-start gap-5 pt-2 md:flex-row md:items-center">
          <div
            style={{ borderRadius: 'var(--r-lg)' }}
            className="aspect-square w-[220px] shrink-0 overflow-hidden bg-white p-3 md:w-[276px]"
          >
            {qrDataUrl && (
              <img
                src={qrDataUrl}
                alt="Remote pairing QR code"
                className="block h-full w-full"
              />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-4">
            <div>
              <p className="pd-caption text-[var(--pd-ink-2)]">Pairing URL</p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <code className="selectable pd-caption rounded-lg bg-[var(--pd-surface-3)] px-3 py-1.5 text-[var(--pd-ink-1)]">
                  {effectiveRemoteUrl || `http://127.0.0.1:${pairing.server_port}`}
                </code>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={copiedKey === 'code' ? 'check' : 'content_copy'}
                  onClick={() =>
                    copyText(
                      'code',
                      effectiveRemoteUrl || `http://127.0.0.1:${pairing.server_port}`,
                    )
                  }
                >
                  {copiedKey === 'code' ? 'Copied' : 'Copy'}
                </Button>
              </div>
            </div>

            <div>
              <p className="pd-caption text-[var(--pd-ink-2)]">Bearer Token</p>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <code className="selectable pd-caption rounded-lg bg-[var(--pd-surface-3)] px-3 py-1.5 text-[var(--pd-ink-1)]">
                  {showToken ? pairing.token : '••••••••••••••••••••••••'}
                </code>
                <IconButton
                  size="sm"
                  variant="secondary"
                  icon={showToken ? 'visibility_off' : 'visibility'}
                  label={showToken ? 'Hide token' : 'Show token'}
                  onClick={() => setShowToken((v) => !v)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  icon={copiedKey === 'token' ? 'check' : 'content_copy'}
                  onClick={() => copyText('token', pairing.token)}
                >
                  {copiedKey === 'token' ? 'Copied' : 'Copy'}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="refresh"
                  loading={regenTokenMut.isPending}
                  onClick={() => regenTokenMut.mutate()}
                >
                  Regenerate
                </Button>
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between">
                <p className="pd-caption text-[var(--pd-ink-2)]">Caddyfile Snippet</p>
                <Button
                  size="sm"
                  variant="ghost"
                  icon={copiedKey === 'caddy' ? 'check' : 'content_copy'}
                  onClick={() => copyText('caddy', caddySnippet)}
                >
                  {copiedKey === 'caddy' ? 'Copied' : 'Copy'}
                </Button>
              </div>
              <pre
                style={{
                  fontFamily: 'var(--pd-font-ui)',
                  borderRadius: 'var(--r-sm)',
                }}
                className="selectable pd-tabular mt-1 overflow-x-auto bg-[var(--pd-surface-3)] p-3 text-[12px] text-[var(--pd-ink-1)]"
              >
                {caddySnippet}
              </pre>
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
