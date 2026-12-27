import { useEffect, useMemo, useState } from 'react';
import type { i18n as I18nApi } from 'i18next';
import { useTranslation } from 'react-i18next';
import { isDesktopRuntime, isMacOSDesktopRuntime } from '@/infrastructure/runtime';
import { SETTINGS_PAGE_MANIFESTS, preloadAllSettingsSearchNamespaces } from '../settingsRegistry';
import type { SettingsDestination } from '../settingsTypes';
import { FLINT_SETTINGS_CATALOG, type CatalogRow } from './catalog';
import { labels, type Label } from './labels';
import { segments, type Page } from './pagesComposer';

export interface SettingsSearchRow {
  entry: CatalogRow;
  destination: SettingsDestination;
  title: string;
  description: string;
  keywords: readonly string[];
  haystack: string;
}

export function titleFor(entry: CatalogRow, i18n: I18nApi) {
  const key = entry.titleKey;
  if (!key) return '';
  const [namespace, path] = key.split(':');
  if (!path) return labels(i18n.language)[key as Label];
  return i18n.getFixedT(i18n.language, namespace)(path, { defaultValue: '' });
}

export function buildSettingsSearchIndex(t: (key: string) => unknown, i18n: I18nApi,
  runtime = { desktop: true, mac: false }): SettingsSearchRow[] {
  const copy = labels(i18n.language);
  const manifests = new Map(SETTINGS_PAGE_MANIFESTS.map(page => [page.id, page]));
  return FLINT_SETTINGS_CATALOG.flatMap(entry => {
    if (entry.platform && (!runtime.desktop || (entry.platform === 'nonMacDesktop' && runtime.mac))) return [];
    const { pageId, sectionId, viewId } = entry;
    const page = manifests.get(pageId);
    if (!page) return [];
    const section = page.sections?.find(section => section.id === sectionId) ?? page.views?.find(view => view.id === viewId);
    const source = section ?? page;
    const own = entry.id === pageId || entry.id === sectionId || !!viewId;
    const shared = own || (!!section && entry.kind === 'drill');
    const words = shared ? source.searchPhrases.map(({ namespace, key }) =>
      i18n.getFixedT(i18n.language, namespace)(key, { defaultValue: '' })).filter(Boolean) : [];
    const title = titleFor(entry, i18n) || String(t(source.labelKey));
    const description = words.filter(word => word !== title).join(' · ') ||
      (own ? String(t(page.descriptionKey)) : String(t(page.labelKey)));
    const keywords = shared ? [...entry.aliases, ...source.keywords] : entry.aliases;
    const haystack = [title, entry.id, entry.configPath, ...keywords, ...words,
      ...(entry.id === pageId ? [description, copy[entry.route.page]] : []),
      ...(entry.titleKey && !entry.titleKey.includes(':') ? [labels('en-US')[entry.titleKey as Label]] : []),
    ].join(' ').toLowerCase();
    return [{ entry, destination: { pageId, ...(sectionId && { sectionId }), ...(viewId && { viewId }) },
      title, description, keywords, haystack }];
  });
}

function includes(haystack: string, term: string) {
  let at = haystack.indexOf(term);
  while (at >= 0) {
    if (!at || !/^[a-z0-9]/.test(term) || !/[a-z0-9]/.test(haystack[at - 1])) return true;
    at = haystack.indexOf(term, at + 1);
  }
  return false;
}

export function findSettingsResults(index: SettingsSearchRow[], input: string) {
  const query = input.trim().toLowerCase();
  if (!query) return [];
  const terms = query.split(/\s+/);
  const matches = index.filter(row => terms.every(term => includes(row.haystack, term)));
  const score = ({ title, keywords, entry }: SettingsSearchRow) => {
    const exact = entry.aliases.some(word => word.toLowerCase() === query);
    const label = title.toLowerCase();
    if (exact) return 10;
    if (label === query) return 9;
    if (keywords.some(word => word.toLowerCase() === query)) return entry.sectionId || entry.viewId ? 8 : 6;
    if (label.includes(query)) return 5;
    return entry.sectionId || entry.viewId ? 2 : 1;
  };
  const details = new Set(matches.filter(row => row.entry.id !== row.entry.pageId).map(row => row.entry.pageId));
  return matches.filter(row => row.entry.id !== row.entry.pageId || !details.has(row.entry.pageId))
    .sort((a, b) => score(b) - score(a));
}

export type Groups = Map<Page, SettingsSearchRow[]>;
export function useResults(query: string): Groups {
  const { t, i18n } = useTranslation('settings');
  const [revision, invalidate] = useState(0);
  const active = !!query.trim();
  useEffect(() => {
    if (!active || !i18n) return;
    const namespaces = new Set<string>(['settings', 'settingsV2', ...SETTINGS_PAGE_MANIFESTS.flatMap(page => page.namespaces ?? [])]);
    const refresh = (language: string, ns: string) => {
      if (i18n.languages.includes(language) && namespaces.has(ns)) invalidate(n => n + 1);
    };
    i18n.store.on('added', refresh);
    i18n.store.on('removed', refresh);
    void preloadAllSettingsSearchNamespaces().catch(() => undefined);
    return () => { i18n.store.off('added', refresh); i18n.store.off('removed', refresh); };
  }, [active, i18n, i18n?.language]);
  const index = useMemo(() => active && i18n ? buildSettingsSearchIndex(t, i18n, {
    desktop: isDesktopRuntime(), mac: isMacOSDesktopRuntime(),
  }) : [], [t, i18n, i18n?.language, active, revision]);
  return useMemo(() => {
    const results = findSettingsResults(index, query);
    const groups: Groups = new Map();
    for (const page of segments.flat()) {
      const hits = results.filter(hit => hit.entry.route.page === page);
      if (hits.length) groups.set(page, hits);
    }
    return groups;
  }, [index, query]);
}
