import { useUiPrefsStore } from '../state/uiPrefs';
import { Button, Icon, Modal } from '../ui';

interface ShortcutItem {
  keys: string[];
  label: string;
  description: string;
}

interface ShortcutGroup {
  title: string;
  icon: string;
  items: ShortcutItem[];
}

const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: 'Navigation & Search',
    icon: 'explore',
    items: [
      { keys: ['Ctrl', 'K'], label: 'Command Palette', description: 'Search albums, artists, actions, and settings' },
      { keys: ['/'], label: 'Focus Search', description: 'Jump straight into the active search bar' },
      { keys: ['Ctrl', 'B'], label: 'Toggle Sidebar', description: 'Collapse or expand the navigation rail' },
      { keys: ['Ctrl', ','], label: 'Open Settings', description: 'Jump directly to Crate preferences' },
      { keys: ['Alt', '← / →'], label: 'History Navigation', description: 'Move back or forward between views' },
      { keys: ['T'], label: 'Open Downloads', description: 'Inspect active Soulseek transfers and queue' },
    ],
  },
  {
    title: 'Playback',
    icon: 'play_circle',
    items: [
      { keys: ['Space'], label: 'Play / Pause', description: 'Toggle playback when a track is loaded' },
    ],
  },
  {
    title: 'View & Studio',
    icon: 'graphic_eq',
    items: [
      { keys: ['Shift', 'I'], label: 'Studio Telemetry', description: 'Reveal inline bit depth, kHz, codecs, and peer speeds' },
      { keys: ['Ctrl', '+ / -'], label: 'Zoom In / Out', description: 'Adjust desktop interface scale smoothly' },
      { keys: ['Ctrl', '0'], label: 'Reset Zoom', description: 'Return interface scale to 100%' },
      { keys: ['?'], label: 'Keyboard Shortcuts', description: 'Open or close this shortcut reference' },
      { keys: ['Esc'], label: 'Dismiss Overlay', description: 'Close the active modal, sheet, or search overlay' },
    ],
  },
];

export function KeyboardShortcutsModal() {
  const open = useUiPrefsStore((s) => s.shortcutsModalOpen);
  const close = useUiPrefsStore((s) => s.closeShortcutsModal);

  return (
    <Modal
      open={open}
      onClose={close}
      title="Keyboard Shortcuts"
      subtitle="Navigate Crate cleanly without leaving the keyboard"
      maxWidth="md"
      footer={
        <Button size="md" variant="secondary" onClick={close}>
          Done
        </Button>
      }
    >
      <div className="space-y-5 pb-4">
        {SHORTCUT_GROUPS.map((group) => (
          <div key={group.title} className="space-y-2">
            <div className="flex items-center gap-2 px-1">
              <Icon name={group.icon} size={18} className="text-[var(--pd-accent)]" />
              <h3 className="pd-body-sm font-semibold text-[var(--pd-ink-1)]">{group.title}</h3>
            </div>
            <div
              style={{ borderRadius: 'var(--r-lg)' }}
              className="bg-[var(--pd-surface-1)] p-2"
            >
              {group.items.map((item, idx) => (
                <div key={item.label}>
                  {idx > 0 && (
                    <div aria-hidden="true" className="mx-2 h-px bg-[var(--pd-hairline)]" />
                  )}
                  <div className="flex items-center justify-between gap-4 px-2.5 py-2.5">
                    <div className="min-w-0">
                      <p className="pd-body-sm font-medium text-[var(--pd-ink-1)]">{item.label}</p>
                      <p className="pd-caption text-[var(--pd-ink-2)]">{item.description}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {item.keys.map((key, kIdx) => (
                        <span key={`${item.label}-${key}-${kIdx}`} className="inline-flex items-center gap-1">
                          {kIdx > 0 && (
                            <span className="pd-micro text-[var(--pd-ink-3)]">+</span>
                          )}
                          <kbd
                            style={{
                              borderRadius: 'var(--r-pill)',
                              backgroundColor: 'var(--pd-surface-3)',
                              border: '1px solid var(--pd-hairline-strong)',
                            }}
                            className="pd-micro pd-tabular inline-flex h-6 min-w-[26px] items-center justify-center px-2.5 text-[var(--pd-ink-1)]"
                          >
                            {key}
                          </kbd>
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}
