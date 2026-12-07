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

  it('supports Flint Kernel double-layer preset badges while preserving Freehand shortcut parity', () => {
    expect(resolveHarnessBadge('kernel:standard')).toBeNull();
    expect(resolveHarnessBadge('kernel:standard', { includeBuiltin: true })).toEqual({
      key: 'builtin',
      label: 'Flint',
      fullLabel: 'Flint',
      tone: 'builtin',
    });
    expect(resolveHarnessBadge('kernel:freehand')).toEqual({
      key: 'freehand',
      label: 'Freehand',
      fullLabel: 'Flint Freehand',
      tone: 'freehand',
    });
    expect(resolveHarnessBadge('kernel:code')).toEqual({
      key: 'kernel:code',
      label: 'Code (PTC)',
      fullLabel: 'Flint · Code (PTC)',
      tone: 'builtin',
    });
    expect(resolveHarnessBadge('kernel:research')).toEqual({
      key: 'kernel:research',
      label: 'Research',
      fullLabel: 'Flint · Research',
      tone: 'builtin',
    });
    expect(resolveHarnessBadge('flint:rust-auditor')).toEqual({
      key: 'kernel:rust-auditor',
      label: 'Rust Auditor',
      fullLabel: 'Flint · Rust Auditor',
      tone: 'builtin',
    });
  });
});
