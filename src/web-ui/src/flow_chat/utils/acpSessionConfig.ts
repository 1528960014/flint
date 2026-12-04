import type {
  AcpSessionConfigOption,
  AcpSessionConfigValue,
  AcpSessionModelOption,
} from '@/infrastructure/api/service-api/ACPClientAPI';
import type { ReasoningCatalogProjection } from '@/infrastructure/api/service-api/AIApi';

const FAST_MODE_CONFIG_ID = 'fast-mode';
const FAST_MODE_ON_VALUE = 'on';
const FAST_MODE_OFF_VALUE = 'off';

export interface AcpFastModeState {
  option: AcpSessionConfigOption;
  enabled: boolean;
}

export interface AcpModeState {
  option: Extract<AcpSessionConfigOption, { type: 'select' }>;
  currentValue: string;
  /**
   * Nothing left to pick. An agent that fixes a session's mode says so by
   * publishing only the mode in force — a client cannot know an agent's own
   * rule, and one that allows switching mid-conversation keeps its full list.
   */
  locked: boolean;
}

/**
 * The session mode selector, if the agent offers one.
 *
 * ACP's `mode` category is exactly "the picker that is not the model picker",
 * so this stays generic: dsh-acp publishes its agent presets here, claude-code
 * and codex publish their own permission modes.
 */
export function resolveAcpModeState(
  options: AcpSessionConfigOption[],
): AcpModeState | null {
  const option = options.find(candidate => candidate.category === 'mode');
  if (!option || option.type !== 'select' || option.options.length === 0) return null;
  if (!option.options.some(candidate => candidate.value === option.currentValue)) return null;

  return {
    option,
    currentValue: option.currentValue,
    locked: option.options.length <= 1,
  };
}

const DEFAULT_MODE_VALUES = new Set([
  'default',
  'normal',
  'standard',
  'code',
  'chat',
  'agent',
  'build',
]);

const PLAN_MODE_VALUES = new Set([
  'plan',
  'plan_mode',
  'plan-mode',
  'architect',
]);

/**
 * Suppresses redundant ACP mode triggers next to the model capsule.
 *
 * When an external engine advertises models or reasoning alongside a trivial
 * mode option (a single locked "Default" entry, or only a default/plan pair
 * that duplicates the composer's left-side Plan toggle), rendering a second
 * unlabeled dropdown beside the model capsule creates visual clutter.
 * Mode-only engines without a model trigger keep their mode picker visible.
 */
export function shouldHideRedundantAcpModeSelector(
  mode: AcpModeState | null,
  context: {
    hasModelTrigger: boolean;
    hasPlanToggle?: boolean;
  },
): boolean {
  if (!mode || !context.hasModelTrigger) return false;
  const values = mode.option.options.map(candidate => candidate.value.trim().toLowerCase());
  if (values.length <= 1) return true;

  if (context.hasPlanToggle !== false && values.length === 2) {
    const hasDefault = values.some(value => DEFAULT_MODE_VALUES.has(value));
    const hasPlan = values.some(value => PLAN_MODE_VALUES.has(value));
    if (hasDefault && hasPlan) return true;
  }

  return false;
}

export interface AcpReasoningState {
  option: Extract<AcpSessionConfigOption, { type: 'select' }>;
  projection: ReasoningCatalogProjection;
  selectedPreset: string;
}

export function resolveAcpReasoningState(
  options: AcpSessionConfigOption[],
): AcpReasoningState | null {
  const option = options.find(candidate => candidate.category === 'thought_level');
  if (!option || option.type !== 'select' || option.options.length === 0) return null;
  if (!option.options.some(candidate => candidate.value === option.currentValue)) return null;

  return {
    option,
    selectedPreset: option.currentValue,
    projection: {
      status: 'known',
      default_preset: option.currentValue,
      presets: option.options.map((candidate, index) => ({
        id: candidate.value,
        label: candidate.name,
        order: index,
        actions: [{ type: 'effort', value: candidate.value }],
        source: 'adapter_fallback',
      })),
    },
  };
}

export function resolveAcpFastModeState(
  options: AcpSessionConfigOption[],
): AcpFastModeState | null {
  const option = options.find(candidate => candidate.id === FAST_MODE_CONFIG_ID);
  if (!option) return null;

  if (option.type === 'boolean') {
    return { option, enabled: option.currentValue };
  }

  const values = new Set(option.options.map(candidate => candidate.value));
  if (!values.has(FAST_MODE_ON_VALUE) || !values.has(FAST_MODE_OFF_VALUE)) {
    return null;
  }
  if (option.currentValue !== FAST_MODE_ON_VALUE && option.currentValue !== FAST_MODE_OFF_VALUE) {
    return null;
  }

  return {
    option,
    enabled: option.currentValue === FAST_MODE_ON_VALUE,
  };
}

export function buildAcpFastModeValue(
  option: AcpSessionConfigOption,
  enabled: boolean,
): AcpSessionConfigValue | null {
  if (option.type === 'boolean') {
    return { type: 'boolean', value: enabled };
  }

  const value = enabled ? FAST_MODE_ON_VALUE : FAST_MODE_OFF_VALUE;
  return option.options.some(candidate => candidate.value === value)
    ? { type: 'select', value }
    : null;
}

const EFFORT_SUFFIX_RE = /\s*\((low|medium|high|xhigh|minimal|max|auto|none|off)\)\s*$/i;

const EFFORT_ORDER: Record<string, number> = {
  off: 0,
  none: 1,
  minimal: 2,
  low: 3,
  medium: 4,
  high: 5,
  xhigh: 6,
  max: 7,
  auto: 8,
};

const EFFORT_LABELS: Record<string, string> = {
  off: 'Off',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  auto: 'Auto',
};

export interface ExtractedAcpModelEffort {
  baseName: string;
  effortKey?: string;
  effortLabel?: string;
}

export function extractAcpModelEffort(name: string): ExtractedAcpModelEffort {
  const match = name.match(EFFORT_SUFFIX_RE);
  if (!match) {
    return { baseName: name.trim() || name };
  }
  const effortKey = match[1].toLowerCase();
  const baseName = name.slice(0, match.index).trim() || name;
  return {
    baseName,
    effortKey,
    effortLabel: EFFORT_LABELS[effortKey] ?? match[1],
  };
}

export function stripAcpModelEffortSuffix(name: string): string {
  return extractAcpModelEffort(name).baseName;
}

export interface AcpModelEffortVariant {
  modelId: string;
  presetId: string;
  label: string;
  model: AcpSessionModelOption;
}

export interface AcpGroupedModelEntry {
  /** Representative concrete model ID for selecting this base model in the dropdown. */
  id: string;
  /** Clean base model name without the trailing effort suffix. */
  baseName: string;
  /** Representative raw option corresponding to `id`. */
  model: AcpSessionModelOption;
  /** Effort-level variants belonging to this base model, ordered from lowest to highest. */
  variants: AcpModelEffortVariant[];
  /** All concrete underlying model IDs collapsed into this entry. */
  memberIds: string[];
}

export interface AcpGroupedModelCatalog {
  entries: AcpGroupedModelEntry[];
  findGroupByModelId: (modelId: string | undefined) => AcpGroupedModelEntry | undefined;
}

export interface AcpModelVariantReasoningState {
  selectedPreset: string;
  variantModelIds: Record<string, string>;
  projection: ReasoningCatalogProjection;
}

/**
 * Collapses effort-suffixed ACP model entries (such as Antigravity's
 * `Gemini 4 Neon (Low/Medium/High/XHigh)`) into one row per base model while
 * preserving the mapping from effort preset to concrete underlying model ID.
 */
export function groupAcpModelsByEffort(
  models: AcpSessionModelOption[],
  currentModelId?: string,
): AcpGroupedModelCatalog {
  interface MutableGroup {
    baseName: string;
    members: AcpSessionModelOption[];
    variantsByKey: Map<string, AcpModelEffortVariant>;
  }

  const groups = new Map<string, MutableGroup>();
  const seenIds = new Set<string>();
  let activeEffortKey: string | undefined;

  for (const model of models) {
    if (seenIds.has(model.id)) continue;
    seenIds.add(model.id);

    const extracted = extractAcpModelEffort(model.name);
    if (currentModelId && model.id === currentModelId && extracted.effortKey) {
      activeEffortKey = extracted.effortKey;
    }

    const explicitProvider = normalizedProviderName(model.providerName)?.toLowerCase() ?? '';
    const key = `${explicitProvider}::${extracted.baseName.toLowerCase()}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        baseName: extracted.baseName,
        members: [],
        variantsByKey: new Map(),
      };
      groups.set(key, group);
    }

    group.members.push(model);
    if (extracted.effortKey && !group.variantsByKey.has(extracted.effortKey)) {
      group.variantsByKey.set(extracted.effortKey, {
        modelId: model.id,
        presetId: extracted.effortKey,
        label: extracted.effortLabel ?? extracted.effortKey,
        model,
      });
    }
  }

  const entries: AcpGroupedModelEntry[] = [];
  const byMemberId = new Map<string, AcpGroupedModelEntry>();

  for (const group of groups.values()) {
    const variants = [...group.variantsByKey.values()].sort(
      (left, right) => (EFFORT_ORDER[left.presetId] ?? 99) - (EFFORT_ORDER[right.presetId] ?? 99),
    );
    const activeMember = currentModelId
      ? group.members.find(member => member.id === currentModelId)
      : undefined;
    const preferredVariant = (activeEffortKey
      ? variants.find(variant => variant.presetId === activeEffortKey)
      : undefined)
      ?? variants.find(variant => variant.presetId === 'high')
      ?? variants.find(variant => variant.presetId === 'medium')
      ?? variants[0];
    const representative = activeMember ?? preferredVariant?.model ?? group.members[0];

    const entry: AcpGroupedModelEntry = {
      id: representative.id,
      baseName: group.baseName,
      model: representative,
      variants,
      memberIds: group.members.map(member => member.id),
    };
    entries.push(entry);
    for (const memberId of entry.memberIds) {
      byMemberId.set(memberId, entry);
    }
  }

  return {
    entries,
    findGroupByModelId: (modelId: string | undefined) => (modelId ? byMemberId.get(modelId) : undefined),
  };
}

export interface AcpModelSupportedEffortsReasoningState {
  selectedPreset: string;
  supportedEfforts: string[];
  projection: ReasoningCatalogProjection;
}

/**
 * Builds an adaptive reasoning projection from an ACP model's declared
 * `supportedReasoningEfforts` (e.g. OMP's per-model `thinking` tiers on new
 * session drafts before the host session starts).
 */
export function resolveAcpModelSupportedEffortsReasoningState(
  efforts: readonly string[] | undefined,
  selectedPreset?: string,
): AcpModelSupportedEffortsReasoningState | null {
  if (!efforts || efforts.length === 0) return null;

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of efforts) {
    const key = raw.trim().toLowerCase();
    const canonical = key === 'none' || key === 'disabled'
      ? 'off'
      : key === 'min'
        ? 'minimal'
        : key === 'med'
          ? 'medium'
          : key === 'extra_high' || key === 'very_high'
            ? 'xhigh'
            : key === 'maximum'
              ? 'max'
              : key;
    if (!(canonical in EFFORT_ORDER) || seen.has(canonical)) continue;
    seen.add(canonical);
    normalized.push(canonical);
  }
  if (normalized.length < 2) return null;

  normalized.sort((left, right) => (EFFORT_ORDER[left] ?? 99) - (EFFORT_ORDER[right] ?? 99));
  const defaultPreset = normalized.includes('auto')
    ? 'auto'
    : normalized.includes('off')
      ? 'off'
      : normalized[0];
  const normalizedSelected = selectedPreset?.trim().toLowerCase();
  const effectiveSelected = normalizedSelected && normalized.includes(normalizedSelected)
    ? normalizedSelected
    : defaultPreset;

  return {
    selectedPreset: effectiveSelected,
    supportedEfforts: normalized,
    projection: {
      status: 'known',
      default_preset: defaultPreset,
      presets: normalized.map((level, index) => ({
        id: level,
        label: EFFORT_LABELS[level] ?? level,
        order: index,
        source: 'adapter_fallback',
        ...(level !== 'auto' ? { effective_effort: level === 'off' ? 'none' : level } : {}),
        actions: level === 'off'
          ? [{ type: 'toggle', enabled: false }]
          : [{ type: 'effort', value: level }],
      })),
    },
  };
}

export function resolveAcpModelVariantReasoningState(
  group: AcpGroupedModelEntry | undefined,
  currentModelId?: string,
): AcpModelVariantReasoningState | null {
  if (!group || group.variants.length < 2) return null;

  const activeVariant = group.variants.find(variant => variant.modelId === currentModelId);
  if (!activeVariant) return null;

  const variantModelIds: Record<string, string> = {};
  for (const variant of group.variants) {
    variantModelIds[variant.presetId] = variant.modelId;
  }

  return {
    selectedPreset: activeVariant.presetId,
    variantModelIds,
    projection: {
      status: 'known',
      default_preset: activeVariant.presetId,
      presets: group.variants.map((variant, index) => ({
        id: variant.presetId,
        label: variant.label,
        order: index,
        actions: [{ type: 'effort', value: variant.presetId }],
        source: 'adapter_fallback',
      })),
    },
  };
}

export function getAcpModelProviderName(
  model: AcpSessionModelOption,
  options?: { inferFamily?: boolean },
): string | undefined {
  return normalizedProviderName(model.providerName)
    ?? providerNameFromProviderQualifiedValue(model.description)
    ?? providerNameFromProviderQualifiedValue(model.id)
    ?? (options?.inferFamily ? inferProviderFamilyFromModel(model.id, model.name) : undefined);
}

function inferProviderFamilyFromModel(id: string, name?: string): string | undefined {
  const probe = `${id} ${name ?? ''}`.toLowerCase();
  if (/\bgemini\b/.test(probe)) return 'Google';
  if (/\bclaude\b/.test(probe)) return 'Anthropic';
  if (/\b(?:gpt|o1|o3|o4|codex)\b/.test(probe)) return 'OpenAI';
  if (/\bdeepseek\b/.test(probe)) return 'DeepSeek';
  if (/\bglm\b/.test(probe)) return 'Zhipu';
  if (/\bqwen\b/.test(probe)) return 'Qwen';
  return undefined;
}

function normalizedProviderName(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function providerNameFromProviderQualifiedValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;

  const slashIndex = trimmed.indexOf('/');
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) return undefined;

  const provider = trimmed.slice(0, slashIndex).trim();
  const modelId = trimmed.slice(slashIndex + 1).trim();
  return provider && modelId ? provider : undefined;
}
