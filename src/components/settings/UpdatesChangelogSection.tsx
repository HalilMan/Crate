import { useEffect, useState } from 'react';
import { CHANGELOG_RELEASES } from '../../data/changelog';
import { openExternalUrl } from '../../lib/externalUrl';
import { useUiPrefsStore } from '../../state/uiPrefs';
import { APP_VERSION, GITHUB_REPO, getAppVersion, useUpdaterStore } from '../../state/updater';
import { Badge, Button, Card, Icon, RowList, ToggleRow, type BadgeTone } from '../../ui';
import { SystemBackupSection } from './SystemBackupSection';

function changelogCategoryTone(cat: string): BadgeTone {
  switch (cat) {
    case 'Design':
      return 'hires';
    case 'Speed & Engine':
      return 'ok';
    case 'Fixes':
      return 'warn';
    default:
      return 'accent';
  }
}

export function UpdatesChangelogSection({ appIcon }: { appIcon: string }) {
  const autoCheckUpdates = useUiPrefsStore((s) => s.autoCheckUpdates);
  const setAutoCheckUpdates = useUiPrefsStore((s) => s.setAutoCheckUpdates);
  const openWizardReplay = useUiPrefsStore((s) => s.openWizardReplay);
  const startTour = useUiPrefsStore((s) => s.startTour);
  const openWhatsNew = useUiPrefsStore((s) => s.openWhatsNew);

  const updateChecking = useUpdaterStore((s) => s.checking);
  const updateInfo = useUpdaterStore((s) => s.info);
  const updateStage = useUpdaterStore((s) => s.stage);
  const updatePercent = useUpdaterStore((s) => s.percent);
  const updateError = useUpdaterStore((s) => s.installError);
  const checkUpdate = useUpdaterStore((s) => s.checkDesktop);
  const installUpdate = useUpdaterStore((s) => s.installDesktop);

  const [appVersion, setAppVersion] = useState(APP_VERSION);
  const [expandedReleases, setExpandedReleases] = useState<Set<string>>(
    () => new Set(CHANGELOG_RELEASES[0] ? [CHANGELOG_RELEASES[0].version] : []),
  );

  useEffect(() => {
    let alive = true;
    void getAppVersion().then((v) => {
      if (alive && v) setAppVersion(v);
    });
    return () => {
      alive = false;
    };
  }, []);

  const displayVersion = updateInfo?.current_version || appVersion;

  const toggleReleaseExpanded = (version: string) => {
    setExpandedReleases((prev) => {
      const next = new Set(prev);
      if (next.has(version)) next.delete(version);
      else next.add(version);
      return next;
    });
  };

  return (
    <div className="space-y-5">
      <Card padding="lg" className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <span className="block h-12 w-12 shrink-0 overflow-hidden rounded-[22%] shadow-sm">
              <img
                src={`/app-icons/${appIcon}.png`}
                alt="Crate"
                className="h-full w-full scale-[1.04] object-cover"
              />
            </span>
            <div>
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Crate Desktop</h2>
              <p className="pd-caption pd-tabular text-[var(--pd-ink-2)]">
                Version {displayVersion} · Platter Dynamic 1
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="md"
              variant="secondary"
              icon="refresh"
              loading={updateChecking}
              onClick={() => void checkUpdate()}
            >
              Check for Updates
            </Button>
            {updateInfo?.available && (
              <Button
                size="md"
                variant="primary"
                icon="upgrade"
                loading={updateStage === 'downloading' || updateStage === 'installing'}
                onClick={() => void installUpdate()}
              >
                {updateStage === 'downloading'
                  ? `Downloading ${Math.max(0, Math.min(100, Math.round(updatePercent || 0)))}%`
                  : `Install v${updateInfo.version}`}
              </Button>
            )}
          </div>
        </div>

        {updateError && (
          <p className="selectable pd-caption text-[var(--pd-err)]">{updateError}</p>
        )}

        <ToggleRow
          title="Check for Updates Automatically"
          description="Quietly check GitHub Releases on launch and show a pill when a new version is ready."
          checked={autoCheckUpdates}
          onChange={setAutoCheckUpdates}
        />

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            size="sm"
            variant="secondary"
            icon="auto_awesome"
            onClick={() => openWhatsNew()}
          >
            What&apos;s New
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="rocket_launch"
            onClick={() => openWizardReplay()}
          >
            Replay Setup
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="help"
            onClick={() => startTour(0)}
          >
            Replay Quick Tour
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon="open_in_new"
            onClick={() => void openExternalUrl(`https://github.com/${GITHUB_REPO}`)}
          >
            GitHub Repository
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon="bug_report"
            onClick={() =>
              void openExternalUrl(`https://github.com/${GITHUB_REPO}/issues`)
            }
          >
            Issues
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon="forum"
            onClick={() => void openExternalUrl('https://discord.gg/xnfAFuZFQu')}
          >
            Join Discord
          </Button>
        </div>
      </Card>

      {/* Portable .cratebak Backup & Sanitized Diagnostics */}
      <SystemBackupSection />

      <Card padding="lg" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 className="pd-heading-sm text-[var(--pd-ink-1)]">What&apos;s New</h3>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Release history and highlights across Crate versions.
            </p>
          </div>
          <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
            v{displayVersion}
          </span>
        </div>

        <RowList bare>
          {CHANGELOG_RELEASES.map((rel, index) => {
            const isLatest = index === 0;
            const expanded = expandedReleases.has(rel.version);
            return (
              <div key={rel.version} className="py-3 first:pt-0 last:pb-0">
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => toggleReleaseExpanded(rel.version)}
                  style={{ borderRadius: 'var(--r-sm)' }}
                  className="group -mx-2 flex w-[calc(100%+16px)] cursor-pointer items-center justify-between gap-3 px-2 py-1.5 text-left transition-colors hover:bg-[var(--pd-surface-3)]/50"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Badge tone={isLatest ? 'accent' : 'neutral'}>v{rel.version}</Badge>
                    <span className="pd-body-md min-w-0 truncate font-semibold text-[var(--pd-ink-1)]">
                      {rel.headline}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="pd-caption pd-tabular text-[var(--pd-ink-3)]">
                      {rel.date}
                    </span>
                    <Icon
                      name="expand_more"
                      size={18}
                      className={`text-[var(--pd-ink-3)] transition-transform duration-200 ${
                        expanded ? 'rotate-180' : ''
                      }`}
                    />
                  </div>
                </button>

                {expanded && (
                  <div className="mt-3 space-y-4 pl-0.5">
                    <p className="pd-body-sm text-[var(--pd-ink-2)]">{rel.summary}</p>
                    <div className="space-y-3">
                      {rel.sections.map((sec) => (
                        <div key={sec.category} className="space-y-1.5">
                          <Badge tone={changelogCategoryTone(sec.category)}>
                            {sec.category}
                          </Badge>
                          <ul className="space-y-1.5 pl-1">
                            {sec.items.map((item, idx) => (
                              <li
                                key={idx}
                                className="pd-body-sm flex items-start gap-2.5 text-[var(--pd-ink-1)]"
                              >
                                <span
                                  style={{ backgroundColor: 'var(--pd-accent)' }}
                                  className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full opacity-80"
                                />
                                <span>{item}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </RowList>
      </Card>
    </div>
  );
}
