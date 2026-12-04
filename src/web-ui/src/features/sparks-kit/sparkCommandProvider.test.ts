import { describe, expect, it } from 'vitest';
import {
  createSparkCommandProvider,
  parseSparkCommandQuery,
  searchSparkCommands,
  type SparkCommandEntry,
} from './sparkCommandProvider';

const ENTRIES: readonly SparkCommandEntry[] = [
  {
    id: 'chart',
    title: 'Charts',
    titles: { 'zh-CN': '图表', 'zh-TW': '圖表' },
    aliases: ['plot', '数据图'],
    tags: ['visual', '图表'],
    installed: true,
    pinned: true,
  },
  {
    id: 'timer',
    title: 'Timer',
    titles: { 'zh-CN': '计时器', 'zh-TW': '計時器' },
    aliases: ['countdown'],
    tags: ['productivity'],
    installed: true,
  },
  {
    id: 'draft',
    title: 'Draft Spark',
    installed: false,
  },
];

describe('Spark command query parsing', () => {
  it('recognizes both scoped prefixes and keeps the remaining query', () => {
    expect(parseSparkCommandQuery('spark chart')).toEqual({ prefix: 'spark', query: 'chart' });
    expect(parseSparkCommandQuery('SPARK   chart')).toEqual({ prefix: 'spark', query: 'chart' });
    expect(parseSparkCommandQuery('星火 图表')).toEqual({ prefix: '星火', query: '图表' });
    expect(parseSparkCommandQuery('sparkfoo')).toEqual({ prefix: null, query: 'sparkfoo' });
  });
});

describe('Spark command search', () => {
  it('matches localized titles and reports the explicit scope', () => {
    const result = searchSparkCommands('星火 图表', ENTRIES, { locale: 'zh-CN' });

    expect(result.prefix).toBe('星火');
    expect(result.query).toBe('图表');
    expect(result.results[0]).toMatchObject({
      matchedTitle: '图表',
      matchedField: 'title',
    });
    expect(result.results[0].entry.id).toBe('chart');
  });

  it('matches aliases, tags, and subsequences', () => {
    expect(searchSparkCommands('plot', ENTRIES).results[0]).toMatchObject({
      matchedField: 'alias',
      matchedTitle: 'Charts',
    });
    expect(searchSparkCommands('visual', ENTRIES).results[0].entry.id).toBe('chart');
    expect(searchSparkCommands('tmr', ENTRIES).results[0].entry.id).toBe('timer');
    expect(searchSparkCommands('计时', ENTRIES, { locale: 'zh-CN' }).results[0].entry.id).toBe('timer');
  });

  it('returns the installed quick list for prefix-only and empty queries, pinned first', () => {
    const prefixed = searchSparkCommands('spark', ENTRIES);
    const empty = searchSparkCommands('', ENTRIES);

    expect(prefixed.prefix).toBe('spark');
    expect(prefixed.query).toBe('');
    expect(prefixed.results.map(result => result.entry.id)).toEqual(['chart', 'timer']);
    expect(empty.results.map(result => result.entry.id)).toEqual(['chart', 'timer']);
  });

  it('hides uninstalled Sparks unless explicitly requested', () => {
    expect(searchSparkCommands('draft', ENTRIES).results).toEqual([]);
    expect(searchSparkCommands('draft', ENTRIES, { includeUninstalled: true }).results[0].entry.id)
      .toBe('draft');
  });

  it('honors the result limit and deduplicates ids', () => {
    expect(searchSparkCommands('spark', ENTRIES, { limit: 1 }).results).toHaveLength(1);
    expect(searchSparkCommands('spark', [...ENTRIES, ENTRIES[0]], { limit: 5 }).results).toHaveLength(2);
    expect(searchSparkCommands('chart', ENTRIES, { limit: 0 }).results).toEqual([]);
  });

  it('returns no result for a query that matches nothing', () => {
    expect(searchSparkCommands('nonexistent', ENTRIES).results).toEqual([]);
    expect(searchSparkCommands('sparkfoo', ENTRIES).results).toEqual([]);
  });
});

describe('Spark command provider', () => {
  it('re-reads entries per request and applies request limits', async () => {
    let entries = ENTRIES;
    const provider = createSparkCommandProvider(() => entries, { locale: 'zh-CN' });

    expect(await provider.search({ query: '计时' })).toMatchObject({
      results: [expect.objectContaining({ matchedTitle: '计时器' })],
    });

    entries = [
      ...ENTRIES,
      { id: 'new-spark', title: 'New Spark', installed: true },
    ];
    const all = await provider.search({ query: 'spark' });
    expect(all.results).toHaveLength(3);

    const limited = await provider.search({ query: 'spark', limit: 1 });
    expect(limited.results).toHaveLength(1);
  });

  it('rejects an already-aborted request', async () => {
    const provider = createSparkCommandProvider(() => ENTRIES);
    const controller = new AbortController();
    controller.abort();

    await expect(provider.search({ query: 'chart', signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
});
