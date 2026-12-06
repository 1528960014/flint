import { describe, expect, it } from 'vitest';
import {
  parseGlobalSearchQuery,
  scoreTextMatch,
  splitSearchHighlightSegments,
} from './searchMatching';

describe('global search query grammar', () => {
  it('uses a leading chevron as an explicit command scope', () => {
    expect(parseGlobalSearchQuery('  > terminal  ', 'content')).toEqual({
      query: 'terminal',
      scope: 'actions',
      scopeForcedByPrefix: true,
    });
  });

  it('preserves the selected scope for ordinary text', () => {
    expect(parseGlobalSearchQuery('  readme  ', 'content')).toEqual({
      query: 'readme',
      scope: 'content',
      scopeForcedByPrefix: false,
    });
  });

  it('narrows to items with a leading hash while keeping the raw query', () => {
    expect(parseGlobalSearchQuery('#34', 'content')).toEqual({
      query: '#34',
      scope: 'all',
      scopeForcedByPrefix: true,
      prefix: '#',
    });
  });

  it('narrows to assistants and workspaces with a leading at-sign', () => {
    expect(parseGlobalSearchQuery('@ada', 'all')).toEqual({
      query: '@ada',
      scope: 'all',
      scopeForcedByPrefix: true,
      prefix: '@',
    });
  });
});

describe('scoreTextMatch', () => {
  it('accepts consecutive initials without assembling acronyms from scattered prose', () => {
    expect(scoreTextMatch('gs', ['Global Search'])).toBeGreaterThan(0);
    expect(scoreTextMatch('xyz', ['Publish the example after completing checks and tests'])).toBe(0);
    expect(scoreTextMatch('qrs', ['Move an app; select controls only when observed, then operate them'])).toBe(0);
  });

  it('prioritizes exact, prefix, word-prefix, and contains matches', () => {
    expect(scoreTextMatch('term', ['term'])).toBeGreaterThan(scoreTextMatch('term', ['terminal']));
    expect(scoreTextMatch('term', ['open terminal'])).toBeGreaterThan(scoreTextMatch('term', ['preterminal panel']));
    expect(scoreTextMatch('missing', ['terminal'])).toBe(0);
  });

  it('matches natural multi-term queries across bilingual catalog fields', () => {
    expect(scoreTextMatch('Hooks 设置', ['Hooks', '自动化设置'])).toBeGreaterThan(0);
  });

  it('treats bilingual alternatives as accumulated evidence instead of a strict AND query', () => {
    expect(scoreTextMatch(
      '终端 terminal shell 终端设置',
      ['终端设置', 'terminal settings', 'Shell configuration'],
    )).toBeGreaterThan(0);
    expect(scoreTextMatch(
      'terminal shell appearance',
      ['Terminal settings', 'shell configuration'],
    )).toBeGreaterThan(0);
  });

  it('handles multi-term queries containing single-character alphanumeric tokens', () => {
    expect(scoreTextMatch('v2 1', ['Release v2 phase 1'])).toBeGreaterThan(0);
  });
});

describe('splitSearchHighlightSegments', () => {
  it('highlights contiguous phrase matches and multi-term non-contiguous substrings', () => {
    expect(splitSearchHighlightSegments('优化 Ctrl+K 搜索一切', 'ctrl+k 搜索')).toEqual([
      { text: '优化 ', matched: false },
      { text: 'Ctrl+K 搜索', matched: true },
      { text: '一切', matched: false },
    ]);
    expect(splitSearchHighlightSegments('优化 Ctrl+K 搜索一切', '优化 搜索')).toEqual([
      { text: '优化', matched: true },
      { text: ' Ctrl+K ', matched: false },
      { text: '搜索', matched: true },
      { text: '一切', matched: false },
    ]);
  });

  it('strips leading scope prefixes before highlighting', () => {
    expect(splitSearchHighlightSegments('哈基米助理', '@哈基米')).toEqual([
      { text: '哈基米', matched: true },
      { text: '助理', matched: false },
    ]);
  });
});
