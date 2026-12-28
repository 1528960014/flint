import { beforeEach, describe, expect, it, vi } from 'vitest';

import { scoreTextMatch } from '../searchMatching';
import { orchestrationItemSearchProvider } from './orchestrationItemSearchProvider';
import { themeSearchProvider } from './themeSearchProvider';
import type { FlintItem } from '@/core/orchestration/types';
import type { AppearanceCatalogEntry } from '@/infrastructure/appearance/types';
import type { GlobalSearchRequest } from '../types';

const loadItemsMock = vi.hoisted(() => vi.fn());
const selectItemMock = vi.hoisted(() => vi.fn());

const itemsState = vi.hoisted(() => ({ items: [] as FlintItem[] }));

vi.mock('@/core/orchestration/useOrchestrationStore', () => ({
  useOrchestrationStore: {
    getState: () => ({
      items: itemsState.items,
      selectItem: selectItemMock,
      loadItems: loadItemsMock,
    }),
  },
}));

const appearanceState = vi.hoisted(() => ({
  appearances: [] as AppearanceCatalogEntry[],
  selectedAppearanceId: 'theme-a',
  select: vi.fn(),
}));

vi.mock('@/infrastructure/appearance', () => ({
  SYSTEM_APPEARANCE_ID: 'system',
  appearanceService: {
    getSnapshot: () => appearanceState,
    select: appearanceState.select,
  },
  getPrismTemperature: (id: string) =>
    id === 'flint-prism-obsidian' || id === 'flint-prism-crystal' ? 'cool' : 'warm',
}));

function appearanceEntry(overrides: Partial<AppearanceCatalogEntry>): AppearanceCatalogEntry {
  return {
    id: 'theme-a',
    name: 'Aurora',
    version: '1.0.0',
    mode: 'dark',
    source: 'builtin',
    ...overrides,
  };
}

function item(overrides: Partial<FlintItem>): FlintItem {
  return {
    id: 'item-1',
    number: 12,
    version: 1,
    title: 'Fix login race',
    description: 'The login panel races the bootstrap',
    doneMeans: 'Login succeeds',
    status: 'doing',
    questions: [],
    links: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function request(overrides: Partial<GlobalSearchRequest> = {}): GlobalSearchRequest {
  return {
    rawQuery: '',
    query: '',
    scope: 'all',
    workspaces: [],
    currentWorkspace: null,
    limitPerGroup: 20,
    tCommon: key => key,
    tCapabilities: key => key,
    tSettings: key => key,
    ...overrides,
  };
}

describe('orchestrationItemSearchProvider', () => {
  beforeEach(() => {
    loadItemsMock.mockReset();
    itemsState.items = [];
  });

  it('skips content and themes scopes', () => {
    itemsState.items = [item({})];
    expect(orchestrationItemSearchProvider.search(request({ scope: 'content', query: 'login' })).items).toEqual([]);
    expect(orchestrationItemSearchProvider.search(request({ scope: 'themes', query: 'login' })).items).toEqual([]);
  });

  it('matches by #number prefix query', () => {
    itemsState.items = [item({}), item({ id: 'item-2', number: 34, title: 'Other' })];
    const result = orchestrationItemSearchProvider.search(request({ query: '#34' }));
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.id).toBe('orchestration-item:item-2');
  });

  it('matches by title and status words', () => {
    itemsState.items = [item({ status: 'doing' }), item({ id: 'item-2', title: 'Ship release', description: 'Cut the release branch' })];
    const result = orchestrationItemSearchProvider.search(request({ query: 'login' }));
    expect(result.items.map(entry => entry.id)).toEqual(['orchestration-item:item-1']);
    const statusResult = orchestrationItemSearchProvider.search(request({ query: 'ship' }));
    expect(statusResult.items.map(entry => entry.id)).toEqual(['orchestration-item:item-2']);
  });

  it('keeps recently updated items ahead of stale ones', () => {
    itemsState.items = [
      item({ id: 'item-stale', title: 'Fix login race', updatedAt: '2026-01-02T00:00:00.000Z' }),
      item({ id: 'item-fresh', title: 'Fix login race', updatedAt: '2026-11-02T00:00:00.000Z' }),
    ];
    const result = orchestrationItemSearchProvider.search(request({ query: 'login' }));
    expect(result.items.map(entry => entry.id)).toEqual(['orchestration-item:item-fresh', 'orchestration-item:item-stale']);
  });

  it('respects limitPerGroup and reports truncation', () => {
    itemsState.items = [1, 2, 3].map(index => item({ id: `item-${index}`, title: `Task ${index}` }));
    const result = orchestrationItemSearchProvider.search(request({ query: 'task', limitPerGroup: 2 }));
    expect(result.items).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  it('declares the items group', () => {
    expect(orchestrationItemSearchProvider.groups).toEqual(['items']);
    expect(orchestrationItemSearchProvider.id).toBe('orchestration-items');
  });

  it('scores matches with the shared text matcher', () => {
    expect(scoreTextMatch('login', ['Fix login race'])).toBeGreaterThan(0);
  });
});

describe('themeSearchProvider', () => {
  beforeEach(() => {
    appearanceState.appearances = [];
    appearanceState.selectedAppearanceId = 'theme-a';
    appearanceState.select.mockReset();
  });

  it('skips content, actions, and items scopes', () => {
    appearanceState.appearances = [appearanceEntry({})];
    expect(themeSearchProvider.search(request({ scope: 'content', query: 'aurora' })).items).toEqual([]);
    expect(themeSearchProvider.search(request({ scope: 'actions', query: 'aurora' })).items).toEqual([]);
    expect(themeSearchProvider.search(request({ scope: 'items', query: 'aurora' })).items).toEqual([]);
  });

  it('lists themes without a query, selected theme first', () => {
    appearanceState.appearances = [
      appearanceEntry({ id: 'theme-b', name: 'Ember' }),
      appearanceEntry({}),
    ];
    const result = themeSearchProvider.search(request({}));
    expect(result.items.map(entry => entry.id)).toEqual(['theme:theme-a', 'theme:system', 'theme:theme-b']);
    expect(result.truncated).toBe(false);
  });

  it('filters themes by name', () => {
    appearanceState.appearances = [
      appearanceEntry({}),
      appearanceEntry({ id: 'theme-b', name: 'Ember' }),
    ];
    const result = themeSearchProvider.search(request({ query: 'ember' }));
    expect(result.items.map(entry => entry.id)).toEqual(['theme:theme-b']);
  });

  it('returns an empty list for an unknown theme query', () => {
    appearanceState.appearances = [appearanceEntry({})];
    const result = themeSearchProvider.search(request({ query: 'zzz' }));
    expect(result.items).toEqual([]);
  });

  it('declares the themes group', () => {
    expect(themeSearchProvider.groups).toEqual(['themes']);
    expect(themeSearchProvider.id).toBe('themes');
  });
});
