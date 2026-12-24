// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryWorkbenchUnavailableError, type MemoryWorkbenchApi } from './memoryWorkbenchApi';
import { requestMemoryWorkbenchScope, useMemoryWorkbenchNavigationStore } from './memoryWorkbenchNavigation';
import { MemoryWorkbenchPanel } from './MemoryWorkbenchPanel';
import type { MemoryEntry, MemoryEntryPatch, MemoryWorkbenchSnapshot } from './types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.t }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}));

const entries: MemoryEntry[] = [
  {
    id: 'g1',
    scope: 'global',
    title: 'Global pinned',
    text: 'Alpha global memory',
    durability: 'evergreen',
    pinned: true,
    tags: ['flint'],
    source: 'chat',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-03-01T00:00:00Z',
    supersededBy: null,
    supersededAt: null,
  },
  {
    id: 'g2',
    scope: 'global',
    title: 'Superseded',
    text: 'Old decision',
    durability: 'episodic',
    pinned: false,
    tags: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-02-01T00:00:00Z',
    supersededBy: 'g1',
    supersededAt: '2026-02-02T00:00:00Z',
  },
  {
    id: 'p1',
    scope: 'project',
    title: 'Project memory',
    text: 'Project-only note',
    durability: 'episodic',
    pinned: false,
    tags: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-05T00:00:00Z',
    supersededBy: null,
    supersededAt: null,
  },
];

const snapshot: MemoryWorkbenchSnapshot = {
  entries,
  scopes: [
    {
      id: 'global',
      entryCount: 2,
      evergreenCount: 1,
      episodicCount: 1,
      path: '/global',
    },
  ],
  generatedAt: '2026-03-01T00:00:00Z',
};

function createApi() {
  const listMemories = vi.fn(async () => snapshot);
  const updateMemory = vi.fn(async (id: string, patch: MemoryEntryPatch) => {
    const found = entries.find(entry => entry.id === id)!;
    return { ...found, ...patch };
  });
  const forgetMemory = vi.fn(async () => undefined);
  const getConsolidationDiff = vi.fn(async () => ({
    commitId: 'commit-1',
    committedAt: '2026-03-01T00:00:00Z',
    summary: 'Merged three memories',
    files: [{ path: 'global.md', status: 'modified' as const, diff: '-old\n+new' }],
  }));
  const rollbackConsolidation = vi.fn(async (commitId: string) => ({
    commitId,
    restoredFiles: 2,
  }));
  const getCloudEmbeddingConfig = vi.fn();
  const setCloudEmbeddingConfig = vi.fn();
  const testCloudEmbedding = vi.fn();
  const api: MemoryWorkbenchApi = {
    listMemories,
    searchMemories: vi.fn(async () => [{ entry: entries[0], score: 0.76, matchedBy: 'hybrid' as const }]),
    rememberMemory: vi.fn(),
    consolidateMemories: vi.fn(),
    updateMemory,
    forgetMemory,
    getConsolidationDiff,
    rollbackConsolidation,
    getCloudEmbeddingConfig,
    setCloudEmbeddingConfig,
    testCloudEmbedding,
  };
  return {
    api,
    listMemories,
    updateMemory,
    forgetMemory,
    getConsolidationDiff,
    rollbackConsolidation,
  };
}

function setNativeValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('memory workbench panel', () => {
  let host: HTMLDivElement;
  let root: Root;
  let api: ReturnType<typeof createApi>;

  const render = async () => {
    await act(async () => {
      root.render(<MemoryWorkbenchPanel api={api.api} />);
    });
  };

  const entry = (id: string) => host.querySelector(`[data-testid="memory-entry-${id}"]`);

  beforeEach(() => {
    useMemoryWorkbenchNavigationStore.setState({ pendingScope: null, pendingTarget: null });
    api = createApi();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('loads every scope once and exposes search, durability, and supersession filters', async () => {
    await render();

    expect(api.listMemories).toHaveBeenCalledTimes(1);
    expect(api.listMemories).toHaveBeenCalledWith({ includeSuperseded: true });
    expect(host.textContent).toContain('workbench.scopes.global.label · 2');
    expect(entry('g1')).not.toBeNull();
    expect(entry('g2')).toBeNull();
    expect(entry('p1')).toBeNull();

    const search = host.querySelector<HTMLInputElement>(
      '[data-testid="memory-workbench-search"]',
    )!;
    await act(async () => {
      setNativeValue(search, 'semantic synonym not present in entry');
    });
    await vi.waitFor(() => expect(entry('g1')).not.toBeNull());

    expect(entry('g2')).toBeNull();
    expect(host.textContent).toContain('workbench.search.hybrid');

    await act(async () => {
      setNativeValue(search, '');
    });
    const durability = host.querySelector<HTMLButtonElement>(
      '[data-openbitfun-value="evergreen"]',
    )!;
    await act(async () => durability.click());
    expect(entry('g1')).not.toBeNull();
    expect(entry('g2')).toBeNull();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-openbitfun-value="all"]')!.click();
    });
    const superseded = host.querySelector<HTMLInputElement>(
      '[data-testid="memory-workbench-include-superseded"]',
    )!;
    await act(async () => superseded.click());
    expect(entry('g2')).not.toBeNull();
  });

  it('edits, pins, changes durability, and forgets an entry in place', async () => {
    await render();

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="memory-entry-g1-edit"]')!.click();
    });
    const editor = host.querySelector<HTMLInputElement>('.memory-workbench__editor input')!;
    const textarea = host.querySelector<HTMLTextAreaElement>(
      '.memory-workbench__editor textarea',
    )!;
    await act(async () => {
      setNativeValue(editor, 'Renamed');
      setNativeValue(textarea, 'Updated body');
    });
    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[aria-label="workbench.actions.save"]')!
        .click();
    });
    expect(api.updateMemory).toHaveBeenCalledWith('g1', {
      title: 'Renamed',
      text: 'Updated body',
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="memory-entry-g1-pin"]')!.click();
    });
    expect(api.updateMemory).toHaveBeenCalledWith('g1', { pinned: false });

    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="memory-entry-g1-durability"]')!
        .click();
    });
    expect(api.updateMemory).toHaveBeenCalledWith('g1', { durability: 'episodic' });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="memory-entry-g1-forget"]')!.click();
    });
    expect(api.forgetMemory).toHaveBeenCalledWith('g1');
    expect(entry('g1')).toBeNull();
  });

  it('loads a consolidation diff and rolls it back without leaving the workbench', async () => {
    await render();

    await act(async () => {
      host
        .querySelector<HTMLButtonElement>('[data-testid="memory-workbench-diff-toggle"]')!
        .click();
    });
    expect(api.getConsolidationDiff).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('workbench.diff.commit');
    expect(host.textContent).toContain('global.md');
    expect(host.textContent).toContain('+new');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="memory-workbench-rollback"]')!.click();
    });
    expect(api.rollbackConsolidation).toHaveBeenCalledWith('commit-1');
    expect(host.textContent).toContain('workbench.diff.rolledBack');
    expect(api.listMemories).toHaveBeenCalledTimes(2);
  });

  it('degrades to an explicit unavailable notice when memory commands are not registered', async () => {
    api.listMemories.mockRejectedValueOnce(
      new MemoryWorkbenchUnavailableError('memory_workbench_list'),
    );
    await render();

    expect(host.textContent).toContain('workbench.unavailable');
    expect(host.textContent).not.toContain('workbench.errors.loadFailed');
  });

  it('shows a retryable load error and recovers without a reload', async () => {
    api.listMemories.mockRejectedValueOnce(new Error('offline'));
    await render();

    expect(host.textContent).toContain('workbench.errors.loadFailed');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.memory-workbench__notice--error button')!.click();
    });
    expect(entry('g1')).not.toBeNull();
  });

  it('binds remember, update, forget, consolidate, diff, and rollback to assistant B target context', async () => {
    const assistantBTarget = {
      workspaceId: 'ws-b',
      workspacePath: '/assistants/b',
      assistantId: 'asst-b',
      isAssistantWorkspace: true,
    };
    const bEntry: MemoryEntry = {
      id: 'b1',
      scope: 'assistant',
      title: 'Assistant B fact',
      text: 'Belongs to assistant B',
      durability: 'evergreen',
      pinned: false,
      tags: [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-03-01T00:00:00Z',
      supersededBy: null,
      supersededAt: null,
    };
    const rememberMemory = vi.fn(async () => bEntry);
    const consolidateMemories = vi.fn(async () => ({ changed: true, summary: 'Merged B' }));
    api.api.rememberMemory = rememberMemory;
    api.api.consolidateMemories = consolidateMemories;
    api.listMemories.mockResolvedValue({
      entries: [bEntry],
      scopes: [{ id: 'assistant', entryCount: 1, evergreenCount: 1, episodicCount: 0, path: '/assistants/b' }],
      generatedAt: '2026-03-01T00:00:00Z',
    });
    api.updateMemory.mockImplementation(async (_id, patch) => ({ ...bEntry, ...patch }));

    requestMemoryWorkbenchScope('assistant', assistantBTarget);
    await render();

    expect(api.listMemories).toHaveBeenCalledWith({
      includeSuperseded: true,
      ...assistantBTarget,
    });

    // 新增记忆绑定助理 B
    const findButtonByText = (label: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
        btn => btn.textContent?.trim() === label,
      )!;
    await act(async () => {
      findButtonByText('workbench.add').click();
    });
    const addTitle = host.querySelector<HTMLInputElement>('[aria-label="workbench.actions.title"]')!;
    const addText = host.querySelector<HTMLTextAreaElement>('[aria-label="workbench.actions.text"]')!;
    await act(async () => {
      setNativeValue(addTitle, 'B new');
      setNativeValue(addText, 'Saved into assistant B');
    });
    await act(async () => {
      findButtonByText('workbench.actions.save').click();
    });
    expect(rememberMemory).toHaveBeenCalledWith({
      scope: 'assistant',
      title: 'B new',
      text: 'Saved into assistant B',
      ...assistantBTarget,
    });

    // 整合记忆绑定助理 B
    await act(async () => {
      findButtonByText('workbench.consolidate.label').click();
    });
    expect(consolidateMemories).toHaveBeenCalledWith('assistant', assistantBTarget);

    // 编辑 / 置顶绑定助理 B
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="memory-entry-b1-pin"]')?.click();
    });
    expect(api.updateMemory).toHaveBeenCalledWith('b1', { pinned: true }, assistantBTarget);

    // 查看差异 & 回滚绑定助理 B
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="memory-workbench-diff-toggle"]')?.click();
    });
    expect(api.getConsolidationDiff).toHaveBeenCalledWith(assistantBTarget);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="memory-workbench-rollback"]')?.click();
    });
    expect(api.rollbackConsolidation).toHaveBeenCalledWith('commit-1', assistantBTarget);

    // 删除绑定助理 B
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="memory-entry-b1-forget"]')?.click();
    });
    expect(api.forgetMemory).toHaveBeenCalledWith('b1', assistantBTarget);
  });
});
