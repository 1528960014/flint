import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { buildPaletteCatalog, filterPaletteItems } from './commandCatalog';
import { CommandPalette } from './CommandPalette';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('Ctrl+K CommandPalette & commandCatalog', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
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

  it('builds and filters sessions, workspaces, settings, and commands', () => {
    const items = buildPaletteCatalog({
      sessions: [
        {
          sessionId: 's-1',
          title: 'Refactor Daemon RPC',
          createdAt: 1,
          updatedAt: 2,
          pinned: true,
        },
      ],
      workspaces: [
        { id: 'w-1', name: 'Flint Monorepo', rootPath: 'C:/flint' },
      ],
      activeSessionId: null,
      activeWorkspaceId: 'w-1',
      secondaryVisible: true,
      resolvedMode: 'dark',
    });

    expect(filterPaletteItems(items, 'Refactor')[0]?.id).toBe('session:s-1');
    expect(filterPaletteItems(items, 'Flint Monorepo')[0]?.id).toBe('workspace:w-1');
    expect(filterPaletteItems(items, 'Monaco')[0]?.id).toBe('scene:editor');
    expect(filterPaletteItems(items, 'Worktree')[0]?.id).toBe('scene:git');
    expect(filterPaletteItems(items, 'xterm')[0]?.id).toBe('scene:terminal');
    expect(filterPaletteItems(items, 'Super Agent')[0]?.id).toBe('scene:super-agent');
    expect(filterPaletteItems(items, 'Sparks')[0]?.id).toBe('scene:sparks');
    expect(filterPaletteItems(items, '快捷键')[0]?.id).toBe('settings:shortcuts');
    expect(filterPaletteItems(items, '关闭右侧')[0]?.id).toBe('command:close-preview');
  });

  it('supports keyboard ArrowDown/Enter selection to jump to a session and closes palette', async () => {
    useSessionCatalogStore.getState().upsertSession({
      sessionId: 'sess-alpha',
      title: 'Alpha Session',
      createdAt: 100,
      updatedAt: 200,
    });
    useSessionCatalogStore.getState().upsertSession({
      sessionId: 'sess-beta',
      title: 'Beta Session',
      createdAt: 100,
      updatedAt: 300,
    });
    useAppShellStore.getState().setSearchOpen(true);

    await act(async () => {
      root.render(<CommandPalette />);
    });

    const input = document.body.querySelector<HTMLInputElement>(
      'input[aria-label="搜索会话、工作区或命令"]',
    );
    expect(input).not.toBeNull();

    // First option is Beta Session (newest), ArrowDown selects Alpha Session, Enter executes it
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(useSessionCatalogStore.getState().activeSessionId).toBe('sess-alpha');
    expect(useAppShellStore.getState().searchOpen).toBe(false);
  });
});
