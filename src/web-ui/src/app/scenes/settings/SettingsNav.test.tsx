// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createInstance, type i18n as I18nApi } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('./settingsRegistry', async () => {
  const { segments, members } = await import('./catalog/pagesComposer');
  const icon = () => null;
  const ids = Array.from(new Set(segments.flatMap(segment => segment.flatMap(page => members(page)))));
  const pages = ids.map(id => ({
    id,
    categoryId: 'application',
    labelKey: id,
    descriptionKey: `${id}.desc`,
    keywords: id === 'application.appearance' ? ['palette'] : ['settings'],
    namespaces: id === 'ai.models' ? ['settings/models'] : [] as string[],
    searchPhrases: id === 'ai.models'
      ? [{ namespace: 'settings/models', key: 'providerKeyword' }]
      : [],
    ...(id === 'application.input' ? {
      sections: [{ id: 'message-sending', labelKey: 'Message sending', keywords: ['steering'], searchPhrases: [] }],
    } : {}),
    icon,
  }));
  return {
    DEFAULT_SETTINGS_PAGE_ID: 'application.general',
    SETTINGS_PAGE_MANIFESTS: pages,
    SETTINGS_CATEGORIES: [],
    getSettingsPageManifest: (id: string) => pages.find(page => page.id === id) ?? pages[0],
    isSettingsPageId: (value: string) => pages.some(page => page.id === value),
    preloadSettingsPage: vi.fn(async () => undefined),
    preloadAllSettingsSearchNamespaces: vi.fn(async () => undefined),
  };
});

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('@/shared/utils/motionPreference', () => ({
  getInteractionMotion: () => 'instant',
}));

import SettingsNav from './SettingsNav';
import { preloadSettingsPage } from './settingsRegistry';
import { useSettingsStore } from './settingsStore';
import {
  registerSettingsDraft,
  resetSettingsDraftRegistryForTests,
} from '@/infrastructure/config/settingsDraftRegistry';

describe('SettingsNav v2 rail and row-level search', () => {
  let container: HTMLDivElement;
  let root: Root;
  let i18n: I18nApi;

  beforeEach(async () => {
    i18n = createInstance();
    await i18n.init({
      lng: 'en-US',
      fallbackLng: 'en-US',
      ns: ['settings', 'shared'],
      resources: {
        'en-US': {
          settings: {
            'navigation.search.placeholder': 'Search settings',
            'navigation.search.empty': 'No matching settings',
            'changeGuard.unsavedPage': 'Unsaved changes',
            'Message sending': 'Message sending',
          },
          shared: { features: { settings: 'Settings' } },
        },
        'zh-CN': {
          settings: {
            'navigation.search.placeholder': '搜索设置',
            'navigation.search.empty': '无匹配设置',
          },
          'settings/appearance': { themeKeyword: '配色' },
        },
      },
    });
    vi.spyOn(i18n, 'getFixedT');
    vi.useFakeTimers();
    vi.mocked(preloadSettingsPage).mockReset().mockResolvedValue(undefined);
    resetSettingsDraftRegistryForTests();
    useSettingsStore.setState(useSettingsStore.getInitialState());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(<I18nextProvider i18n={i18n}><SettingsNav /></I18nextProvider>));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    resetSettingsDraftRegistryForTests();
    vi.useRealTimers();
  });

  async function search(query: string) {
    const input = container.querySelector('input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    return input;
  }

  function pressKey(target: Element, key: string) {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }

  it('renders 3 hairline-separated segments with 17 items and no category headings', () => {
    const nav = container.querySelector('nav')!;
    const header = nav.querySelector(':scope > [data-openbitfun-part="header"]')!;
    const viewport = nav.querySelector('[data-openbitfun-component="scroll-area"]')!;
    const content = viewport.querySelector('[data-openbitfun-part="content"]')!;
    expect(nav.getAttribute('aria-label')).toBe('Settings');
    expect(header.querySelector('input')).not.toBeNull();
    expect(viewport.contains(header)).toBe(false);
    expect(content.querySelectorAll('[data-segment]')).toHaveLength(3);
    expect(content.querySelectorAll('[data-openbitfun-part="heading-label"]')).toHaveLength(0);
    expect(content.querySelectorAll('[data-testid="settings-nav-page"]')).toHaveLength(17);
  });

  it('drives selected state from route.page across all 17 items', async () => {
    const general = container.querySelector<HTMLButtonElement>('[data-v2-page="general"]')!;
    const appearance = container.querySelector<HTMLButtonElement>('[data-v2-page="appearance"]')!;
    expect(general.getAttribute('aria-current')).toBe('page');
    await act(async () => appearance.click());
    expect(useSettingsStore.getState().activePageId).toBe('application.appearance');
    expect(appearance.getAttribute('aria-current')).toBe('page');
    expect(general.hasAttribute('aria-current')).toBe(false);
    expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  });

  it('shows left-rail hit counts, dims zero-hit items, and renders highlighted grouped results', async () => {
    const input = await search('proxy');
    const conn = container.querySelector<HTMLButtonElement>('[data-v2-page="connectivity"]')!;
    const general = container.querySelector<HTMLButtonElement>('[data-v2-page="general"]')!;
    expect(conn.getAttribute('data-dim')).toBe('false');
    expect(conn.querySelector('.sv-count')?.textContent).toBeTruthy();
    expect(general.getAttribute('data-dim')).toBe('true');

    const results = container.querySelector('#settings-nav-results')!;
    expect(results.querySelectorAll('[data-result]').length).toBeGreaterThan(0);
    expect(results.querySelector('mark')).not.toBeNull();

    // Clicking a dimmed nav item still exits search and navigates there.
    await act(async () => general.click());
    expect(useSettingsStore.getState().searchQuery).toBe('');
    expect(useSettingsStore.getState().activePageId).toBe('application.general');

    // Keyboard navigation from search input to first result and Escape to clear.
    await search('steering');
    act(() => pressKey(input, 'ArrowDown'));
    const first = container.querySelector<HTMLButtonElement>('#settings-nav-results [data-result]')!;
    expect(document.activeElement).toBe(first);
    await act(async () => pressKey(first, 'Escape'));
    expect(input.value).toBe('');
    expect(container.querySelector('#settings-nav-results')).toBeNull();
  });

  it('shows an empty status message for unmatched queries and clears on Escape', async () => {
    const input = await search('no-matching-setting-xyz');
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    act(() => pressKey(input, 'Escape'));
    expect(input.value).toBe('');
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  it('keeps unsaved dirty markers outside navigation and search-result labels', async () => {
    act(() => {
      registerSettingsDraft({
        id: 'model-proxy',
        pageId: 'ai.models',
        label: 'Proxy',
        dirty: true,
        save: vi.fn(),
        discard: vi.fn(),
      });
    });

    const models = container.querySelector('[data-v2-page="models"]')!;
    const marker = models.querySelector('[data-openbitfun-part="dirtyMarker"]')!;
    expect(marker).not.toBeNull();
    expect(models.querySelector('[data-openbitfun-part="label"]')?.contains(marker)).toBe(false);

    await search('TTFT');
    const result = container.querySelector('[data-result="stream-timeouts"]')!;
    const resultMarker = result.querySelector('[data-openbitfun-part="dirtyMarker"]')!;
    expect(resultMarker).not.toBeNull();
    expect(result.querySelector('.sv-info')?.contains(resultMarker)).toBe(false);
  });

  it('refreshes active search when indexed translations change', async () => {
    await search('供应商配色');
    expect(container.querySelector('[data-result="ai.models"]')).toBeNull();
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    await act(async () => { i18n.addResourceBundle('zh-CN', 'settings/models', { providerKeyword: '供应商配色' }); });
    expect(container.querySelector('#settings-nav-results')?.textContent).toContain('模型与供应商');
  });

  it('marks a slow destination pending and ignores superseded clicks or programmatic destinations', async () => {
    let finishOld!: () => void;
    vi.mocked(preloadSettingsPage).mockImplementation(pageId => pageId === 'application.appearance'
      ? new Promise<void>(resolve => { finishOld = resolve; }) : Promise.resolve());

    const appearance = container.querySelector<HTMLButtonElement>('[data-v2-page="appearance"]')!;
    const chatInput = container.querySelector<HTMLButtonElement>('[data-v2-page="chat-input"]')!;
    await act(async () => appearance.click());
    expect(appearance.getAttribute('aria-busy')).toBe('true');
    expect(appearance.querySelector('[data-openbitfun-component="spinner"]')).not.toBeNull();

    await act(async () => chatInput.click());
    await act(async () => finishOld());
    await act(async () => vi.advanceTimersByTimeAsync(180));
    expect(useSettingsStore.getState().activePageId).toBe('application.input');

    // Programmatic navigation wins over a pending click.
    let finishLate!: () => void;
    vi.mocked(preloadSettingsPage).mockReturnValue(new Promise<void>(resolve => { finishLate = resolve; }));
    await act(async () => appearance.click());
    await act(async () => useSettingsStore.getState().openPage('application.general'));
    await act(async () => finishLate());
    expect(useSettingsStore.getState().activePageId).toBe('application.general');
  });
});
