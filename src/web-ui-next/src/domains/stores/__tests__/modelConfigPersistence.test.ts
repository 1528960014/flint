import { afterEach, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { persistModelEnabled, persistProvider, readProviderSummaries } from '../modelConfigPersistence';
import { useSettingsConfigStore } from '../settingsConfigStore';

afterEach(() => vi.restoreAllMocks());

const firstProvider = { provider: 'openai', baseUrl: 'https://example.test', apiKey: '' };
it('creates a provider on explicitly missing ai or an empty object only', async () => {
  const get = vi.spyOn(daemonSdk.config, 'get').mockRejectedValueOnce(new Error("Config path not found: 'ai'"))
    .mockResolvedValueOnce({});
  const set = vi.spyOn(daemonSdk.config, 'set').mockResolvedValue();
  for (let i = 0; i < 2; i++) await persistProvider(firstProvider);
  expect(set).toHaveBeenCalledTimes(2);
  expect(set).toHaveBeenCalledWith({ path: 'ai.providers.openai', value: { base_url: firstProvider.baseUrl } });
  for (const message of ['offline', 'permission denied', 'I/O error', "Config path not found: 'ai.other'"]) {
    get.mockRejectedValueOnce(new Error(message));
    await expect(persistProvider(firstProvider)).rejects.toThrow(message);
  }
  for (const invalid of [null, undefined, [], 'bad', { providers: [null] }]) {
    get.mockResolvedValueOnce(invalid);
    await expect(persistProvider(firstProvider)).rejects.toThrow();
  }
  expect(set).toHaveBeenCalledTimes(2);
});

it('guards model toggles with the original raw rows and reports conflicts without retry', async () => {
  const rows = [{ id: 'a', enabled: true, extra: { keep: 1 } }];
  vi.spyOn(daemonSdk.config, 'get').mockResolvedValue(rows);
  const set = vi.spyOn(daemonSdk.config, 'set').mockRejectedValue(new Error('SUBSCRIPTION_ACCOUNT_POOL_CONFLICT'));
  await expect(persistModelEnabled('a', false)).rejects.toThrow(/刷新/);
  expect(set).toHaveBeenCalledOnce();
  expect(set).toHaveBeenCalledWith({ path: 'ai.models', expectedModels: rows, value: [{ ...rows[0], enabled: false }] });
  expect(rows[0]?.enabled).toBe(true);
});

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
