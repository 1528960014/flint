import { expect, it, vi } from 'vitest';
import { inspectConfigHealth } from './configHealth';

const mocks = vi.hoisted(() => ({ validateConfig: vi.fn(), invoke: vi.fn() }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: mocks }));
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: mocks }));

it('separates disk corruption from a valid runtime with warnings', async () => {
  mocks.validateConfig.mockResolvedValueOnce({ valid: true, errors: [], warnings: [{ path: 'ai', message: 'check' }] });
  const issue = { severity: 'error', message: 'invalid JSON' };
  mocks.invoke.mockResolvedValueOnce({ healthy: false, diagnostics: [issue] });
  const result = await inspectConfigHealth();
  expect(mocks.invoke).toHaveBeenCalledWith('get_global_config_health', { request: { includeDiagnostics: true } });
  expect(result.runtime).toMatchObject({ ok: true, issues: [{ severity: 'warning', message: 'check' }] });
  expect(result.file).toEqual({ ok: false, issues: [issue] });
});
it('does not report an unavailable host as success or file corruption', async () => {
  mocks.validateConfig.mockRejectedValueOnce(new Error('offline'));
  mocks.invoke.mockResolvedValueOnce(true);
  expect(await inspectConfigHealth()).toMatchObject({ runtime: { ok: null }, file: { ok: true, legacyBool: true } });
  mocks.validateConfig.mockResolvedValueOnce({ valid: false, warnings: [], errors: [{ code: 'invalid_type', message: 'wrong type' }] });
  mocks.invoke.mockRejectedValueOnce(new Error('unsupported'));
  expect(await inspectConfigHealth()).toMatchObject({ runtime: { ok: false, issues: [{ message: 'wrong type' }] }, file: { ok: null } });
});
