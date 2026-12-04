import { describe, expect, it } from 'vitest';
import {
  countEntriesForScope,
  defaultEntryTitle,
  filterAndSortMemoryEntries,
} from './memoryWorkbenchModel';
import type { MemoryEntry } from './types';

function entry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: 'entry',
    scope: 'global',
    title: '',
    text: 'Alpha project decision',
    durability: 'episodic',
    pinned: false,
    tags: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

const filter = {
  scope: 'global' as const,
  query: '',
  durability: 'all' as const,
  includeSuperseded: true,
};

describe('memory workbench model', () => {
  it('filters by scope, durability, supersession, and every query token', () => {
    const entries = [
      entry({ id: 'a', tags: ['flint'] }),
      entry({ id: 'b', durability: 'evergreen', text: 'Beta project decision' }),
      entry({ id: 'c', supersededBy: 'a' }),
      entry({ id: 'd', scope: 'project' }),
    ];

    expect(
      filterAndSortMemoryEntries(entries, { ...filter, query: 'alpha flint' }).map(item => item.id),
    ).toEqual(['a']);
    expect(
      filterAndSortMemoryEntries(entries, { ...filter, durability: 'evergreen' }).map(item => item.id),
    ).toEqual(['b']);
    expect(
      filterAndSortMemoryEntries(entries, { ...filter, includeSuperseded: false }).map(item => item.id),
    ).toEqual(['b', 'a']);
    expect(
      filterAndSortMemoryEntries(entries, { ...filter, scope: 'project' }).map(item => item.id),
    ).toEqual(['d']);
  });

  it('sorts live entries before superseded, pinned before unpinned, evergreen before episodic, then newest', () => {
    const entries = [
      entry({ id: 'superseded', supersededBy: 'live' }),
      entry({ id: 'episodic-old', updatedAt: '2026-01-01T00:00:00Z' }),
      entry({ id: 'episodic-new', updatedAt: '2026-03-01T00:00:00Z' }),
      entry({ id: 'evergreen', durability: 'evergreen' }),
      entry({ id: 'pinned', pinned: true, durability: 'episodic' }),
    ];

    expect(filterAndSortMemoryEntries(entries, filter).map(item => item.id)).toEqual([
      'pinned',
      'evergreen',
      'episodic-new',
      'episodic-old',
      'superseded',
    ]);
  });

  it('counts scoped entries by durability', () => {
    const entries = [
      entry({ id: 'a' }),
      entry({ id: 'b', durability: 'evergreen' }),
      entry({ id: 'c', scope: 'assistant' }),
    ];
    expect(countEntriesForScope(entries, 'global')).toEqual({
      total: 2,
      evergreen: 1,
      episodic: 1,
    });
    expect(countEntriesForScope(entries, 'project')).toEqual({
      total: 0,
      evergreen: 0,
      episodic: 0,
    });
  });

  it('falls back from an empty title to the first non-empty text line', () => {
    expect(defaultEntryTitle(entry({ title: 'Explicit' }))).toBe('Explicit');
    expect(defaultEntryTitle(entry({ text: '\n  First line\nSecond' }))).toBe('First line');
    expect(defaultEntryTitle(entry({ text: '   ' }))).toBe('entry');
  });
});
