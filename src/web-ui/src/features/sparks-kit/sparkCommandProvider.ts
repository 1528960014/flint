/**
 * Instant search index for Sparks.
 *
 * Kept standalone on purpose: the GlobalSearch core owns its target union and
 * registration path, while this module owns only Spark ranking and can be
 * wired by the Spark application surface. A query may be scoped with the
 * `spark` prefix or its localized equivalent; plain queries still match
 * installed Sparks.
 */

export interface SparkCommandEntry {
  id: string;
  title: string;
  /** Locale-specific titles, for example `{ en: 'Charts', 'zh-CN': '...' }`. */
  titles?: Readonly<Record<string, string>>;
  aliases?: readonly string[];
  tags?: readonly string[];
  description?: string;
  installed?: boolean;
  pinned?: boolean;
}

export type SparkCommandMatchField = 'title' | 'alias' | 'tag' | 'id';

export type SparkCommandPrefix = 'spark' | '\u661F\u706B';

export interface SparkCommandSearchResult {
  entry: SparkCommandEntry;
  score: number;
  matchedField: SparkCommandMatchField;
  matchedTitle: string;
}

export interface SparkCommandSearchOptions {
  limit?: number;
  includeUninstalled?: boolean;
  locale?: string;
}

export interface SparkCommandResult {
  /** Present when the query used an explicit Spark scope prefix. */
  prefix: SparkCommandPrefix | null;
  query: string;
  results: SparkCommandSearchResult[];
}

export interface SparkCommandSearchRequest {
  query: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface SparkCommandProvider {
  id: 'sparks';
  search(request: SparkCommandSearchRequest): Promise<SparkCommandResult>;
}

const DEFAULT_LIMIT = 20;
const SPARK_PREFIX = /^\s*(?:(spark)\b\s*|(\u661F\u706B)\s*)/i;

function normalize(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase().trim();
}

function resolveTitle(entry: SparkCommandEntry, locale: string | undefined): string {
  if (!entry.titles || !locale) return entry.title;
  const candidates = [locale, locale.split('-')[0], 'en'];
  for (const candidate of candidates) {
    const value = entry.titles[candidate];
    if (value) return value;
  }
  return entry.title;
}

const FIELD_WEIGHTS: Record<SparkCommandMatchField, number> = {
  title: 1,
  alias: 0.9,
  tag: 0.75,
  id: 0.6,
};

function subsequenceScore(query: string, value: string): number {
  let queryIndex = 0;
  let gapCount = 0;
  let firstMatch = -1;
  let previousMatch = -1;
  for (let valueIndex = 0; valueIndex < value.length && queryIndex < query.length; valueIndex += 1) {
    if (value[valueIndex] !== query[queryIndex]) continue;
    if (firstMatch < 0) firstMatch = valueIndex;
    if (previousMatch >= 0) gapCount += valueIndex - previousMatch - 1;
    previousMatch = valueIndex;
    queryIndex += 1;
  }
  if (queryIndex < query.length) return 0;
  const score = 150 - gapCount * 4 - firstMatch * 2 - Math.max(0, value.length - query.length);
  return Math.max(1, score);
}

/** One query token against one field. Higher is better; 0 means no match. */
function scoreField(token: string, rawValue: string): number {
  const value = normalize(rawValue);
  if (!value) return 0;
  if (value === token) return 1_000;
  if (value.startsWith(token)) return 850 - Math.min(100, value.length - token.length);
  const boundaryIndex = value.indexOf(token);
  if (boundaryIndex >= 0) {
    const isWordStart = boundaryIndex === 0
      || /[\s\-_./:]/.test(value[boundaryIndex - 1])
      || /[\u3400-\u9fff]/.test(value[boundaryIndex]);
    return (isWordStart ? 650 : 500) - Math.min(100, boundaryIndex);
  }
  return subsequenceScore(token, value);
}

function scoreEntry(
  entry: SparkCommandEntry,
  tokens: readonly string[],
  title: string,
): { score: number; matchedField: SparkCommandMatchField } {
  const fields: Array<{ field: SparkCommandMatchField; value: string }> = [
    { field: 'title', value: title },
    ...(entry.aliases ?? []).map(value => ({ field: 'alias' as const, value })),
    ...(entry.tags ?? []).map(value => ({ field: 'tag' as const, value })),
    { field: 'id', value: entry.id },
  ];
  let total = 0;
  const fieldScores = new Map<SparkCommandMatchField, number>();
  for (const token of tokens) {
    let best = 0;
    let bestField: SparkCommandMatchField = 'title';
    for (const candidate of fields) {
      const weighted = scoreField(token, candidate.value) * FIELD_WEIGHTS[candidate.field];
      if (weighted > best) {
        best = weighted;
        bestField = candidate.field;
      }
    }
    if (best === 0) return { score: 0, matchedField: 'title' };
    total += best;
    fieldScores.set(bestField, (fieldScores.get(bestField) ?? 0) + best);
  }
  let matchedField: SparkCommandMatchField = 'title';
  let matchedScore = -1;
  for (const [field, value] of fieldScores) {
    if (value > matchedScore) {
      matchedScore = value;
      matchedField = field;
    }
  }
  return { score: total, matchedField };
}

export function parseSparkCommandQuery(rawQuery: string): { prefix: SparkCommandPrefix | null; query: string } {
  const match = SPARK_PREFIX.exec(rawQuery);
  if (!match) return { prefix: null, query: rawQuery.trim() };
  const prefix: SparkCommandPrefix = match[1] ? 'spark' : '\u661F\u706B';
  return { prefix, query: rawQuery.slice(match[0].length).trim() };
}

/**
 * Pure ranking. Prefix-only queries (`spark` or its localized equivalent) return
 * the installed quick list; an empty plain query does the same so a fresh palette
 * is never blank.
 */
export function searchSparkCommands(
  rawQuery: string,
  entries: readonly SparkCommandEntry[],
  options: SparkCommandSearchOptions = {},
): SparkCommandResult {
  const { prefix, query } = parseSparkCommandQuery(rawQuery);
  const limit = Math.max(0, Math.floor(options.limit ?? DEFAULT_LIMIT));
  const locale = options.locale;
  const tokens = normalize(query).split(/\s+/).filter(Boolean);
  const seen = new Set<string>();
  const ranked: SparkCommandSearchResult[] = [];

  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    if (entry.installed === false && !options.includeUninstalled) continue;
    seen.add(entry.id);
    const matchedTitle = resolveTitle(entry, locale);
    if (tokens.length === 0) {
      ranked.push({ entry, score: 0, matchedField: 'title', matchedTitle });
      continue;
    }
    const match = scoreEntry(entry, tokens, matchedTitle);
    if (match.score <= 0) continue;
    ranked.push({ entry, score: match.score, matchedField: match.matchedField, matchedTitle });
  }

  ranked.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    const leftPinned = left.entry.pinned ? 1 : 0;
    const rightPinned = right.entry.pinned ? 1 : 0;
    if (rightPinned !== leftPinned) return rightPinned - leftPinned;
    return left.matchedTitle.localeCompare(right.matchedTitle, locale);
  });

  return {
    prefix,
    query,
    results: limit === 0 ? [] : ranked.slice(0, limit),
  };
}

export type SparkCommandProviderOptions = SparkCommandSearchOptions;

/**
 * Builds a provider shaped like the GlobalSearch contract without importing or
 * editing that module. `getEntries` is re-read per request so an installed or
 * pinned Spark shows up on the next keystroke.
 */
export function createSparkCommandProvider(
  getEntries: () => readonly SparkCommandEntry[],
  options: SparkCommandProviderOptions = {},
): SparkCommandProvider {
  return {
    id: 'sparks',
    async search(request) {
      if (request.signal?.aborted) {
        const error = new Error('Spark command search aborted');
        error.name = 'AbortError';
        throw error;
      }
      return searchSparkCommands(request.query, getEntries(), {
        limit: request.limit ?? options.limit,
        includeUninstalled: options.includeUninstalled,
        locale: options.locale,
      });
    },
  };
}
