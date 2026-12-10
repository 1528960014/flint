import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { PRIMARY_SCENES } from '@/domains/contracts/primaryScenes';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { HomeScene } from '@/scenes/home';
import { AssistantsScene } from '@/scenes/assistants';
import { MemoryScene } from '@/scenes/memory';
import ChatSurface from './ChatSurface';
import { OperationsScene } from '@/scenes/parity-extras/OperationsScene';
import { EditorScene } from '@/scenes/editor';
import { GitScene } from '@/scenes/git';
import { TerminalScene } from '@/scenes/terminal';
import { SuperAgentScene } from '@/scenes/super-agent';
import { SparksScene } from '@/scenes/sparks';
import { SettingsModal } from '@/scenes/settings';
import { CommandPalette } from '@/scenes/search';
import { listSceneEntries, resetSceneRegistry } from '@/shell';
import { FLINT_PAPER_ID } from '@/tokens';
import { App } from './App';
import { AppProviders } from './AppProviders';
import { initializeNextAppBootstrap } from './bootstrap';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  if (predicate()) return;
  await act(() => vi.dynamicImportSettled());
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
    });
  }
  if (!predicate()) throw new Error('Timed out waiting for shell state: ' + predicate);
}

describe('Flagship App full assembly integration', () => {
  let container: HTMLDivElement;
  let root: Root;
  let disposeBootstrap: (() => void) | null = null;

  beforeEach(() => {
    resetSceneRegistry();
    useAppShellStore.getState().reset();
    useWorkspaceStore.getState().reset();
    useSessionCatalogStore.getState().reset();
    useWorkbenchLayoutStore.getState().reset();
    useSettingsConfigStore.getState().reset();
    useChatStreamStore.getState().resetAll();
    useChatInteractionStore.getState().resetAll();
    useEngineeringSceneStore.getState().reset();
    useOrchestrationStore.getState().reset();

    // Seed workspace and two sessions for deterministic end-to-end UI flow verification.
    useWorkspaceStore.getState().upsertWorkspaceLocal({
      id: 'ws-demo',
      name: 'Flint Demo',
      rootPath: '/repo/flint',
      kind: 'project',
    });
    useWorkspaceStore.setState({ activeWorkspaceId: 'ws-demo', initialized: true });

    useSessionCatalogStore.getState().upsertSession({
      sessionId: 'sess-1',
      workspaceId: 'ws-demo',
      workspacePath: '/repo/flint',
      title: '首条架构会话',
      createdAt: 1000,
      updatedAt: 2000,
    });
    useSessionCatalogStore.getState().upsertSession({
      sessionId: 'sess-2',
      workspaceId: 'ws-demo',
      workspacePath: '/repo/flint',
      title: '第二条调试会话',
      createdAt: 1500,
      updatedAt: 1800,
    });
    useSessionCatalogStore.getState().selectSession('sess-1');

    // Seed real flint-daemon restore_session_view structure (toolCall + toolResult nested diff)
    useChatStreamStore.getState().applyRestoredView({
      sessionId: 'sess-1',
      streamId: 'stream-1',
      cursor: 3,
      turns: [
        {
          turnId: 't-1',
          userMessage: { content: '帮我改一下 demo.ts' },
          startTime: 1900,
          modelRounds: [
            {
              id: 'r-1',
              toolItems: [
                {
                  id: 'tool-diff-1',
                  toolName: 'edit_file',
                  startTime: 1950,
                  toolCall: {
                    id: 'tc-1',
                    input: { filePath: 'src/demo.ts' },
                  },
                  toolResult: {
                    success: true,
                    result: {
                      diff: '@@ -1,1 +1,2 @@\n-const x = 1;\n+const x = 2;\n+const y = 3;',
                    },
                  },
                },
              ],
              textItems: [
                {
                  id: 'text-1',
                  content: '已修改 [src/demo.ts](src/demo.ts)。',
                  timestamp: 2000,
                },
              ],
            },
          ],
        },
      ],
    });

    const handle = initializeNextAppBootstrap();
    disposeBootstrap = handle.dispose;

    container = document.createElement('div');
    container.style.width = '1280px';
    container.style.height = '800px';
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    disposeBootstrap?.();
    disposeBootstrap = null;
    container.remove();
    vi.restoreAllMocks();
  });

  it('resolves every registered destination to the corresponding public scene or overlay', async () => {
    const expected = { home: HomeScene, assistants: AssistantsScene, memory: MemoryScene, chat: ChatSurface, operations: OperationsScene,
      editor: EditorScene, git: GitScene, terminal: TerminalScene, 'super-agent': SuperAgentScene, sparks: SparksScene,
      settings: SettingsModal, search: CommandPalette };
    const entries = listSceneEntries();
    expect(entries.map(entry => entry.id).sort()).toEqual(Object.keys(expected).sort());
    for (const entry of entries) expect((await entry.load()).default, entry.id).toBe(expected[entry.id]);
  });

  it('mounts real chat, isolates drafts and reopens the session sidebar by shortcut', async () => {
    useAppShellStore.getState().setActiveScene('chat');
    await act(async () => {
      root.render(
        <AppProviders>
          <App />
        </AppProviders>,
      );
    });
    await waitFor(() => Boolean(container.querySelector('[data-scene="chat"]')));

    // 1) Verify real AppShell + ChatScene mounted (not Phase 0B placeholder)
    expect(container.querySelector('[data-flint-ui-next="ready"]')).toBeTruthy();
    expect(container.querySelector('[data-flint-shell="ready"]')).toBeTruthy();
    expect(container.querySelector('[data-scene="chat"]')).toBeTruthy();
    expect(container.textContent).toContain('Flint Demo');
    expect(container.textContent).toContain('首条架构会话');
    expect(container.textContent).toContain('第二条调试会话');

    // Verify restored real daemon ToolItemData extracted nested input/output properly
    const restoredTool = useChatStreamStore.getState().itemsById['tool-diff-1'];
    expect(restoredTool?.toolCallId).toBe('tc-1');
    expect(restoredTool?.toolInput).toEqual({ filePath: 'src/demo.ts' });

    // 2) Draft isolation + switching session from Sidebar ("点开 ≠ 摊开")
    act(() => {
      useChatInteractionStore.getState().setDraftText('sess-1', '会话1草稿');
    });
    const session2Btn = Array.from(container.querySelectorAll('button')).find(b =>
      b.textContent?.includes('第二条调试会话'),
    );
    expect(session2Btn).toBeTruthy();
    await act(async () => {
      session2Btn?.click();
    });
    await waitFor(() => useSessionCatalogStore.getState().activeSessionId === 'sess-2');
    expect(useSessionCatalogStore.getState().activeSessionId).toBe('sess-2');
    expect(useWorkbenchLayoutStore.getState().panesById.primary?.contentRef).toEqual({
      kind: 'session',
      sessionId: 'sess-2',
    });
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(false);

    act(() => {
      useChatInteractionStore.getState().setDraftText('sess-2', '会话2草稿');
    });
    expect(useChatInteractionStore.getState().draftsBySession['sess-1']?.text).toBe('会话1草稿');
    expect(useChatInteractionStore.getState().draftsBySession['sess-2']?.text).toBe('会话2草稿');

    // 3) Ctrl+B toggles sidebar collapse and reopen
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true }));
    });
    expect(useAppShellStore.getState().sidebarOpen).toBe(false);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true }));
    });
    expect(useAppShellStore.getState().sidebarOpen).toBe(true);

  });

  it('switches from settings to the palette, selects a different chat and opens a read-only diff', async () => {
    useSessionCatalogStore.getState().selectSession('sess-2');
    useAppShellStore.getState().setActiveScene('chat');
    await act(async () => root.render(<AppProviders><App /></AppProviders>));

    // 4) Ctrl+, opens Kettu SettingsModal overlay & live skin switch works
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true }));
    });
    await waitFor(() => document.body.textContent?.includes('外观与皮肤') ?? false);
    expect(useAppShellStore.getState().settingsOpen).toBe(true);
    await act(async () => {
      await useSettingsConfigStore.getState().setAppearancePreference('light', false);
      await useSettingsConfigStore.getState().selectSkin(FLINT_PAPER_ID, false);
    });
    expect(useSettingsConfigStore.getState().skinId).toBe(FLINT_PAPER_ID);
    expect(document.documentElement.getAttribute('data-color-scheme')).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--flint-canvas')).toBe('#ffffff');

    // 5) Ctrl+K switches to CommandPalette overlay and can jump back to sess-1
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    });
    await waitFor(
      () =>
        useAppShellStore.getState().searchOpen &&
        Boolean(document.body.querySelector('[role="option"]')),
    );
    expect(useAppShellStore.getState().searchOpen).toBe(true);
    expect(useAppShellStore.getState().settingsOpen).toBe(false);

    const paletteSess1Btn = Array.from(document.body.querySelectorAll('[role="option"]')).find(
      b => b.textContent?.includes('首条架构会话'),
    ) as HTMLButtonElement | undefined;
    expect(paletteSess1Btn).toBeTruthy();
    await act(async () => {
      paletteSess1Btn?.click();
    });
    await waitFor(
      () =>
        !useAppShellStore.getState().searchOpen &&
        useSessionCatalogStore.getState().activeSessionId === 'sess-1',
    );
    expect(useSessionCatalogStore.getState().activeSessionId).toBe('sess-1');

    // 6) Open right readonly diff preview via workbench layout (same path as ToolCallCard onOpenPreview)
    await act(async () => {
      useWorkbenchLayoutStore.getState().openInSecondaryPane({
        kind: 'diff-preview',
        workspaceId: 'ws-demo',
        path: 'src/demo.ts',
        diffText: '@@ -1,1 +1,2 @@\n-const x = 1;\n+const x = 2;\n+const y = 3;',
      });
    });
    await waitFor(() => Boolean(container.querySelector('[data-diff-kind="add"]')));
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(true);
    expect(container.querySelector('[data-pane-id="secondary"]')).toBeTruthy();
    expect(container.querySelector('[data-diff-kind="add"]')).toBeTruthy();
    expect(container.querySelector('[data-diff-kind="del"]')).toBeTruthy();

    // 7) Ctrl+\ closes right preview slot
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '\\', ctrlKey: true }));
    });
    await waitFor(() => !useWorkbenchLayoutStore.getState().secondaryVisible);
    expect(useWorkbenchLayoutStore.getState().secondaryVisible).toBe(false);
  });

  it('switches across all ten lazy scenes via Sidebar SceneNavRail and renders Super Agent approval badge', async () => {
    useOrchestrationStore.setState({
      approvals: [
        {
          approvalId: 'appr-1',
          kind: 'merge',
          title: '合并测试变更',
          summary: '待审批任务',
          status: 'pending',
        },
      ],
    });

    await act(async () => {
      root.render(
        <AppProviders>
          <App />
        </AppProviders>,
      );
    });
    await waitFor(() => Boolean(container.querySelector('[data-scene="home"]')));

    expect(container.querySelector('[data-topbar-scene="home"]')?.textContent).toBe('首页');

    // Verify Super Agent pending approval badge renders in Sidebar SceneNavRail
    const badge = container.querySelector('[data-scene-badge="super-agent-approvals"]');
    expect(badge?.textContent).toBe('1');

    const scenes = ['assistants', 'memory', 'editor', 'git', 'terminal', 'super-agent', 'sparks', 'operations', 'chat', 'home'] as const;
    for (const sceneId of scenes) {
      const navBtn = container.querySelector<HTMLButtonElement>(`[data-scene-nav="${sceneId}"]`);
      expect(navBtn).not.toBeNull();
      await act(async () => {
        navBtn?.click();
      });
      await waitFor(() => Boolean(container.querySelector(`[data-scene="${sceneId}"]`)));
      expect(useAppShellStore.getState().activeScene).toBe(sceneId);
      expect(navBtn?.getAttribute('aria-current')).toBe('page');
      expect(container.querySelector(`[data-scene="${sceneId}"]`)).not.toBeNull();
    }
  });

  it('exposes all primary routes, executes a palette jump, switches skin and creates a scoped chat', async () => {
    vi.spyOn(daemonSdk.config, 'set').mockResolvedValue(undefined);
    const create = vi.spyOn(daemonSdk.sessions, 'create').mockResolvedValue({
      sessionId: 'from-palette', sessionName: 'New Session', agentType: 'standard', workspaceId: 'ws-demo', workspacePath: '/repo/flint',
    });
    await act(async () => root.render(<AppProviders><App /></AppProviders>));
    const open = async () => {
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })); });
      await waitFor(() => !!document.querySelector('[role="option"]'));
    };
    const choose = async (text: string) => {
      const item = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(b => b.textContent?.includes(text));
      expect(item, text).toBeTruthy();
      await act(async () => item!.click());
      expect(useAppShellStore.getState().searchOpen).toBe(false);
    };
    await open();
    for (const scene of PRIMARY_SCENES) expect(document.querySelector('[role="listbox"]')?.textContent).toContain(scene.title);
    await choose('场景 · 记忆工作台');
    await waitFor(() => !!container.querySelector('[data-scene="memory"]'));
    expect(container.querySelector('[data-topbar-scene="memory"]')?.textContent).toBe('记忆');
    await open();
    await choose('设置 · 引擎与工具');
    expect(useAppShellStore.getState()).toMatchObject({ activeScene: 'memory', activeSettingsTab: 'acp', settingsOpen: true });
    const before = useSettingsConfigStore.getState().resolvedMode;
    await open();
    await choose('切换至');
    expect(useSettingsConfigStore.getState().resolvedMode).not.toBe(before);
    await open();
    await choose('Prism');
    expect(useSettingsConfigStore.getState().skinId).toContain('prism');
    await open();
    await choose('新建会话');
    expect(create).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'ws-demo', workspacePath: '/repo/flint' });
    expect(useAppShellStore.getState().activeScene).toBe('chat');
    expect(useSessionCatalogStore.getState().activeSessionId).toBe('from-palette');
    expect(container.querySelector('#flint-sidebar')?.textContent).toContain('New Session');
  });

  it('shares live overview with the rail, routes to the correct assistant, and detaches on collapse', async () => {
    const ws = { id: 'ws-author', assistantId: 'author', name: 'Author', rootPath: '/assistants/author', kind: 'assistant' } as const;
    useWorkspaceStore.getState().upsertWorkspaceLocal(ws);
    useWorkspaceStore.setState({ assistantDirectoryStatus: 'ready' });
    const callbacks = new Set<() => void>();
    vi.spyOn(daemonSdk.events, 'listen').mockImplementation((topic, fn) => {
      if (topic !== 'flint://super-agent-updated') return () => {};
      const callback = () => fn(undefined as never);
      callbacks.add(callback);
      return () => { callbacks.delete(callback); };
    });
    let running = false;
    const read = vi.spyOn(daemonSdk.superAgent, 'getOverview').mockImplementation(async () => ({
      missions: [], workers: [], approvals: [], alerts: [], delegations: running
        ? [{ missionId: 'm-1', targetWorkspaceId: ws.id, status: 'running' }] : [],
    }));
    vi.spyOn(daemonSdk.superAgent, 'listBackgroundJobs').mockResolvedValue([]);
    vi.spyOn(daemonSdk.workspace, 'openById').mockResolvedValue(ws);
    vi.spyOn(daemonSdk.sessions, 'listPersistedPage').mockResolvedValue({ hasMore: false, sessions: [
      { sessionId: 'sub_internal', title: 'Hidden child', workspaceId: ws.id, createdAt: 1, updatedAt: 5 },
      { sessionId: 'author-chat', title: 'Existing chat', workspaceId: ws.id, createdAt: 1, updatedAt: 3 },
    ] });
    await act(async () => root.render(<AppProviders><App /></AppProviders>));
    const row = () => container.querySelector<HTMLButtonElement>('[data-assistant-workspace="ws-author"]');
    expect(row()?.textContent).toContain('无运行任务');
    await act(async () => container.querySelector<HTMLButtonElement>('[data-scene-nav="assistants"]')!.click());
    await waitFor(() => !!container.querySelector('[data-scene="assistants"]'));
    expect(callbacks.size).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
    running = true;
    await act(async () => callbacks.forEach(refresh => refresh()));
    expect(row()?.textContent).toContain('运行中');
    expect(container.querySelector('[data-scene="assistants"]')?.textContent).toContain('运行中任务：1');
    expect(read).toHaveBeenCalledTimes(2);
    act(() => useSessionCatalogStore.getState().setSessionActivity('working-offscreen', 'waiting_approval', 0, ws.id));
    expect(row()?.textContent).toContain('待审批');
    await act(async () => row()!.click());
    expect(useSessionCatalogStore.getState().activeSessionId).toBe('author-chat');
    expect(useWorkspaceStore.getState().activeWorkspaceId).toBe(ws.id);
    expect(useAppShellStore.getState().activeScene).toBe('chat');
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="折叠侧栏"]')!.click());
    expect(callbacks.size).toBe(0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true })); });
    expect(row()?.closest('#flint-sidebar')?.classList.contains('[-webkit-app-region:no-drag]')).toBe(true);
    expect(callbacks.size).toBe(1);
  });

  it('leaves internal sessions and redundant placeholders out of the rail and palette without deleting them', async () => {
    const store = useSessionCatalogStore.getState();
    const base = { workspaceId: 'ws-demo', workspacePath: '/repo/flint', createdAt: 1, updatedAt: 2 };
    for (const data of [
      { sessionId: 'sub_helper', title: 'Internal helper', pinned: true },
      { sessionId: 'child', title: 'Private child', navigationHidden: true },
      { sessionId: 'blank', title: 'New Session', turnCount: 0 },
      { sessionId: 'real', title: 'New Session', turnCount: 3 },
      { sessionId: 'draft', title: 'New Session', turnCount: 0 },
    ]) store.upsertSession({ ...base, ...data });
    useChatInteractionStore.getState().setDraftText('draft', 'unsent');
    await act(async () => root.render(<AppProviders><App /></AppProviders>));
    const listed = [...container.querySelectorAll('[data-slot="sidebar-session"]')].map(el => el.getAttribute('data-session-id'));
    expect(listed.sort()).toEqual(['draft', 'real', 'sess-1', 'sess-2']);
    expect(Object.keys(useSessionCatalogStore.getState().sessionsById)).toHaveLength(7);
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })); });
    await waitFor(() => !!document.querySelector('[role="listbox"]'));
    const options = document.querySelector('[role="group"][aria-label="会话"]');
    expect(options?.querySelectorAll('[role="option"]')).toHaveLength(4);
    expect(options?.textContent).not.toMatch(/Internal helper|Private child/);
  });

  it('does not load local memory through an unresolved or remote workspace route', async () => {
    const list = vi.spyOn(daemonSdk.memory, 'list');
    useWorkspaceStore.setState({ activeWorkspaceId: 'ssh' });
    useAppShellStore.getState().setActiveScene('memory');
    await act(async () => root.render(<AppProviders><App /></AppProviders>));
    expect(container.textContent).toContain('工作区上下文尚未就绪');
    act(() => useWorkspaceStore.getState().upsertWorkspaceLocal({ id: 'ssh', name: 'Remote', rootPath: '/work', kind: 'remote' }));
    await waitFor(() => !!container.querySelector('[data-scene="memory"]'));
    expect(container.textContent).toContain('此远程工作区不支持记忆工作台');
    expect(list).not.toHaveBeenCalled();
  });
});
