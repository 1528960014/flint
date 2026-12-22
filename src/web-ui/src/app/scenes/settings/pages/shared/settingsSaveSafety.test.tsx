// @vitest-environment jsdom
import { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cancelPendingSettingsNavigation, getSettingsDraftSnapshot, requestAllSettingsDraftsExit } from '@/infrastructure/config/settingsDraftRegistry';
import Chief from '../ai/ChiefOrchestrationSection';
import Budget from '../ai/ExecutionBudgetSection';
import ProxyPage from '../application/NetworkProxySettingsPage';

const mocks = vi.hoisted(() => ({
  overview: null as null | { chiefConfig: Record<string, unknown> },
  ensureSubscribed: () => () => {}, updateChiefConfig: vi.fn(), setConfig: vi.fn(),
  getOptionalConfig: async () => [], success: vi.fn(), error: vi.fn(),
}));
vi.mock('@/core/super-agent', () => ({
  ENGINE_OPTIONS: [], localizeEngineLabel: () => '',
  useSuperAgentStore: (select: (s: typeof mocks) => unknown) => select(mocks),
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: mocks }));
vi.mock('@/infrastructure/config/hooks/useConfigSeed', () => ({ useConfigSeed: () => ({
  loaded: true, get: (k: string) => k === 'ai.proxy' ? { enabled: true, url: 'https://a.example' } : 128,
}) }));
vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/infrastructure/i18n', () => ({
  i18nService: { formatNumber: String }, useI18n: () => ({ t: (key: string) => key, currentLanguage: 'en-US' }),
}));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => mocks }));
vi.mock('./SettingsPage', () => ({ SettingsPage: ({ children }: PropsWithChildren) => children }));
vi.mock('./useSettingsSectionAnchor', () => ({ useSettingsSectionAnchor: (id: string) => id }));
vi.mock('@openbitfun/ui', async original => ({
  ...await original<typeof import('@openbitfun/ui')>(),
  Select: () => null,
  NumberInput: ({ value, onValueChange }: { value: number; onValueChange: (value: number) => void }) =>
    <input value={value} onChange={event => onValueChange(Number(event.target.value))} />,
}));
let host: HTMLDivElement;
let root: Root;
const button = (key: string) => Array.from(host.querySelectorAll('button')).find(el => el.textContent === key);
const field = (key: string) => Array.from(host.querySelectorAll('[data-openbitfun-part="row"]'))
  .find(el => el.textContent?.includes(key))!.querySelector('input')!;
const edit = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
const chief = { engine: 'standard', proactiveEnabled: true, maxConcurrentWriteWorkers: 24, maxRetryRounds: 0, patrolCooldownSecs: 5400 };
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  cancelPendingSettingsNavigation();
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('prevents a default Chief write before read, pins edits, and submits only the changed field', async () => {
  mocks.overview = null;
  await act(async () => root.render(<Chief />));
  expect(button('chiefOrchestration.save')).toBeUndefined();
  // 旧宿主缺少必填字段时不应误导为普通加载失败，也不暴露保存按钮
  mocks.overview = { chiefConfig: { engine: 'standard', proactiveEnabled: true } };
  await act(async () => root.render(<Chief />));
  expect(button('chiefOrchestration.save')).toBeUndefined();
  expect(host.textContent).toContain('incomplete');
  mocks.overview = { chiefConfig: chief };
  await act(async () => root.render(<Chief />));
  await edit(field('chiefOrchestration.maxWriteWorkers'), '8');
  mocks.overview = { chiefConfig: { ...chief } };
  await act(async () => root.render(<Chief />));
  expect(field('chiefOrchestration.maxWriteWorkers').value).toBe('8');
  expect(requestAllSettingsDraftsExit(vi.fn())).toBe(false);
  cancelPendingSettingsNavigation();
  await act(async () => button('changeActions.discard')!.click());
  await act(async () => field('chiefOrchestration.proactivePatrol').click());
  await act(async () => button('chiefOrchestration.save')!.click());
  expect(mocks.updateChiefConfig).toHaveBeenCalledWith({ proactiveEnabled: false });
  expect(requestAllSettingsDraftsExit(vi.fn())).toBe(true);
});
it('restores the last confirmed budget after a failed write', async () => {
  mocks.setConfig.mockRejectedValueOnce(new Error('offline'));
  await act(async () => root.render(<Budget />));
  await edit(field('executionBudget.maxRounds'), '64');
  expect(mocks.setConfig).toHaveBeenCalledWith('ai.max_rounds', 64);
  expect(field('executionBudget.maxRounds').value).toBe('128');
  expect(host.querySelector('[role="status"]')?.textContent).toBe('changeStatus.error');
});
it('retains a newer proxy draft after a slow write and discards to the acknowledged value', async () => {
  let finish!: () => void;
  mocks.setConfig.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  await act(async () => root.render(<ProxyPage />));
  const url = field('proxy.url');
  await edit(url, 'https://b.example');
  await act(async () => button('proxy.save')!.click());
  expect(mocks.setConfig).toHaveBeenCalledWith('ai.proxy', expect.objectContaining({ url: 'https://b.example' }));
  await edit(url, 'https://c.example');
  await act(async () => finish());
  expect(url.value).toBe('https://c.example');
  const proxy = getSettingsDraftSnapshot().resources.find(r => r.id === 'application.network.proxy')!;
  expect(proxy.dirty).toBe(true);
  await act(async () => proxy.discard());
  expect(url.value).toBe('https://b.example');
});
