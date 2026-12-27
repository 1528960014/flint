import { useState, type KeyboardEvent } from 'react';
import { useStore } from 'zustand';
import { IconButton, Input, NumberInput, Select, Switch } from '@openbitfun/ui';
import { RotateCcw } from 'lucide-react';
import { effortVisualsStore } from '@/infrastructure/appearance/preferences/effortVisualsStore';
import {
  DEFAULT_FLOW_CHAT_WIDTH,
  MIN_FLOW_CHAT_WIDTH,
  flowChatWidthStore,
} from '@/infrastructure/appearance/preferences/flowChatWidthStore';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import {
  PRESET_UI_BASE_PX,
  fontPreferenceService,
  useFontPreference,
  type FontSizeLevel,
  type UiFontSizePreference,
} from '@/infrastructure/font-preference';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { SettingsRow } from '../primitives';

// NumberInput owns IME, blur/Enter commit and Escape rollback. Keep Escape local.
function onStepperKey(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key === 'Escape') event.stopPropagation();
}

const levels: FontSizeLevel[] = ['compact', 'small', 'default', 'medium', 'large', 'custom'];

async function commitFont(uiSize: UiFontSizePreference) {
  // The legacy setUiSize logs but swallows persistence failures. Write once via
  // the throwing host queue, then publish the saved value to all font subscribers.
  const scope = getActiveSurfaceScope();
  await configManager.setConfig('font', { uiSize });
  scope.assertCurrent('apply font preference');
  await fontPreferenceService.reloadFromConfig();
}

export function FontSizeRow() {
  const { t } = useI18n('settings/application');
  const { preference, loading } = useFontPreference();
  const font = useSettingsApply({ value: preference.uiSize, onCommit: commitFont });
  const [sample, setSample] = useState('');
  const { level, customPx } = font.value;
  const px = level === 'custom' ? customPx ?? PRESET_UI_BASE_PX.default : PRESET_UI_BASE_PX[level];
  const customLabel = t('appearance.fontSize.customPxLabel');
  return (
    <SettingsRow id="appearance.fontSize" width="input" hint={t('appearance.fontSize.hint')} feedback={font}>
      <div className="flint-appearance-font" data-testid="appearance-font-section">
        <Select size="sm" value={level} disabled={loading || font.pending}
          data-testid="appearance-ui-font-level-group" aria-label={t('appearance.fontSize.uiSizeLabel')}
          options={levels.map(value => ({ value, label: t(`appearance.fontSize.levels.${value}`) }))}
          onValueChange={value => {
            const next = levels.find(item => item === value);
            if (next) void font.apply(next === 'custom' ? { level: next, customPx: px } : { level: next });
          }} />
        {level === 'custom' && (
          <NumberInput size="sm" variant="stepper" unit="px" min={12} max={20} step={1}
            value={px} disabled={loading || font.pending} aria-label={customLabel}
            decrementLabel={`${customLabel} −1`} incrementLabel={`${customLabel} +1`}
            onKeyDown={onStepperKey}
            onValueChange={value => void font.apply({ level: 'custom', customPx: Math.round(value) })} />
        )}
        <Input size="sm" aria-label={t('appearance.fontSize.previewLabel')} data-testid="appearance-ui-font-preview-input"
          value={sample} onValueChange={setSample} autoComplete="off" spellCheck={false}
          placeholder={t('appearance.fontSize.previewPlaceholder')} style={{ fontSize: `${px}px` }} />
      </div>
    </SettingsRow>
  );
}

function verifyLocalStorageWrite(key: string, value: string): void {
  if (typeof window === 'undefined' || typeof window.localStorage === 'undefined') return;
  window.localStorage.setItem(key, value);
}

export function ChatWidthRow() {
  const { t } = useI18n('settings/appearance');
  const { preferredWidth, setPreferredWidth } = useStore(flowChatWidthStore);
  const width = useSettingsApply({
    value: preferredWidth,
    onCommit: next => {
      const normalized = Math.max(MIN_FLOW_CHAT_WIDTH, Math.round(next));
      verifyLocalStorageWrite('openbitfun:appearance:flowChatWidth', String(normalized));
      setPreferredWidth(normalized);
    },
  });
  return (
    <SettingsRow id="appearance.chatWidth" width="input" feedback={width}
      hint={t('contentWidth.description', { min: MIN_FLOW_CHAT_WIDTH })}>
      <div className="flint-appearance-width">
        <NumberInput size="sm" variant="stepper" unit="px" min={MIN_FLOW_CHAT_WIDTH} step={10}
          value={width.value} aria-label={t('contentWidth.label')} onKeyDown={onStepperKey}
          decrementLabel={t('contentWidth.decrease')} incrementLabel={t('contentWidth.increase')}
          onValueChange={value => void width.apply(Math.round(value))} />
        <IconButton size="sm" variant="quiet" icon={<RotateCcw size={14} aria-hidden="true" />}
          aria-label={t('contentWidth.reset')} title={t('contentWidth.reset')}
          disabled={width.value === DEFAULT_FLOW_CHAT_WIDTH} onClick={() => void width.apply(DEFAULT_FLOW_CHAT_WIDTH)} />
      </div>
    </SettingsRow>
  );
}

export function EffortRow() {
  const { t } = useI18n('settings/appearance');
  const { enabled, setEnabled } = useStore(effortVisualsStore);
  const effort = useSettingsApply({
    value: enabled,
    onCommit: next => {
      const normalized = Boolean(next);
      verifyLocalStorageWrite('openbitfun:appearance:effortVisuals', String(normalized));
      setEnabled(normalized);
    },
  });
  return (
    <SettingsRow id="appearance.effort" width="switch" feedback={effort}
      description={t('effortVisuals.label')} hint={t('effortVisuals.description')}>
      <Switch checked={effort.value} data-testid="effort-visuals-switch" aria-label={t('effortVisuals.label')}
        onChange={event => void effort.apply(event.currentTarget.checked)} />
    </SettingsRow>
  );
}
