// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CompactionSection from './CompactionSection';
const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), error: vi.fn() }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: { getOptionalConfig: mocks.get, setConfig: mocks.set } }));
vi.mock('@/infrastructure/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/notification-system', () => ({ notificationService: { error: mocks.error } }));
let div: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  div = document.createElement('div');
  root = createRoot(div);
});
afterEach(async () => { await act(async () => root.unmount()); });
it('reads the actual policy, changes only enabled, and preserves state on save failure', async () => {
  mocks.get.mockResolvedValue({ enabled:false, threshold_tokens:4300, model_overrides:{x:{reserve_tokens:100}} });
  await act(async () => root.render(<CompactionSection />));
  expect(mocks.get).toHaveBeenCalledWith('ai.compaction');
  const toggle = div.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(toggle.checked).toBe(false);
  expect(Array.from(div.querySelectorAll('input'), el => el.value)).toContain('4300');
  mocks.set.mockRejectedValueOnce(new Error('offline'));
  await act(async () => toggle.click());
  expect(toggle.checked).toBe(false);
  await act(async () => toggle.click());
  expect(mocks.set).toHaveBeenLastCalledWith('ai.compaction.enabled', true);
  expect(toggle.checked).toBe(true);
});
it('does not write defaults after a failed read', async () => {
  mocks.get.mockRejectedValueOnce(new Error('offline'));
  await act(async () => root.render(<CompactionSection />));
  expect(div.querySelector('input')).toBeNull();
  expect(mocks.set).not.toHaveBeenCalled();
});
