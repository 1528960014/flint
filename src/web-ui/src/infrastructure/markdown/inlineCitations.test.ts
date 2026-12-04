import { describe, expect, it } from 'vitest';
import { parseInlineCitation } from './inlineCitations';

describe('parseInlineCitation', () => {
  it.each([
    ['src/app.ts:42', 'src/app.ts', 42, undefined],
    ['src/app.ts:42-60', 'src/app.ts', 42, 60],
    ['src/app.ts#L42', 'src/app.ts', 42, undefined],
    ['src/app.ts#L42-L60', 'src/app.ts', 42, 60],
    ['src/app.ts#42-60', 'src/app.ts', 42, 60],
    ['README.md:7', 'README.md', 7, undefined],
    ['C:\\work\\app.ts:12', 'C:\\work\\app.ts', 12, undefined],
    ['C:/work/app.ts#L12-L20', 'C:/work/app.ts', 12, 20],
  ])('parses %s', (raw, path, start, end) => {
    expect(parseInlineCitation(raw)).toEqual({ path, lineRange: { start, end } });
  });

  it.each([
    '',
    ' npm install ',
    'npm install',
    'src/app.ts',
    'https://example.com/app.ts:42',
    'mailto:dev@example.com',
    'src/app.ts:0',
    'src/app.ts:42-0',
    'src/app.ts:60-42',
    'src/app.ts:42:7',
    'src/app.ts#L0',
    'src/app.ts#L60-L42',
    'src/app.ts#chapter',
    '10:30',
    '../',
  ])('rejects %s', raw => {
    expect(parseInlineCitation(raw)).toBeUndefined();
  });
});
