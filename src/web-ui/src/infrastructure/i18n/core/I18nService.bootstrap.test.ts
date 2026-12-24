// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import enCommon from '../../../locales/en-US/common.json';
import cnCommon from '../../../locales/zh-CN/common.json';
import cnComponents from '../../../locales/zh-CN/components.json';
import twCommon from '../../../locales/zh-TW/common.json';
import twComponents from '../../../locales/zh-TW/components.json';
import {
  DEFAULT_LOCALE,
  WEB_UI_BOOTSTRAP_NAMESPACES,
  getLocaleFallbackChain,
  type LocaleId,
} from '../presets';

const backend = vi.hoisted(() => vi.fn());
vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: { invoke: backend } }));
vi.mock('@/infrastructure/api/service-api/I18nAPI', () => ({
  i18nAPI: { setLanguage: vi.fn().mockResolvedValue('ok') },
}));

const common = { 'en-US': enCommon, 'zh-CN': cnCommon, 'zh-TW': twCommon };
const storageKey = 'openbitfun-i18n-state';

type Catalog = { [key: string]: string | Catalog };
const catalogs = import.meta.glob<Catalog>('../../../locales/*/**/*.json', { import: 'default' });

function* leaves(catalog: Catalog, prefix = ''): Generator<[string, string]> {
  for (const [key, value] of Object.entries(catalog)) {
    if (typeof value === 'string') yield [prefix + key, value];
    else if (value && typeof value === 'object') yield* leaves(value, prefix + key + '.');
  }
}

// Keep the fallback probe independent of how complete the shipped zh-TW catalog is.
function mockPartialTraditionalComponents() {
  const inspector: Partial<typeof twComponents.inspector> = { ...twComponents.inspector };
  delete inspector.searchChanges;
  vi.doMock('../../../locales/zh-TW/components.json?locale-catalog', () => ({
    default: { ...twComponents, inspector },
  }));
}

function boot({ preload, persisted, html }: {
  preload?: LocaleId;
  persisted?: LocaleId;
  html?: LocaleId;
}) {
  vi.stubGlobal('__OPENBITFUN_BOOTSTRAP_LOCALE__', preload);
  if (persisted) {
    localStorage.setItem(storageKey, JSON.stringify({
      state: { currentLanguage: persisted }, version: 0,
    }));
  }
  if (html) document.documentElement.lang = html;
  return import('./I18nService');
}

describe('I18nService cold bootstrap', () => {
  beforeEach(() => {
    vi.resetModules();
    backend.mockReset();
  });

  afterEach(() => {
    vi.doUnmock('../../../locales/en-US/flow-chat.json?locale-catalog');
    vi.doUnmock('../../../locales/zh-TW/tools.json?locale-catalog');
    vi.doUnmock('../../../locales/zh-TW/components.json?locale-catalog');
    vi.doUnmock('../../../locales/zh-CN/common.json?locale-catalog');
    vi.unstubAllGlobals();
    localStorage.removeItem(storageKey);
    document.documentElement.removeAttribute('lang');
    document.documentElement.removeAttribute('dir');
  });

  it.each([
    { source: 'preload', inputs: { preload: 'zh-TW', persisted: 'en-US', html: 'zh-CN' }, locale: 'zh-TW' },
    { source: 'storage', inputs: { persisted: 'en-US', html: 'zh-TW' }, locale: 'en-US' },
    { source: 'HTML', inputs: { html: 'zh-TW' }, locale: 'zh-TW' },
    { source: 'default', inputs: {}, locale: DEFAULT_LOCALE },
  ] as const)('translates synchronously in $locale selected by $source', async ({ inputs, locale }) => {
    const { i18nService } = await boot(inputs);

    // First consumer after module evaluation: no initialize(), loadNamespace() or retry.
    expect(i18nService.t('common:app.loading')).toBe(common[locale].app.loading);
    expect(i18nService.getCurrentLocale()).toBe(locale);
    const i18n = i18nService.getI18nInstance();
    for (const namespace of WEB_UI_BOOTSTRAP_NAMESPACES) {
      expect(i18n.hasResourceBundle(locale, namespace), namespace).toBe(true);
    }
    for (const [other, messages] of Object.entries(common)) {
      if (other !== locale) {
        // Partial fallback sections are valid; another complete catalog is not.
        expect(i18n.getResourceBundle(other, 'common') ?? {}).not.toMatchObject(messages);
      }
    }
  });

  it('does not read the English flow-chat bundle until switching to English', async () => {
    const readEnglish = vi.fn();
    vi.doMock('../../../locales/en-US/flow-chat.json?locale-catalog', async () => {
      readEnglish();
      return import('../../../locales/en-US/flow-chat.json');
    });

    const { i18nService } = await boot({ html: 'zh-CN' });
    await vi.dynamicImportSettled();
    expect(readEnglish).not.toHaveBeenCalled();

    await i18nService.changeLanguage('en-US');

    // Positive control: the same loader really is observed on a target-locale read.
    expect(readEnglish).toHaveBeenCalledTimes(1);
    const { default: messages } = await import('../../../locales/en-US/flow-chat.json');
    expect(i18nService.getCurrentLocale()).toBe('en-US');
    expect(i18nService.t('flow-chat:visualize.mapCredit')).toBe(messages.visualize.mapCredit);
  });

  it('uses only the partial Simplified Chinese fallback until Simplified Chinese is selected', async () => {
    mockPartialTraditionalComponents();
    const full = vi.fn();
    vi.doMock('../../../locales/zh-CN/common.json?locale-catalog', async () => {
      full();
      return { default: cnCommon };
    });
    const { i18nService } = await boot({ preload: 'zh-TW' });
    expect(i18nService.t('components:inspector.refresh')).toBe(twComponents.inspector.refresh);
    expect(i18nService.t('components:inspector.searchChanges')).toBe(cnComponents.inspector.searchChanges);
    expect(i18nService.getI18nInstance().getResource('zh-CN', 'components', 'button.primary')).toBeUndefined();
    expect(full).not.toHaveBeenCalled();

    await i18nService.applyPersistedLanguage('zh-CN');
    expect(full).toHaveBeenCalledOnce();
    expect(i18nService.t('common:app.loading')).toBe(cnCommon.app.loading);
  });

  it.each(['zh-TW', 'zh-CN', 'en-US'] as const)('covers every missing %s bootstrap key in fallback order', async locale => {
    const { i18nService } = await boot({ preload: locale });
    const chain = [locale, ...getLocaleFallbackChain(locale)];

    // Compare against the complete source catalogs, independent of which fallback
    // sections were bundled. Do not interpolate the raw messages' placeholders.
    for (const ns of WEB_UI_BOOTSTRAP_NAMESPACES) {
      if (ns === 'shared') continue; // Generated shared terms are not surface JSON.
      const [primary, ...fallbacks] = await Promise.all(chain.map(async locale => {
        const load = catalogs[`../../../locales/${locale}/${ns}.json`];
        return new Map(leaves(await load()));
      }));
      const seen = new Set(primary.keys());
      for (const fallback of fallbacks) {
        for (const [path, value] of fallback) {
          if (seen.has(path)) continue;
          seen.add(path);
          const key = `${ns}:${path}`;
          expect(i18nService.t(key, { skipInterpolation: true }), key).toBe(value);
        }
      }
    }
  });

  it('keeps Traditional Chinese labels and uses Simplified Chinese for a missing key after switching', async () => {
    mockPartialTraditionalComponents();
    const { i18nService } = await boot({ html: 'en-US' });
    await i18nService.changeLanguage('zh-TW');

    expect(i18nService.getI18nInstance().getResource('zh-TW', 'components', 'inspector.searchChanges')).toBeUndefined();
    expect(i18nService.getCurrentLocale()).toBe('zh-TW');
    expect(i18nService.t('components:button.primary')).toBe(twComponents.button.primary);
    expect(i18nService.t('components:inspector.refresh')).toBe(twComponents.inspector.refresh);
    expect(i18nService.t('components:inspector.searchChanges')).toBe(cnComponents.inspector.searchChanges);
  });

  it('does not interpret an offline backend as a request for the default language', async () => {
    backend.mockRejectedValue(new Error('Backend unavailable'));
    const { i18nService } = await boot({ persisted: 'en-US', html: 'zh-CN' });
    await i18nService.initialize();
    await vi.dynamicImportSettled();
    expect(backend).toHaveBeenCalledWith('i18n_get_current_language');
    expect(i18nService.getCurrentLocale()).toBe('en-US');
    expect(document.documentElement.lang).toBe('en-US');
  });

  it('does not let a late locale import overwrite the latest selection', async () => {
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const started = vi.fn();
    vi.doMock('../../../locales/en-US/flow-chat.json?locale-catalog', async () => {
      started();
      await slow;
      return import('../../../locales/en-US/flow-chat.json');
    });
    const { i18nService } = await boot({ preload: 'zh-CN' });
    const first = i18nService.applyPersistedLanguage('en-US');
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    await i18nService.applyPersistedLanguage('zh-TW');
    release();
    await first;
    expect(i18nService.t('common:app.loading')).toBe(twCommon.app.loading);
    expect(document.documentElement.lang).toBe('zh-TW');
  });

  it('keeps the visible language when loading a target bootstrap namespace fails', async () => {
    vi.doMock('../../../locales/zh-TW/tools.json?locale-catalog', () => ({
      get default(): never { throw new Error('Target tools bundle unavailable'); },
    }));
    const { i18nService } = await boot({ html: 'en-US' });

    await expect(i18nService.changeLanguage('zh-TW')).rejects.toThrow('Target tools bundle unavailable');

    expect(i18nService.getCurrentLocale()).toBe('en-US');
    expect(i18nService.t('common:app.loading')).toBe(enCommon.app.loading);
    expect(document.documentElement.lang).toBe('en-US');
  });
});
