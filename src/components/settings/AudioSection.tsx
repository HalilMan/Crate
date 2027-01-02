import { useEffect, useState } from 'react';
import type { AppSettings } from '../../api/types';
import { DEFAULT_PREFS, useUiPrefsStore } from '../../state/uiPrefs';
import { Badge, Button, Card, Icon, RowList, Segmented, ToggleRow } from '../../ui';
import { AdvancedAccordion, ModifiedDot, type PatchSettingsFn } from './shared';

export function AudioSection({
  settings,
  effectiveReduceMotion,
  patchSettings,
}: {
  settings: AppSettings | undefined;
  effectiveReduceMotion: boolean;
  patchSettings: PatchSettingsFn;
}) {
  const incognitoListening = useUiPrefsStore((s) => s.incognitoListening);
  const setIncognitoListening = useUiPrefsStore((s) => s.setIncognitoListening);
  const openShortcutsModal = useUiPrefsStore((s) => s.openShortcutsModal);

  const [allowLossy, setAllowLossy] = useState(true);
  const [preferHires, setPreferHires] = useState(true);
  const [manualSource, setManualSource] = useState(false);
  const [forensicsMode, setForensicsMode] = useState<'smart' | 'strict'>('smart');

  useEffect(() => {
    if (!settings) return;
    setAllowLossy(settings.allow_lossy_fallback);
    setPreferHires(settings.prefer_hires_24bit);
    setManualSource(settings.manual_source_selection);
    setForensicsMode(settings.forensics_mode === 'strict' ? 'strict' : 'smart');
  }, [settings]);

  const audioAdvancedModifiedCount =
    Number(!allowLossy) +
    Number(manualSource) +
    Number(forensicsMode !== 'smart');

  const audioModifiedCount =
    Number(incognitoListening !== DEFAULT_PREFS.incognitoListening) +
    Number(!preferHires) +
    audioAdvancedModifiedCount;

  return (
    <div className="space-y-5">
      <Card
        padding="lg"
        style={
          incognitoListening
            ? { boxShadow: 'inset 0 0 0 1px color-mix(in srgb, var(--pd-ink-2) 34%, transparent)' }
            : undefined
        }
        className="space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">
                Playback Privacy &amp; Audio Quality
              </h2>
              {incognitoListening && (
                <Badge tone="neutral" icon="visibility_off">
                  Incognito Active
                </Badge>
              )}
            </div>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Pause listening tracking quietly and set lossless quality priorities.
            </p>
          </div>
          {audioModifiedCount > 0 && (
            <Button
              size="sm"
              variant="ghost"
              icon="restart_alt"
              onClick={() => {
                setIncognitoListening(false);
                setPreferHires(true);
                setAllowLossy(true);
                setManualSource(false);
                setForensicsMode('smart');
                patchSettings({
                  prefer_hires_24bit: true,
                  allow_lossy_fallback: true,
                  manual_source_selection: false,
                  forensics_mode: 'smart',
                  _section: 'audio',
                });
              }}
            >
              Reset to Default
            </Button>
          )}
        </div>

        <RowList bare>
          <div className="py-2">
            <ToggleRow
              title="Incognito Listening"
              icon="visibility_off"
              description={
                <span className="inline-flex items-center gap-1.5">
                  <span>
                    Pause scrobbling and local Collector Stats recording. Displays a subtle pulsing ghost icon in the Mini Player while active.
                  </span>
                  <ModifiedDot modified={incognitoListening} />
                </span>
              }
              checked={incognitoListening}
              onChange={setIncognitoListening}
            />
          </div>
          <div className="py-2">
            <ToggleRow
              title="Prefer 24-Bit Hi-Res Masters"
              description={
                <span className="inline-flex items-center gap-1.5">
                  <span>
                    Rank verified 24-bit FLAC releases above 16-bit CD rips when available.
                  </span>
                  <ModifiedDot modified={!preferHires} />
                </span>
              }
              checked={preferHires}
              onChange={(v) => {
                setPreferHires(v);
                patchSettings({ prefer_hires_24bit: v, _section: 'audio' });
              }}
            />
          </div>
        </RowList>
      </Card>

      <Card padding="lg">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span
              style={{
                borderRadius: 'var(--r-sm)',
                backgroundColor: 'var(--pd-surface-3)',
              }}
              className="flex h-10 w-10 shrink-0 items-center justify-center text-[var(--pd-ink-1)]"
            >
              <Icon name="keyboard" size={20} />
            </span>
            <div>
              <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Keyboard Shortcuts</h2>
              <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
                Press <span className="font-semibold text-[var(--pd-ink-1)]">?</span> anywhere outside text inputs to open the full shortcut sheet.
              </p>
            </div>
          </div>
          <Button
            size="md"
            variant="secondary"
            icon="keyboard"
            onClick={openShortcutsModal}
          >
            View Shortcuts
          </Button>
        </div>
      </Card>

      <AdvancedAccordion
        title="Advanced"
        description="Lossy fallback rules, manual candidate picker, and FFT forensics strictness"
        modifiedCount={audioAdvancedModifiedCount}
        reduceMotion={effectiveReduceMotion}
      >
        <RowList bare>
          <div className="py-2">
            <ToggleRow
              title="Allow Lossy Fallback (320k MP3)"
              description={
                <span className="inline-flex items-center gap-1.5">
                  <span>
                    Fall back to high-bitrate MP3 only when zero lossless peers exist.
                  </span>
                  <ModifiedDot modified={!allowLossy} />
                </span>
              }
              checked={allowLossy}
              onChange={(v) => {
                setAllowLossy(v);
                patchSettings({ allow_lossy_fallback: v, _section: 'audio' });
              }}
            />
          </div>
          <div className="py-2">
            <ToggleRow
              title="Manual Source Selection"
              description={
                <span className="inline-flex items-center gap-1.5">
                  <span>
                    Always open the Soulseek candidate picker before starting a download.
                  </span>
                  <ModifiedDot modified={manualSource} />
                </span>
              }
              checked={manualSource}
              onChange={(v) => {
                setManualSource(v);
                patchSettings({ manual_source_selection: v, _section: 'audio' });
              }}
            />
          </div>
        </RowList>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <div>
            <div className="flex items-center gap-2">
              <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">
                FFT Forensics Strictness
              </p>
              <ModifiedDot modified={forensicsMode !== 'smart'} />
            </div>
            <p className="pd-caption text-[var(--pd-ink-2)]">
              Smart mode allows warm vintage masters; Strict flags any shelf below 19 kHz.
            </p>
          </div>
          <Segmented<'smart' | 'strict'>
            size="md"
            value={forensicsMode}
            onChange={(v) => {
              setForensicsMode(v);
              patchSettings({ forensics_mode: v, _section: 'audio' });
            }}
            options={[
              { value: 'smart', label: 'Smart' },
              { value: 'strict', label: 'Strict' },
            ]}
          />
        </div>
      </AdvancedAccordion>
    </div>
  );
}
