// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useCommandBarInstanceStore } from './commandBarInstanceStore';
import {
  resolveEffectiveModelConfig,
  useSessionModelOverrideStore,
} from '../../store/modelOverrideState';
import {
  classifyTokenLimitOverflow,
  getMeasuredContextMetrics,
  getSessionContextUsageDisplay,
} from '../../utils/tokenUsageDisplay';
import { diagnostics } from '@/infrastructure/diagnostics';

describe('Wave 3: CommandBar instance domains, model overrides & measured usage', () => {
  beforeEach(() => {
    useCommandBarInstanceStore.getState().resetForTests();
    useSessionModelOverrideStore.getState().resetForTests();
    diagnostics.resetForTests();
  });

  afterEach(() => {
    useCommandBarInstanceStore.getState().resetForTests();
    useSessionModelOverrideStore.getState().resetForTests();
    diagnostics.resetForTests();
  });

  it('isolates draft, suggestions, dismiss reason, and privacy per CommandBar instance', () => {
    const store = useCommandBarInstanceStore.getState();
    store.setDraftText('pane-a', '/review');
    store.setDraftText('pane-b', 'hello');
    store.openSuggestions('pane-a', 'slash', 'rev');
    store.highlightSuggestion('pane-a', 2, 'cmd-review');
    store.updatePrivacy('pane-b', { allowPromptSuggestions: false });

    store.dismissSuggestions('pane-a', 'item-selected');

    const a = useCommandBarInstanceStore.getState().instances['pane-a']!;
    const b = useCommandBarInstanceStore.getState().instances['pane-b']!;
    expect(a.draftText).toBe('/review');
    expect(a.suggestions.popupKind).toBe('none');
    expect(a.suggestions.lastDismissReason).toBe('item-selected');
    expect(b.draftText).toBe('hello');
    expect(b.privacy.allowPromptSuggestions).toBe(false);
    expect(a.privacy.allowPromptSuggestions).toBe(true);
    expect(diagnostics.getHistogramSummary('input.commandBar.sessionMs.item-selected')?.count).toBe(1);
  });

  it('keeps Catalog defaults separated from Session overrides with Effort + Verbosity axes', () => {
    const defaults = {
      modelName: 'claude-sonnet-4',
      temperature: 0.2,
      reasoningEffort: 'medium' as const,
      reasoningVerbosity: 'balanced' as const,
      maxOutputTokens: 8192,
    };

    const store = useSessionModelOverrideStore.getState();
    store.setSessionOverride('sess-1', {
      reasoningEffortOverride: 'high',
      reasoningVerbosityOverride: 'concise',
    });

    const effective = resolveEffectiveModelConfig(
      defaults,
      useSessionModelOverrideStore.getState().overridesBySession['sess-1'],
    );
    expect(effective.modelName).toBe('claude-sonnet-4');
    expect(effective.reasoningEffort).toBe('high');
    expect(effective.reasoningVerbosity).toBe('concise');
    expect(effective.hasAnyOverride).toBe(true);
    expect(effective.overriddenFields).toEqual([
      'reasoningEffortOverride',
      'reasoningVerbosityOverride',
    ]);

    store.clearSessionOverrideField('sess-1', 'reasoningEffortOverride');
    const afterClear = resolveEffectiveModelConfig(
      defaults,
      useSessionModelOverrideStore.getState().overridesBySession['sess-1'],
    );
    expect(afterClear.reasoningEffort).toBe('medium');
    expect(afterClear.overriddenFields).toEqual(['reasoningVerbosityOverride']);
  });

  it('exposes measured prompt-cache fields and splits input vs output token overflow', () => {
    const fakeSession = {
      maxContextTokens: 200_000,
      currentTokenUsage: {
        inputTokens: 50_000,
        outputTokens: 1_200,
        cacheReadInputTokens: 32_000,
        cacheCreationInputTokens: 4_000,
        totalTokens: 51_200,
        timestamp: Date.now(),
      },
      dialogTurns: [],
    } as any;
    const display = getSessionContextUsageDisplay(fakeSession);
    const metrics = getMeasuredContextMetrics(fakeSession);

    expect(display.cacheReadInputTokens).toBe(32_000);
    expect(display.cacheCreationInputTokens).toBe(4_000);
    expect(metrics.fractionOfContextUsed).toBeCloseTo(0.25);

    expect(classifyTokenLimitOverflow('Prompt is too long: 210000 tokens exceeds context length')).toBe(
      'tooManyInputTokens',
    );
    expect(classifyTokenLimitOverflow('Stopped because max_output_tokens limit reached')).toBe(
      'tooManyOutputTokens',
    );
    expect(classifyTokenLimitOverflow('Network timeout')).toBeNull();
  });
});
