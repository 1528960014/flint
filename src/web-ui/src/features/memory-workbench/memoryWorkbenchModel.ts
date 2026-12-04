import type { MemoryDurability, MemoryEntry, MemoryScopeId } from './types';

export type MemoryDurabilityFilter = MemoryDurability | 'all';

export interface MemoryEntryFilter {
  scope: MemoryScopeId;
  query: string;
  durability: MemoryDurabilityFilter;
  includeSuperseded: boolean;
}

function queryTokens(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function entryMatchesTokens(entry: MemoryEntry, tokens: string[]): boolean {
  if (tokens.length === 0) {
    return true;
  }
  const haystack = [
    entry.title,
    entry.text,
    entry.source ?? '',
    ...entry.tags,
  ]
    .join('\n')
    .toLowerCase();
  return tokens.every(token => haystack.includes(token));
}

export function filterAndSortMemoryEntries(
  entries: readonly MemoryEntry[],
  filter: MemoryEntryFilter,
): MemoryEntry[] {
  const tokens = queryTokens(filter.query);
  const filtered = entries.filter(entry => {
    if (entry.scope !== filter.scope) {
      return false;
    }
    if (!filter.includeSuperseded && entry.supersededBy) {
      return false;
    }
    if (filter.durability !== 'all' && entry.durability !== filter.durability) {
      return false;
    }
    return entryMatchesTokens(entry, tokens);
  });

  return filtered.sort((left, right) => {
    const supersededDelta =
      Number(Boolean(left.supersededBy)) - Number(Boolean(right.supersededBy));
    if (supersededDelta !== 0) {
      return supersededDelta;
    }
    if (left.pinned !== right.pinned) {
      return left.pinned ? -1 : 1;
    }
    if (left.durability !== right.durability) {
      return left.durability === 'evergreen' ? -1 : 1;
    }
    if (left.updatedAt !== right.updatedAt) {
      return left.updatedAt > right.updatedAt ? -1 : 1;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

export function countEntriesForScope(
  entries: readonly MemoryEntry[],
  scope: MemoryScopeId,
): { total: number; evergreen: number; episodic: number } {
  return entries.reduce(
    (counts, entry) => {
      if (entry.scope !== scope) {
        return counts;
      }
      counts.total += 1;
      counts[entry.durability] += 1;
      return counts;
    },
    { total: 0, evergreen: 0, episodic: 0 },
  );
}

export function defaultEntryTitle(entry: MemoryEntry): string {
  const explicit = entry.title.trim();
  if (explicit) {
    return explicit;
  }
  const firstLine = entry.text
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  return firstLine ?? entry.id;
}
