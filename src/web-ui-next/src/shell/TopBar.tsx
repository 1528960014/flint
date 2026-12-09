import {
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  Search,
  Settings,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { SceneId } from '@/domains/contracts/navigation';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { Button, Tooltip } from '@/ui';

const SCENE_LABELS: Readonly<Record<SceneId, string>> = {
  chat: '对话',
  editor: '编辑器',
  git: 'Git',
  terminal: '终端',
  'super-agent': 'Super Agent',
  sparks: 'Sparks',
  settings: '设置',
  search: '全局搜索',
};

export interface TopBarProps {
  rightSlot?: ReactNode;
}

export function TopBar({ rightSlot }: TopBarProps) {
  const { sidebarOpen, activeScene, toggleSidebar, setSearchOpen, openSettings } =
    useAppShellStore(
      useShallow(s => ({
        sidebarOpen: s.sidebarOpen,
        activeScene: s.activeScene,
        toggleSidebar: s.toggleSidebar,
        setSearchOpen: s.setSearchOpen,
        openSettings: s.openSettings,
      })),
    );

  const activeWorkspace = useWorkspaceStore(selectActiveWorkspace);
  const { activeSessionId, sessionsById } = useSessionCatalogStore(
    useShallow(s => ({
      activeSessionId: s.activeSessionId,
      sessionsById: s.sessionsById,
    })),
  );
  const { secondaryVisible, closeSecondaryPane } = useWorkbenchLayoutStore(
    useShallow(s => ({
      secondaryVisible: s.secondaryVisible,
      closeSecondaryPane: s.closeSecondaryPane,
    })),
  );

  const activeSession = activeSessionId ? sessionsById[activeSessionId] : undefined;

  return (
    <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b-[length:var(--flint-hairline)] border-border bg-sidebar px-3 select-none">
      <div className="flex min-w-0 items-center gap-2">
        <Tooltip content={sidebarOpen ? '折叠侧栏 (Ctrl+B)' : '展开侧栏 (Ctrl+B)'} side="bottom">
          <Button
            variant="ghost"
            size="icon"
            aria-label={sidebarOpen ? '折叠侧栏' : '展开侧栏'}
            onClick={toggleSidebar}
            className="h-7 w-7"
          >
            {sidebarOpen ? (
              <PanelLeftClose className="h-4 w-4" />
            ) : (
              <PanelLeft className="h-4 w-4" />
            )}
          </Button>
        </Tooltip>

        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          <span className="truncate font-medium text-text">
            {activeWorkspace?.name ?? 'Flint'}
          </span>
          {activeScene === 'chat' && activeSession ? (
            <>
              <span className="text-text-muted">/</span>
              <span className="truncate text-text-muted">{activeSession.title || '未命名会话'}</span>
            </>
          ) : (
            <span
              data-topbar-scene={activeScene}
              className="rounded bg-surface px-1.5 py-0.5 text-[11px] font-medium text-text-muted"
            >
              {SCENE_LABELS[activeScene] ?? activeScene}
            </span>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          aria-label="打开全局搜索"
          onClick={() => setSearchOpen(true)}
          className="inline-flex h-7 items-center gap-2 rounded-lg border border-border bg-surface px-2.5 text-xs text-text-muted transition-colors hover:border-border-strong hover:text-text cursor-pointer"
        >
          <Search className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">快速搜索…</span>
          <kbd className="rounded border border-border bg-canvas px-1 font-mono text-[10px]">
            Ctrl+K
          </kbd>
        </button>

        {secondaryVisible ? (
          <Tooltip content="关闭右侧预览槽位 (Ctrl+\)" side="bottom">
            <Button
              variant="secondary"
              size="icon"
              aria-label="关闭右侧预览槽位"
              onClick={closeSecondaryPane}
              className="h-7 w-7"
            >
              <PanelRight className="h-3.5 w-3.5 text-accent" />
            </Button>
          </Tooltip>
        ) : null}

        {rightSlot}

        <Tooltip content="设置 (Ctrl+,)" side="bottom">
          <Button
            variant="ghost"
            size="icon"
            aria-label="打开设置"
            onClick={() => openSettings()}
            className="h-7 w-7"
          >
            <Settings className="h-4 w-4" />
          </Button>
        </Tooltip>
      </div>
    </header>
  );
}
