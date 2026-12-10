import { describe, expect, it } from 'vitest';
import { parseUnifiedDiff } from '@/ui/markdown/diffParser';
import { buildDiffIndex, diffWindow, isLargeDiff } from './diffIndex';

describe('bounded diff windows', () => {
  it('matches the small viewer across block, hunk, CRLF and blank-line boundaries', () => {
    const text = ['--- a/f', '+++ b/f', '@@ -3,4 +7,5 @@', ' ', '+', '-', '',
      ...Array.from({ length: 450 }, (_, i) => [' context', '+add', '-del'][i % 3] + String(i)),
      '@@ -80 +900 @@', ' last'].join('\r\n');
    const expected = parseUnifiedDiff(text), index = buildDiffIndex(text);
    expect(index.rows).toBe(expected.rows.length);
    expect([index.additions, index.deletions]).toEqual([expected.additions, expected.deletions]);
    for (let i = 0; i <= index.rows; i += 13)
      expect(diffWindow(text, index, i, 31)).toEqual(expected.rows.slice(i, i + 31));
  });

  it('preserves astral characters on fragment boundaries and reaches EOF without scanning the whole line', () => {
    const content = 'x'.repeat(2047) + '😀' + '字'.repeat(100_000);
    const text = '@@ -1 +7 @@\n+' + content + '\r\n+last';
    expect(isLargeDiff(text)).toBe(true);
    const index = buildDiffIndex(text);
    const rows = diffWindow(text, index, 1, index.rows - 2);
    expect(rows[0]).toMatchObject({ prefix: '+', newLine: 7, content: 'x'.repeat(2047) });
    expect(rows[1]?.content.startsWith('😀')).toBe(true);
    expect(rows.slice(1).every(r => r.newLine === null && r.prefix === '↳')).toBe(true);
    expect(rows.map(r => r.content).join('')).toBe(content);
    expect(diffWindow(text, index, rows.length - 2, 3)).toEqual(rows.slice(-3));
    expect(diffWindow(text, index, index.rows - 1, 10)).toEqual([
      { kind: 'add', oldLine: null, newLine: 8, prefix: '+', content: 'last' },
    ]);
    expect(index.additions).toBe(2);
  });
});
