import { describe, expect, it } from 'vitest';
import type { ReasoningPresetDescriptor } from '@/infrastructure/config/types';
import {
  presetDisplayLabel, reasoningAutomaticValue, reasoningEffortPaint, reasoningPresetChoices, reasoningSliderChoices,
  resolveModelReasoningProjection, resolveReasoningPresetChoice,
} from './reasoningPresetPresentation';

const preset = (value: string, order = 0): ReasoningPresetDescriptor => ({
  id: value, label: value, order, source: 'models_dev',
  actions: [{ type: 'effort', value }],
});

describe('reasoning preset presentation', () => {
  it('resolves Auto according to the advertised effort and toggle choices', () => {
    const on: ReasoningPresetDescriptor = { ...preset('on'), actions: [{ type: 'toggle', enabled: true }] };
    const presets = [preset('auto'), preset('none'), on, preset('low'), preset('high')];
    expect(reasoningAutomaticValue(presets, false)).toBe('auto');
    expect(reasoningAutomaticValue([on, preset('none')], true)).toBe('on');
    expect(reasoningAutomaticValue([on, preset('low'), preset('high')], true)).toBeNull();
    expect(reasoningAutomaticValue([preset('low'), preset('high')], false)).toBeUndefined();
  });

  it('paints by advertised meaning, not label or relative rank, and interpolates pointer position', () => {
    const choices = reasoningSliderChoices([
      { ...preset('careful'), effective_effort: 'medium' },
      { ...preset('fast'), effective_effort: 'low', order: 1 },
    ], true, key => key);
    expect(reasoningEffortPaint(choices, 0)).toEqual({ position: 0, band: 'auto' });
    expect(reasoningEffortPaint(choices, 1.25)).toEqual({ position: .625, band: 'medium' });
    expect(reasoningEffortPaint(choices, 2)).toEqual({ position: 1, band: 'low' });
    // Opaque provider IDs affect only presentation order, never the payload.
    expect(reasoningEffortPaint([{ value: 'one' }, { value: 'two' }], 1).band).toBe('max');
    expect(choices.map(choice => choice.presetId)).toEqual([null, 'careful', 'fast']);
  });

  it('uses the host projection without rebuilding non-chat, authored or disabled options', () => {
    const config = { supported_reasoning_efforts: ['low', 'high'] };
    const known = { status: 'known' as const, default_preset: 'careful', presets: [preset('low'), preset('careful')] };
    const unsupported = { status: 'unsupported' as const, presets: [] };
    expect(resolveModelReasoningProjection(config, known)).toBe(known);
    expect(resolveModelReasoningProjection(config, unsupported)).toBe(unsupported);
    expect(resolveModelReasoningProjection({ supported_reasoning_efforts: [] }, known)).toEqual(unsupported);
    expect(resolveModelReasoningProjection(config, undefined)?.presets?.map(p => p.id)).toEqual(['low', 'high']);
  });

  it('groups only adapter-confirmed aliases and keeps a legacy selection readable', () => {
    const presets = ['low', 'medium', 'high', 'xhigh', 'max'].map((value, index) => ({
      ...preset(value, index), effective_effort: index < 3 ? 'high' : 'max',
    }));
    expect(reasoningPresetChoices(presets).map(item => item.id)).toEqual(['high', 'max']);
    expect(resolveReasoningPresetChoice(presets[0], presets)?.id).toBe('high');
    expect(presets[0].actions).toEqual([{ type: 'effort', value: 'low' }]);
    expect(reasoningPresetChoices(presets.map(({ effective_effort: _, ...item }) => item))).toHaveLength(5);
  });

  it('preserves authored labels while localizing canonical effort words across all sources', () => {
    const custom: ReasoningPresetDescriptor = { ...preset('high'), label: 'Careful', source: 'model_config' };
    expect(presetDisplayLabel(custom, key => key)).toBe('Careful');

    const nativeMax: ReasoningPresetDescriptor = { ...preset('max'), label: 'Max', source: 'model_config' };
    const nativeHigh: ReasoningPresetDescriptor = { ...preset('high'), label: 'High', source: 'budget_tokens' };
    const nativeExtraHigh: ReasoningPresetDescriptor = { ...preset('xhigh'), label: 'Extra High', source: 'model_config' };
    const nativeOff: ReasoningPresetDescriptor = { ...preset('none'), label: 'Off', source: 'model_config' };
    expect(presetDisplayLabel(nativeMax, key => key)).toBe('reasoningSelector.levels.max');
    expect(presetDisplayLabel(nativeHigh, key => key)).toBe('reasoningSelector.levels.high');
    expect(presetDisplayLabel(nativeExtraHigh, key => key)).toBe('reasoningSelector.levels.xhigh');
    expect(presetDisplayLabel(nativeOff, key => key)).toBe('reasoningSelector.levels.off');
  });
});
