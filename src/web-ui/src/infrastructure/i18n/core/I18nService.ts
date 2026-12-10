 

import i18next, {
  i18n as I18nInstance,
  Resource,
  TFunction,
  type BackendModule,
} from 'i18next';
import { initReactI18next } from 'react-i18next';

import type {
  LocaleId,
  LocaleMetadata,
  I18nNamespace,
  I18nEventType,
  I18nEvent,
  I18nEventListener,
  I18nHooks,
} from '../types';
import {
  builtinLocales,
  DEFAULT_LOCALE,
  DEFAULT_FALLBACK_LOCALE,
  resolveLocaleId,
  DEFAULT_NAMESPACE,
  WEB_UI_BOOTSTRAP_NAMESPACES,
  getLocaleFallbackChain,
  isLocaleSupported,
  SHARED_TERMS_BY_LOCALE,
} from '../presets';
import { useI18nStore } from '../store/i18nStore';
import { i18nAPI } from '@/infrastructure/api/service-api/I18nAPI';
import { api } from '@/infrastructure/api/service-api/ApiClient';

import { createLogger } from '@/shared/utils/logger';
import { createModuleLoader } from '@/shared/utils/moduleLoader';
import { logDuration, nowMs, elapsedMs } from '@/shared/utils/timing';

/** Stable ISO calendar keys for aggregation in a named time zone. */
export function createCalendarDateKeyFormatter(timeZone: string): (date: Date) => string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return date => {
    const parts = formatter.formatToParts(date);
    return ['year', 'month', 'day']
      .map(type => parts.find(part => part.type === type)!.value)
      .join('-');
  };
}

const log = createLogger('I18nService');

// Streaming transcript updates can format the same timestamps and counters
// many times. Keep a small locale-scoped cache so those renders do not create
// a new ICU formatter for every update.
const FORMATTER_CACHE_CAPACITY = 64;
const DATE_FORMATTER_CACHE_TTL_MS = 30_000;

type FormatterOptions = Intl.DateTimeFormatOptions | Intl.NumberFormatOptions;

function formatterOptionsKey(options?: FormatterOptions): string | null {
  if (options === undefined) return '{}';
  try {
    if (options === null || typeof options !== 'object') return null;

    const prototype = Object.getPrototypeOf(options);
    if (prototype !== Object.prototype && prototype !== null) return null;

    const entries: Array<[string, string | number | boolean | null | undefined]> = [];
    for (const key of Object.getOwnPropertyNames(options)) {
      const descriptor = Object.getOwnPropertyDescriptor(options, key);
      if (!descriptor || !('value' in descriptor)) return null;
      const value = descriptor.value;
      if (value === undefined) continue;
      if (typeof value === 'number' && !Number.isFinite(value)) return null;
      if (
        value !== null &&
        typeof value !== 'string' &&
        typeof value !== 'number' &&
        typeof value !== 'boolean'
      ) {
        return null;
      }
      entries.push([key, value]);
    }

    entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const key = entries.length === 0 ? '{}' : JSON.stringify(entries);
    return key.length <= 128 ? key : null;
  } catch {
    return null;
  }
}

class BoundedFormatterCache<T> {
  private readonly entries = new Map<string, { formatter: T; createdAt: number }>();

  get(key: string, now: number, ttlMs?: number): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (ttlMs !== undefined && now - entry.createdAt >= ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.formatter;
  }

  set(key: string, formatter: T, now: number): void {
    this.entries.delete(key);
    this.entries.set(key, { formatter, createdAt: now });
    while (this.entries.size > FORMATTER_CACHE_CAPACITY) {
      this.entries.delete(this.entries.keys().next().value as string);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

type Messages = Record<string, unknown>;

// Give complete catalogs their own module identity. Traditional Chinese also
// imports a few named exports from the plain Simplified Chinese JSON modules.
const localeModules = import.meta.glob<Messages>('../../../locales/**/*.json', {
  import: 'default', query: '?locale-catalog',
});
const localeNamespaceLoaders = Object.fromEntries(
  Object.entries(localeModules).map(([path, load]) => [path, createModuleLoader(load)]),
);

async function loadLocaleNamespace(locale: string, namespace: string): Promise<Messages> {
  if (namespace === 'shared') return SHARED_TERMS_BY_LOCALE[locale as LocaleId] ?? {};
  return localeNamespaceLoaders[`../../../locales/${locale}/${namespace}.json`]?.() ?? {};
}

function startupLanguage(): LocaleId {
  const injected = typeof window !== 'undefined'
    ? (window as Window & { __OPENBITFUN_BOOTSTRAP_LOCALE__?: string }).__OPENBITFUN_BOOTSTRAP_LOCALE__
    : undefined;
  const preload = typeof injected === 'string' ? resolveLocaleId(injected) : null;
  if (preload) return preload;
  // The HTML shell also resolves navigator.language. Do not let that inferred
  // lang override a controller-local choice when there is no native preload.
  try {
    const raw = typeof window !== 'undefined' && window.localStorage.getItem('openbitfun-i18n-state');
    const persisted: unknown = raw && JSON.parse(raw)?.state?.currentLanguage;
    if (typeof persisted === 'string' && isLocaleSupported(persisted)) return persisted;
  } catch { /* Storage may be unavailable in a restricted WebView. */ }
  return resolveLocaleId(typeof document === 'undefined' ? null : document.documentElement?.lang) ?? DEFAULT_LOCALE;
}

// en-US and zh-CN have bootstrap key parity. For zh-TW import only the
// sections with missing keys. Explicit destructuring lets Vite tree-shake
// these dynamic imports; reading properties of a glob result does not.
// The coverage test checks every bootstrap leaf against the fallback chain.
async function loadTraditionalChineseFallbacks() {
  const [common, components, chat, git, models] = await Promise.all([
    import('../../../locales/zh-CN/common.json').then(({ nav }) => ({ nav })),
    import('../../../locales/zh-CN/components.json').then(({ inspector, itemsPanel }) => ({ inspector, itemsPanel })),
    import('../../../locales/zh-CN/flow-chat.json').then(({ modelSelector, turnCheckpoint }) => ({ modelSelector, turnCheckpoint })),
    import('../../../locales/zh-CN/panels/git.json').then(({ init, errors, confirm }) => ({ init, errors, confirm })),
    import('../../../locales/zh-CN/settings/models.json').then((
      { actions, proxyMovedHint, openNetworkProxyPage, mediaMovedHint, openMediaVoicePage },
    ) => ({ actions, proxyMovedHint, openNetworkProxyPage, mediaMovedHint, openMediaVoicePage })),
  ]);
  return { common, components, 'flow-chat': chat, 'panels/git': git, 'settings/models': models };
}

async function loadBootstrapResources(locale: LocaleId): Promise<Resource> {
  const chain = getLocaleFallbackChain(locale);
  const resources: Resource = {};
  for (const id of [locale, ...chain]) {
    // Empty fallback bundles stop i18next's backend from eagerly fetching
    // complete fallback dictionaries just to initialize a covered namespace.
    resources[id] = Object.fromEntries(WEB_UI_BOOTSTRAP_NAMESPACES.map(ns => [
      ns, ns === 'shared' ? SHARED_TERMS_BY_LOCALE[id] : {},
    ]));
  }
  const [bundles, fallbacks] = await Promise.all([
    Promise.all(WEB_UI_BOOTSTRAP_NAMESPACES.map(async ns => [ns, await loadLocaleNamespace(locale, ns)] as const)),
    locale === 'zh-TW' ? loadTraditionalChineseFallbacks() : null,
  ]);
  resources[locale] = Object.fromEntries(bundles);
  if (fallbacks) Object.assign(resources['zh-CN'], fallbacks);
  return resources;
}

const bootstrapLoaders = new Map<LocaleId, () => Promise<Resource>>();
function bootstrapFor(locale: LocaleId): Promise<Resource> {
  let load = bootstrapLoaders.get(locale);
  if (!load) {
    load = createModuleLoader(() => loadBootstrapResources(locale));
    bootstrapLoaders.set(locale, load);
  }
  return load();
}

const lazyNamespaceBackend: BackendModule = {
  type: 'backend',
  init() {
    // Required by the i18next backend interface; this backend has no setup state.
  },
  read(language, namespace, callback) {
    loadLocaleNamespace(language, namespace)
      .then((messages) => callback(null, messages))
      .catch((error) => callback(error, false));
  },
};

// ESM dependents (including module-scope t() call sites) only evaluate once
// this locale is ready. The already painted HTML splash and React provider
// need no additional loading state.
async function loadInitialLanguage() {
  const selected = startupLanguage();
  let failure: unknown;
  for (const locale of getLocaleFallbackChain(selected, true)) {
    try { return { locale, resources: await bootstrapFor(locale) }; }
    catch (error) {
      failure = error;
      log.warn('Unable to load startup language resources', { locale, error });
    }
  }
  throw failure;
}

const { locale: initialLocale, resources: initialResources } = await loadInitialLanguage();

export class I18nService {
  private i18nInstance: I18nInstance;
  private currentLocaleId: LocaleId = initialLocale;
  private listeners: Map<I18nEventType, Set<I18nEventListener>> = new Map();
  private hooks: I18nHooks = {};
  private initialized: boolean = false;
  // Monotonic counter to detect mid-flight locale changes and avoid racey overrides.
  private localeChangeSeq = 0;
  private userChangeSeq = 0;
  private pendingUserChange = false;
  private readonly completeBootstrapLocales = new Set<LocaleId>([initialLocale]);
  private readonly dateFormatterCache = new BoundedFormatterCache<Intl.DateTimeFormat>();
  private readonly numberFormatterCache = new BoundedFormatterCache<Intl.NumberFormat>();
  // Reuse the resolved zone for the lifetime of its formatter so a new
  // formatter can pick up changes to the host's default time zone.
  private readonly resolvedTimeZones = new WeakMap<Intl.DateTimeFormat, string>();

  constructor() {
    this.i18nInstance = i18next.createInstance();

    this.i18nInstance
      .use(lazyNamespaceBackend)
      .use(initReactI18next)
      .init({
        resources: Object.fromEntries(Object.entries(initialResources).map(([id, namespaces]) => [id, { ...namespaces }])),
        partialBundledLanguages: true,
        lng: initialLocale,
        load: 'currentOnly',
        fallbackLng: (code) => getLocaleFallbackChain(code ?? DEFAULT_FALLBACK_LOCALE),
        defaultNS: DEFAULT_NAMESPACE,
        // Shared terms are an explicit namespace, not a global fallback. Product
        // surfaces should opt in with local-first fallback keys when needed.
        fallbackNS: false,
        ns: [...WEB_UI_BOOTSTRAP_NAMESPACES],
        // Bootstrap namespaces must remain available to module-level
        // i18nService.t(...) calls immediately after service construction.
        initImmediate: false,
        interpolation: {
          escapeValue: false,
        },
        react: {
          useSuspense: false,
        },
      });
  }

  

   
  async initialize(): Promise<void> {
    if (this.initialized) {
      log.debug('Already initialized, skipping');
      return;
    }

    const startedAt = nowMs();
    try {
      const store = useI18nStore.getState();
      WEB_UI_BOOTSTRAP_NAMESPACES.forEach((namespace) => store.addLoadedNamespace(namespace));
      store.setCurrentLanguage(this.currentLocaleId);
      store.setInitialized(true);
      
      
      this.updateHtmlLang(this.currentLocaleId);

      this.initialized = true;
      log.info('Initialization completed', { locale: this.currentLocaleId });
      logDuration(log, 'I18n initialization timing', elapsedMs(startedAt), {
        level: 'debug',
        data: {
        locale: this.currentLocaleId,
        },
      });

      const seqAtInitEnd = this.localeChangeSeq;
      const localeAtInitEnd = this.currentLocaleId;
      this.loadAndApplyBackendLocale(seqAtInitEnd, localeAtInitEnd);
    } catch (error) {
      log.error('Initialization failed', {
        error,
        durationMs: elapsedMs(startedAt),
      });
      
      this.initialized = true;
      const store = useI18nStore.getState();
      store.setInitialized(true);
    }
  }

  private async loadAndApplyBackendLocale(seqAtInitEnd: number, localeAtInitEnd: LocaleId): Promise<void> {
    const startedAt = nowMs();
    const userSeq = this.userChangeSeq;
    if (this.pendingUserChange) return;
    try {
      const savedLocale = await this.loadCurrentLocale();
      if (!savedLocale || savedLocale === this.currentLocaleId) {
        return;
      }

      // If the user changed language after initialization, do not override it with a stale backend value.
      if (this.localeChangeSeq !== seqAtInitEnd || this.userChangeSeq !== userSeq || this.currentLocaleId !== localeAtInitEnd) {
        return;
      }

      await this.applyPersistedLanguage(savedLocale);
      logDuration(log, 'Backend locale applied after initialization', elapsedMs(startedAt), {
        data: {
        locale: savedLocale,
        },
      });
    } catch (error) {
      log.debug('Failed to load backend locale (ignored)', error);
    }
  }

   
  private async loadCurrentLocale(): Promise<LocaleId | null> {
    const startedAt = nowMs();
    try {
      
      const timeoutPromise = new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), 2000); 
      });

      const locale = await Promise.race([
        // This is reconciliation, not initial language detection. The UI API's
        // synthetic zh-CN default on transport failure is not a persisted choice.
        api.invoke<string>('i18n_get_current_language'),
        timeoutPromise,
      ]);

      const resolvedLocale = locale && isLocaleSupported(locale) ? locale : null;
      logDuration(log, 'Backend locale load completed', elapsedMs(startedAt), {
        data: {
        locale: resolvedLocale ?? locale ?? 'timeout',
        },
      });
      return resolvedLocale;
    } catch (error) {
      log.debug('Failed to load locale config (ignored)', {
        error,
        durationMs: elapsedMs(startedAt),
      });
      return null;
    }
  }

   
  private async saveCurrentLocale(locale: LocaleId): Promise<void> {
    try {
      await i18nAPI.setLanguage(locale);
    } catch (error) {
      log.error('Failed to commit locale through ProductControl', { locale, error });
      throw error;
    }
  }

  

   
  getI18nInstance(): I18nInstance {
    return this.i18nInstance;
  }

   
  getT(): TFunction {
    return this.i18nInstance.t.bind(this.i18nInstance);
  }

   
  getCurrentLocale(): LocaleId {
    return this.currentLocaleId;
  }

   
  getCurrentLocaleMetadata(): LocaleMetadata | undefined {
    return builtinLocales.find(locale => locale.id === this.currentLocaleId);
  }

   
  getSupportedLocales(): LocaleMetadata[] {
    return builtinLocales;
  }

   
  async changeLanguage(locale: LocaleId): Promise<void> {
    if (!isLocaleSupported(locale)) {
      log.error('Unsupported locale', { locale });
      throw new Error(`Unsupported locale: ${locale}`);
    }
    if (locale === this.currentLocaleId && !this.pendingUserChange && !useI18nStore.getState().isChanging) return;

    // Desktop ProductControl persists first, applies backend effects, asks the
    // live Web UI to apply this locale, and only then acknowledges success.
    // Web/server adapters without that effect channel still receive the same
    // persistence result and apply locally below.
    const request = ++this.userChangeSeq;
    this.pendingUserChange = true;
    try {
      await this.saveCurrentLocale(locale);
      if (request === this.userChangeSeq) await this.applyLanguage(locale);
    } finally {
      if (request === this.userChangeSeq) this.pendingUserChange = false;
    }
  }

  /** Apply a locale that another product-control port already persisted. */
  async applyPersistedLanguage(locale: LocaleId): Promise<void> {
    await this.applyLanguage(locale);
  }

  private async applyLanguage(locale: LocaleId): Promise<void> {
    if (!isLocaleSupported(locale)) {
      log.error('Unsupported locale', { locale });
      throw new Error(`Unsupported locale: ${locale}`);
    }

    const sequence = ++this.localeChangeSeq;
    if (locale === this.currentLocaleId) {
      useI18nStore.getState().setChanging(false);
      log.debug('Locale unchanged, skipping', { locale });
      return;
    }

    const oldLocale = this.currentLocaleId;
    const store = useI18nStore.getState();

    try {
      store.setChanging(true);

      
      if (this.hooks.beforeChange) {
        await this.hooks.beforeChange(locale, oldLocale);
      }
      if (sequence !== this.localeChangeSeq) return;
      this.emitEvent('i18n:before-change', locale, oldLocale);

      const loadedNamespaces = new Set<I18nNamespace>([
        ...WEB_UI_BOOTSTRAP_NAMESPACES,
        ...store.loadedNamespaces,
      ]);
      await this.loadNamespacesForLocale([...loadedNamespaces], locale);

      if (sequence !== this.localeChangeSeq) return;
      await this.i18nInstance.changeLanguage(locale);
      if (sequence !== this.localeChangeSeq) return;
      this.currentLocaleId = locale;
      this.clearFormatterCaches();

      
      this.updateHtmlLang(locale);

      
      store.setCurrentLanguage(locale);

      
      if (this.hooks.afterChange) {
        await this.hooks.afterChange(locale, oldLocale);
      }
      if (sequence !== this.localeChangeSeq) return;
      this.emitEvent('i18n:after-change', locale, oldLocale);

      log.info('Language changed', { locale, previousLocale: oldLocale });
    } catch (error) {
      log.error('Failed to change language', { locale, error });
      this.emitEvent('i18n:error', locale, oldLocale, undefined, error as Error);
      throw error;
    } finally {
      if (sequence === this.localeChangeSeq) store.setChanging(false);
    }
  }

   
  private updateHtmlLang(locale: LocaleId): void {
    document.documentElement.setAttribute('lang', locale);
    
    
    const metadata = builtinLocales.find(l => l.id === locale);
    if (metadata?.rtl) {
      document.documentElement.setAttribute('dir', 'rtl');
    } else {
      document.documentElement.setAttribute('dir', 'ltr');
    }
  }

  

   
  async loadNamespace(namespace: I18nNamespace): Promise<void> {
    const store = useI18nStore.getState();

    if (this.hasNamespaceResources(namespace, this.currentLocaleId)) {
      store.addLoadedNamespace(namespace);
      return;
    }

    try {
      const locale = this.currentLocaleId;
      await this.loadNamespacesForLocale([namespace], locale);
      if (locale !== this.currentLocaleId) return this.loadNamespace(namespace);
      store.addLoadedNamespace(namespace);
      this.emitEvent('i18n:namespace-loaded', this.currentLocaleId, undefined, namespace);
    } catch (error) {
      log.error('Failed to load namespace', { namespace, error });
      throw error;
    }
  }

   
  isNamespaceLoaded(namespace: I18nNamespace): boolean {
    const store = useI18nStore.getState();
    return store.loadedNamespaces.includes(namespace) && this.hasNamespaceResources(namespace, this.currentLocaleId);
  }

  private hasNamespaceResources(namespace: I18nNamespace, locale: LocaleId): boolean {
    if (WEB_UI_BOOTSTRAP_NAMESPACES.some(ns => ns === namespace) && !this.completeBootstrapLocales.has(locale)) return false;
    return getLocaleFallbackChain(locale, true)
      .every((localeId) => this.i18nInstance.hasResourceBundle(localeId, namespace));
  }

  private async loadNamespacesForLocale(
    namespaces: readonly I18nNamespace[],
    locale: LocaleId,
  ): Promise<void> {
    const bootstrapRequested = namespaces.filter(namespace => WEB_UI_BOOTSTRAP_NAMESPACES.some(ns => ns === namespace));
    if (bootstrapRequested.some(namespace => !this.hasNamespaceResources(namespace, locale))) {
      const resources = await bootstrapFor(locale);
      for (const [id, bundles] of Object.entries(resources)) {
        for (const [ns, messages] of Object.entries(bundles)) {
          if (id !== locale && this.i18nInstance.hasResourceBundle(id, ns)) {
            // A previous locale may already own a full bundle; never downgrade it.
            this.i18nInstance.addResourceBundle(id, ns, messages, true, false);
          } else {
            this.i18nInstance.addResourceBundle(id, ns, messages, true, true);
          }
        }
      }
      this.completeBootstrapLocales.add(locale);
    }
    const lazyNamespaces = namespaces.filter(namespace => !bootstrapRequested.includes(namespace));
    const localeChain = getLocaleFallbackChain(locale, true);
    await Promise.all(
      localeChain.flatMap((localeId) =>
        lazyNamespaces.map(async (namespace) => {
          if (this.i18nInstance.hasResourceBundle(localeId, namespace)) {
            return;
          }

          const messages = await loadLocaleNamespace(localeId, namespace);
          if (Object.keys(messages).length > 0) {
            this.i18nInstance.addResourceBundle(localeId, namespace, messages, true, true);
          }
        }),
      ),
    );
  }

  

   
  t(key: string, options?: Record<string, unknown>): string {
    return this.i18nInstance.t(key, { ...(options as any), returnObjects: false }) as string;
  }

   
  exists(key: string): boolean {
    return this.i18nInstance.exists(key);
  }

  

   
  private createDateTimeFormatter(
    options?: Intl.DateTimeFormatOptions,
  ): Intl.DateTimeFormat {
    const key = formatterOptionsKey(options);
    if (key === null) {
      return new Intl.DateTimeFormat(this.currentLocaleId, options);
    }

    const now = Date.now();
    const cached = this.dateFormatterCache.get(`${this.currentLocaleId}|${key}`, now, DATE_FORMATTER_CACHE_TTL_MS);
    if (cached) {
      return cached;
    }

    const formatter = new Intl.DateTimeFormat(this.currentLocaleId, options);
    this.dateFormatterCache.set(`${this.currentLocaleId}|${key}`, formatter, now);
    return formatter;
  }

  formatDate(date: Date | number, options?: Intl.DateTimeFormatOptions): string {
    return this.createDateTimeFormatter(options).format(date);
  }

  getResolvedTimeZone(): string {
    const formatter = this.createDateTimeFormatter();
    const cached = this.resolvedTimeZones.get(formatter);
    if (cached !== undefined) {
      return cached;
    }

    const value = formatter.resolvedOptions().timeZone || 'UTC';
    this.resolvedTimeZones.set(formatter, value);
    return value;
  }

   
  formatNumber(number: number, options?: Intl.NumberFormatOptions): string {
    const key = formatterOptionsKey(options);
    if (key === null) {
      return new Intl.NumberFormat(this.currentLocaleId, options).format(number);
    }

    const now = Date.now();
    const cacheKey = `${this.currentLocaleId}|${key}`;
    const cached = this.numberFormatterCache.get(cacheKey, now);
    if (cached) {
      return cached.format(number);
    }

    const formatter = new Intl.NumberFormat(this.currentLocaleId, options);
    this.numberFormatterCache.set(cacheKey, formatter, now);
    return formatter.format(number);
  }

  private clearFormatterCaches(): void {
    this.dateFormatterCache.clear();
    this.numberFormatterCache.clear();
  }

   
  formatCurrency(amount: number, currency: string = 'CNY'): string {
    return this.formatNumber(amount, {
      style: 'currency',
      currency,
    });
  }

   
  formatRelativeTime(date: Date | number, unit?: Intl.RelativeTimeFormatUnit): string {
    const rtf = new Intl.RelativeTimeFormat(this.currentLocaleId, { numeric: 'auto' });
    
    const now = Date.now();
    const target = typeof date === 'number' ? date : date.getTime();
    const diff = target - now;
    
    
    const seconds = Math.round(diff / 1000);
    const minutes = Math.round(diff / 60000);
    const hours = Math.round(diff / 3600000);
    const days = Math.round(diff / 86400000);
    
    if (unit) {
      return rtf.format(Math.round(diff / this.getUnitMilliseconds(unit)), unit);
    }
    
    if (Math.abs(seconds) < 60) {
      return rtf.format(seconds, 'second');
    } else if (Math.abs(minutes) < 60) {
      return rtf.format(minutes, 'minute');
    } else if (Math.abs(hours) < 24) {
      return rtf.format(hours, 'hour');
    } else {
      return rtf.format(days, 'day');
    }
  }

  private getUnitMilliseconds(unit: Intl.RelativeTimeFormatUnit): number {
    switch (unit) {
      case 'second': return 1000;
      case 'minute': return 60000;
      case 'hour': return 3600000;
      case 'day': return 86400000;
      case 'week': return 604800000;
      case 'month': return 2592000000;
      case 'year': return 31536000000;
      default: return 1000;
    }
  }

  

   
  on(eventType: I18nEventType, listener: I18nEventListener): () => void {
    if (!this.listeners.has(eventType)) {
      this.listeners.set(eventType, new Set());
    }

    this.listeners.get(eventType)!.add(listener);

    
    return () => {
      this.listeners.get(eventType)?.delete(listener);
    };
  }

   
  private emitEvent(
    type: I18nEventType,
    locale: LocaleId,
    previousLocale?: LocaleId,
    namespace?: I18nNamespace,
    error?: Error
  ): void {
    const event: I18nEvent = {
      type,
      locale,
      previousLocale,
      namespace,
      error,
      timestamp: Date.now(),
    };

    const listeners = this.listeners.get(type);
    if (listeners) {
      listeners.forEach(listener => {
        try {
          listener(event);
        } catch (err) {
          log.error('Event listener execution failed', { eventType: type, error: err });
        }
      });
    }
  }

  

   
  registerHooks(hooks: I18nHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  

   
  isInitialized(): boolean {
    return this.initialized;
  }

   
  isRTL(): boolean {
    const metadata = this.getCurrentLocaleMetadata();
    return metadata?.rtl ?? false;
  }
}


export const i18nService = new I18nService();
