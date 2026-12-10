import type { MemoryDurability, MemoryEntry, MemoryScopeFilter } from './api';

export const scopeLabels: Record<MemoryScopeFilter, string> = {
  all: '全部', global: '全局', assistant: '当前助理', project: '项目',
};

export const durabilityLabels: Record<MemoryDurability, string> = {
  evergreen: '长期记忆', episodic: '阶段记忆',
};

export type SearchMode = 'keyword' | 'hybrid';

export interface Query {
  text: string;
  mode: SearchMode;
}

export interface EntryDraft {
  scope: MemoryEntry['scope'];
  title: string;
  text: string;
  durability: MemoryDurability;
  pinned: boolean;
  tags: string[];
}

export function imported(entry: MemoryEntry): boolean {
  return entry.source === 'SOUL.md' || entry.source === 'AGENTS.md';
}

export function normalizeTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map(tag => tag.trim().replace(/\s+/gu, ' ').toLowerCase()).filter(Boolean))].sort();
}

export function sameTags(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify(normalizeTags(left)) === JSON.stringify(normalizeTags(right));
}

// Keyword mode searches the authoritative list, including tags. Unlike hybrid mode it never
// sends the search text to a configured embedding provider.
export function matchesKeywords(entry: MemoryEntry, text: string): boolean {
  const corpus = [entry.title, entry.text, ...entry.tags].join('\n').toLowerCase();
  return text.trim().toLowerCase().split(/\s+/u).every(word => corpus.includes(word));
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
