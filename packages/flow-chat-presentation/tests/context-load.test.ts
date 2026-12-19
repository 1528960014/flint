import { describe, expect, it } from 'vitest';
import { buildContextLoadSummary } from '../src/context-load';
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
  ['en-US', '6 context loads', '6 context-loading calls, including repeat loads'],
  ['zh-CN', '6 次上下文加载', '6 次上下文加载，含重复加载'],
  ['zh-TW', '6 次上下文載入', '6 次上下文載入，含重複載入'],
] as const)('context load summary (%s)', (locale, summary, description) => {
  const t = (key: string, params?: Record<string, unknown>) => translate(locale, key, params);
  const formatNumber = (value: number) => new Intl.NumberFormat(locale).format(value);
  it('reports one total in the header and tooltip without a category breakdown', () => {
    expect(buildContextLoadSummary(6, t, formatNumber))
      .toEqual({ summary, summaryDescription: description });
  });
  it('uses the host number formatter for the complete count', () => {
    expect(buildContextLoadSummary(1000, t, formatNumber).summary).toContain('1,000');
  });
});
