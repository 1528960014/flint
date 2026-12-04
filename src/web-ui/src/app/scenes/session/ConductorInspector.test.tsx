// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  i18nService: { t: (key: string) => key },
}));
vi.mock('@/app/components/panels/content-canvas', () => ({
  useCanvasStore: (selector: (s: { closedTabs: never[]; scopeKey: string; reopenClosedTab: () => void; addTab: () => void }) => unknown) =>
    selector({ closedTabs: [], scopeKey: '__none__', reopenClosedTab: vi.fn(), addTab: vi.fn() }),
}));
vi.mock('@/flow_chat/store/FlowChatStore', () => ({
  flowChatStore: {
    subscribe: () => () => {},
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
vi.mock('@/app/scenes/modules', () => ({
  moduleRegistry: { setEnabled: vi.fn() },
}));
vi.mock('@/app/scenes/useFlintModules', () => ({
  useFlintModules: () => [],
}));
vi.mock('./sessionPanelLayout', () => ({
  expandSessionAuxPane: vi.fn(),
}));
vi.mock('@/infrastructure/runtime', () => ({
  isTauriRuntime: () => false,
}));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useCurrentWorkspace: () => ({
    workspace: { id: 'ws-1', name: 'flint', rootPath: '/repo/flint', workspaceKind: 'local' },
    workspaceName: 'flint',
  }),
}));
vi.mock('@/tools/git/hooks/useGitState', () => ({
  useGitState: () => ({
    currentBranch: 'feat/conductor-ui',
    staged: [],
    unstaged: [{ path: 'src/web-ui/src/App.tsx', status: 'modified', workdir_status: 'M' }],
    untracked: ['src/web-ui/src/Conductor.tsx'],
  }),
}));
vi.mock('@/shared/services/workbenchContentService', () => ({
  openWorkbenchContent: vi.fn(),
}));

import { ConductorInspector } from './ConductorInspector';

describe('ConductorInspector', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders two-tier Conductor inspector with underline tabs, changed file rows, and collapsible Run/Terminal dock', () => {
    act(() => {
      root.render(<ConductorInspector workspacePath="/repo/flint" sessionId={null} />);
    });

    expect(host.querySelector('[data-testid="conductor-inspector"]')).not.toBeNull();
    expect(host.textContent).toContain('feat/conductor-ui');

    // Changes tab is active by default and lists both modified and untracked files
    const changesTab = host.querySelector<HTMLButtonElement>('[data-testid="inspector-tab-changes"]')!;
    expect(changesTab.getAttribute('aria-selected')).toBe('true');
    const changesList = host.querySelector('[data-testid="inspector-changes-list"]')!;
    expect(changesList.textContent).toContain('App.tsx');
    expect(changesList.textContent).toContain('Conductor.tsx');

    // Switch to Checks tab
    const checksTab = host.querySelector<HTMLButtonElement>('[data-testid="inspector-tab-checks"]')!;
    act(() => checksTab.click());
    expect(checksTab.getAttribute('aria-selected')).toBe('true');
    expect(host.textContent).toContain('inspector.checksDirty');

    // Collapsible Run/Terminal dock toggles cleanly
    expect(host.querySelector('[data-testid="inspector-dock-body"]')).not.toBeNull();
    const dockToggle = host.querySelector<HTMLButtonElement>('[data-testid="inspector-dock-toggle"]')!;
    act(() => dockToggle.click());
    expect(host.querySelector('[data-testid="inspector-dock-body"]')).toBeNull();
    act(() => dockToggle.click());
    expect(host.querySelector('[data-testid="inspector-dock-body"]')).not.toBeNull();
  });
});
