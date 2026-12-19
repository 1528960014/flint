import { describe, expect, it } from 'vitest';
import { buildExploreSummary } from '../src/explore';
import enUS from '../../../src/web-ui/src/locales/en-US/flow-chat.json';
import zhCN from '../../../src/web-ui/src/locales/zh-CN/flow-chat.json';
import zhTW from '../../../src/web-ui/src/locales/zh-TW/flow-chat.json';

const locales = {
  'en-US': enUS,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
} as const;

function translate(locale: keyof typeof locales, key: string, params?: Record<string, unknown>): string {
  let cursor: unknown = locales[locale];
  for (const part of key.split('.')) {
    cursor = cursor && typeof cursor === 'object' ? (cursor as Record<string, unknown>)[part] : undefined;
  }
  const template = typeof cursor === 'string' ? cursor : key;
  return template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(params?.[name] ?? ''));
}

describe.each([
  { locale: 'en-US', mixed: 'Explorations: 12', large: 'Explorations: 1,000', fallback: 'Explorations: 2' },
  { locale: 'zh-CN', mixed: '12 次探索', large: '1,000 次探索', fallback: '2 次探索' },
  { locale: 'zh-TW', mixed: '12 次探索', large: '1,000 次探索', fallback: '2 次探索' },
] as const)('compact exploration summary ($locale)', ({ locale, mixed, large, fallback }) => {
  const t = (key: string, params?: Record<string, unknown>) => translate(locale, key, params);
  const formatNumber = (value: number) => new Intl.NumberFormat(locale).format(value);

  it('uses the total call count, including calls outside the classified categories', () => {
    const result = buildExploreSummary({ readCount: 7, searchCount: 3, commandCount: 0 }, 12, t, formatNumber);
    expect(result.summary).toBe(mixed);
    expect(result.summaryDescription).toBe(mixed);
    expect(result).not.toHaveProperty('summaryItems');
  });

  it('uses the supplied number formatter for the total', () => {
    const result = buildExploreSummary({ readCount: 1000, searchCount: 0, commandCount: 0 }, 1000, t, formatNumber);
    expect(result.summary).toBe(large);
    expect(result.summaryDescription).toBe(large);
  });

  it('uses the same total summary for otherwise unclassified calls', () => {
    const result = buildExploreSummary({ readCount: 0, searchCount: 0, commandCount: 0 }, 2, t, formatNumber);
    expect(result.summary).toBe(fallback);
    expect(result).not.toHaveProperty('summaryItems');
    expect(result.summaryDescription).toBe(fallback);
  });
});
