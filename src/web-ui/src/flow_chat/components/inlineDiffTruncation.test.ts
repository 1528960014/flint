import { expect, it } from 'vitest';
import {
  shouldPreTruncateForDiff,
  truncateDiffLines,
  truncateForDiff,
} from './inlineDiffTruncation';

it('bounds minified inputs while retaining both ends without claiming a false line count', () => {
  const text = `HEAD${'x'.repeat(100_000)}TAIL`;
  const preview = truncateForDiff(text, text);
  expect(preview.originalContent.startsWith('HEAD')).toBe(true);
  expect(preview.originalContent.endsWith('TAIL')).toBe(true);
  expect(preview.originalContent.length + preview.modifiedContent.length).toBeLessThanOrEqual(50_000);
  expect(preview.omittedLines).toBeNull();
});

it('preserves exact small sources and reports whole-line omissions accurately', () => {
  expect(truncateForDiff('a\n', 'b\n')).toMatchObject({ originalContent: 'a\n', modifiedContent: 'b\n', truncated: false });
  const text = Array.from({ length: 1000 }, (_, index) => String(index)).join('\n');
  expect(truncateForDiff(text, text)).toMatchObject({ truncated: true, omittedLines: 1500 });
});

it('does not pre-truncate normal 2000-line source files so middle edits stay visible', () => {
  const source = Array.from({ length: 2000 }, (_, i) => `import { item${i} } from './mod';`).join('\n');
  expect(shouldPreTruncateForDiff(source, source)).toBe(false);

  const minified = `HEAD${'x'.repeat(100_000)}TAIL`;
  expect(shouldPreTruncateForDiff(minified, minified)).toBe(true);
});

it('caps oversized collapsed diff line lists with an accurate omitted line count', () => {
  const lines = Array.from({ length: 800 }, (_, i) => ({
    type: 'added' as const,
    content: `line ${i + 1}`,
    modifiedLineNumber: i + 1,
  }));
  const bounded = truncateDiffLines(lines, 100);
  expect(bounded.truncated).toBe(true);
  expect(bounded.omittedLines).toBe(700);
  expect(bounded.lines).toHaveLength(101);
  expect(bounded.lines.some(line => line.type === 'context-separator')).toBe(true);
});
