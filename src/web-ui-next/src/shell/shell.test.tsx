import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { TooltipProvider } from '@/ui';
import { AppShell } from './AppShell';
import {
  getSceneEntry,
  listSceneEntries,
  registerPreviewRenderer,
  registerScene,
  resetSceneRegistry,
  resolvePreviewRenderer,
} from './sceneRegistry';
import { matchGlobalShortcut } from './shortcuts';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function waitForInAct(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
    });
  }
}

describe('Shell layer, sceneRegistry and global shortcuts', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    resetSceneRegistry();
    useAppShellStore.getState().reset();
    useWorkspaceStore.getState().reset();
    useSessionCatalogStore.getState().reset();
    useWorkbenchLayoutStore.getState().reset();
    useSettingsConfigStore.getState().reset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('registers declarative scenes and preview slot renderers cleanly', () => {
    expect(listSceneEntries().map(e => e.id)).toEqual(['settings', 'search']);

    registerScene({
      id: 'chat',
      label: '对话',
      load: async () => ({ default: () => null }),
    });
    expect(getSceneEntry('chat')?.label).toBe('对话');

    const dispose = registerPreviewRenderer('file-preview', slot => (
      <div data-testid="custom-preview">{slot.resourceId}</div>
    ));
    expect(resolvePreviewRenderer('file-preview')).toBeTypeOf('function');
    dispose();
    expect(resolvePreviewRenderer('file-preview')).toBeUndefined();
  });

  it('keeps navigation and window chrome mounted when a lazy scene fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    registerScene({ id: 'editor', label: 'Editor', load: async () => { throw new Error('missing chunk'); } });
    registerScene({ id: 'git', label: 'Git', load: async () => ({ default: () => <div>git-ready</div> }) });
    useAppShellStore.getState().setActiveScene('editor');
    useAppShellStore.getState().setDaemonConnection('recovering');
    await act(async () => { root.render(<TooltipProvider><AppShell /></TooltipProvider>); });
    await waitForInAct(() => container.textContent?.includes('missing chunk') ?? false);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('missing chunk');
    // Even the connection banner must stay below the native title bar.
    expect(container.querySelector('[data-flint-shell]')?.firstElementChild?.tagName).toBe('HEADER');
    const git = container.querySelector<HTMLButtonElement>('[data-scene-nav="git"]');
    expect(git).not.toBeNull();
    await act(async () => git!.click());
    await waitForInAct(() => container.textContent?.includes('git-ready') ?? false);
    expect(container.textContent).toContain('git-ready');
    // A previous scene can finish its visual exit, but it is not an alert
    // or a focus destination in the active scene, and it must be released.
    expect(container.querySelector('[data-slot="scene-stage"] > :not([inert]) [role="alert"]')).toBeNull();
    await waitForInAct(() => !container.textContent?.includes('missing chunk'));
    expect(container.textContent).not.toContain('missing chunk');
  });

  it('keeps the keyed session and its focus through pinning, insertion and adjacent removal', async () => {
    document.documentElement.dataset.flintReducedMotion = 'reduce';
    try {
      const catalog = useSessionCatalogStore.getState();
      for (const [i, id] of ['first', 'last'].entries()) {
        catalog.upsertSession({ sessionId: id, title: id, createdAt: i, updatedAt: i });
      }
      await act(async () => root.render(<TooltipProvider><AppShell><main /></AppShell></TooltipProvider>));
      const row = (id: string) => container.querySelector<HTMLButtonElement>('[data-session-id="' + id + '"] > button');
      const first = row('first')!;
      await act(async () => { first.focus(); catalog.togglePinSession('first'); });
      expect(row('first')).toBe(first);
      expect(document.activeElement).toBe(first);
      await act(async () => catalog.upsertSession({ sessionId: 'next', title: 'Next', createdAt: 3, updatedAt: 3 }));
      expect(Array.from(container.querySelectorAll<HTMLElement>('[data-session-id]')).map(el => el.dataset.sessionId))
        .toEqual(['first', 'next', 'last']);
      const neighbor = row('next');
      // A catalog refresh can remove a row without a local menu event.
      await act(async () => useSessionCatalogStore.setState(s => {
        const sessionsById = { ...s.sessionsById }; delete sessionsById.first;
        return { sessionsById, pinnedIds: [] };
      }));
      expect(container.querySelector('[data-session-id="first"]:not([inert] *)')).toBeNull();
      expect(row('next')).toBe(neighbor);
      expect(document.activeElement).toBe(neighbor);
    } finally {
      await act(async () => { document.documentElement.removeAttribute('data-flint-reduced-motion'); });
    }
  });

  it('matches global shortcuts and ignores IME composition events', () => {
    expect(matchGlobalShortcut(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))).toBe(
      'toggle-search',
    );
    expect(matchGlobalShortcut(new KeyboardEvent('keydown', { key: ',', metaKey: true }))).toBe(
      'open-settings',
    );
    expect(matchGlobalShortcut(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true }))).toBe(
      'toggle-sidebar',
    );
    expect(matchGlobalShortcut(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }))).toBe(
      'new-session',
    );
    expect(matchGlobalShortcut(new KeyboardEvent('keydown', { key: '\\', ctrlKey: true }))).toBe(
      'close-preview',
    );

    const imeEvent = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true });
    Object.defineProperty(imeEvent, 'isComposing', { value: true });
    expect(matchGlobalShortcut(imeEvent)).toBeNull();
  });

  it('renders AppShell with Sidebar, Primary, optional RightPreviewSlot and handles Ctrl+K / Ctrl+B / Ctrl+,', async () => {
    useWorkspaceStore.getState().upsertWorkspaceLocal({
      id: 'ws-1',
      name: 'Flint Next',
      rootPath: 'C:/repo/flint',
      kind: 'project',
    });
    useSessionCatalogStore.getState().upsertSession({
      sessionId: 'sess-1',
      workspaceId: 'ws-1',
      workspacePath: 'C:/repo/flint',
      title: 'Track B Shell',
      createdAt: 1000,
      updatedAt: 2000,
    });

    await act(async () => {
      root.render(
        <TooltipProvider>
          <AppShell
            renderPreview={slot => <div data-testid="preview-body">{slot.resourceId}</div>}
          >
            <div data-testid="primary-chat">Primary Chat Area</div>
          </AppShell>
        </TooltipProvider>,
      );
    });

    expect(container.querySelector('[data-testid="primary-chat"]')?.textContent).toBe(
      'Primary Chat Area',
    );
    expect(container.textContent).toContain('Track B Shell');
    expect(container.querySelector('[data-testid="preview-body"]')).toBeNull();

    const sidebarToggle = container.querySelector('button[aria-label="折叠侧栏"]')!;
    const sidebarId = sidebarToggle.getAttribute('aria-controls')!;
    expect(sidebarToggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(sidebarId)?.tagName).toBe('ASIDE');

    // Open right read-only preview slot
    await act(async () => {
      useWorkbenchLayoutStore.getState().openInSecondaryPane({
        kind: 'file-preview',
        workspaceId: 'ws-1',
        path: 'src/shell/AppShell.tsx',
        line: 20,
      });
    });
    expect(container.querySelector('[data-testid="preview-body"]')?.textContent).toBe(
      'file:ws-1:src/shell/AppShell.tsx',
    );

    // Trigger Ctrl+B (collapse sidebar) and Ctrl+K (open command palette)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true }));
    });
    expect(useAppShellStore.getState().sidebarOpen).toBe(false);
    expect(sidebarToggle.getAttribute('aria-expanded')).toBe('false');
    const target = document.getElementById(sidebarId)!;
    expect(document.querySelectorAll('#' + sidebarId)).toHaveLength(1);
    expect(target.closest('[inert][aria-hidden=true]')).not.toBeNull();
    await waitForInAct(() => !!target.closest('[hidden]'));
    expect(target.closest('[hidden]')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }));
    });
    expect(useAppShellStore.getState().searchOpen).toBe(true);
    await waitForInAct(() =>
      Boolean(document.body.querySelector('input[aria-label="搜索会话、工作区或命令"]')),
    );

    // Trigger Ctrl+, (open Kettu settings modal)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true }));
    });
    expect(useAppShellStore.getState().settingsOpen).toBe(true);
    expect(useAppShellStore.getState().searchOpen).toBe(false);
    await waitForInAct(() => Boolean(document.body.textContent?.includes('外观与皮肤')));
  });
});
