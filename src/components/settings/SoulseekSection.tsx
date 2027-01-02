import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import type { AppSettings, SlskdStatus } from '../../api/types';
import { Badge, Button, Card, Input, ToggleRow } from '../../ui';
import { ModifiedDot, type PatchSettingsFn } from './shared';

export function SoulseekSection({
  settings,
  slskd,
  patchSettings,
  patchPending,
}: {
  settings: AppSettings | undefined;
  slskd: SlskdStatus | undefined;
  patchSettings: PatchSettingsFn;
  patchPending: boolean;
}) {
  const qc = useQueryClient();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [listenPort, setListenPort] = useState(50300);
  const [upnp, setUpnp] = useState(true);

  useEffect(() => {
    if (!settings) return;
    setUsername(settings.soulseek_username);
    setListenPort(settings.listen_port);
    setUpnp(settings.upnp_enabled);
  }, [settings]);

  const pauseMut = useMutation({
    mutationFn: () => (slskd?.paused_by_user ? api.resumeSlskd() : api.pauseSlskd()),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['slskd'] }),
  });

  const soulseekCredsDirty = useMemo(() => {
    if (!settings) return false;
    return (
      username !== (settings.soulseek_username ?? '') ||
      password.length > 0 ||
      listenPort !== settings.listen_port
    );
  }, [settings, username, password, listenPort]);

  return (
    <Card padding="lg" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Soulseek Connection</h2>
          <Badge
            tone={
              slskd?.logged_in
                ? 'ok'
                : slskd?.paused_by_user
                  ? 'warn'
                  : slskd?.error
                    ? 'err'
                    : 'neutral'
            }
          >
            {slskd?.logged_in
              ? 'Online'
              : slskd?.paused_by_user
                ? 'Paused'
                : slskd?.error
                  ? 'Error'
                  : 'Offline'}
          </Badge>
        </div>
        <Button
          size="sm"
          variant="secondary"
          icon={slskd?.paused_by_user ? 'play_arrow' : 'pause'}
          loading={pauseMut.isPending}
          onClick={() => pauseMut.mutate()}
        >
          {slskd?.paused_by_user ? 'Resume Soulseek' : 'Pause for Nicotine+'}
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="min-w-0">
          <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">Soulseek Username</p>
          <Input
            size="md"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="username"
          />
        </div>
        <div className="min-w-0">
          <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">
            Password (leave blank to keep)
          </p>
          <Input
            size="md"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="••••••••"
          />
        </div>
        <div className="min-w-0">
          <p className="pd-caption mb-1.5 flex items-center gap-1.5 text-[var(--pd-ink-2)]">
            <span>Listen Port</span>
            <ModifiedDot modified={listenPort !== 50300} />
          </p>
          <Input
            size="md"
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={5}
            value={String(listenPort)}
            onChange={(e) => {
              const digits = e.target.value.replace(/\D+/g, '');
              const parsed = digits ? Number.parseInt(digits, 10) : 0;
              setListenPort(Math.min(65535, parsed));
            }}
            onBlur={() => {
              if (listenPort < 1024 || listenPort > 65535) {
                setListenPort(50300);
              }
            }}
          />
        </div>
      </div>

      <div
        style={{
          transition: 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
        }}
        className={`grid ${soulseekCredsDirty ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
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
              Unsaved Soulseek connection changes
            </span>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setUsername(settings?.soulseek_username ?? '');
                  setPassword('');
                  setListenPort(settings?.listen_port ?? 50300);
                }}
              >
                Discard
              </Button>
              <Button
                size="sm"
                variant="primary"
                icon="save"
                loading={patchPending}
                onClick={() =>
                  patchSettings(
                    {
                      soulseek_username: username.trim(),
                      ...(password ? { soulseek_password: password } : {}),
                      listen_port: listenPort,
                      _section: 'downloads',
                    },
                    { onSuccess: () => setPassword('') },
                  )
                }
              >
                Save &amp; Reconnect
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div className="pt-1">
        <ToggleRow
          title="UPnP Automatic Port Forwarding"
          description={
            <span className="inline-flex items-center gap-1.5">
              <span>Open your Soulseek listen port automatically on supported routers.</span>
              <ModifiedDot modified={!upnp} />
            </span>
          }
          checked={upnp}
          onChange={(v) => {
            setUpnp(v);
            patchSettings({ upnp_enabled: v, _section: 'downloads' });
          }}
        />
      </div>
    </Card>
  );
}
