// @vitest-environment jsdom

import { act, type PropsWithChildren } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { VectorModelConfig } from '@/core/super-agent';
import MemorySettingsPage from './MemorySettingsPage';
import { cancelPendingSettingsNavigation, requestAllSettingsDraftsExit, saveAndContinueSettingsNavigation } from '@/infrastructure/config/settingsDraftRegistry';

const store = vi.hoisted(() => ({
  overview: { vectorConfig: undefined as VectorModelConfig | undefined },
  ensureSubscribed: () => () => {},
  updateVectorConfig: vi.fn(),
}));
vi.mock('@/core/super-agent', () => ({
  useSuperAgentStore: <T,>(select: (state: typeof store) => T) => select(store),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => ({}) }));
vi.mock('../shared/SettingsPage', () => ({ SettingsPage: ({ children }: PropsWithChildren) => children }));
vi.mock('./MemorySettingsSection', () => ({ default: () => null }));

afterEach(() => vi.unstubAllGlobals());

it('pins edited and untouched vector fields across overview refreshes; discard reveals the latest snapshot', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = () => act(async () => root.render(<MemorySettingsPage navigationRequestId={0} />));
  const button = (key: string) => Array.from(host.querySelectorAll('button')).find(el => el.textContent === key)!;
  const field = (key: string) => Array.from(host.querySelectorAll('[role="group"]'))
    .find(group => group.querySelector('[data-openbitfun-part="rowLabel"]')?.textContent === key)!
    .querySelector('input')!;

  try {
    await render();
    await act(async () => button('memoryExtra.chiefVectorDisclosure').click());
    const model = field('memoryExtra.chiefVectorModel');
    const endpoint = field('memoryExtra.chiefVectorEndpoint');
    const save = () => button('memoryExtra.chiefVectorSaveBtn');
    expect(model.disabled).toBe(true);

    const initial: VectorModelConfig = {
      enabled: true, providerKind: 'local_ollama', endpoint: 'https://one.example/v1',
      model: 'first-model', dimensions: 256, hasApiKey: false,
    };
    store.overview.vectorConfig = initial;
    await render();
    expect(model.value).toBe(initial.model);
    expect(model.disabled).toBe(false);
    expect(save().disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(model, 'draft-model');
      model.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const refreshed = { ...initial, endpoint: 'https://two.example/v1', model: 'second-model' };
    store.overview.vectorConfig = refreshed;
    await render();
    expect(requestAllSettingsDraftsExit(vi.fn())).toBe(false);
    cancelPendingSettingsNavigation();
    expect(model.value).toBe('draft-model');
    expect(endpoint.value).toBe(initial.endpoint);
    expect(save().disabled).toBe(false);

    await act(async () => button('changeActions.discard').click());
    expect(model.value).toBe(refreshed.model);
    expect(endpoint.value).toBe(refreshed.endpoint);
    expect(save().disabled).toBe(true);
    const dimensions = field('memoryExtra.chiefVectorDimensions');
    for (const invalid of ['768xyz', '0', '-1', '1.2', '1e3', '9007199254740992']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(dimensions, invalid);
        dimensions.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(save().disabled).toBe(true);
      expect(requestAllSettingsDraftsExit(vi.fn())).toBe(false);
      expect(await saveAndContinueSettingsNavigation()).toBe(false);
      cancelPendingSettingsNavigation();
    }
    expect(store.updateVectorConfig).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});
