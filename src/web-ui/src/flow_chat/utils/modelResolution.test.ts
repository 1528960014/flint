/**
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi } from 'vitest';
import { modelPoolAPI } from '@/infrastructure/api/service-api/ModelPoolAPI';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import {
  getModelMaxTokens,
  resolveModelReference,
  resolveModelSelection,
} from './modelResolution';
import type { AIModelConfig } from '@/infrastructure/config/types';

vi.mock('@/infrastructure/api/service-api/ModelPoolAPI', () => ({ modelPoolAPI: { status: vi.fn() }, supportsModelPools: () => true }));

vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { getConfigs: vi.fn() },
}));

describe('configured model identity', () => {
  const first: AIModelConfig = {
    id: 'model-first', name: 'MOCK-8000', model_name: 'asdf',
    provider: 'openai', base_url: 'https://example.test', enabled: true,
    category: 'general_chat', capabilities: ['text_chat'], context_window: 32000,
    metadata: { provider_instance_id: 'account-1' },
  };
  const selected: AIModelConfig = {
    ...first, id: 'asdf', name: 'MOCK-8000-2', context_window: 64000,
    metadata: { provider_instance_id: 'account-2' },
  };
  const models = [first, selected];

  it.each([models, [selected, first]])('preserves the selected account regardless of catalog order: %j', (...ordered) => {
    const result = resolveModelSelection({ models: ordered, sessionModelId: 'asdf' });
    expect(result).toMatchObject({
      model: selected, selectorId: 'asdf', concreteModelId: 'asdf',
      source: 'session', recovered: false,
    });
  });

  it('does not match a display name even when it equals another config ID', () => {
    expect(resolveModelReference([{ ...first, name: 'asdf' }, selected], 'asdf')).toBe(selected);
    expect(resolveModelReference(models, 'MOCK-8000-2')).toBeNull();
    expect(resolveModelReference([first], 'asdf')).toBeNull();
  });

  it.each(['primary', 'fast'])('resolves the %s alias through the exact configured ID', selector => {
    expect(resolveModelSelection({
      models, sessionModelId: selector, defaultModels: { primary: 'asdf', fast: 'asdf' },
    })).toMatchObject({ model: selected, selectorId: selector, concreteModelId: 'asdf' });
  });

  it('keeps Fast fallback to the configured Primary ID', () => {
    expect(resolveModelReference(models, 'fast', { fast: 'missing', primary: 'asdf' })).toBe(selected);
  });

  it.each(['missing', 'MOCK-8000-2'])('marks an unavailable pinned reference %s without choosing another account', sessionModelId => {
    expect(resolveModelSelection({ models, sessionModelId, defaultModels: { primary: 'model-first' } }))
      .toEqual({ model: null, source: 'session', recovered: true });
  });

  it('rejects disabled, missing-ID and duplicate-ID entries', () => {
    expect(resolveModelReference([first, { ...selected, enabled: false }], 'asdf')).toBeNull();
    expect(resolveModelSelection({ models: [{ ...selected, id: undefined }] }).model).toBeNull();
    expect(resolveModelReference([selected, { ...first, id: 'asdf' }], 'asdf')).toBeNull();
  });

  it('uses the default pool context budget instead of the legacy primary model', async () => {
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': models, 'ai.default_models': { primary: 'model-first' },
      'ai.agent_model_defaults': { mode: 'model-first' },
      'ai.agent_model_selections': { mode: { kind: 'pool', pool_id: 'workers' }, subagents: { default: { kind: 'inherit' }, builtin: {}, fork: { kind: 'inherit' } } },
    });
    vi.mocked(modelPoolAPI.status).mockResolvedValue([
      { modelId: 'a', status: 'available', contextBudget: { contextWindow: 24000, inputLimit: 20000 } },
      { modelId: 'b', status: 'cooling_down', contextBudget: { contextWindow: 16000, inputLimit: 12000 } },
    ] as any);
    await expect(getModelMaxTokens()).resolves.toBe(16000);
    expect(modelPoolAPI.status).toHaveBeenCalledWith('workers');
  });

  it('uses the selected account context window', async () => {
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': models, 'ai.default_models': { primary: 'model-first' },
    });
    await expect(getModelMaxTokens('asdf')).resolves.toBe(64000);
    expect(configManager.getConfigs).toHaveBeenLastCalledWith(['ai.models', 'ai.default_models']);
  });
});
