import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import { useDownloadsUiStore } from '../../state/downloadsUi';
import { Button, Card, ConfirmModal, Icon } from '../../ui';

export function SystemBackupSection() {
  const qc = useQueryClient();
  const pushToast = useDownloadsUiStore((s) => s.pushToast);

  const restoreInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingRestoreFile, setPendingRestoreFile] = useState<File | null>(null);
  const [restoreRestartNotice, setRestoreRestartNotice] = useState<string[] | null>(null);

  const exportBackupMut = useMutation({
    mutationFn: api.exportSystemBackup,
    onSuccess: ({ blob, filename }) => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
      pushToast({
        title: 'Backup exported',
        subtitle: filename,
        tone: 'success',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'Backup export failed',
        subtitle: err instanceof Error ? err.message : 'Unable to export backup',
        tone: 'error',
      });
    },
  });

  const restoreBackupMut = useMutation({
    mutationFn: (file: File) => api.restoreSystemBackup(file),
    onSuccess: (res) => {
      setPendingRestoreFile(null);
      setRestoreRestartNotice(res.restored_tables);
      qc.invalidateQueries({ queryKey: ['settings'] });
      qc.invalidateQueries({ queryKey: ['library'] });
      qc.invalidateQueries({ queryKey: ['stats'] });
      pushToast({
        title: 'Backup restored',
        subtitle: res.requires_restart
          ? 'Restart Crate to finish loading restored settings'
          : 'Restored cleanly',
        tone: 'success',
      });
    },
    onError: (err) => {
      setPendingRestoreFile(null);
      pushToast({
        title: 'Backup restore failed',
        subtitle: err instanceof Error ? err.message : 'Invalid or unreadable .cratebak archive',
        tone: 'error',
      });
    },
  });

  const copyDiagnosticsMut = useMutation({
    mutationFn: api.getSystemDiagnostics,
    onSuccess: async (res) => {
      try {
        await navigator.clipboard.writeText(res.markdown);
        pushToast({
          title: 'Diagnostic report copied',
          subtitle: 'Sanitized Markdown copied to clipboard (zero personal paths or keys)',
          tone: 'success',
        });
      } catch {
        pushToast({
          title: 'Diagnostic report ready',
          subtitle: 'Clipboard write was blocked by browser permissions',
          tone: 'default',
        });
      }
    },
    onError: (err) => {
      pushToast({
        title: 'Could not generate report',
        subtitle: err instanceof Error ? err.message : 'Diagnostics unavailable',
        tone: 'error',
      });
    },
  });

  return (
    <>
      <Card padding="lg" className="space-y-4">
        <div>
          <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">
            Backup &amp; Diagnostics
          </h3>
          <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
            Export portable configuration and stats archives or copy a strictly sanitized Markdown diagnostic report.
          </p>
        </div>

        <input
          ref={restoreInputRef}
          type="file"
          accept=".cratebak,.zip"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0] ?? null;
            e.target.value = '';
            if (file) setPendingRestoreFile(file);
          }}
        />

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="md"
            variant="secondary"
            icon="download"
            loading={exportBackupMut.isPending}
            onClick={() => exportBackupMut.mutate()}
          >
            Export Backup (.cratebak)
          </Button>
          <Button
            size="md"
            variant="secondary"
            icon="upload"
            loading={restoreBackupMut.isPending}
            onClick={() => restoreInputRef.current?.click()}
          >
            Restore Backup (.cratebak)
          </Button>
          <Button
            size="md"
            variant="secondary"
            icon="content_copy"
            loading={copyDiagnosticsMut.isPending}
            onClick={() => copyDiagnosticsMut.mutate()}
          >
            Copy Diagnostic Report
          </Button>
        </div>

        {restoreRestartNotice && (
          <div
            style={{
              borderRadius: 'var(--r-lg)',
              backgroundColor: 'color-mix(in srgb, var(--pd-ok) 12%, transparent)',
              border: '1px solid color-mix(in srgb, var(--pd-ok) 28%, transparent)',
            }}
            className="flex flex-wrap items-center justify-between gap-2 px-4 py-3"
          >
            <div className="flex items-center gap-2.5 text-[var(--pd-ok)]">
              <Icon name="restart_alt" size={18} filled />
              <p className="pd-caption font-medium">
                Backup restored ({restoreRestartNotice.join(', ')}). Restart Crate to apply all restored data cleanly.
              </p>
            </div>
          </div>
        )}
      </Card>

      <ConfirmModal
        open={pendingRestoreFile !== null}
        onClose={() => setPendingRestoreFile(null)}
        onConfirm={() => {
          if (pendingRestoreFile) restoreBackupMut.mutate(pendingRestoreFile);
        }}
        title="Restore backup archive?"
        description={
          pendingRestoreFile
            ? `This replaces your local Crate settings, genre aliases, and telemetry history with "${pendingRestoreFile.name}". A restart will be required afterwards.`
            : 'Restore selected .cratebak archive?'
        }
        confirmLabel="Restore Backup"
        danger
        loading={restoreBackupMut.isPending}
      />
    </>
  );
}
