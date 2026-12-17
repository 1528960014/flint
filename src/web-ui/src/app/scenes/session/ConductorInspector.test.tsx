// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    formatRelativeTime: () => 'just now',
  }),
  i18nService: { t: (key: string) => key },
}));
vi.mock('@/app/components/panels/content-canvas', () => ({
  useCanvasStore: (selector: (s: { closedTabs: never[]; scopeKey: string; reopenClosedTab: () => void; addTab: () => void }) => unknown) =>
    selector({ closedTabs: [], scopeKey: '__none__', reopenClosedTab: vi.fn(), addTab: vi.fn() }),
}));
vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: {
    subscribe: () => () => {},
    subscribeSelector: () => () => {},
    getState: () => ({ sessions: new Map() }),
  },
}));
vi.mock('@/app/stores/navSceneStore', () => ({
  useNavSceneStore: { getState: () => ({ openWorkspaceResources: vi.fn() }) },
}));
vi.mock('@/app/stores/sceneStore', () => ({
  useSceneStore: { getState: () => ({ openScene: vi.fn() }) },
}));
vi.mock('@/app/scenes/workspace-resources/workspaceResourceState', () => ({
  useWorkspaceResourceState: { getState: () => ({ updateLayout: vi.fn() }) },
}));
vi.mock('./sessionPanelLayout', () => ({
  expandSessionAuxPane: vi.fn(),
}));
const mockCurrentWorkspace = {
  workspace: { id: 'ws-1', name: 'flint', rootPath: '/repo/flint', workspaceKind: 'local' as 'local' | 'assistant' },
  workspaceName: 'flint',
};
const mockIsDesktopRuntime = vi.fn(() => false);
const mockUseGitState = vi.fn((_opts?: unknown) => ({
  currentBranch: 'feat/conductor-ui',
  staged: [{ path: 'src/web-ui/src/Staged.tsx', status: 'modified', index_status: 'M' }],
  unstaged: [{ path: 'src/web-ui/src/App.tsx', status: 'modified', workdir_status: 'M' }],
  untracked: ['src/web-ui/src/Conductor.tsx'],
  refresh: vi.fn(),
}));

vi.mock(import('@/infrastructure/runtime'), async original => ({
  ...await original(),
  isDesktopRuntime: () => mockIsDesktopRuntime(),
}));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useCurrentWorkspace: () => mockCurrentWorkspace,
}));
vi.mock('@/tools/git/hooks/useGitState', () => ({
  useGitState: (opts: unknown) => mockUseGitState(opts),
}));
vi.mock('@/shared/services/workbenchContentService', () => ({
  openWorkbenchContent: vi.fn(),
}));

import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import { ConductorInspector } from './ConductorInspector';
import {
  InspectorChangesTab,
  INSPECTOR_CHANGES_INITIAL_LIMIT,
  INSPECTOR_CHANGES_PAGE_SIZE,
  type InspectorChangeRow,
} from './inspector/InspectorChangesTab';

describe('ConductorInspector', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mockCurrentWorkspace.workspace = {
      id: 'ws-1',
      name: 'flint',
      rootPath: '/repo/flint',
      workspaceKind: 'local',
    };
    mockCurrentWorkspace.workspaceName = 'flint';
    mockIsDesktopRuntime.mockReturnValue(false);
    mockUseGitState.mockClear();
    useOrchestrationStore.setState({
      items: [],
      bgJobs: [],
      bgJobsLoaded: true,
      workers: [],
      workersLoaded: true,
      itemsLoaded: true,
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders 4 real-capability tabs, grouped changes with search, and a collapsed-by-default status dock', () => {
    act(() => {
      root.render(<ConductorInspector workspacePath="/repo/flint" sessionId={null} />);
    });

    expect(host.querySelector('[data-testid="conductor-inspector"]')).not.toBeNull();
    expect(host.textContent).toContain('feat/conductor-ui');

    // Placeholder checks/extensions tabs are removed; only items, changes, files, run exist.
    expect(host.querySelector('[data-testid="inspector-tab-checks"]')).toBeNull();
    expect(host.querySelector('[data-testid="inspector-tab-extensions"]')).toBeNull();
    expect(host.querySelector('[data-testid="inspector-tab-run"]')).not.toBeNull();

    // Changes tab is active when there are no needs-you items and lists staged, unstaged, and untracked files
    const changesTab = host.querySelector<HTMLButtonElement>('[data-testid="inspector-tab-changes"]')!;
    expect(changesTab.getAttribute('aria-selected')).toBe('true');
    const changesList = host.querySelector('[data-testid="inspector-changes-list"]')!;
    expect(changesList.textContent).toContain('Staged.tsx');
    expect(changesList.textContent).toContain('App.tsx');
    expect(changesList.textContent).toContain('Conductor.tsx');

    // Switch to Run tab
    const runTab = host.querySelector<HTMLButtonElement>('[data-testid="inspector-tab-run"]')!;
    act(() => runTab.click());
    expect(runTab.getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('[data-testid="inspector-run-pane"]')).not.toBeNull();

    // Ultra-slim status dock starts collapsed and expands on click
    expect(host.querySelector('[data-testid="inspector-dock-body"]')).toBeNull();
    const dockToggle = host.querySelector<HTMLButtonElement>('[data-testid="inspector-dock-toggle"]')!;
    act(() => dockToggle.click());
    expect(host.querySelector('[data-testid="inspector-dock-body"]')).not.toBeNull();
    act(() => dockToggle.click());
    expect(host.querySelector('[data-testid="inspector-dock-body"]')).toBeNull();
  });

  it('defaults to Items tab when needs-you items exist and displays live running jobs in Run tab', () => {
    useOrchestrationStore.setState({
      items: [{
        id: 'item-1',
        number: 1,
        version: 1,
        title: 'Approve release',
        description: '',
        doneMeans: 'Decision recorded',
        status: 'needs_you',
        questions: [{ id: 'q-1', prompt: 'Ship now?', options: [{ label: 'Ship', recommended: true }] }],
        links: [],
        createdAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
      }],
      bgJobs: [{
        id: 'job-1',
        sessionId: 's-1',
        workspacePath: '/repo/flint',
        title: 'Vitest suite',
        command: 'pnpm test:run',
        cwd: '/repo/flint',
        status: 'running',
        startedAt: '2026-12-06T00:00:00.000Z',
        updatedAt: '2026-12-06T00:00:00.000Z',
        logPath: '/tmp/job-1.log',
        lastOutputLine: 'PASS 12/12',
        lineCount: 12,
        wakeOnComplete: true,
        dismissed: false,
      }],
    });

    act(() => {
      root.render(<ConductorInspector workspacePath="/repo/flint" sessionId="s-1" />);
    });

    const itemsTab = host.querySelector<HTMLButtonElement>('[data-testid="inspector-tab-items"]')!;
    expect(itemsTab.getAttribute('aria-selected')).toBe('true');
    expect(host.querySelector('[data-testid="inspector-items-needs-you-badge"]')?.textContent).toBe('1');

    const runTab = host.querySelector<HTMLButtonElement>('[data-testid="inspector-tab-run"]')!;
    act(() => runTab.click());
    expect(host.querySelector('[data-testid="inspector-bg-job-card"]')?.textContent).toContain('Vitest suite');
  });

  it('disables passive git status tracking and repo change rows for assistant workspaces', () => {
    mockCurrentWorkspace.workspace = {
      id: 'ws-assistant',
      name: 'assistant',
      rootPath: '/assistant/workspace',
      workspaceKind: 'assistant',
    };
    mockCurrentWorkspace.workspaceName = 'assistant';
    mockIsDesktopRuntime.mockReturnValue(true);

    act(() => {
      root.render(<ConductorInspector workspacePath="/assistant/workspace" sessionId={null} />);
    });

    expect(mockUseGitState).toHaveBeenCalledWith(expect.objectContaining({
      isActive: false,
      refreshOnMount: false,
    }));
    expect(host.querySelector('[data-testid="inspector-changes-empty"]')).not.toBeNull();
    expect(host.textContent).not.toContain('Conductor.tsx');
  });

  it('caps rendered DOM rows per group in InspectorChangesTab and supports incremental load-more + full search', () => {
    const total = INSPECTOR_CHANGES_INITIAL_LIMIT + INSPECTOR_CHANGES_PAGE_SIZE + 50;
    const rows: InspectorChangeRow[] = Array.from({ length: total }, (_, idx) => ({
      path: `scratch/file-${idx}.txt`,
      dir: 'scratch/',
      name: `file-${idx}.txt`,
      status: 'A',
      group: 'untracked',
    }));

    act(() => {
      root.render(<InspectorChangesTab rows={rows} onOpenFile={vi.fn()} />);
    });

    expect(host.querySelectorAll('.flint-conductor-inspector__file-row').length).toBe(INSPECTOR_CHANGES_INITIAL_LIMIT);
    const loadMoreBtn = host.querySelector<HTMLButtonElement>('[data-testid="inspector-changes-more-untracked"]')!;
    expect(loadMoreBtn).not.toBeNull();

    act(() => loadMoreBtn.click());
    expect(host.querySelectorAll('.flint-conductor-inspector__file-row').length).toBe(
      INSPECTOR_CHANGES_INITIAL_LIMIT + INSPECTOR_CHANGES_PAGE_SIZE,
    );

    // Search filters the full rows list, not just the sliced page.
    const searchInput = host.querySelector<HTMLInputElement>('[data-testid="inspector-changes-search"]')!;
    act(() => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      valueSetter.call(searchInput, `file-${total - 1}.txt`);
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelectorAll('.flint-conductor-inspector__file-row').length).toBe(1);
    expect(host.textContent).toContain(`file-${total - 1}.txt`);
  });
});
