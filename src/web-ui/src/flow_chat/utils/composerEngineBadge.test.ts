import { describe, expect, it } from 'vitest';
import { resolveExternalEngineDisplayName } from './composerEngineBadge';

describe('resolveExternalEngineDisplayName', () => {
  it('maps canonical external engine IDs to crisp names without any ACP suffix', () => {
    expect(resolveExternalEngineDisplayName('freehand')).toBe('Freehand');
    expect(resolveExternalEngineDisplayName('omp')).toBe('OMP');
    expect(resolveExternalEngineDisplayName('antigravity')).toBe('Antigravity');
    expect(resolveExternalEngineDisplayName('claude-code')).toBe('Claude Code');
    expect(resolveExternalEngineDisplayName('codex')).toBe('Codex');
    expect(resolveExternalEngineDisplayName('opencode')).toBe('OpenCode');
    expect(resolveExternalEngineDisplayName('cursor')).toBe('Cursor');
    expect(resolveExternalEngineDisplayName('dsh')).toBe('DeepSeek');
  });

  it('strips trailing ACP suffixes from configured display names and raw ids', () => {
    expect(resolveExternalEngineDisplayName('omp', 'OMP ACP')).toBe('OMP');
    expect(resolveExternalEngineDisplayName('custom-engine', 'My Engine (ACP)')).toBe('My Engine');
    expect(resolveExternalEngineDisplayName('custom-engine-acp')).toBe('Custom Engine');
  });

  it('never returns a bare ACP label', () => {
    expect(resolveExternalEngineDisplayName('acp')).toBe('');
    expect(resolveExternalEngineDisplayName(null, 'ACP')).toBe('');
    expect(resolveExternalEngineDisplayName(undefined)).toBe('');
  });
});
