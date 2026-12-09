import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { resetSceneRegistry } from '@/shell';
import { FLINT_PAPER_ID } from '@/tokens';
import { App } from './App';
import { AppProviders } from './AppProviders';
import { initializeNextAppBootstrap } from './bootstrap';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
    });
  }
}

describe('Phase 2B App full assembly integration', () => {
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
  });

  it('mounts real AppShell + Sidebar + ChatScene, isolates drafts across sessions, handles shortcuts/Settings/CommandPalette, and toggles right readonly preview', async () => {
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
    expect(document.documentElement.style.getPropertyValue('--flint-canvas')).toBe('#f8f7f4');

    // 5) Ctrl+K switches to CommandPalette overlay and can jump back to sess-1
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    });
    await waitFor(
      () =>
        useAppShellStore.getState().searchOpen &&
        Boolean(document.body.querySelector('button[role="option"]')),
    );
    expect(useAppShellStore.getState().searchOpen).toBe(true);
    expect(useAppShellStore.getState().settingsOpen).toBe(false);

    const paletteSess1Btn = Array.from(document.body.querySelectorAll('button[role="option"]')).find(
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

  it('switches across all 6 lazy scenes via Sidebar SceneNavRail and renders Super Agent approval badge', async () => {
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
    await waitFor(() => Boolean(container.querySelector('[data-scene="chat"]')));

    // Verify Super Agent pending approval badge renders in Sidebar SceneNavRail
    const badge = container.querySelector('[data-scene-badge="super-agent-approvals"]');
    expect(badge?.textContent).toBe('1');

    // Cycle through all 5 new scenes and back to chat via Sidebar navigation buttons
    const scenes = ['editor', 'git', 'terminal', 'super-agent', 'sparks', 'chat'] as const;
    for (const sceneId of scenes) {
      const navBtn = container.querySelector<HTMLButtonElement>(`[data-scene-nav="${sceneId}"]`);
      expect(navBtn).not.toBeNull();
      await act(async () => {
        navBtn?.click();
      });
      await waitFor(() => Boolean(container.querySelector(`[data-scene="${sceneId}"]`)));
      expect(useAppShellStore.getState().activeScene).toBe(sceneId);
      expect(container.querySelector(`[data-scene="${sceneId}"]`)).not.toBeNull();
    }
  });
});
