import type { GlobalSearchScope } from './types';

const WORD_BOUNDARY = /[\s._/\\:-]+/u;
const CJK = /[\u3400-\u9fff]/u;

export interface ParsedGlobalSearchQuery {
  query: string;
  scope: GlobalSearchScope;
  scopeForcedByPrefix: boolean;
  /** Leading filter character when the query forces a provider subset: '#' items, '@' assistants/workspaces, '>' actions. */
  prefix?: '#' | '@';
}

export function parseGlobalSearchQuery(
  rawQuery: string,
  selectedScope: GlobalSearchScope,
): ParsedGlobalSearchQuery {
  const trimmed = rawQuery.trim();
  if (trimmed.startsWith('>')) {
    return {
      query: trimmed.slice(1).trim(),
      scope: 'actions',
      scopeForcedByPrefix: true,
    };
  }
  // '#' narrows to orchestration items; '@' narrows to assistants and workspaces.
  // The prefix survives in the returned query so `#123` can match an item number.
  if (trimmed.startsWith('#') || trimmed.startsWith('@')) {
    return {
      query: trimmed,
      scope: 'all',
      scopeForcedByPrefix: true,
      prefix: trimmed[0] as '#' | '@',
    };
  }
  return { query: trimmed, scope: selectedScope, scopeForcedByPrefix: false };
}

const tokensCache = new Map<string, string[]>();

function queryTokens(query: string): string[] {
  const cached = tokensCache.get(query);
  if (cached) return cached;
  const tokens = query
    .split(WORD_BOUNDARY)
    .map(token => token.trim())
    .filter(token => token.length >= 2 || CJK.test(token) || /^[a-z0-9]$/iu.test(token));
  if (tokensCache.size > 256) tokensCache.clear();
  tokensCache.set(query, tokens);
  return tokens;
}

const wordsCache = new Map<string, { words: string[]; acronym: string }>();

function getFieldWords(field: string): { words: string[]; acronym: string } {
  const cached = wordsCache.get(field);
  if (cached) return cached;
  const words = field.split(WORD_BOUNDARY).filter(Boolean);
  const acronym = words.map(word => word[0]).join('');
  const entry = { words, acronym };
  if (wordsCache.size > 512) wordsCache.clear();
  wordsCache.set(field, entry);
  return entry;
}

const normalizedFieldCache = new Map<string, string>();

/** Trims and lowercases a field once. Every row is scored again on the next keystroke. */
function normalizeField(rawField: string | null | undefined): string {
  if (!rawField) return '';
  const cached = normalizedFieldCache.get(rawField);
  if (cached !== undefined) return cached;
  const normalized = rawField.trim().toLocaleLowerCase();
  // Empty results are not worth a cache slot: whitespace padding is free to re-trim.
  if (normalized) {
    if (normalizedFieldCache.size > 1024) normalizedFieldCache.clear();
    normalizedFieldCache.set(rawField, normalized);
  }
  return normalized;
}

function scoreSingleTerm(query: string, field: string): number {
  if (field === query) return 100;
  if (field.startsWith(query)) return 94;

  const { words, acronym } = getFieldWords(field);
  if (words.some(word => word.startsWith(query))) return 88;
  if (field.includes(query)) return 80;

  // Require consecutive initials so long workflow prose does not gain
  // unrelated capability-name matches from arbitrary skipped words.
  if (query.length > 1 && acronym.includes(query)) return 66;
  return 0;
}

/**
 * Small deterministic matcher shared by in-memory providers.
 * Backend content providers keep ownership of their own relevance scores.
 */
export function scoreTextMatch(query: string, fields: Array<string | null | undefined>): number {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return 70;

  const tokens = queryTokens(normalizedQuery);
  const multiToken = tokens.length > 1;

  let best = 0;
  let normalizedFields: string[] | undefined;
  for (const rawField of fields) {
    const field = normalizeField(rawField);
    if (!field) continue;
    // Only the multi-token branches read this list, so single-token queries (the common case)
    // no longer allocate an array per row.
    if (multiToken) (normalizedFields ??= []).push(field);
    best = Math.max(best, scoreSingleTerm(normalizedQuery, field));

    if (multiToken && tokens.every(token => field.includes(token))) {
      best = Math.max(best, 74);
    }
  }

  if (
    multiToken
    && tokens.every(token => (normalizedFields ?? []).some(field => field.includes(token)))
  ) {
    best = Math.max(best, 72);
  }

  // Natural-language discovery queries often contain bilingual alternatives or
  // near-synonyms (for example "mail inbox calendar"). Treat those tokens as
  // evidence that accumulates instead of an all-or-nothing AND expression.
  // Exact/full-query matches above still outrank partial token coverage.
  if (multiToken) {
    const matchedScores: number[] = [];
    for (const token of tokens) {
      let strongest = 0;
      // A loop instead of Math.max(...fields.map(...)): the spread allocates an argument list
      // per token, and this runs once per candidate row per keystroke.
      for (const field of normalizedFields ?? []) {
        const score = scoreSingleTerm(token, field);
        if (score > strongest) strongest = score;
      }
      if (strongest > 0) matchedScores.push(strongest);
    }
    if (matchedScores.length > 0) {
      const coverage = matchedScores.length / tokens.length;
      const strongest = Math.max(...matchedScores);
      best = Math.max(best, Math.round(38 + coverage * 28 + strongest * 0.08));
    }
  }
  return best;
}

export interface SearchHighlightSegment {
  text: string;
  matched: boolean;
}

/**
 * Splits display text into matched / unmatched slices for search result highlighting.
 * Handles Chinese, English, case-insensitive substrings, and multi-term space queries.
 */
export function splitSearchHighlightSegments(
  text: string,
  rawQuery: string,
): SearchHighlightSegment[] {
  if (!text) return [];
  const cleaned = rawQuery.trim().replace(/^[>#@]\s*/u, '');
  if (!cleaned) return [{ text, matched: false }];

  const lowerText = text.toLocaleLowerCase();
  const terms = Array.from(new Set(
    [cleaned, ...cleaned.split(WORD_BOUNDARY)]
      .map(term => term.trim().toLocaleLowerCase())
      .filter(Boolean),
  )).sort((left, right) => right.length - left.length);

  if (terms.length === 0) return [{ text, matched: false }];

  const ranges: Array<[number, number]> = [];
  for (const term of terms) {
    let cursor = 0;
    while (cursor < lowerText.length) {
      const index = lowerText.indexOf(term, cursor);
      if (index < 0) break;
      ranges.push([index, index + term.length]);
      cursor = index + term.length;
    }
  }

  if (ranges.length === 0) return [{ text, matched: false }];

  ranges.sort((left, right) => left[0] - right[0] || right[1] - left[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const previous = merged[merged.length - 1];
    if (!previous || start > previous[1]) {
      merged.push([start, end]);
    } else if (end > previous[1]) {
      previous[1] = end;
    }
  }

  const segments: SearchHighlightSegment[] = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) {
      segments.push({ text: text.slice(cursor, start), matched: false });
    }
    segments.push({ text: text.slice(start, end), matched: true });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), matched: false });
  }
  return segments;
}
