import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import type { AppSettings } from '../../api/types';
import { formatMediaCacheBytes } from '../../lib/liveMedia';
import {
  Button,
  Card,
  ConfirmModal,
  Icon,
  IconButton,
  Input,
  RowList,
  Segmented,
  ToggleRow,
} from '../../ui';
import { AdvancedAccordion, type PatchSettingsFn } from './shared';

export function LibrarySection({
  isOpen,
  settings,
  effectiveReduceMotion,
  patchSettings,
  patchPending,
  flashSaved,
}: {
  isOpen: boolean;
  settings: AppSettings | undefined;
  effectiveReduceMotion: boolean;
  patchSettings: PatchSettingsFn;
  patchPending: boolean;
  flashSaved: (key: string) => void;
}) {
  const qc = useQueryClient();

  const [libraryPath, setLibraryPath] = useState('');
  const [fetchLyricsOnImport, setFetchLyricsOnImport] = useState(true);
  const [localOnlyFolders, setLocalOnlyFolders] = useState<string[]>([]);
  const [newLocalOnlyInput, setNewLocalOnlyInput] = useState('');
  const [launchAtStartup, setLaunchAtStartup] = useState(false);
  const [minimizeToTray, setMinimizeToTray] = useState(true);
  const [desktopNotif, setDesktopNotif] = useState(true);
  const [trashRetentionDays, setTrashRetentionDays] = useState<number>(14);
  const [emptyTrashConfirm, setEmptyTrashConfirm] = useState<'app' | 'legacy' | null>(null);
  const [trashNotice, setTrashNotice] = useState<string | null>(null);
  const [stagingNotice, setStagingNotice] = useState<string | null>(null);
  const stagingNoticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (stagingNoticeTimerRef.current !== null) {
        window.clearTimeout(stagingNoticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!settings) return;
    setLibraryPath(settings.library_path);
    setFetchLyricsOnImport(settings.fetch_lyrics_on_import ?? true);
    setLocalOnlyFolders(settings.local_only_folders ?? []);
    setLaunchAtStartup(settings.launch_at_startup);
    setMinimizeToTray(settings.minimize_to_tray_on_close ?? true);
    setDesktopNotif(settings.desktop_notifications_on_import ?? true);
    setTrashRetentionDays(settings.trash_retention_days ?? 14);
  }, [settings]);

  const { data: trashStats, refetch: refetchTrashStats } = useQuery({
    queryKey: ['system', 'trash-stats'],
    queryFn: api.getTrashStats,
    enabled: isOpen,
  });

  const scanMut = useMutation({
    mutationFn: api.triggerLibraryScan,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['library'] }),
  });

  const pickFolderMut = useMutation({
    mutationFn: api.pickLibraryFolder,
    onSuccess: (res) => {
      if (res.path) {
        setLibraryPath(res.path);
        patchSettings({ library_path: res.path, _section: 'library' });
      }
    },
  });

  const cleanupStagingMut = useMutation({
    mutationFn: api.cleanupStaging,
    onSuccess: (res) => {
      const mb = (res.freed_bytes / (1024 * 1024)).toFixed(1);
      setStagingNotice(`Removed ${res.removed_files} file(s), freed ${mb} MB`);
      if (stagingNoticeTimerRef.current !== null) {
        window.clearTimeout(stagingNoticeTimerRef.current);
      }
      stagingNoticeTimerRef.current = window.setTimeout(() => {
        stagingNoticeTimerRef.current = null;
        setStagingNotice(null);
      }, 4000);
    },
  });

  const emptyTrashMut = useMutation({
    mutationFn: (includeLegacy: boolean) => api.emptyTrash(includeLegacy),
    onSuccess: (res, includeLegacy) => {
      setEmptyTrashConfirm(null);
      qc.invalidateQueries({ queryKey: ['system', 'trash-stats'] });
      void refetchTrashStats();
      const totalFiles = res.removed_files + (includeLegacy ? res.legacy_removed_files : 0);
      const totalBytes = res.freed_bytes + (includeLegacy ? res.legacy_freed_bytes : 0);
      setTrashNotice(
        totalFiles > 0
          ? `Removed ${totalFiles} ${totalFiles === 1 ? 'file' : 'files'}, freed ${formatMediaCacheBytes(totalBytes)}`
          : 'Trash is already empty',
      );
      flashSaved('library');
    },
    onError: (err) => {
      setEmptyTrashConfirm(null);
      setTrashNotice((err as Error).message || 'Could not empty Trash');
    },
  });

  const libraryAdvancedModifiedCount =
    Number(localOnlyFolders.length > 0) +
    Number(launchAtStartup) +
    Number(!minimizeToTray) +
    Number(!desktopNotif);

  const libraryPathDirty = useMemo(() => {
    if (!settings) return false;
    const trimmed = libraryPath.trim();
    return trimmed.length > 0 && trimmed !== (settings.library_path ?? '').trim();
  }, [settings, libraryPath]);

  return (
    <>
      <Card padding="lg">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Music Library Folder</h2>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Root directory scanned by Crate and shared with Soulseek.
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            icon="refresh"
            loading={scanMut.isPending}
            onClick={() => scanMut.mutate()}
          >
            Rescan Disk
          </Button>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div className="min-w-[240px] flex-1">
            <Input
              size="md"
              value={libraryPath}
              onChange={(e) => setLibraryPath(e.target.value)}
              placeholder="C:\Users\you\Music"
              className="text-[13px]"
            />
          </div>
          <Button
            size="md"
            variant="secondary"
            icon="folder_open"
            loading={pickFolderMut.isPending}
            onClick={() => pickFolderMut.mutate()}
          >
            Browse
          </Button>
        </div>

        <div
          style={{
            transition: 'grid-template-rows var(--pd-dur-decel) var(--pd-ease-decel), margin-top var(--pd-dur-decel) var(--pd-ease-decel)',
          }}
          className={`grid ${libraryPathDirty ? 'mt-4 grid-rows-[1fr]' : 'mt-0 grid-rows-[0fr]'}`}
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
                Unsaved library path change
              </span>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setLibraryPath(settings?.library_path ?? '')}
                >
                  Discard
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon="save"
                  loading={patchPending}
                  onClick={() =>
                    patchSettings({ library_path: libraryPath.trim(), _section: 'library' })
                  }
                >
                  Save Path
                </Button>
              </div>
            </div>
          </div>
        </div>
      </Card>

      <Card padding="lg" className="space-y-2">
        <ToggleRow
          title="Fetch Synced Lyrics on Import"
          description="Automatically save .lrc lyrics alongside imported lossless tracks."
          checked={fetchLyricsOnImport}
          onChange={(v) => {
            setFetchLyricsOnImport(v);
            patchSettings({ fetch_lyrics_on_import: v, _section: 'library' });
          }}
        />
      </Card>

      <Card padding="lg" className="space-y-4" data-testid="settings-trash-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Trash &amp; Cleanup</h2>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Soft-deleted duplicates and replaced files are isolated inside Crate app data, outside your Music folder.
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            icon="delete_sweep"
            disabled={(trashStats?.file_count ?? 0) === 0 || emptyTrashMut.isPending}
            loading={emptyTrashMut.isPending && emptyTrashConfirm === 'app'}
            onClick={() => setEmptyTrashConfirm('app')}
          >
            Empty Trash
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="pd-body-sm pd-tabular font-medium text-[var(--pd-ink-1)]">
              {trashStats
                ? trashStats.file_count === 0
                  ? 'Crate Trash is empty'
                  : `${trashStats.file_count.toLocaleString()} ${trashStats.file_count === 1 ? 'file' : 'files'} · ${formatMediaCacheBytes(trashStats.total_bytes)}`
                : 'Checking Trash size...'}
            </p>
            <p className="pd-caption text-[var(--pd-ink-2)]">
              {trashNotice ??
                (trashRetentionDays === 0
                  ? 'Auto-purge is turned off. Files stay until emptied manually.'
                  : `Files older than ${trashRetentionDays} days are purged automatically in the background.`)}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="pd-caption text-[var(--pd-ink-2)]">Auto-purge</span>
            <Segmented
              size="sm"
              aria-label="Trash auto-purge retention"
              value={String(
                [7, 14, 30, 0].includes(trashRetentionDays) ? trashRetentionDays : 14,
              )}
              onChange={(val) => {
                const next = Number.parseInt(val, 10);
                setTrashRetentionDays(next);
                patchSettings({ trash_retention_days: next, _section: 'library' });
              }}
              options={[
                { value: '7', label: '7 days' },
                { value: '14', label: '14 days' },
                { value: '30', label: '30 days' },
                { value: '0', label: 'Never' },
              ]}
            />
          </div>
        </div>

        {(trashStats?.legacy_file_count ?? 0) > 0 && (
          <div
            style={{
              borderRadius: 'var(--r-sm)',
              backgroundColor: 'var(--pd-surface-3)',
            }}
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            data-testid="settings-legacy-trash-banner"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <Icon
                name="folder_delete"
                size={18}
                style={{ color: 'var(--pd-warn)' }}
                className="mt-0.5 shrink-0"
              />
              <div className="min-w-0">
                <p className="pd-body-sm pd-tabular font-medium text-[var(--pd-ink-1)]">
                  Legacy Music/.trash detected ({trashStats!.legacy_file_count.toLocaleString()}{' '}
                  {trashStats!.legacy_file_count === 1 ? 'file' : 'files'} ·{' '}
                  {formatMediaCacheBytes(trashStats!.legacy_total_bytes)})
                </p>
                <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                  Older .trash files left inside your Music folder can be scanned as duplicate tracks by players like Noctis.
                </p>
              </div>
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon="cleaning_services"
              loading={emptyTrashMut.isPending && emptyTrashConfirm === 'legacy'}
              onClick={() => setEmptyTrashConfirm('legacy')}
            >
              Clean Legacy Music/.trash
            </Button>
          </div>
        )}
      </Card>

      <AdvancedAccordion
        title="Advanced"
        description="Ignored local-only folders, Windows startup & tray behavior, and staging cache cleanup"
        modifiedCount={libraryAdvancedModifiedCount}
        reduceMotion={effectiveReduceMotion}
      >
        <div className="space-y-4">
          <div>
            <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
              Local-Only Ignored Folders
            </h3>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Subfolders excluded from missing-track and upgrade hunts (e.g. voice memos, DJ edits).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-[200px] flex-1">
              <Input
                size="md"
                value={newLocalOnlyInput}
                onChange={(e) => setNewLocalOnlyInput(e.target.value)}
                placeholder="Folder name (e.g. Demos, Podcasts)"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newLocalOnlyInput.trim()) {
                    const next = Array.from(
                      new Set([...localOnlyFolders, newLocalOnlyInput.trim()]),
                    );
                    setLocalOnlyFolders(next);
                    setNewLocalOnlyInput('');
                    patchSettings({ local_only_folders: next, _section: 'library' });
                  }
                }}
              />
            </div>
            <Button
              size="md"
              variant="secondary"
              icon="add"
              disabled={!newLocalOnlyInput.trim()}
              onClick={() => {
                const next = Array.from(
                  new Set([...localOnlyFolders, newLocalOnlyInput.trim()]),
                );
                setLocalOnlyFolders(next);
                setNewLocalOnlyInput('');
                patchSettings({ local_only_folders: next, _section: 'library' });
              }}
            >
              Add Folder
            </Button>
          </div>

          {localOnlyFolders.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {localOnlyFolders.map((dir) => (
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
                      const next = localOnlyFolders.filter((d) => d !== dir);
                      setLocalOnlyFolders(next);
                      patchSettings({ local_only_folders: next, _section: 'library' });
                    }}
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        <div aria-hidden="true" className="h-px bg-[var(--pd-hairline)]" />

        <div className="space-y-3">
          <h3 className="pd-body-md font-semibold text-[var(--pd-ink-1)]">
            Desktop &amp; Maintenance
          </h3>
          <RowList bare>
            <div className="py-2">
              <ToggleRow
                title="Launch Crate at Startup"
                description="Start in the background when you sign in to Windows."
                checked={launchAtStartup}
                onChange={(v) => {
                  setLaunchAtStartup(v);
                  patchSettings({ launch_at_startup: v, _section: 'library' });
                }}
              />
            </div>
            <div className="py-2">
              <ToggleRow
                title="Minimize to System Tray on Close"
                description="Keep downloads running quietly in the tray when closing the window."
                checked={minimizeToTray}
                onChange={(v) => {
                  setMinimizeToTray(v);
                  patchSettings({ minimize_to_tray_on_close: v, _section: 'library' });
                }}
              />
            </div>
            <div className="py-2">
              <ToggleRow
                title="Desktop Notifications on Import"
                description="Show a subtle OS toast when a track or album finishes importing."
                checked={desktopNotif}
                onChange={(v) => {
                  setDesktopNotif(v);
                  patchSettings({
                    desktop_notifications_on_import: v,
                    _section: 'library',
                  });
                }}
              />
            </div>
          </RowList>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <div>
              <p className="pd-body-sm font-medium text-[var(--pd-ink-1)]">Staging Cache</p>
              <p className="pd-caption text-[var(--pd-ink-2)]">
                {stagingNotice ?? 'Clear leftover temporary files from cancelled transfers.'}
              </p>
            </div>
            <Button
              size="sm"
              variant="secondary"
              icon="cleaning_services"
              loading={cleanupStagingMut.isPending}
              onClick={() => cleanupStagingMut.mutate()}
            >
              Clean Staging
            </Button>
          </div>
        </div>
      </AdvancedAccordion>

      <ConfirmModal
        open={emptyTrashConfirm !== null}
        onClose={() => setEmptyTrashConfirm(null)}
        onConfirm={() => {
          const includeLegacy = emptyTrashConfirm === 'legacy';
          emptyTrashMut.mutate(includeLegacy);
        }}
        title={
          emptyTrashConfirm === 'legacy'
            ? 'Empty Trash and clean legacy Music/.trash?'
            : 'Empty Crate Trash?'
        }
        description={
          emptyTrashConfirm === 'legacy'
            ? 'This permanently removes files in Crate Trash and the legacy .trash folder inside your Music directory. Active tracks and lyrics in your library are never touched.'
            : 'This permanently removes files inside Crate Trash and clears matching undo entries. Active tracks and lyrics in your library are never touched.'
        }
        confirmLabel={emptyTrashConfirm === 'legacy' ? 'Clean Legacy & Empty' : 'Empty Trash'}
        danger
        loading={emptyTrashMut.isPending}
      />
    </>
  );
}
