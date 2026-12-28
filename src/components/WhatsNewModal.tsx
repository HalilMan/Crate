import { useMemo, useState } from 'react';
import {
  CHANGELOG_RELEASES,
  type ChangelogHighlight,
  type ChangelogRelease,
} from '../data/changelog';
import { APP_VERSION } from '../state/updater';
import { useUiPrefsStore } from '../state/uiPrefs';
import { Badge, Button, Icon, IconButton, Modal, type BadgeTone } from '../ui';

export const LAST_SEEN_VERSION_KEY = 'crate.last_seen_version';

export function markChangelogSeen(version = APP_VERSION) {
  try {
    localStorage.setItem(LAST_SEEN_VERSION_KEY, version);
  } catch {
    // ignore storage errors
  }
}

function toneColorVar(tone: ChangelogHighlight['tone']): string {
  switch (tone) {
    case 'ok':
      return 'var(--pd-ok)';
    case 'warn':
      return 'var(--pd-warn)';
    case 'hires':
      return 'var(--pd-hires)';
    default:
      return 'var(--pd-accent)';
  }
}

function fallbackIconForCategory(cat: string): { icon: string; tone: ChangelogHighlight['tone'] } {
  switch (cat) {
    case 'Design':
      return { icon: 'palette', tone: 'hires' };
    case 'Speed & Engine':
      return { icon: 'bolt', tone: 'ok' };
    case 'Fixes':
      return { icon: 'verified', tone: 'warn' };
    default:
      return { icon: 'auto_awesome', tone: 'accent' };
  }
}

function resolveHighlights(release: ChangelogRelease): ChangelogHighlight[] {
  if (release.highlights && release.highlights.length > 0) {
    return release.highlights.slice(0, 4);
  }
  const derived: ChangelogHighlight[] = [];
  for (const sec of release.sections) {
    const meta = fallbackIconForCategory(sec.category);
    for (const item of sec.items) {
      if (derived.length >= 4) break;
      const parts = item.split(/[:—–]/);
      const rawTitle = parts[0]?.trim() || sec.category;
      const title = rawTitle.length > 44 ? `${rawTitle.slice(0, 41).trim()}…` : rawTitle;
      const description =
        parts.length > 1 ? parts.slice(1).join(':').trim() : item.trim();
      derived.push({
        icon: meta.icon,
        tone: meta.tone,
        title,
        description,
      });
    }
    if (derived.length >= 4) break;
  }
  return derived;
}

export function WhatsNewModal() {
  const whatsNewOpen = useUiPrefsStore((s) => s.whatsNewOpen);
  const closeWhatsNew = useUiPrefsStore((s) => s.closeWhatsNew);
  const [showFullChangelog, setShowFullChangelog] = useState(false);
  const [selectedVer, setSelectedVer] = useState(CHANGELOG_RELEASES[0]?.version ?? APP_VERSION);

  const activeRelease =
    CHANGELOG_RELEASES.find((r) => r.version === selectedVer) ?? CHANGELOG_RELEASES[0];

  const highlights = useMemo(
    () => (activeRelease ? resolveHighlights(activeRelease) : []),
    [activeRelease],
  );

  const handleClose = () => {
    markChangelogSeen(APP_VERSION);
    setShowFullChangelog(false);
    closeWhatsNew();
  };

  const categoryTone = (cat: string): BadgeTone => {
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
  };

  const displayVersion = activeRelease?.version ?? APP_VERSION;

  return (
    <Modal
      open={whatsNewOpen}
      onClose={handleClose}
      ariaLabel={`What's new in Crate ${displayVersion}`}
      maxWidth="sm"
      className={showFullChangelog ? '!max-w-[520px]' : '!max-w-[440px]'}
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <Button
            size="sm"
            variant="ghost"
            icon={showFullChangelog ? 'expand_less' : 'article'}
            onClick={() => setShowFullChangelog((v) => !v)}
          >
            {showFullChangelog ? 'Highlights only' : 'Full changelog'}
          </Button>
          <Button size="md" variant="primary" onClick={handleClose}>
            Continue
          </Button>
        </div>
      }
    >
      {activeRelease && (
        <div className="space-y-5">
          {/* Calm Apple / Linear-style Header */}
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                  What&apos;s new in Crate {displayVersion}
                </h2>
                <Badge tone="accent">v{displayVersion}</Badge>
              </div>
              <p className="pd-caption text-[var(--pd-ink-2)]">{activeRelease.date}</p>
            </div>
            <IconButton
              icon="close"
              label="Close"
              size="sm"
              variant="ghost"
              pill
              onClick={handleClose}
            />
          </div>

          {/* 3-4 Headline Highlights (zero wall-of-text scrollbar on open) */}
          {!showFullChangelog ? (
            <ul className="space-y-3.5">
              {highlights.map((hl, idx) => {
                const color = toneColorVar(hl.tone);
                return (
                  <li key={idx} className="flex items-start gap-3">
                    <div
                      aria-hidden="true"
                      style={{
                        borderRadius: 'var(--r-sm)',
                        backgroundColor: `color-mix(in srgb, ${color} 14%, transparent)`,
                        color,
                      }}
                      className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center"
                    >
                      <Icon name={hl.icon} size={18} filled />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">{hl.title}</p>
                      <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">{hl.description}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="space-y-4">
              <div className="pd-scrollbar-none flex flex-wrap items-center gap-1.5">
                {CHANGELOG_RELEASES.map((rel) => {
                  const active = rel.version === activeRelease.version;
                  return (
                    <Button
                      key={rel.version}
                      size="sm"
                      variant={active ? 'primary' : 'secondary'}
                      onClick={() => setSelectedVer(rel.version)}
                    >
                      v{rel.version}
                    </Button>
                  );
                })}
              </div>

              <div
                style={{
                  borderRadius: 'var(--r-sm)',
                  backgroundColor: 'var(--pd-surface-1)',
                  border: '1px solid var(--pd-hairline)',
                }}
                className="p-3.5"
              >
                <p className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">
                  {activeRelease.headline}
                </p>
                <p className="pd-caption mt-1 text-[var(--pd-ink-2)]">{activeRelease.summary}</p>
              </div>

              <div className="space-y-3.5">
                {activeRelease.sections.map((sec) => (
                  <div key={sec.category} className="space-y-1.5">
                    <Badge tone={categoryTone(sec.category)}>{sec.category}</Badge>
                    <ul className="space-y-1.5 pl-1">
                      {sec.items.map((item, idx) => (
                        <li
                          key={idx}
                          className="pd-caption flex items-start gap-2 text-[var(--pd-ink-1)]"
                        >
                          <span
                            style={{ backgroundColor: 'var(--pd-accent)' }}
                            className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full opacity-80"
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
      )}
    </Modal>
  );
}
