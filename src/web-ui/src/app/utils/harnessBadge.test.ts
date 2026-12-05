import { describe, expect, it } from 'vitest';
import { resolveHarnessBadge } from './harnessBadge';

describe('resolveHarnessBadge', () => {
  it('hides builtin by default and returns localized builtin metadata when opted in', () => {
    expect(resolveHarnessBadge('builtin')).toBeNull();
    expect(resolveHarnessBadge('builtin', { includeBuiltin: true, builtinLabel: 'Flint 内置' })).toEqual({
      key: 'builtin',
      label: 'Flint 内置',
      fullLabel: 'Flint 内置',
      tone: 'builtin',
    });
  });

  it('normalizes known harnesses including freehand, omp, antigravity, dsh, and acp prefixes', () => {
    expect(resolveHarnessBadge('freehand')).toEqual({
      key: 'freehand',
      label: 'Freehand',
      fullLabel: 'Flint Freehand',
      tone: 'freehand',
    });
    expect(resolveHarnessBadge('acp:freehand')?.label).toBe('Freehand');
    expect(resolveHarnessBadge('omp')).toEqual({
      key: 'omp',
      label: 'OMP',
      fullLabel: 'OMP (Oh My Pi)',
      tone: 'omp',
    });
    expect(resolveHarnessBadge('antigravity')).toEqual({
      key: 'antigravity',
      label: 'Antigravity',
      fullLabel: 'Antigravity',
      tone: 'antigravity',
    });
    expect(resolveHarnessBadge('dsh')).toEqual({
      key: 'dsh',
      label: 'DeepSeek',
      fullLabel: 'DeepSeek Harness',
      tone: 'dsh',
    });
    expect(resolveHarnessBadge('claude-code')).toEqual({
      key: 'claude-code',
      label: 'Claude',
      fullLabel: 'Claude Code',
      tone: 'claude-code',
    });
  });

  it('formats unknown custom harness IDs into clean title case without ACP suffixes', () => {
    expect(resolveHarnessBadge('acp:my-custom-agent-acp')).toEqual({
      key: 'my-custom-agent-acp',
      label: 'My Custom Agent',
      fullLabel: 'My Custom Agent',
      tone: 'custom',
    });
  });
});
