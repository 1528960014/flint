import type {
  AIModelConfig,
  ReasoningConfig,
  ReasoningPreset,
  ReasoningPresetAction,
} from '../types';

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function canonicalReasoningConfig(config?: Partial<AIModelConfig> | null): ReasoningConfig {
  const normalized = normalizeReasoningConfig(config?.reasoning);
  // Probed capability facts are persisted at the model level; the editor draft
  // carries them inside `reasoning` so one round trip keeps them visible.
  const efforts = normalized.supported_reasoning_efforts?.length
    ? normalized.supported_reasoning_efforts
    : config?.supported_reasoning_efforts;
  return {
    ...normalized,
    ...(Array.isArray(efforts) && efforts.length > 0
      ? { supported_reasoning_efforts: [...efforts] }
      : {}),
    ...(normalized.reasoning_off_strategy || config?.reasoning_off_strategy
      ? { reasoning_off_strategy: normalized.reasoning_off_strategy ?? config?.reasoning_off_strategy }
      : {}),
  };
}

/**
 * Strips editor-only capability hints before a config reaches the backend.
 * The backend `ReasoningConfig` rejects unknown fields and stores
 * `supported_reasoning_efforts` / `reasoning_off_strategy` on the model itself.
 */
export function toPersistedReasoningConfig(
  config?: ReasoningConfig | null,
): ReasoningConfig | undefined {
  if (!config) return undefined;
  return {
    catalog: config.catalog ?? { source: 'auto' },
    ...(nonEmpty(config.default_preset) ? { default_preset: config.default_preset.trim() } : {}),
    presets: Array.isArray(config.presets) ? config.presets.map(clonePreset) : [],
  };
}

export function normalizeReasoningConfig(config?: ReasoningConfig | null): ReasoningConfig {
  return {
    catalog: config?.catalog ?? { source: 'auto' },
    default_preset: nonEmpty(config?.default_preset) ? config.default_preset.trim() : undefined,
    presets: Array.isArray(config?.presets) ? config.presets.map(clonePreset) : [],
    // Probed capability facts ride with the config so an editor round trip
    // never silently drops them.
    ...(Array.isArray(config?.supported_reasoning_efforts) && config.supported_reasoning_efforts.length > 0
      ? { supported_reasoning_efforts: [...config.supported_reasoning_efforts] }
      : {}),
    ...(config?.reasoning_off_strategy
      ? { reasoning_off_strategy: config.reasoning_off_strategy }
      : {}),
  };
}

export function clonePreset(preset: ReasoningPreset): ReasoningPreset {
  return {
    ...preset,
    actions: Array.isArray(preset.actions)
      ? JSON.parse(JSON.stringify(preset.actions)) as ReasoningPresetAction[]
      : [],
  };
}

export function cloneReasoningConfig(config: ReasoningConfig): ReasoningConfig {
  return normalizeReasoningConfig(config);
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validAction(action: ReasoningPresetAction): boolean {
  switch (action.type) {
    case 'effort':
      return nonEmpty(action.value);
    case 'toggle':
      return typeof action.enabled === 'boolean';
    case 'budget_tokens':
      return Number.isSafeInteger(action.value) && action.value > 0;
    case 'request_patch':
      return isJsonObject(action.body);
  }
}

const SINGLETON_REASONING_ACTION_TYPES = new Set<ReasoningPresetAction['type']>([
  'effort',
  'toggle',
  'budget_tokens',
]);

function isSingletonReasoningActionType(
  type: ReasoningPresetAction['type'],
): boolean {
  return SINGLETON_REASONING_ACTION_TYPES.has(type);
}

function hasDuplicateSingletonActions(actions: ReasoningPresetAction[]): boolean {
  const seen = new Set<ReasoningPresetAction['type']>();
  for (const action of actions) {
    if (isSingletonReasoningActionType(action.type) && seen.has(action.type)) return true;
    seen.add(action.type);
  }
  return false;
}

export type ReasoningConfigValidationError =
  | 'catalog_binding'
  | 'preset_id'
  | 'duplicate_preset_id'
  | 'preset_setting'
  | 'default_preset';

export function validateReasoningConfig(
  config?: ReasoningConfig | null,
  additionalPresetIds: Iterable<string> = [],
): ReasoningConfigValidationError | null {
  const normalized = normalizeReasoningConfig(config);
  if (
    normalized.catalog?.source === 'models_dev'
    && (!nonEmpty(normalized.catalog.provider) || !nonEmpty(normalized.catalog.model))
  ) {
    return 'catalog_binding';
  }

  const ids = new Set<string>();
  const selectableIds = new Set(
    Array.from(additionalPresetIds, presetId => presetId.trim()).filter(Boolean),
  );
  for (const preset of normalized.presets ?? []) {
    const id = preset.id.trim();
    if (!id) return 'preset_id';
    if (ids.has(id)) return 'duplicate_preset_id';
    ids.add(id);
    if (
      !preset.disabled
      && (
        !preset.actions?.length
        || !preset.actions.every(validAction)
        || hasDuplicateSingletonActions(preset.actions)
      )
    ) {
      return 'preset_setting';
    }
    if (!preset.disabled && preset.actions?.length) selectableIds.add(id);
  }

  if (normalized.default_preset && !selectableIds.has(normalized.default_preset)) {
    return 'default_preset';
  }

  return null;
}
