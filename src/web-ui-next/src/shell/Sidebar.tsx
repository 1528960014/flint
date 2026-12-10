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
import { memo, createContext, useCallback, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { getDesktopHostBridge } from '@/daemon-sdk';
import type { SessionLifecycleState, SessionMetadata } from '@/daemon-sdk/types/session';
import { createWorkspaceChat } from '@/domains/createWorkspaceChat';
import { isListedSession } from '@/domains/sessionVisibility';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import {
  matchesSessionWorkspace,
  useSessionCatalogStore,
} from '@/domains/stores/sessionCatalogStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { Input, Badge, Collapsible, CollapsibleTrigger, AnimatedCollapsible, Separator,
  Button,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  SidebarFrame,
} from '@/ui';
import { useIsPresent } from 'motion/react';
import { LayoutList, SpringPill } from '@/ui/motion';
import { SidebarAssistants } from './SidebarAssistants';
import { SceneNavRail } from './SceneNavRail';

const RailInteractive = createContext(true);
// A portal is not made inert by an inert ancestor in the shell DOM.
function RailMenu({ children, onOpening }: { children: ReactNode; onOpening?: () => void }) {
  const rail = useContext(RailInteractive);
  const present = useIsPresent();
  const live = rail && present;
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => { if (!live) setOpen(false); }, [live]);
  return <Menu open={live && open} onOpenChange={next => {
    if (next) onOpening?.();
    setOpen(next);
  }}>{children}</Menu>;
}

export interface SidebarProps {
  id?: string | null;
  visible?: boolean;
  interactive?: boolean;
  inSheet?: boolean;
  onNavigate?: () => void;
  onCreateSession?: () => Promise<void> | void;
}

function activityDotClass(state?: SessionLifecycleState): string | null {
  switch (state) {
    case 'streaming':
    case 'running':
      return 'bg-accent';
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
  pillId: string;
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
  pillId,
  active,
  activityState,
  unreadCount = 0,
  onSelect,
  onTogglePin,
  onArchiveToggle,
  onDelete,
}: SessionRowProps) {
  const dotClass = activityDotClass(activityState ?? session.state);
  const row = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // Focus in a Base portal is outside LayoutList's DOM snapshot. Retain
  // the owning slot, not the departing button, for an async catalog refresh.
  const origin = useRef<{ list: HTMLElement; index: number } | null>(null);
  const rememberSlot = () => {
    const item = row.current?.closest('li'), list = item?.parentElement;
    if (item && list) origin.current = { list, index: Array.from(list.children).filter(n => !n.hasAttribute('inert')).indexOf(item) };
  };
  const finalFocus = () => {
    const active = document.activeElement;
    if (active && active !== document.body && !menu.current?.contains(active) && !row.current?.contains(active)) return false;
    if (row.current?.isConnected && !row.current.closest('[inert],[hidden]')) return true;
    const slot = origin.current;
    if (!slot?.list.isConnected || slot.list.closest('[inert],[hidden]')) return false;
    const survivors = Array.from(slot.list.children).filter(node => !node.matches('[inert],[hidden]') && !node.contains(row.current));
    const item = survivors[Math.min(Math.max(0, slot.index), survivors.length - 1)];
    return item?.querySelector<HTMLElement>('[data-slot="sidebar-session"] > button') ??
      slot.list.closest('aside')?.querySelector<HTMLElement>('input[type="search"]') ?? false;
  };

  return (
    <div
      ref={row} data-slot="sidebar-session"
      data-session-id={session.sessionId}
      className={`group relative isolate flex items-center gap-1 rounded-lg px-2 py-1 text-xs transition-colors ${
        active ? 'text-text' : 'text-text-muted hover:bg-surface hover:text-text'
      }`}
    >
      <SpringPill active={active} layoutId={pillId} className="bg-selection" />
      <button
        type="button"
        aria-current={active || undefined}
        onClick={onSelect}
        className="flex min-h-6 min-w-0 flex-1 items-center gap-2 text-left cursor-pointer flint-focus"
      >
        {dotClass ? (
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
        ) : (
          <MessageSquare className="h-3.5 w-3.5 shrink-0" />
        )}
        <span className="truncate font-medium">{session.title || '未命名会话'}</span>
      </button>

      {unreadCount > 0 ? (
        <Badge tone="accent" className="tabular-nums">
          {unreadCount}
        </Badge>
      ) : null}

      <RailMenu onOpening={rememberSlot}>
        <MenuTrigger
          aria-label={`会话操作 ${session.title}`}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded opacity-0 transition-opacity hover:bg-surface-elevated group-hover:opacity-100 focus-visible:opacity-100 cursor-pointer"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </MenuTrigger>
        <MenuContent ref={menu} finalFocus={finalFocus} align="end">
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
      </RailMenu>
    </div>
  );
}

function filterSessionBucket(
  ids: readonly string[],
  sessionsById: Record<string, SessionMetadata>,
  workspacePath: string | null,
  workspaceId: string | null,
  filterText: string,
  listed: (session: SessionMetadata) => boolean,
): SessionMetadata[] {
  const q = filterText.trim().toLowerCase();
  return ids
    .map(id => sessionsById[id])
    .filter((session): session is SessionMetadata => {
      if (!session || !listed(session)) return false;
      if (!matchesSessionWorkspace(session, workspacePath, workspaceId)) {
        return false;
      }
      if (!q) return true;
      return session.title.toLowerCase().includes(q);
    });
}

// The exit animation retains the rail DOM, not its daemon subscription.
function RailAssistants({ onNavigate }: Pick<SidebarProps, 'onNavigate'>) {
  const interactive = useContext(RailInteractive);
  return <SidebarAssistants live={interactive} onNavigate={onNavigate} />;
}

export function Sidebar({ interactive = true, ...props }: SidebarProps) {
  return <RailInteractive.Provider value={interactive}><SidebarContents {...props} /></RailInteractive.Provider>;
}

const SidebarContents = memo(function SidebarContents({ onCreateSession = createWorkspaceChat, inSheet = false, onNavigate,
  id = 'flint-sidebar', visible }: SidebarProps) {
  const sessionPill = useId();
  const { sidebarOpen, sidebarWidth, setActiveScene, setSearchOpen, openSettings } =
    useAppShellStore(
      useShallow(s => ({
        sidebarOpen: visible === undefined && !inSheet && s.sidebarOpen,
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
    hasMore,
    loadMorePersisted,
    activeSessionId,
    activityBySessionId,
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
      hasMore: s.hasMore,
      loadMorePersisted: s.loadMorePersisted,
      activeSessionId: s.activeSessionId,
      activityBySessionId: s.activityBySessionId,
      selectSession: s.selectSession,
      togglePinSession: s.togglePinSession,
      archiveSession: s.archiveSession,
      unarchiveSession: s.unarchiveSession,
      deleteSession: s.deleteSession,
    })),
  );

  const [filterText, setFilterText] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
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

  // Draft content is owned by the editor. The rail only needs the transition
  // empty ↔ nonempty (for otherwise hidden new sessions), not every character.
  const listedWithoutDraft = useCallback((s: SessionMetadata) =>
    isListedSession(s, activeSessionId, undefined, activityBySessionId[s.sessionId]?.state), [activeSessionId, activityBySessionId]);
  const candidates = useMemo(() => Object.values(sessionsById).filter(s => !listedWithoutDraft(s)),
    [sessionsById, listedWithoutDraft]);
  const draftIds = useChatInteractionStore(useShallow(s => candidates.filter(row =>
    isListedSession(row, activeSessionId, s.draftsBySession[row.sessionId], activityBySessionId[row.sessionId]?.state))
    .map(row => row.sessionId)));
  const withDraft = useMemo(() => new Set(draftIds), [draftIds]);
  const listed = useCallback((s: SessionMetadata) => withDraft.has(s.sessionId) || listedWithoutDraft(s),
    [withDraft, listedWithoutDraft]);

  const pinnedSessions = useMemo(
    () => filterSessionBucket(pinnedIds, sessionsById, activeRootPath, activeWsId, filterText, listed),
    [pinnedIds, sessionsById, activeRootPath, activeWsId, filterText, listed],
  );
  const regularSessions = useMemo(
    () => filterSessionBucket(unpinnedIds, sessionsById, activeRootPath, activeWsId, filterText, listed),
    [unpinnedIds, sessionsById, activeRootPath, activeWsId, filterText, listed],
  );
  const archivedSessions = useMemo(
    () => filterSessionBucket(archivedIds, sessionsById, activeRootPath, activeWsId, filterText, listed),
    [archivedIds, sessionsById, activeRootPath, activeWsId, filterText, listed],
  );

  const reportWorkspaceError = (error: unknown) => {
    if (error instanceof Error && error.name === 'AbortError') return;
    useAppShellStore.getState().pushToast({
      tone: 'danger',
      title: '工作区操作未完成',
      description: error instanceof Error ? error.message : String(error),
    });
  };

  const openLocalFolder = async () => {
    const path = await getDesktopHostBridge()?.dialog?.open({ directory: true, multiple: false });
    if (typeof path === 'string' && path) await useWorkspaceStore.getState().openWorkspace(path);
  };

  const renderSessionList = (items: readonly SessionMetadata[], grouped = false) =>
    <LayoutList items={items} getKey={session => session.sessionId} renderItem={(session, index) => {
      const badge = activityBySessionId[session.sessionId];
      return (
        <>
        {grouped && (index === 0 || index === pinnedSessions.length) &&
          <h2 className="px-2 py-1 text-[11px] font-medium text-text-muted">{index < pinnedSessions.length ? '置顶会话' : '会话目录'}</h2>}
        <SessionRow
          pillId={sessionPill}
          session={session}
          active={session.sessionId === activeSessionId}
          activityState={badge?.state}
          unreadCount={badge?.unreadCount}
          onSelect={() => {
            onNavigate?.();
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
        /></>
      );
    }} />;

  return (
    <SidebarFrame
      id={id ?? undefined}
      className="max-w-full [-webkit-app-region:no-drag]"
      width={sidebarWidth}
      collapsed={visible === undefined ? !inSheet && !sidebarOpen : !visible}
      header={
        <div className="space-y-3 border-b-[length:var(--flint-hairline)] border-border p-3">
          <RailMenu>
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
                      void switchWorkspace(ws.id).catch(reportWorkspaceError);
                    }}
                  >
                    <FolderKanban className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                    <span className="truncate">{ws.name}</span>
                  </MenuItem>
                ))
              )}
              <MenuSeparator />
              <MenuItem disabled={!getDesktopHostBridge()?.dialog?.open} onClick={() => {
                void openLocalFolder().catch(reportWorkspaceError);
              }}>
                打开本机文件夹…
              </MenuItem>
              <MenuItem onClick={() => { onNavigate?.(); openSettings('remote'); }}>管理 SSH 工作区…</MenuItem>
              <MenuItem onClick={() => { onNavigate?.(); openSettings('devices'); }}>设备与手机配对…</MenuItem>
              {activeWsId && openedIds.includes(activeWsId) && activeWorkspace?.kind !== 'assistant' && (
                <MenuItem onClick={() => {
                  void useWorkspaceStore.getState().closeWorkspace(activeWsId).catch(reportWorkspaceError);
                }}>
                  关闭当前工作区
                </MenuItem>
              )}
            </MenuContent>
          </RailMenu>

          <SceneNavRail onNavigate={onNavigate} />
          <Separator />

          <div className="flex items-center gap-1.5">
            <Button
              variant="primary"
              size="sm"
              className="flex-1"
              onClick={() => {
                onNavigate?.();
                void onCreateSession();
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>新建会话</span>
            </Button>
          </div>

          <Input
            type="search"
            aria-label="筛选会话"
            value={filterText}
            onChange={e => setFilterText(e.target.value)}
            placeholder="筛选当前工作区会话…"
            className="h-8 bg-canvas text-xs"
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
      <div className="space-y-4 p-3">
        <RailAssistants onNavigate={onNavigate} />
        <section aria-label="会话目录" className="space-y-1">
          {renderSessionList([...pinnedSessions, ...regularSessions], true)}
          {!regularSessions.length && !pinnedSessions.length &&
            <p className="px-2 py-4 text-center text-xs text-text-muted">暂无会话，点击上方新建</p>}
        </section>

        {hasMore && <Button size="sm" variant="ghost" disabled={loadingMore} onClick={async () => {
          setLoadingMore(true);
          try { await loadMorePersisted(); } catch (error) { reportWorkspaceError(error); }
          finally { setLoadingMore(false); }
        }}>加载更多会话</Button>}

        {archivedSessions.length > 0 ? (
          <Collapsible open={showArchived} onOpenChange={setShowArchived}>
            <Separator className="mb-2" />
            <CollapsibleTrigger className="w-full px-2 text-xs text-text-muted">
              已归档 ({archivedSessions.length})
            </CollapsibleTrigger>
            <AnimatedCollapsible>{renderSessionList(archivedSessions)}</AnimatedCollapsible>
          </Collapsible>
        ) : null}
      </div>
    </SidebarFrame>
  );
});
