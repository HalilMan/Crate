import { useUiPrefsStore, type SidebarNavId } from '../../state/uiPrefs';
import { Button, Card, Segmented, ToggleRow } from '../../ui';
import { HomeLayoutList } from '../HomeLayoutList';
import { HOME_SECTION_LABELS, SIDEBAR_LABELS } from './shared';

export function SidebarSection({
  onRequestResetSidebar,
}: {
  onRequestResetSidebar: () => void;
}) {
  const sidebarExpandOnHover = useUiPrefsStore((s) => s.sidebarExpandOnHover);
  const setSidebarExpandOnHover = useUiPrefsStore((s) => s.setSidebarExpandOnHover);
  const sidebarOrder = useUiPrefsStore((s) => s.sidebarOrder);
  const sidebarHidden = useUiPrefsStore((s) => s.sidebarHidden);
  const setSidebarOrder = useUiPrefsStore((s) => s.setSidebarOrder);
  const setSidebarItemVisible = useUiPrefsStore((s) => s.setSidebarItemVisible);
  const homeSectionOrder = useUiPrefsStore((s) => s.homeSectionOrder);
  const homeSectionHidden = useUiPrefsStore((s) => s.homeSectionHidden);
  const homeRecentCols = useUiPrefsStore((s) => s.homeRecentCols);
  const adaptiveHomeOrder = useUiPrefsStore((s) => s.adaptiveHomeOrder);
  const setHomeSectionOrder = useUiPrefsStore((s) => s.setHomeSectionOrder);
  const setHomeSectionVisible = useUiPrefsStore((s) => s.setHomeSectionVisible);
  const setHomeRecentCols = useUiPrefsStore((s) => s.setHomeRecentCols);
  const setAdaptiveHomeOrder = useUiPrefsStore((s) => s.setAdaptiveHomeOrder);
  const resetHomeCustomization = useUiPrefsStore((s) => s.resetHomeCustomization);

  return (
    <div className="space-y-4">
      <Card padding="lg" className="space-y-2">
        <div>
          <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Behavior</h2>
          <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
            Drag the sidebar edge to resize (180–320px), click the edge or press Ctrl+B to collapse.
          </p>
        </div>
        <ToggleRow
          title="Expand on hover"
          description="When collapsed to the slim icon rail, hovering smoothly expands the sidebar as an overlay without shifting page content."
          checked={sidebarExpandOnHover}
          onChange={setSidebarExpandOnHover}
        />
      </Card>

      <Card padding="lg" className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Sidebar Customization</h2>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Toggle visibility and reorder navigation items. Changes apply immediately.
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            icon="restart_alt"
            onClick={onRequestResetSidebar}
          >
            Reset Default Order
          </Button>
        </div>

        <HomeLayoutList<SidebarNavId>
          items={sidebarOrder.map((id) => ({
            id,
            label: SIDEBAR_LABELS[id].label,
            icon: SIDEBAR_LABELS[id].icon,
            desc: SIDEBAR_LABELS[id].desc,
          }))}
          hiddenIds={sidebarHidden}
          disabledToggleIds={['home']}
          onReorder={setSidebarOrder}
          onToggleVisible={setSidebarItemVisible}
          toggleAriaContext="in sidebar"
        />
      </Card>

      <Card padding="lg" className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="pd-heading-sm text-[var(--pd-ink-1)]">Home Layout</h2>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Customize section order, visibility, and Recently Added column density.
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            icon="restart_alt"
            onClick={resetHomeCustomization}
          >
            Reset Home
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 pb-1">
          <div>
            <p className="pd-body-md font-medium text-[var(--pd-ink-1)]">
              Recently Added Density
            </p>
            <p className="pd-caption mt-0.5 text-[var(--pd-ink-2)]">
              Choose grid density for Recently Added on Home.
            </p>
          </div>
          <Segmented<'standard' | 'compact'>
            size="md"
            value={homeRecentCols === 'compact' ? 'compact' : 'standard'}
            onChange={setHomeRecentCols}
            options={[
              { value: 'standard', label: 'Standard' },
              { value: 'compact', label: 'Compact' },
            ]}
          />
        </div>

        <ToggleRow
          title="Adaptive Time-of-Day Order"
          description="Gently shifts visible shelves for morning discovery, afternoon rotation, and late-night digging."
          icon="schedule"
          checked={adaptiveHomeOrder}
          onChange={setAdaptiveHomeOrder}
        />

        <HomeLayoutList
          items={homeSectionOrder.map((id) => ({
            id,
            label: HOME_SECTION_LABELS[id].label,
            icon: HOME_SECTION_LABELS[id].icon,
            desc: HOME_SECTION_LABELS[id].desc,
          }))}
          hiddenIds={homeSectionHidden}
          reorderDisabled={adaptiveHomeOrder}
          onReorder={setHomeSectionOrder}
          onToggleVisible={setHomeSectionVisible}
        />
      </Card>
    </div>
  );
}
