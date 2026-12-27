import { Check } from 'lucide-react';
import { Select } from '@openbitfun/ui';
import type { CSSProperties } from 'react';
import { useStore } from 'zustand';
import { sessionPaneLayoutStore } from '@/app/scenes/session/sessionPaneLayoutStore';
import {
  DEFAULT_DARK_APPEARANCE_ID,
  DEFAULT_LIGHT_APPEARANCE_ID,
  SYSTEM_APPEARANCE_ID,
  getBuiltinAppearanceSwatch,
  isPrismAppearanceId,
  useAppearance,
  type AppearanceCatalogEntry,
} from '@/infrastructure/appearance';
import { useI18n } from '@/infrastructure/i18n';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { SettingsRow } from '../primitives';

function previewPalette(id: string): CSSProperties | undefined {
  const palette = getBuiltinAppearanceSwatch(id);
  if (!palette) return undefined;
  return {
    '--flint-mini-side': palette.sidebar,
    '--flint-mini-canvas': palette.canvas,
    '--flint-mini-surface': palette.surface,
    '--flint-mini-accent': palette.accent,
    '--flint-mini-ink': palette.text,
    '--flint-mini-border': palette.border,
  } as CSSProperties;
}

function Tile({ name, theme, mode, selected, disabled, choose }: {
  name: string;
  theme?: string;
  mode?: 'split' | 'overlay';
  selected: boolean;
  disabled?: boolean;
  choose: () => void;
}) {
  return (
    <button
      type="button"
      className="flint-appearance-tile"
      aria-pressed={selected}
      data-appearance-id={theme}
      data-panel-mode={mode}
      disabled={disabled}
      onClick={choose}
    >
      <span className="flint-appearance-mini" aria-hidden="true" style={theme ? previewPalette(theme) : undefined}>
        <span className="flint-appearance-mini__side"><i /><i /><i /></span>
        <span className="flint-appearance-mini__chat"><i /><i /><span /></span>
        {mode && <span className="flint-appearance-mini__panel"><i /><i /><i /></span>}
      </span>
      <span className="flint-appearance-tile__caption">
        <span>{name}</span>
        {selected && <Check size={14} aria-hidden="true" />}
      </span>
    </button>
  );
}

export function SkinRow() {
  const { t } = useI18n('settings/appearance');
  const { t: application } = useI18n('settings/application');
  const { selectedAppearanceId, select, appearances, initialized, status } = useAppearance();
  const theme = useSettingsApply({ value: selectedAppearanceId, onCommit: select });
  const busy = !initialized || status === 'applying' || theme.pending;
  const builtin = appearances.filter(item => item.source === 'builtin');
  const prism = builtin.filter(item => isPrismAppearanceId(item.id));
  // Show Paper, Obsidian, and all Prism built-in themes together in a clean 3×2 grid.
  const featured = [
    builtin.find(item => item.id === DEFAULT_LIGHT_APPEARANCE_ID),
    builtin.find(item => item.id === DEFAULT_DARK_APPEARANCE_ID),
    ...prism,
  ].filter((item): item is AppearanceCatalogEntry => !!item);

  function label(entry: AppearanceCatalogEntry) {
    if (entry.source !== 'builtin' || entry.id === DEFAULT_LIGHT_APPEARANCE_ID || entry.id === DEFAULT_DARK_APPEARANCE_ID) {
      return entry.name;
    }
    return application(`appearance.presets.${entry.id.replace(/^builtin\./, '')}.name`, { defaultValue: entry.name });
  }

  const options = [
    { value: SYSTEM_APPEARANCE_ID, label: application('appearance.systemAppearance'), group: t('theme.builtinTheme') },
    ...appearances.filter(item => item.source === 'builtin' || item.isFlintSkin || item.id === theme.value)
      .map(item => ({
        value: item.id,
        label: label(item),
        group: item.source === 'builtin' ? t('theme.builtinTheme') : t(item.isFlintSkin ? 'flintSkin.title' : 'skin.title'),
      })),
  ];
  return (
    <SettingsRow id="appearance.skin" width="block" feedback={theme}>
      <div className="flint-appearance-themes">
        <div className="flint-appearance-tiles" role="group" aria-label={t('theme.quickSwitch')}>
          {featured.map(item => (
            <Tile key={item.id} theme={item.id} name={label(item)} selected={theme.value === item.id}
              disabled={busy} choose={() => void theme.apply(item.id)} />
          ))}
        </div>
        <div className="flint-appearance-themes__picker">
          <Select size="sm" aria-label={t('theme.builtinTheme')} data-testid="appearance-builtin-theme-select"
            options={options} value={theme.value} disabled={busy} popupWidth="content"
            onValueChange={value => void theme.apply(String(value))} />
        </div>
      </div>
    </SettingsRow>
  );
}

export function SidebarStyleRow() {
  const { t } = useI18n('settings/appearance');
  const displayMode = useStore(sessionPaneLayoutStore, state => state.displayMode);
  const setDisplayMode = useStore(sessionPaneLayoutStore, state => state.setDisplayMode);
  const layout = useSettingsApply({ value: displayMode, onCommit: setDisplayMode });
  return (
    <SettingsRow id="appearance.sidebarStyle" width="block" feedback={layout}>
      <div className="flint-appearance-tiles flint-appearance-tiles--layout" role="group" aria-label={t('sessionPanel.displayMode')}>
        {(['split', 'overlay'] as const).map(mode => (
          <Tile key={mode} mode={mode} name={t(`sessionPanel.${mode}`)} selected={layout.value === mode}
            choose={() => void layout.apply(mode)} />
        ))}
      </div>
    </SettingsRow>
  );
}
