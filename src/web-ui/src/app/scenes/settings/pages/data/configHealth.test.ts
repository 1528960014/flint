import { expect, it, vi } from 'vitest';
import { inspectConfigHealth } from './configHealth';

const mocks = vi.hoisted(() => ({ validateConfig: vi.fn(), invoke: vi.fn() }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: mocks }));
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: mocks }));

it('separates disk corruption from a valid runtime with warnings', async () => {
  mocks.invoke.mockRejectedValueOnce(new Error('Method not found: get_config_health'));
  mocks.validateConfig.mockResolvedValueOnce({ valid: true, errors: [], warnings: [{ path: 'ai', message: 'check' }] });
  const issue = { severity: 'error', message: 'invalid JSON' };
  mocks.invoke.mockResolvedValueOnce({ healthy: false, diagnostics: [issue] });
  const result = await inspectConfigHealth();
  expect(mocks.invoke).toHaveBeenCalledWith('get_global_config_health', { request: { includeDiagnostics: true } });
  expect(result.runtime).toMatchObject({ ok: true, issues: [{ severity: 'warning', message: 'check' }] });
  expect(result.file).toEqual({ ok: false, issues: [issue] });
});
it('prefers Wave 3 get_config_health when host supports it', async () => {
  mocks.invoke.mockResolvedValueOnce({
    revision: 7,
    disk_file: { path: '/app.json', exists: true, readable: true, parse_ok: false, error: 'bad json', line: 3, column: 2 },
    runtime_schema: { ok: true, errors: [], warnings: [{ severity: 'warning', message: 'defaulted' }] },
  });
  const result = await inspectConfigHealth();
  expect(result.revision).toBe(7);
  expect(result.file.ok).toBe(false);
  expect(result.file.issues[0].message).toContain('line 3');
  expect(result.runtime).toMatchObject({ ok: true, issues: [{ severity: 'warning', message: 'defaulted' }] });
});
it('does not report an unavailable host as success or file corruption', async () => {
  mocks.invoke.mockRejectedValueOnce(new Error('Method not found: get_config_health'));
  mocks.validateConfig.mockRejectedValueOnce(new Error('offline'));
  mocks.invoke.mockResolvedValueOnce(true);
  expect(await inspectConfigHealth()).toMatchObject({ runtime: { ok: null }, file: { ok: true, legacyBool: true } });
  mocks.invoke.mockRejectedValueOnce(new Error('Method not found: get_config_health'));
  mocks.validateConfig.mockResolvedValueOnce({ valid: false, warnings: [], errors: [{ code: 'invalid_type', message: 'wrong type' }] });
  mocks.invoke.mockRejectedValueOnce(new Error('unsupported'));
  expect(await inspectConfigHealth()).toMatchObject({ runtime: { ok: false, issues: [{ message: 'wrong type' }] }, file: { ok: null } });
});
it('reports missing disk config file as null with warning instead of ok or corruption', async () => {
  mocks.invoke.mockResolvedValueOnce({
    revision: 1,
    disk_file: { path: '/app.json', exists: false, readable: true, parse_ok: true },
    runtime_schema: { ok: true, errors: [], warnings: [] },
  });
  const result = await inspectConfigHealth();
  expect(result.file.ok).toBeNull();
  expect(result.file.issues[0].severity).toBe('warning');
  expect(result.runtime.ok).toBe(true);
});
