import { describe, expect, it } from 'vitest';

import type { AcpSessionConfigOption } from '@/infrastructure/api/service-api/ACPClientAPI';
import {
  buildAcpFastModeValue,
  extractAcpModelEffort,
  getAcpModelProviderName,
  groupAcpModelsByEffort,
  resolveAcpModeState,
  resolveAcpModelSupportedEffortsReasoningState,
  resolveAcpModelVariantReasoningState,
  resolveAcpReasoningState,
  resolveAcpFastModeState,
  stripAcpModelEffortSuffix,
} from './acpSessionConfig';

describe('ACP Fast mode config', () => {
  it('resolves and toggles the select fallback exposed by Codex ACP', () => {
    const option: AcpSessionConfigOption = {
      id: 'fast-mode',
      name: 'Fast mode',
      type: 'select',
      currentValue: 'off',
      options: [
        { value: 'off', name: 'Off' },
        { value: 'on', name: 'On' },
      ],
    };

    expect(resolveAcpFastModeState([option])).toEqual({ option, enabled: false });
    expect(buildAcpFastModeValue(option, true)).toEqual({ type: 'select', value: 'on' });
  });

  it('supports ACP boolean config options', () => {
    const option: AcpSessionConfigOption = {
      id: 'fast-mode',
      name: 'Fast mode',
      type: 'boolean',
      currentValue: true,
    };

    expect(resolveAcpFastModeState([option])).toEqual({ option, enabled: true });
    expect(buildAcpFastModeValue(option, false)).toEqual({ type: 'boolean', value: false });
  });

  it('ignores unrelated or malformed options', () => {
    const malformed: AcpSessionConfigOption = {
      id: 'fast-mode',
      name: 'Fast mode',
      type: 'select',
      currentValue: 'standard',
      options: [{ value: 'standard', name: 'Standard' }],
    };

    expect(resolveAcpFastModeState([])).toBeNull();
    expect(resolveAcpFastModeState([malformed])).toBeNull();
    expect(buildAcpFastModeValue(malformed, true)).toBeNull();
  });
});

describe('ACP reasoning config', () => {
  it('projects the standard thought-level select without inferring provider behavior', () => {
    const option: AcpSessionConfigOption = {
      id: 'reasoning-effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    };

    const state = resolveAcpReasoningState([option]);
    expect(state?.option).toBe(option);
    expect(state?.selectedPreset).toBe('high');
    expect(state?.projection.presets?.map(preset => preset.id)).toEqual(['low', 'high']);
  });

  it('fails closed for uncategorized and malformed options', () => {
    expect(resolveAcpReasoningState([{
      id: 'reasoning-effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: 'high',
      options: [{ value: 'high', name: 'High' }],
    }])).toBeNull();
  });
});

describe('ACP session mode config', () => {
  const option: AcpSessionConfigOption = {
    id: 'agent-preset',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'standard',
    options: [
      { value: 'standard', name: 'Standard' },
      { value: 'minimal', name: 'Minimal' },
    ],
  };

  it('resolves whatever the agent files under the mode category', () => {
    expect(resolveAcpModeState([option])).toEqual({
      option,
      currentValue: 'standard',
      locked: false,
    });
  });

  it('reads one remaining choice as locked', () => {
    // The only signal ACP gives an agent for "this can no longer change":
    // nothing left to pick. Agents that keep offering alternatives stay live.
    const fixed: AcpSessionConfigOption = {
      ...option,
      description: 'This conversation has already started, so its mode is fixed.',
      options: [{ value: 'standard', name: 'Standard' }],
    };

    expect(resolveAcpModeState([fixed])?.locked).toBe(true);
  });

  it('fails closed for an uncategorized, empty, or inconsistent option', () => {
    expect(resolveAcpModeState([])).toBeNull();
    expect(resolveAcpModeState([{ ...option, category: undefined }])).toBeNull();
    expect(resolveAcpModeState([{ ...option, options: [] }])).toBeNull();
    expect(resolveAcpModeState([{ ...option, currentValue: 'gone' }])).toBeNull();
    expect(resolveAcpModeState([{
      id: 'agent-preset', name: 'Mode', category: 'mode', type: 'boolean', currentValue: true,
    }])).toBeNull();
  });
});

describe('ACP model provider display', () => {
  it('uses the explicit provider name when the ACP bridge includes one', () => {
    expect(getAcpModelProviderName({
      id: 'openai/gpt-5.4',
      name: 'gpt-5.4',
      providerName: 'OpenAI',
    })).toBe('OpenAI');
  });

  it('falls back to provider-qualified description or id', () => {
    expect(getAcpModelProviderName({
      id: 'openai/gpt-5.4',
      name: 'gpt-5.4',
    })).toBe('openai');

    expect(getAcpModelProviderName({
      id: 'gpt-5.4',
      name: 'gpt-5.4',
      description: 'azure-openai/gpt-5.4',
    })).toBe('azure-openai');
  });

  it('ignores unqualified descriptions', () => {
    expect(getAcpModelProviderName({
      id: 'gpt-5.4',
      name: 'gpt-5.4',
      description: 'Fast reasoning model',
    })).toBeUndefined();
  });
});

describe('Antigravity effort grouping and XHigh support', () => {
  const antigravityModels = [
    { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)', providerName: 'Google' },
    { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)', providerName: 'Google' },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', providerName: 'Google' },
    { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', providerName: 'Google' },
    { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)', providerName: 'Google' },
    { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)', providerName: 'Google' },
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', providerName: 'Anthropic' },
  ];

  it('strips effort suffixes including XHigh', () => {
    expect(stripAcpModelEffortSuffix('Gemini 4 Neon (XHigh)')).toBe('Gemini 4 Neon');
    expect(extractAcpModelEffort('Gemini 4 Neon (XHigh)')).toEqual({
      baseName: 'Gemini 4 Neon',
      effortKey: 'xhigh',
      effortLabel: 'XHigh',
    });
  });

  it('collapses effort variants into one row per base model and preserves active effort', () => {
    const grouped = groupAcpModelsByEffort(antigravityModels, 'gemini-4-neon-xhigh');
    expect(grouped.entries.map(entry => entry.baseName)).toEqual([
      'Gemini 4 Neon',
      'Gemini 4 Carbon',
      'Claude Sonnet 4.5',
    ]);
    expect(grouped.entries[0].id).toBe('gemini-4-neon-xhigh');
    expect(grouped.entries[0].variants.map(v => v.presetId)).toEqual(['low', 'medium', 'high', 'xhigh']);
    // Inactive group without xhigh falls back to high.
    expect(grouped.entries[1].id).toBe('gemini-4-carbon-high');
    expect(grouped.entries[2].variants).toEqual([]);
  });

  it('projects grouped effort variants as reasoning presets mapped to concrete model IDs', () => {
    const grouped = groupAcpModelsByEffort(antigravityModels, 'gemini-4-neon-medium');
    const neonGroup = grouped.findGroupByModelId('gemini-4-neon-medium');
    expect(resolveAcpModelVariantReasoningState(neonGroup, undefined)).toBeNull();
    expect(resolveAcpModelVariantReasoningState(neonGroup, 'unadvertised-id')).toBeNull();
    const reasoning = resolveAcpModelVariantReasoningState(neonGroup, 'gemini-4-neon-medium');
    expect(reasoning?.selectedPreset).toBe('medium');
    expect(reasoning?.projection.presets?.map(preset => preset.id)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(reasoning?.variantModelIds).toEqual({
      low: 'gemini-4-neon-low',
      medium: 'gemini-4-neon-medium',
      high: 'gemini-4-neon-high',
      xhigh: 'gemini-4-neon-xhigh',
    });

    const claudeGroup = grouped.findGroupByModelId('claude-sonnet-4-5');
    expect(resolveAcpModelVariantReasoningState(claudeGroup, 'claude-sonnet-4-5')).toBeNull();
  });

  it('builds adaptive per-model reasoning projections from OMP supportedReasoningEfforts', () => {
    const glm = resolveAcpModelSupportedEffortsReasoningState(['off', 'low', 'high', 'max', 'auto']);
    expect(glm?.selectedPreset).toBe('auto');
    expect(glm?.projection.presets?.map(preset => preset.id)).toEqual(['off', 'low', 'high', 'max', 'auto']);

    const astra = resolveAcpModelSupportedEffortsReasoningState(
      ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto'],
      'xhigh',
    );
    expect(astra?.selectedPreset).toBe('xhigh');
    expect(astra?.projection.presets?.map(preset => preset.id)).toEqual([
      'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto',
    ]);

    // Unsupported selection falls back to auto.
    const fallback = resolveAcpModelSupportedEffortsReasoningState(['off', 'low', 'high', 'max', 'auto'], 'xhigh');
    expect(fallback?.selectedPreset).toBe('auto');
    expect(resolveAcpModelSupportedEffortsReasoningState(undefined)).toBeNull();
  });
});
