import { describe, expect, it } from 'vitest';
import {
  SHIKI_LANG_LOADERS,
  analyzeCodeFences,
  highlightCodeToTokens,
  inferLanguageFromFilePath,
  normalizeShikiLanguage,
  parseLocalFileLink,
  parseUnifiedDiff,
  shouldRunShikiHighlight,
} from './index';
import { getLoadedShikiLanguagesForTests } from './adapters/shikiLazy';

describe('ui/markdown (shiki/core JS engine, streaming fence guard, unified diff)', () => {
  it('detects unclosed fences and blocks token-by-token Shiki highlight while streaming', () => {
    const unclosed = 'Here is code:\n```ts\nconst x = 1;';
    expect(analyzeCodeFences(unclosed)).toEqual({
      hasUnclosedFence: true,
      totalFences: 1,
      unclosedLang: 'ts',
    });
    expect(shouldRunShikiHighlight({ streaming: true, fenceClosed: false })).toBe(false);

    const closed = `${unclosed}\n\`\`\``;
    expect(analyzeCodeFences(closed)).toEqual({
      hasUnclosedFence: false,
      totalFences: 1,
      unclosedLang: null,
    });
    expect(shouldRunShikiHighlight({ streaming: true, fenceClosed: true })).toBe(true);
    expect(shouldRunShikiHighlight({ streaming: false, fenceClosed: false })).toBe(true);
  });

  it('highlights lazily with shiki/core JS engine + CSS Variables without loading unused languages', async () => {
    expect(Object.keys(SHIKI_LANG_LOADERS)).toHaveLength(15);
    expect(normalizeShikiLanguage('rs')).toBe('rust');
    expect(inferLanguageFromFilePath('src/app/main.tsx')).toBe('tsx');

    const lines = await highlightCodeToTokens('const answer: number = 42;', 'ts');
    expect(lines).not.toBeNull();
    expect(lines?.[0]?.length).toBeGreaterThan(1);
    const hasCssVarColor = lines?.[0]?.some(
      tok => typeof tok.color === 'string' && tok.color.includes('--flint-shiki-'),
    );
    expect(hasCssVarColor).toBe(true);

    // Only requested language grammar was dynamically loaded
    const loaded = getLoadedShikiLanguagesForTests();
    expect(loaded).toContain('typescript');
    expect(loaded).not.toContain('rust');
  });

  it('parses local file links and unified diffs accurately', () => {
    expect(parseLocalFileLink('src/scenes/chat/ChatScene.tsx#L42')).toEqual({
      path: 'src/scenes/chat/ChatScene.tsx',
      line: 42,
    });
    expect(parseLocalFileLink('https://example.com/a.ts')).toBeNull();

    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '@@ -10,3 +10,4 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '+const c = 4;',
    ].join('\n');
    const parsed = parseUnifiedDiff(diff);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);
    expect(parsed.rows.find(r => r.kind === 'del')?.oldLine).toBe(11);
    expect(parsed.rows.find(r => r.kind === 'add')?.newLine).toBe(11);
  });
});
