import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_EMBEDDING_TEST_TIMEOUT_MS,
  CloudEmbeddingTestTimeoutError,
  MEMORY_WORKBENCH_COMMANDS,
  MemoryWorkbenchUnavailableError,
  createMemoryWorkbenchApi,
  isMemoryCommandUnavailable,
  type MemoryWorkbenchInvoke,
} from './memoryWorkbenchApi';

interface InvokeMock extends MemoryWorkbenchInvoke {
  mockResolvedValueOnce(value: unknown): void;
  mockRejectedValueOnce(error: unknown): void;
  mockImplementation(
    implementation: (
      command: string,
      args?: Record<string, unknown>,
    ) => Promise<unknown>,
  ): void;
}

function createInvoke(): InvokeMock {
  return vi.fn() as unknown as InvokeMock;
}

function entry(id = 'entry-1') {
  return {
    id,
    scope: 'project',
    title: 'Title',
    text: 'Text',
    durability: 'episodic',
    pinned: true,
    tags: ['tag', 42],
    source: 'chat',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    supersededBy: 'newer',
  };
}

describe('memory workbench api', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('passes a structured request and normalizes list responses', async () => {
    const invoke = createInvoke();
    invoke.mockResolvedValueOnce({
      entries: [entry(), { id: '' }, null],
      scopes: [{ id: 'project', path: '/memories' }],
      generatedAt: 'now',
    });
    const api = createMemoryWorkbenchApi(invoke);

    const snapshot = await api.listMemories({
      scope: 'all',
      includeSuperseded: true,
    });

    expect(invoke).toHaveBeenCalledWith(MEMORY_WORKBENCH_COMMANDS.list, {
      request: { includeSuperseded: true },
    });
    expect(snapshot.entries).toEqual([
      {
        id: 'entry-1',
        scope: 'project',
        title: 'Title',
        text: 'Text',
        durability: 'episodic',
        pinned: true,
        tags: ['tag'],
        source: 'chat',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        supersededBy: 'newer',
        supersededAt: null,
      },
    ]);
    expect(snapshot.scopes[0]).toMatchObject({
      id: 'project',
      path: '/memories',
      entryCount: 1,
      evergreenCount: 0,
      episodicCount: 1,
    });
  });

  it('rejects malformed update responses but accepts valid entries', async () => {
    const invoke = createInvoke();
    const api = createMemoryWorkbenchApi(invoke);

    invoke.mockResolvedValueOnce({ id: 'entry-1', text: 'Updated' });
    await expect(api.updateMemory('entry-1', { text: 'Updated' })).resolves.toMatchObject({
      id: 'entry-1',
      scope: 'global',
      durability: 'evergreen',
    });
    expect(invoke).toHaveBeenCalledWith(MEMORY_WORKBENCH_COMMANDS.update, {
      request: { id: 'entry-1', patch: { text: 'Updated' } },
    });

    invoke.mockResolvedValueOnce({ text: 'missing id' });
    await expect(api.updateMemory('entry-2', { pinned: false })).rejects.toThrow(
      'did not contain a valid entry',
    );
  });

  it('wraps unknown-command failures and leaves real failures intact', async () => {
    const invoke = createInvoke();
    const api = createMemoryWorkbenchApi(invoke);

    invoke.mockRejectedValueOnce(new Error('Command memory_workbench_list is not registered'));
    const unavailable = api.listMemories();
    await expect(unavailable).rejects.toBeInstanceOf(MemoryWorkbenchUnavailableError);
    await expect(unavailable).rejects.toMatchObject({
      command: MEMORY_WORKBENCH_COMMANDS.list,
    });

    invoke.mockRejectedValueOnce(new Error('disk full'));
    await expect(api.listMemories()).rejects.toThrow('disk full');
  });

  it('recognizes only command-availability errors', () => {
    expect(isMemoryCommandUnavailable(new Error('unknown command'))).toBe(true);
    expect(isMemoryCommandUnavailable(new Error('Command x not found'))).toBe(true);
    expect(isMemoryCommandUnavailable(new Error('permission denied'))).toBe(false);
    expect(isMemoryCommandUnavailable('not implemented')).toBe(true);
    expect(isMemoryCommandUnavailable(undefined)).toBe(false);
  });

  it('normalizes consolidation diffs and rollback results', async () => {
    const invoke = createInvoke();
    const api = createMemoryWorkbenchApi(invoke);

    invoke.mockResolvedValueOnce({
      commitId: 'commit-1',
      committedAt: 'now',
      summary: 'Merged',
      files: [{ path: 'a.md', status: 'added', diff: '+a' }, { path: 'b.md', status: 'future' }],
    });
    await expect(api.getConsolidationDiff()).resolves.toEqual({
      commitId: 'commit-1',
      committedAt: 'now',
      summary: 'Merged',
      files: [
        { path: 'a.md', status: 'added', diff: '+a' },
        { path: 'b.md', status: 'modified', diff: '' },
      ],
    });

    invoke.mockResolvedValueOnce({ commitId: 'commit-1', restoredFiles: 3 });
    await expect(api.rollbackConsolidation('commit-1')).resolves.toEqual({
      commitId: 'commit-1',
      restoredFiles: 3,
    });
    invoke.mockResolvedValueOnce({});
    await expect(api.rollbackConsolidation('commit-2')).resolves.toEqual({
      commitId: 'commit-2',
      restoredFiles: 0,
    });

    invoke.mockResolvedValueOnce(null);
    await expect(api.getConsolidationDiff()).resolves.toBeNull();
  });

  it('normalizes cloud embedding configuration and writes only supplied secrets', async () => {
    const invoke = createInvoke();
    const api = createMemoryWorkbenchApi(invoke);

    invoke.mockResolvedValueOnce({
      enabled: true,
      endpoint: 'https://example.test/v1',
      model: 'embed',
      hasApiKey: true,
      apiKeyMasked: 'sk-****',
    });
    await expect(api.getCloudEmbeddingConfig()).resolves.toEqual({
      enabled: true,
      endpoint: 'https://example.test/v1',
      model: 'embed',
      hasApiKey: true,
      apiKeyMasked: 'sk-****',
    });
    expect(invoke).toHaveBeenCalledWith(MEMORY_WORKBENCH_COMMANDS.getCloudEmbeddingConfig, {
      request: {},
    });

    invoke.mockResolvedValueOnce({ enabled: false });
    await api.setCloudEmbeddingConfig({
      enabled: false,
      endpoint: '',
      model: '',
    });
    expect(invoke).toHaveBeenCalledWith(MEMORY_WORKBENCH_COMMANDS.setCloudEmbeddingConfig, {
      request: { config: { enabled: false, endpoint: '', model: '' } },
    });
  });

  it('returns test metrics and defaults a missing result to success', async () => {
    const invoke = createInvoke();
    const api = createMemoryWorkbenchApi(invoke);

    invoke.mockResolvedValueOnce({
      ok: true,
      latencyMs: 41,
      model: 'embed',
      dimensions: 1536,
    });
    await expect(
      api.testCloudEmbedding({ endpoint: 'https://example.test', model: 'embed' }),
    ).resolves.toEqual({ ok: true, latencyMs: 41, model: 'embed', dimensions: 1536 });

    invoke.mockResolvedValueOnce({});
    await expect(
      api.testCloudEmbedding({ endpoint: 'https://example.test', model: 'embed' }),
    ).resolves.toEqual({ ok: true, latencyMs: 0, model: 'embed', dimensions: undefined });
  });

  it('times out a pending cloud embedding probe', async () => {
    vi.useFakeTimers();
    const invoke = createInvoke();
    invoke.mockImplementation(() => new Promise(() => {}));
    const api = createMemoryWorkbenchApi(invoke);
    const result = api.testCloudEmbedding(
      { endpoint: 'https://example.test', model: 'embed' },
      { timeoutMs: 5 },
    );
    const rejection = expect(result).rejects.toBeInstanceOf(CloudEmbeddingTestTimeoutError);

    await vi.advanceTimersByTimeAsync(6);

    await rejection;
    await expect(result).rejects.toMatchObject({ timeoutMs: 5 });
    expect(CLOUD_EMBEDDING_TEST_TIMEOUT_MS).toBe(10000);
  });
});
