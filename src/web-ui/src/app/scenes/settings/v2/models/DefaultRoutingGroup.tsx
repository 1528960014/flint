import { useEffect, useMemo, useState } from 'react';
import { Combobox, type ComboboxOption } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { agentAPI } from '@/infrastructure/api/service-api/AgentAPI';
import { useModelSelectPresentation } from '@/infrastructure/config/components/ModelSelectPresentation';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import {
  filterSelectableTextChatModels,
  isSelectableModelForCapability,
} from '@/infrastructure/config/services/modelCategory';
import type {
  AIModelConfig,
  DefaultModelsConfig,
  TaskModelSelection,
  TaskModelsConfig,
} from '@/infrastructure/config/types';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { SettingsRow, SettingsRowGroup } from '../primitives';
import { modelsCopy } from './copy';

type Slot = 'primary' | 'fast' | 'economy' | 'image_understanding';

function pickValue(value: string | number | (string | number)[]): string {
  return String(Array.isArray(value) ? (value[0] ?? '') : value);
}

interface SlotRowProps {
  id: string;
  title: string;
  hint?: string;
  value: string;
  options: ComboboxOption[];
  disabled: boolean;
  onCommit: (next: string) => Promise<void>;
}

function RoutingSlotRow({ id, title, hint, value, options, disabled, onCommit }: SlotRowProps) {
  const state = useSettingsApply<string>({ value, onCommit });
  return (
    <SettingsRow id={id} title={title} hint={hint} width="input" feedback={state}>
      <Combobox
        size="sm"
        aria-label={title}
        value={state.value}
        options={options}
        disabled={disabled || state.pending}
        onValueChange={next => void state.apply(pickValue(next))}
      />
    </SettingsRow>
  );
}

interface DefaultRoutingGroupProps {
  models: AIModelConfig[];
  defaults: DefaultModelsConfig;
  taskModels: TaskModelsConfig;
  disabled: boolean;
  onDefaultsChange: (next: DefaultModelsConfig) => void;
  onTaskModelsChange: (next: TaskModelsConfig) => void;
}

export function DefaultRoutingGroup({
  models,
  defaults,
  taskModels,
  disabled,
  onDefaultsChange,
  onTaskModelsChange,
}: DefaultRoutingGroupProps) {
  const { t, i18n } = useTranslation('settings/default-model');
  const { t: tModels } = useTranslation('settings/models');
  const copy = modelsCopy(i18n?.language);
  const { buildModelOption } = useModelSelectPresentation();
  const scope = getActiveSurfaceScope();
  const [routingAvailable, setRoutingAvailable] = useState(false);

  useEffect(() => {
    let active = true;
    void agentAPI.getModelRoutingStatus()
      .then(status => {
        if (active && scope.isCurrent()) {
          setRoutingAvailable(status.apiVersion === 1 && status.available === true);
        }
      })
      .catch(() => {
        if (active && scope.isCurrent()) setRoutingAvailable(false);
      });
    return () => { active = false; };
  }, [scope]);

  const chatModels = useMemo(() => filterSelectableTextChatModels(models), [models]);
  const visionModels = useMemo(
    () => models.filter(model => isSelectableModelForCapability(model, 'image_understanding')),
    [models],
  );
  const enabledModels = useMemo(
    () => models.filter((model): model is AIModelConfig & { id: string } => Boolean(model.enabled && model.id?.trim())),
    [models],
  );

  const primaryOptions = useMemo(() => chatModels.map(buildModelOption), [chatModels, buildModelOption]);
  const fastOptions = useMemo(
    () => [{ label: t('core.fast.notSet'), value: '' }, ...primaryOptions],
    [primaryOptions, t],
  );
  const economyOptions = useMemo(
    () => [{ label: t('core.economy.notSet'), value: '' }, ...primaryOptions],
    [primaryOptions, t],
  );
  const visionOptions = useMemo(
    () => [{ label: t('optional.notSet'), value: '' }, ...visionModels.map(buildModelOption)],
    [visionModels, buildModelOption, t],
  );

  const titleSelection = taskModels.session_title.kind === 'inherit'
    ? 'inherit'
    : taskModels.session_title.model_id;
  const titleOptions = useMemo(() => {
    const base = [
      { label: tModels('sessionTitle.model.inherit'), value: 'inherit' },
      { label: tModels('sessionTitle.model.fast'), value: 'fast' },
      { label: tModels('sessionTitle.model.primary'), value: 'primary' },
      ...enabledModels.map(buildModelOption),
    ];
    if (titleSelection && !['inherit', 'fast', 'primary'].includes(titleSelection)
      && !base.some(option => option.value === titleSelection)) {
      base.push({
        label: tModels('sessionTitle.models.unavailable', { id: titleSelection }),
        value: titleSelection,
        disabled: true,
      });
    }
    return base;
  }, [buildModelOption, enabledModels, tModels, titleSelection]);

  const commitSlot = async (slot: Slot, nextId: string) => {
    const modelId = nextId || null;
    if (slot === 'economy') {
      const support = await agentAPI.getModelRoutingStatus();
      scope.assertCurrent();
      if (support.apiVersion !== 1 || !support.available) {
        throw new Error('Model routing is unsupported by this host');
      }
    }
    const updated = await configManager.updateConfig<DefaultModelsConfig>(
      'ai.default_models',
      current => ({ ...current, [slot]: modelId }),
    );
    if (scope.isCurrent()) onDefaultsChange(updated);
  };

  const commitSessionTitle = async (nextId: string) => {
    const selection: TaskModelSelection = nextId === 'inherit'
      ? { kind: 'inherit' }
      : { kind: 'fixed', model_id: nextId };
    const updated = await configManager.updateConfig<TaskModelsConfig>(
      'ai.task_models',
      current => ({
        session_title: selection,
        git_commit: current?.git_commit ?? { kind: 'fixed', model_id: 'fast' },
      }),
    );
    if (scope.isCurrent()) onTaskModelsChange(updated);
  };

  const controlsDisabled = disabled || models.length === 0;

  return (
    <SettingsRowGroup title={copy.routingGroup}>
      <RoutingSlotRow
        id="models.primary"
        title={t('core.primary.label')}
        hint={t('core.primary.description')}
        value={defaults.primary ?? ''}
        options={primaryOptions}
        disabled={controlsDisabled || chatModels.length === 0}
        onCommit={next => commitSlot('primary', next)}
      />
      <RoutingSlotRow
        id="models.fast"
        title={t('core.fast.label')}
        hint={t('core.fast.description')}
        value={defaults.fast ?? ''}
        options={fastOptions}
        disabled={controlsDisabled}
        onCommit={next => commitSlot('fast', next)}
      />
      {routingAvailable && (
        <RoutingSlotRow
          id="models.smart"
          title={t('core.economy.label')}
          hint={t('core.economy.description')}
          value={defaults.economy ?? ''}
          options={economyOptions}
          disabled={controlsDisabled}
          onCommit={next => commitSlot('economy', next)}
        />
      )}
      <RoutingSlotRow
        id="models.vision"
        title={t('optional.capabilities.image_understanding.label')}
        hint={t('optional.capabilities.image_understanding.description')}
        value={defaults.image_understanding ?? ''}
        options={visionOptions}
        disabled={controlsDisabled}
        onCommit={next => commitSlot('image_understanding', next)}
      />
      <RoutingSlotRow
        id="models.sessionTitle"
        title={copy.sessionTitleModel}
        value={titleSelection}
        options={titleOptions}
        disabled={disabled}
        onCommit={commitSessionTitle}
      />
    </SettingsRowGroup>
  );
}
