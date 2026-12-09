import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  FolderKanban,
  MessageSquare,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Trash2,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { SessionLifecycleState, SessionMetadata } from '@/daemon-sdk/types/session';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import {
  matchesSessionWorkspace,
  useSessionCatalogStore,
} from '@/domains/stores/sessionCatalogStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import {
  Button,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  SidebarFrame,
} from '@/ui';
import { SceneNavRail } from './SceneNavRail';

export interface SidebarProps {
  onCreateSession?: () => Promise<void> | void;
}

function activityDotClass(state?: SessionLifecycleState): string | null {
  switch (state) {
    case 'streaming':
    case 'running':
      return 'bg-accent animate-pulse';
    case 'waiting_approval':
    case 'waiting_question':
      return 'bg-warning';
    case 'error':
      return 'bg-danger';
    default:
      return null;
  }
}

interface SessionRowProps {
  session: SessionMetadata;
  active: boolean;
  activityState?: SessionLifecycleState;
  unreadCount?: number;
  onSelect: () => void;
  onTogglePin: () => void;
  onArchiveToggle: () => void;
  onDelete: () => void;
}

function SessionRow({
  session,
  active,
  activityState,
  unreadCount = 0,
  onSelect,
  onTogglePin,
  onArchiveToggle,
  onDelete,
}: SessionRowProps) {
  const dotClass = activityDotClass(activityState ?? session.state);

  return (
    <div
      className={`group flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs transition-colors ${
        active ? 'bg-selection text-text' : 'text-text-muted hover:bg-surface hover:text-text'
      }`}
    >
      <button
        type="button"
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer focus-visible:outline-none"
      >
        {dotClass ? (
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
        ) : (
          <MessageSquare className="h-3.5 w-3.5 shrink-0 opacity-70" />
        )}
        <span className="truncate font-medium">{session.title || '未命名会话'}</span>
      </button>

      {unreadCount > 0 ? (
        <span className="rounded-full bg-accent px-1.5 text-[10px] font-semibold text-accent-fg">
          {unreadCount}
        </span>
      ) : null}

      <Menu>
        <MenuTrigger
          aria-label={`会话操作 ${session.title}`}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded opacity-0 transition-opacity hover:bg-surface-elevated group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </MenuTrigger>
        <MenuContent align="end">
          {!session.archived ? (
            <MenuItem onClick={onTogglePin}>
              {session.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
              <span>{session.pinned ? '取消置顶' : '置顶会话'}</span>
            </MenuItem>
          ) : null}
          <MenuItem onClick={onArchiveToggle}>
            {session.archived ? (
              <ArchiveRestore className="h-3.5 w-3.5" />
            ) : (
              <Archive className="h-3.5 w-3.5" />
            )}
            <span>{session.archived ? '取消归档' : '归档会话'}</span>
          </MenuItem>
          <MenuSeparator />
          <MenuItem onClick={onDelete} className="text-danger">
            <Trash2 className="h-3.5 w-3.5" />
            <span>删除会话</span>
          </MenuItem>
        </MenuContent>
      </Menu>
    </div>
  );
}

function filterSessionBucket(
  ids: readonly string[],
  sessionsById: Record<string, SessionMetadata>,
  workspacePath: string | null,
  workspaceId: string | null,
  filterText: string,
): SessionMetadata[] {
  const q = filterText.trim().toLowerCase();
  return ids
    .map(id => sessionsById[id])
    .filter((session): session is SessionMetadata => {
      if (!session) return false;
      if (!matchesSessionWorkspace(session, workspacePath, workspaceId)) {
        return false;
      }
      if (!q) return true;
      return session.title.toLowerCase().includes(q);
    });
}

export function Sidebar({ onCreateSession }: SidebarProps) {
  const { sidebarOpen, sidebarWidth, setActiveScene, setSearchOpen, openSettings } =
    useAppShellStore(
      useShallow(s => ({
        sidebarOpen: s.sidebarOpen,
        sidebarWidth: s.sidebarWidth,
        setActiveScene: s.setActiveScene,
        setSearchOpen: s.setSearchOpen,
        openSettings: s.openSettings,
      })),
    );

  const activeWorkspace = useWorkspaceStore(selectActiveWorkspace);
  const { workspacesById, openedIds, assistantWorkspaces, switchWorkspace } = useWorkspaceStore(
    useShallow(s => ({
      workspacesById: s.workspacesById,
      openedIds: s.openedIds,
      assistantWorkspaces: s.assistantWorkspaces,
      switchWorkspace: s.switchWorkspace,
    })),
  );

  const {
    sessionsById,
    pinnedIds,
    unpinnedIds,
    archivedIds,
    activeSessionId,
    activityBySessionId,
    createSession,
    selectSession,
    togglePinSession,
    archiveSession,
    unarchiveSession,
    deleteSession,
  } = useSessionCatalogStore(
    useShallow(s => ({
      sessionsById: s.sessionsById,
      pinnedIds: s.pinnedIds,
      unpinnedIds: s.unpinnedIds,
      archivedIds: s.archivedIds,
      activeSessionId: s.activeSessionId,
      activityBySessionId: s.activityBySessionId,
      createSession: s.createSession,
      selectSession: s.selectSession,
      togglePinSession: s.togglePinSession,
      archiveSession: s.archiveSession,
      unarchiveSession: s.unarchiveSession,
      deleteSession: s.deleteSession,
    })),
  );

  const [filterText, setFilterText] = useState('');
  const [showArchived, setShowArchived] = useState(false);

  const workspaceChoices = useMemo(() => {
    const opened = openedIds
      .map(id => workspacesById[id])
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const seen = new Set(opened.map(ws => ws.id));
    const extras = assistantWorkspaces.filter(ws => !seen.has(ws.id));
    return [...opened, ...extras];
  }, [openedIds, workspacesById, assistantWorkspaces]);

  const activeRootPath = activeWorkspace?.rootPath ?? null;
  const activeWsId = activeWorkspace?.id ?? null;

  const pinnedSessions = useMemo(
    () => filterSessionBucket(pinnedIds, sessionsById, activeRootPath, activeWsId, filterText),
    [pinnedIds, sessionsById, activeRootPath, activeWsId, filterText],
  );
  const regularSessions = useMemo(
    () => filterSessionBucket(unpinnedIds, sessionsById, activeRootPath, activeWsId, filterText),
    [unpinnedIds, sessionsById, activeRootPath, activeWsId, filterText],
  );
  const archivedSessions = useMemo(
    () => filterSessionBucket(archivedIds, sessionsById, activeRootPath, activeWsId, filterText),
    [archivedIds, sessionsById, activeRootPath, activeWsId, filterText],
  );

  const handleNewSession = async () => {
    if (onCreateSession) {
      await onCreateSession();
      return;
    }
    await createSession({ workspacePath: activeWorkspace?.rootPath }).catch(() => undefined);
  };

  const renderSessionList = (items: readonly SessionMetadata[]) =>
    items.map(session => {
      const badge = activityBySessionId[session.sessionId];
      return (
        <SessionRow
          key={session.sessionId}
          session={session}
          active={session.sessionId === activeSessionId}
          activityState={badge?.state}
          unreadCount={badge?.unreadCount}
          onSelect={() => {
            selectSession(session.sessionId);
            setActiveScene('chat');
          }}
          onTogglePin={() => togglePinSession(session.sessionId)}
          onArchiveToggle={() => {
            if (session.archived) {
              void unarchiveSession(session.sessionId).catch(() => undefined);
            } else {
              void archiveSession(session.sessionId).catch(() => undefined);
            }
          }}
          onDelete={() => {
            void deleteSession(session.sessionId).catch(() => undefined);
          }}
        />
      );
    });

  return (
    <SidebarFrame
      width={sidebarWidth}
      collapsed={!sidebarOpen}
      header={
        <div className="space-y-2 border-b-[length:var(--flint-hairline)] border-border p-2.5">
          <Menu>
            <MenuTrigger
              aria-label="切换工作区"
              className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-left text-xs font-medium text-text hover:border-border-strong cursor-pointer"
            >
              <span className="flex min-w-0 items-center gap-2">
                <FolderKanban className="h-3.5 w-3.5 shrink-0 text-accent" />
                <span className="truncate">{activeWorkspace?.name ?? '选择工作区'}</span>
              </span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-text-muted" />
            </MenuTrigger>
            <MenuContent className="w-56">
              {workspaceChoices.length === 0 ? (
                <MenuItem disabled>暂无已打开工作区</MenuItem>
              ) : (
                workspaceChoices.map(ws => (
                  <MenuItem
                    key={ws.id}
                    onClick={() => {
                      void switchWorkspace(ws.id).catch(() => undefined);
                    }}
                  >
                    <FolderKanban className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                    <span className="truncate">{ws.name}</span>
                  </MenuItem>
                ))
              )}
            </MenuContent>
          </Menu>

          <SceneNavRail />

          <div className="flex items-center gap-1.5">
            <Button
              variant="primary"
              size="sm"
              className="flex-1"
              onClick={() => {
                void handleNewSession();
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建会话</span>
            </Button>
          </div>

          <input
            type="text"
            aria-label="筛选会话"
            value={filterText}
            onChange={e => setFilterText(e.target.value)}
            placeholder="筛选当前工作区会话…"
            className="h-7 w-full rounded-lg border border-border bg-canvas px-2.5 text-xs text-text placeholder:text-text-muted/70 outline-none focus-visible:border-border-strong"
          />
        </div>
      }
      footer={
        <div className="flex items-center justify-between gap-1.5 p-2">
          <Button
            variant="ghost"
            size="sm"
            className="flex-1 justify-start text-xs"
            onClick={() => setSearchOpen(true)}
          >
            <Search className="h-3.5 w-3.5" />
            <span>搜索 (Ctrl+K)</span>
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="设置"
            onClick={() => openSettings()}
            className="h-7 w-7"
          >
            <Settings className="h-3.5 w-3.5" />
          </Button>
        </div>
      }
    >
      <div className="space-y-4 p-2">
        {pinnedSessions.length > 0 ? (
          <section className="space-y-1">
            <div className="px-2 text-[11px] font-medium text-text-muted">置顶会话</div>
            {renderSessionList(pinnedSessions)}
          </section>
        ) : null}

        <section className="space-y-1">
          <div className="px-2 text-[11px] font-medium text-text-muted">会话目录</div>
          {regularSessions.length > 0 ? (
            renderSessionList(regularSessions)
          ) : pinnedSessions.length === 0 ? (
            <p className="px-2 py-4 text-center text-xs text-text-muted">暂无会话，点击上方新建</p>
          ) : null}
        </section>

        {archivedSessions.length > 0 ? (
          <section className="space-y-1 border-t border-border pt-2">
            <button
              type="button"
              onClick={() => setShowArchived(prev => !prev)}
              className="flex w-full items-center justify-between px-2 py-1 text-[11px] font-medium text-text-muted hover:text-text cursor-pointer"
            >
              <span>已归档 ({archivedSessions.length})</span>
              <ChevronDown
                className={`h-3 w-3 transition-transform ${showArchived ? 'rotate-180' : ''}`}
              />
            </button>
            {showArchived ? renderSessionList(archivedSessions) : null}
          </section>
        ) : null}
      </div>
    </SidebarFrame>
  );
}
