import { describe, expect, it, vi } from 'vitest';
import { remoteWorkspaceLoaders } from './loaders';

describe('lane ⑤ lazy registry contract', () => {
  it('resolves every named entry to a lazy component without issuing RPCs', async () => {
    const invoke = vi.fn();
    vi.stubGlobal('__FLINT_DESKTOP_HOST__', { host: 'electron', transport: { invoke } });
    try {
      const loaded = await Promise.all(Object.values(remoteWorkspaceLoaders).map(load => load()));
      expect(loaded).toHaveLength(8);
      for (const module of loaded) expect(typeof module.default).toBe('function');
      expect(invoke).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  }, 30_000); // cold Vitest transform of all eight chunks, not a renderer timing assertion
});
