import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  setConfig: vi.fn(),
  resetConfig: vi.fn(),
  clearCache: vi.fn(),
  notifyExternalPathsChanged: vi.fn(),
}));

vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({
  api: { invoke: mocks.invoke },
}));
vi.mock('./ConfigManager', () => ({
  configManager: {
    setConfig: mocks.setConfig,
    resetConfig: mocks.resetConfig,
    clearCache: mocks.clearCache,
    notifyExternalPathsChanged: mocks.notifyExternalPathsChanged,
  },
}));

import {
  getConfigHealthWithFallback,
  patchConfigWithFallback,
  secretStatusWithFallback,
} from './configV2Client';

describe('configV2Client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses atomic patch_config when host supports it', async () => {
    mocks.invoke.mockResolvedValue({ revision: 3, effective_values: { 'ai.max_rounds': 200 } });
    const res = await patchConfigWithFallback([{ path: 'ai.max_rounds', op: 'set', value: 200 }], 2);
    expect(res).toEqual({ revision: 3, effective_values: { 'ai.max_rounds': 200 } });
    expect(mocks.setConfig).not.toHaveBeenCalled();
    expect(mocks.notifyExternalPathsChanged).toHaveBeenCalledWith(
      ['ai.max_rounds'],
      { 'ai.max_rounds': 200 },
    );
  });

  it('falls back to legacy setConfig/resetConfig on older hosts without patch_config', async () => {
    mocks.invoke.mockRejectedValue(new Error('Method not found: patch_config'));
    mocks.setConfig.mockResolvedValue(undefined);
    mocks.resetConfig.mockResolvedValue(undefined);
    const res = await patchConfigWithFallback([
      { path: 'ai.max_rounds', op: 'set', value: 180 },
      { path: 'ai.stream_ttft_timeout_secs', op: 'unset' },
    ]);
    expect(res).toBeNull();
    expect(mocks.setConfig).toHaveBeenCalledWith('ai.max_rounds', 180);
    expect(mocks.resetConfig).toHaveBeenCalledWith('ai.stream_ttft_timeout_secs');
  });

  it('returns null for get_config_health and unavailable for secret_status on older hosts', async () => {
    mocks.invoke.mockRejectedValue(new Error('-32601 unknown command'));
    expect(await getConfigHealthWithFallback()).toBeNull();
    expect(await secretStatusWithFallback('decision_model')).toEqual({
      key: 'decision_model',
      state: 'unavailable',
      storage: 'protected_file',
    });
  });
});
