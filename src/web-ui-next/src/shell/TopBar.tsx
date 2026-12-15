import {
  Copy,
  Minimize,
  Minus,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  Search,
  Settings,
  Square,
  X,
} from 'lucide-react';
import type { ReactNode, Ref } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { PRIMARY_SCENES } from '@/domains/contracts/primaryScenes';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { Badge, Kbd, Separator, Button, cn, Dialog, DialogContent, DialogDescription, DialogTitle, Tooltip } from '@/ui';
import { useWindowLifecycle } from './useWindowLifecycle';

export interface TopBarProps {
  rightSlot?: ReactNode;
  sidebarExpanded?: boolean;
  sidebarPeeking?: boolean;
  sidebarToggleRef?: Ref<HTMLButtonElement>;
  onToggleSidebar?: () => void;
  onRevealPreview?: () => void;
}

function CaptionButton({ label, onClick, children, close }: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  close?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn('h-full w-11 rounded-none', close && 'hover:bg-danger/10 hover:text-danger')}
    >
      {children}
    </Button>
  );
}

export function TopBar({ rightSlot, sidebarExpanded, sidebarPeeking, sidebarToggleRef, onToggleSidebar, onRevealPreview }: TopBarProps) {
  const { platform, control, chooseCloseAction } = useWindowLifecycle();
  const showCaptionButtons = platform === 'win32' || platform === 'linux';
  const {
    sidebarOpen, activeScene, windowMaximized, windowFullscreen,
    toggleSidebar, setSearchOpen, openSettings,
  } = useAppShellStore(
    useShallow(s => ({
      sidebarOpen: s.sidebarOpen,
      windowMaximized: s.windowMaximized,
      windowFullscreen: s.windowFullscreen,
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

  const expanded = sidebarExpanded ?? sidebarOpen;
  const activeSession = activeSessionId ? sessionsById[activeSessionId] : undefined;

  return (
    <header
      className={cn(
        'flex h-11 shrink-0 items-center justify-between gap-3 border-b-[length:var(--flint-hairline)] border-[var(--flint-chrome-border)] bg-transparent px-3 select-none',
        platform && '[-webkit-app-region:drag]',
        // Electron hiddenInset draws the real traffic lights at (14, 14).
        platform === 'darwin' && !windowFullscreen && 'pl-20',
        showCaptionButtons && 'pr-0',
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Tooltip content={sidebarPeeking ? '固定侧栏 (Ctrl+B)' : expanded ? '折叠侧栏 (Ctrl+B)' : '展开侧栏 (Ctrl+B)'} side="bottom">
          <Button
            variant="ghost"
            size="icon"
            ref={sidebarToggleRef}
            aria-label={sidebarPeeking ? '固定侧栏' : expanded ? '折叠侧栏' : '展开侧栏'}
            aria-controls="flint-sidebar"
            aria-expanded={expanded || !!sidebarPeeking}
            onClick={onToggleSidebar ?? toggleSidebar}
            className="size-7 shrink-0 rounded-md border-0 [-webkit-app-region:no-drag]"
          >
            {expanded ? (
              <PanelLeftClose className="h-4 w-4" />
            ) : (
              <PanelLeft className="h-4 w-4" />
            )}
          </Button>
        </Tooltip>

        <div className="flex min-w-0 items-center gap-2 text-control">
          <span className="truncate font-semibold tracking-[-0.01em] text-text">
            {activeWorkspace?.name ?? 'Flint'}
          </span>
          {activeScene === 'chat' && activeSession ? (
            <>
              <Separator orientation="vertical" className="h-3.5" />
              <span className="truncate text-label text-text-muted">{activeSession.title || '未命名会话'}</span>
            </>
          ) : (
            <Badge
              data-topbar-scene={activeScene}
              className="shrink-0"
            >
              {PRIMARY_SCENES.find(scene => scene.id === activeScene)?.label}
            </Badge>
          )}
        </div>
      </div>

      <div className="flex h-full shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
        <Button size="sm" variant="ghost"
          aria-keyshortcuts="Control+k Meta+k"
          data-shell-entry="search" aria-label="打开全局搜索"
          onClick={() => setSearchOpen(true)}
          faceClassName="border-[length:var(--flint-hairline)] border-border bg-surface-elevated/75 group-enabled/button:group-hover/button:border-control-hover group-enabled/button:group-hover/button:bg-surface-elevated"
          className="h-7 gap-2 rounded-lg"
        >
          <Search className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">快速搜索…</span>
          <Kbd>{platform === 'darwin' ? '⌘ K' : 'Ctrl+K'}</Kbd>
        </Button>

        {secondaryVisible ? (
          <Tooltip content={onRevealPreview ? '查看只读预览' : '关闭右侧预览槽位'} side="bottom">
            <Button
              variant="ghost"
              size="icon"
              data-preview-toggle
              aria-label={onRevealPreview ? '查看只读预览' : '关闭右侧预览槽位'}
              onClick={onRevealPreview ?? closeSecondaryPane}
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
            data-shell-entry="settings" aria-label="打开设置"
            onClick={() => openSettings()}
            className="h-7 w-7"
          >
            <Settings className="h-4 w-4" />
          </Button>
        </Tooltip>

        {showCaptionButtons && (
          <div role="group" aria-label="窗口控件" className="ml-1 flex h-full items-center">
            <CaptionButton label="最小化窗口" onClick={() => void control('minimize')}>
              <Minus size={14} />
            </CaptionButton>
            {windowFullscreen ? (
              <CaptionButton label="退出全屏" onClick={() => void control('exitFullscreen')}>
                <Minimize size={14} />
              </CaptionButton>
            ) : (
              <CaptionButton
                label={windowMaximized ? '还原窗口' : '最大化窗口'}
                onClick={() => void control('toggleMaximize')}
              >
                {windowMaximized ? <Copy size={14} /> : <Square size={14} />}
              </CaptionButton>
            )}
            <CaptionButton label="关闭窗口" close onClick={() => void control('close')}>
              <X size={16} />
            </CaptionButton>
          </div>
        )}
      </div>

      {chooseCloseAction && (
        <Dialog open onOpenChange={open => { if (!open) chooseCloseAction(null); }}>
          <DialogContent className="max-w-md p-5">
            <DialogTitle>关闭 Flint 窗口</DialogTitle>
            <DialogDescription className="mt-2">要将 Flint 最小化到托盘，还是退出应用？</DialogDescription>
            <div className="mt-4 flex justify-end gap-2">
              <Button size="sm" onClick={() => chooseCloseAction(null)}>取消</Button>
              <Button size="sm" onClick={() => chooseCloseAction('hide')}>最小化到托盘</Button>
              <Button size="sm" variant="danger" onClick={() => chooseCloseAction('quit')}>退出应用</Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </header>
  );
}
