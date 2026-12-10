import { afterEach, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { persistModelEnabled, persistProvider, readProviderSummaries } from '../modelConfigPersistence';
import { useSettingsConfigStore } from '../settingsConfigStore';

afterEach(() => vi.restoreAllMocks());

it('preserves the ai.models array and unknown fields, including dotted model IDs', async () => {
  let rows = [{ id: 'a.1', enabled: true, vendorField: 17 }, { id: 'b', enabled: true, vendorField: 19 }];
  vi.spyOn(daemonSdk.config, 'get').mockImplementation(async () => rows);
  const write = vi.spyOn(daemonSdk.config, 'set').mockImplementation(async req => { rows = req.value as typeof rows; });
  await Promise.all([persistModelEnabled('a.1', false), persistModelEnabled('b', false)]);
  expect(rows).toEqual([{ id: 'a.1', enabled: false, vendorField: 17 }, { id: 'b', enabled: false, vendorField: 19 }]);
  expect(write.mock.calls.map(([req]) => req.path)).toEqual(['ai.models', 'ai.models']);
  await expect(persistModelEnabled('unknown', false)).rejects.toThrow();
  expect(write).toHaveBeenCalledTimes(2);
});

it('round-trips both provider representations and preserves an untouched credential and headers', async () => {
  const previous = { id: 'openai', base_url: 'old', api_key: 'fixture-only', custom_headers: { 'X-Fixture': '1' } };
  const config = vi.spyOn(daemonSdk.config, 'get');
  const write = vi.spyOn(daemonSdk.config, 'set').mockResolvedValue();
  for (const map of [true, false]) {
    const providers = map ? { openai: previous } : [previous, { id: 'other' }];
    config.mockResolvedValueOnce({ providers });
    expect(readProviderSummaries(providers).openai).toEqual({ provider: 'openai', baseUrl: 'old', apiKey: '' });
    await persistProvider({ provider: 'openai', baseUrl: 'new', apiKey: '' });
    const expected = { ...previous, base_url: 'new' };
    expect(write).toHaveBeenLastCalledWith(map ? { path: 'ai.providers.openai', value: expected } :
      { path: 'ai.providers', value: [expected, { id: 'other' }] });
  }
});

it('writes the default slot the kernel actually reads and does not claim success for a failed write', async () => {
  const write = vi.spyOn(daemonSdk.config, 'set').mockResolvedValueOnce().mockRejectedValueOnce(new Error('offline'));
  const store = useSettingsConfigStore.getState();
  await store.setDefaultModel('model-a');
  expect(write).toHaveBeenLastCalledWith({ path: 'ai.default_models.primary', value: 'model-a' });
  await store.setDefaultModel('model-b');
  expect(useSettingsConfigStore.getState()).toMatchObject({ defaultModelId: 'model-a', error: 'offline' });
});
