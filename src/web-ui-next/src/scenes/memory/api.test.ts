import { describe, expect, it, vi } from 'vitest';
import { createMemoryApi, type MemoryApi, type MemoryEntry } from './api';

const context = {
  workspacePath: '/daemon/workspaces/example',
  isAssistantWorkspace: true,
  assistantRoot: '/daemon/assistants/example',
};

const entry = {
  id: 'entry-1',
  scope: 'assistant',
  title: 'Release checks',
  text: 'Run the smoke test before release.',
  durability: 'evergreen',
  pinned: true,
  tags: ['checks'],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  supersededBy: null,
  supersededAt: null,
} satisfies MemoryEntry;

const snapshot = {
  entries: [entry],
  scopes: [{ id: entry.scope, entryCount: 1, evergreenCount: 1, episodicCount: 0 }],
  generatedAt: entry.updatedAt,
};

const hit = { entry, score: 0.9, matchedBy: 'keyword', ftsRank: 1, semanticRank: null, similarity: null };
const searchResult = {
  query: 'smoke', hits: [hit], degraded: 'embeddings unavailable', candidateCount: 1, embeddingModel: null,
};

function setup() {
  const invoke = vi.fn();
  const listen = vi.fn();
  return { api: createMemoryApi({ invoke }, { listen }), invoke, listen };
}

describe('memory workbench RPC contract', () => {
  it('lists all workbench scopes without sending an all scope or a private session id', async () => {
    const { api, invoke } = setup();
    invoke.mockResolvedValue(snapshot);
    const signal = new AbortController().signal;
    const filters = { ...context, scope: 'all' as const, includeSuperseded: true, sessionId: 'private' };

    await expect(api.list(filters, signal)).resolves.toStrictEqual(snapshot);
    expect(invoke.mock.calls).toStrictEqual([[
      'memory_workbench_list',
      { request: { ...context, includeSuperseded: true } },
      { idempotent: true, signal },
    ]]);
  });

  it('accepts older keyword-only replies without optional rank or provenance metadata', async () => {
    const { api, invoke } = setup();
    const legacy = { query: 'smoke', candidateCount: 1, hits: [{ entry: {
      ...entry, supersededAt: undefined, supersededBy: undefined, source: null,
    }, score: 1, matchedBy: 'keyword' }] };
    invoke.mockResolvedValue(legacy);
    await expect(api.search({ query: 'smoke' })).resolves.toEqual(legacy);
  });

  it('searches the selected scope without tracking access or forcing an engine mode', async () => {
    const { api, invoke } = setup();
    invoke.mockResolvedValue(searchResult);
    const signal = new AbortController().signal;
    const filters = {
      ...context, isAssistantWorkspace: false, scope: 'project' as const, includeSuperseded: false,
      query: 'smoke', limit: 5, durability: 'evergreen' as const,
    };
    // A UI mode and caller-supplied tracking preference are not daemon search controls.
    const uiRequest = { ...filters, mode: 'hybrid', searchMode: 'hybrid', trackAccess: true };

    await expect(api.search(uiRequest, signal)).resolves.toStrictEqual(searchResult);
    expect(invoke.mock.calls).toStrictEqual([[
      'memory_workbench_search',
      { request: { ...filters, trackAccess: false } },
      { timeoutTier: 'heavy', idempotent: true, signal },
    ]]);
  });

  it('retags by remembering a replacement that supersedes the original id', async () => {
    const { api, invoke } = setup();
    const replacement = { ...entry, id: 'entry-2', tags: ['release'] };
    invoke.mockResolvedValue(replacement);
    const request = {
      ...context, scope: entry.scope, title: entry.title, text: entry.text, durability: entry.durability,
      pinned: entry.pinned, tags: replacement.tags, topic: 'release', supersedes: entry.id,
    };

    await expect(api.remember(request)).resolves.toStrictEqual(replacement);
    expect(invoke.mock.calls).toStrictEqual([[
      'memory_workbench_remember', { request }, { idempotent: false },
    ]]);
  });

  it('patches supported fields without retrying the mutation', async () => {
    const { api, invoke } = setup();
    const patch = { title: 'Updated', text: 'Use the release checklist.', durability: 'episodic' as const, pinned: false };
    const updated = { ...entry, ...patch };
    invoke.mockResolvedValue(updated);
    const request = { ...context, id: entry.id, patch };

    await expect(api.updateEntry(request)).resolves.toStrictEqual(updated);
    expect(invoke.mock.calls).toStrictEqual([[
      'memory_workbench_update_entry', { request }, { idempotent: false },
    ]]);
  });

  it('forgets by id and preserves a false daemon result', async () => {
    const { api, invoke } = setup();
    invoke.mockResolvedValue(false);
    const request = { ...context, id: entry.id };

    await expect(api.forgetEntry(request)).resolves.toBe(false);
    expect(invoke.mock.calls).toStrictEqual([[
      'memory_workbench_forget_entry', { request }, { idempotent: false },
    ]]);
  });

  it('consolidates a concrete scope as a non-idempotent heavy call', async () => {
    const { api, invoke } = setup();
    const result = { changed: false, summary: 'Already consolidated' };
    invoke.mockResolvedValue(result);
    const request = { ...context, scope: entry.scope };

    await expect(api.consolidate(request)).resolves.toStrictEqual(result);
    expect(invoke.mock.calls).toStrictEqual([[
      'memory_workbench_consolidate', { request }, { timeoutTier: 'heavy', idempotent: false },
    ]]);
  });

  it.each([
    { pinned: false, tags: ['new'] },
    { pinned: false, scope: 'global' },
  ])('rejects an unsupported patch field even alongside a valid edit: %o', async patch => {
    const { api, invoke } = setup();
    await expect(api.updateEntry({ id: entry.id, patch })).rejects.toThrow(TypeError);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('rejects an empty edit instead of reporting success', async () => {
    const { api, invoke } = setup();
    await expect(api.updateEntry({ id: entry.id, patch: {} })).rejects.toThrow(TypeError);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('does not broaden an unsupported scope to an unfiltered list', async () => {
    const { api, invoke } = setup();
    // @ts-expect-error Session handoffs are not a workbench scope, even for untyped callers.
    await expect(api.list({ scope: 'session' })).rejects.toThrow(TypeError);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('memory workbench responses', () => {
  const malformed: Array<[string, (api: MemoryApi) => Promise<unknown>, unknown]> = [
    ['memory_workbench_list', api => api.list(), { ...snapshot, entries: [{ ...entry, scope: 'session' }] }],
    ['memory_workbench_list', api => api.list(), { ...snapshot, scopes: [{ ...snapshot.scopes[0], entryCount: '1' }] }],
    ['memory_workbench_search', api => api.search({ query: 'smoke' }),
      { ...searchResult, hits: [{ ...hit, matchedBy: 'vector' }] }],
    ['memory_workbench_remember', api => api.remember({ scope: 'global', text: 'note' }), { ...entry, id: '' }],
    ['memory_workbench_update_entry', api => api.updateEntry({ id: entry.id, patch: { pinned: false } }),
      { ...entry, tags: [42] }],
    ['memory_workbench_forget_entry', api => api.forgetEntry({ id: entry.id }), { deleted: true }],
    ['memory_workbench_consolidate', api => api.consolidate({ scope: 'project' }), { changed: 'false', summary: '' }],
  ];

  it.each(malformed)('rejects a malformed reply from %s', async (command, call, reply) => {
    const { api, invoke } = setup();
    invoke.mockResolvedValue(reply);
    await expect(call(api)).rejects.toThrow(`Invalid response from ${command}`);
  });
});

describe('memory workbench invalidation', () => {
  it('invalidates on either event without forwarding payloads and unsubscribes from both', () => {
    const { api, listen } = setup();
    const handlers = new Map<string, (payload: unknown) => void>();
    listen.mockImplementation((event: string, handle: (payload: unknown) => void) => {
      handlers.set(event, handle);
      return () => handlers.delete(event);
    });
    const invalidate = vi.fn();
    const unsubscribe = api.onUpdated(invalidate);

    expect([...handlers.keys()].sort()).toEqual(['flint-memory2://updated', 'memory://updated']);
    handlers.get('memory://updated')?.({ id: entry.id });
    handlers.get('flint-memory2://updated')?.({ scope: entry.scope });
    expect(invalidate.mock.calls).toStrictEqual([[], []]);

    unsubscribe();
    expect(handlers.size).toBe(0);
  });
});
