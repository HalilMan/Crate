import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import type { AppSettings } from '../../api/types';
import { formatSpeed } from '../../state/downloadsUi';
import { useUiPrefsStore } from '../../state/uiPrefs';
import {
  Button,
  Card,
  ConfirmModal,
  EmptyState,
  IconButton,
  Input,
  RowList,
  SearchInput,
  Segmented,
  Select,
} from '../../ui';
import {
  AUTO_CLEAR_OPTIONS,
  AdvancedAccordion,
  FILENAME_PRESETS,
  renderTemplatePreview,
  type PatchSettingsFn,
} from './shared';

export function DownloadsPeersSection({
  isOpen,
  settings,
  effectiveReduceMotion,
  patchSettings,
  patchPending,
}: {
  isOpen: boolean;
  settings: AppSettings | undefined;
  effectiveReduceMotion: boolean;
  patchSettings: PatchSettingsFn;
  patchPending: boolean;
}) {
  const studioTelemetry = useUiPrefsStore((s) => s.studioTelemetry);

  const [maxConcurrent, setMaxConcurrent] = useState(3);
  const [minSpeedKbps, setMinSpeedKbps] = useState(0);
  const [autoClearMins, setAutoClearMins] = useState(0);
  const [filenameTemplate, setFilenameTemplate] = useState('{track} - {title}');
  const [excludedShares, setExcludedShares] = useState<string[]>([]);
  const [newShareInput, setNewShareInput] = useState('');
  const [peerSearch, setPeerSearch] = useState('');
  const [peerFilter, setPeerFilter] = useState<'cooldown' | 'history'>('cooldown');
  const [confirmResetPeer, setConfirmResetPeer] = useState<string | null>(null);

  useEffect(() => {
    if (!settings) return;
    setMaxConcurrent(settings.max_concurrent_downloads ?? 3);
    setMinSpeedKbps(settings.min_peer_speed_kbps ?? 0);
    setAutoClearMins(settings.auto_clear_completed_mins ?? 0);
    setFilenameTemplate(settings.filename_template || '{track} - {title}');
    setExcludedShares(settings.excluded_share_dirs ?? []);
  }, [settings]);

  const { data: peers = [], refetch: refetchPeers } = useQuery({
    queryKey: ['peers'],
    queryFn: api.getPeerReputations,
    enabled: isOpen,
  });

  const unblockPeerMut = useMutation({
    mutationFn: (user: string) => api.resetPeerReputation(user),
    onSuccess: () => void refetchPeers(),
  });

  const resetAllPeersMut = useMutation({
    mutationFn: (scope: 'cooldown' | 'all') => api.resetAllPeerReputations(scope),
    onSuccess: () => void refetchPeers(),
  });

  const activeCooldownPeers = useMemo(() => peers.filter((p) => p.is_cooled_down), [peers]);

  const downloadsAdvancedModifiedCount =
    Number(filenameTemplate !== '{track} - {title}') +
    Number(excludedShares.length > 0) +
    Number(activeCooldownPeers.length > 0);

  const historyPeers = useMemo(
    () =>
      peers.filter(
        (p) => p.is_cooled_down || p.reject_count > 0 || p.stall_count > 0 || p.fake_count > 0,
      ),
    [peers],
  );

  const visiblePeers = useMemo(() => {
    const base = peerFilter === 'cooldown' ? activeCooldownPeers : historyPeers;
    const q = peerSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((p) => p.username.toLowerCase().includes(q));
  }, [activeCooldownPeers, historyPeers, peerFilter, peerSearch]);

  const filenameDirty = useMemo(() => {
    if (!settings) return false;
    const savedTpl = settings.filename_template || '{track} - {title}';
    const currentTpl = filenameTemplate.trim() || '{track} - {title}';
    return currentTpl !== savedTpl;
  }, [settings, filenameTemplate]);

  return (
    <>
      <Card padding="lg" className="space-y-4">
        <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Queue &amp; Limits</h2>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="min-w-0">
            <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">
              Max Concurrent Downloads
            </p>
            <Select
              size="md"
              className="w-full"
              value={String(maxConcurrent)}
              onChange={(v) => {
                const n = Number(v);
                setMaxConcurrent(n);
                patchSettings({ max_concurrent_downloads: n, _section: 'downloads' });
              }}
              options={[1, 2, 3, 4, 5, 6].map((n) => ({
                value: String(n),
                label: `${n} simultaneous`,
              }))}
            />
          </div>
          <div className="min-w-0">
            <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">Min Peer Speed</p>
            <Select
              size="md"
              className="w-full"
              value={String(minSpeedKbps)}
              onChange={(v) => {
                const n = Number(v);
                setMinSpeedKbps(n);
                patchSettings({ min_peer_speed_kbps: n, _section: 'downloads' });
              }}
              options={[
                { value: '0', label: 'No minimum' },
                { value: '100', label: '100 KB/s+' },
                { value: '250', label: '250 KB/s+' },
                { value: '500', label: '500 KB/s+' },
                { value: '1000', label: '1 MB/s+' },
              ]}
            />
          </div>
          <div className="min-w-0">
            <p className="pd-caption mb-1.5 text-[var(--pd-ink-2)]">
              Auto-Clear Completed
            </p>
            <Select
              size="md"
              className="w-full"
              value={String(autoClearMins)}
              onChange={(v) => {
                const n = Number(v);
                setAutoClearMins(n);
                patchSettings({ auto_clear_completed_mins: n, _section: 'downloads' });
              }}
              options={AUTO_CLEAR_OPTIONS}
            />
          </div>
        </div>
      </Card>

      {/* Collapsible 16px Advanced Accordion (Downloads & Soulseek) */}
      <AdvancedAccordion
        title="Advanced"
        description="Filename templates, excluded upload share folders, and peer cooldown reputation"
        modifiedCount={downloadsAdvancedModifiedCount}
        reduceMotion={effectiveReduceMotion}
      >
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">Filename Template</p>
            <span className="pd-caption text-[var(--pd-ink-3)]">
              Preview: {renderTemplatePreview(filenameTemplate)}
            </span>
          </div>
          <Input
            size="md"
            value={filenameTemplate}
            onChange={(e) => setFilenameTemplate(e.target.value)}
            placeholder="{track} - {title}"
          />
          <div className="flex flex-wrap gap-1.5">
            {FILENAME_PRESETS.map((p) => (
              <Button
                key={p.value}
                size="sm"
                variant={filenameTemplate === p.value ? 'secondary' : 'ghost'}
                onClick={() => setFilenameTemplate(p.value)}
              >
                {p.label}
              </Button>
            ))}
          </div>

          <div
            style={{
              transition: effectiveReduceMotion
                ? 'none'
                : 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel)',
            }}
            className={`grid ${filenameDirty ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
          >
            <div className="overflow-hidden">
              <div
                style={{
                  borderRadius: 'var(--r-sm)',
                  backgroundColor: 'var(--pd-surface-3)',
                }}
                className="mt-2 flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
              >
                <span className="pd-body-sm text-[var(--pd-ink-1)]">
                  Unsaved filename template
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      setFilenameTemplate(settings?.filename_template || '{track} - {title}')
                    }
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
                        filename_template: filenameTemplate.trim() || '{track} - {title}',
                        _section: 'downloads',
                      })
                    }
                  >
                    Save Template
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />

        <div className="space-y-4">
          <div>
            <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
              Excluded Share Folders
            </h3>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Subfolders kept private from Soulseek uploads.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-[200px] flex-1">
              <Input
                size="md"
                value={newShareInput}
                onChange={(e) => setNewShareInput(e.target.value)}
                placeholder="Folder name to exclude from sharing"
              />
            </div>
            <Button
              size="md"
              variant="secondary"
              icon="add"
              disabled={!newShareInput.trim()}
              onClick={() => {
                const next = Array.from(new Set([...excludedShares, newShareInput.trim()]));
                setExcludedShares(next);
                setNewShareInput('');
                patchSettings({ excluded_share_dirs: next, _section: 'downloads' });
              }}
            >
              Exclude
            </Button>
          </div>
          {excludedShares.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {excludedShares.map((dir) => (
                <div
                  key={dir}
                  style={{
                    borderRadius: 'var(--r-pill)',
                    backgroundColor: 'var(--pd-surface-3)',
                  }}
                  className="inline-flex h-8 items-center gap-1.5 pl-3 pr-1 text-[var(--pd-ink-1)]"
                >
                  <span className="pd-caption font-medium">{dir}</span>
                  <IconButton
                    size="sm"
                    variant="ghost"
                    pill
                    icon="close"
                    label={`Remove ${dir}`}
                    onClick={() => {
                      const next = excludedShares.filter((d) => d !== dir);
                      setExcludedShares(next);
                      patchSettings({ excluded_share_dirs: next, _section: 'downloads' });
                    }}
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
                Peer Reputation
              </h3>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Peers automatically cooled down after stalls, rejections, or failed FFT checks.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Segmented<'cooldown' | 'history'>
                size="sm"
                value={peerFilter}
                onChange={setPeerFilter}
                options={[
                  { value: 'cooldown', label: 'Cooled Down', badge: activeCooldownPeers.length },
                  { value: 'history', label: 'All Flagged', badge: historyPeers.length },
                ]}
              />
              {activeCooldownPeers.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={resetAllPeersMut.isPending}
                  onClick={() => resetAllPeersMut.mutate('cooldown')}
                >
                  Unblock All
                </Button>
              )}
            </div>
          </div>

          {historyPeers.length > 0 && (
            <SearchInput
              size="sm"
              value={peerSearch}
              onValueChange={setPeerSearch}
              placeholder="Filter peer username…"
              className="max-w-xs"
            />
          )}

          {visiblePeers.length === 0 ? (
            <EmptyState
              icon="verified_user"
              title="No peers in cooldown"
              description="All Soulseek peers are currently eligible for downloads."
            />
          ) : (
            <RowList bare className="max-h-60 overflow-y-auto">
              {visiblePeers.map((p) => (
                <div
                  key={p.username}
                  className="flex items-center justify-between gap-3 py-2.5"
                >
                  <div className="min-w-0">
                    <p className="selectable pd-body-sm truncate font-medium text-[var(--pd-ink-1)]">
                      {p.username}
                    </p>
                    <p className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                      {p.reject_count} rejects · {p.stall_count} stalls · {p.fake_count} fakes
                      {studioTelemetry && p.avg_speed_bps > 0 ? ` · ${formatSpeed(p.avg_speed_bps)}` : ''}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setConfirmResetPeer(p.username)}
                  >
                    Reset
                  </Button>
                </div>
              ))}
            </RowList>
          )}
        </div>
      </AdvancedAccordion>

      <ConfirmModal
        open={confirmResetPeer !== null}
        onClose={() => setConfirmResetPeer(null)}
        onConfirm={() => {
          const peer = confirmResetPeer;
          setConfirmResetPeer(null);
          if (peer) unblockPeerMut.mutate(peer);
        }}
        title={confirmResetPeer ? `Reset reputation for ${confirmResetPeer}?` : 'Reset peer?'}
        description="This clears any cooldown or failure history recorded for this Soulseek peer."
        confirmLabel="Reset Peer"
        loading={unblockPeerMut.isPending}
      />
    </>
  );
}
