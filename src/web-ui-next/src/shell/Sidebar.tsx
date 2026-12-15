import { Plus, Search, Settings } from 'lucide-react';
import { memo, useCallback, useContext, useId, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { SessionMetadata } from '@/daemon-sdk/types/session';
import { createWorkspaceChat } from '@/domains/createWorkspaceChat';
import { isListedSession } from '@/domains/sessionVisibility';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import {
  AnimatedCollapsible,
  Button,
  Collapsible,
  CollapsibleTrigger,
  Input,
  Separator,
  SidebarFrame,
} from '@/ui';
import { LayoutList } from '@/ui/motion';
import { SceneNavRail } from './SceneNavRail';
import { SidebarAssistants } from './SidebarAssistants';
import { filterSessionBucket, RailInteractive } from './sidebarUtils';
import { SidebarSessionRow } from './SidebarSessionRow';
import { SidebarWorkspaceMenu } from './SidebarWorkspaceMenu';

export interface SidebarProps {
  id?: string | null;
  visible?: boolean;
  interactive?: boolean;
  inSheet?: boolean;
  onNavigate?: () => void;
  onCreateSession?: () => Promise<void> | void;
}

// The exit animation retains the rail DOM, not its daemon subscription.
function RailAssistants({ onNavigate }: Pick<SidebarProps, 'onNavigate'>) {
  const interactive = useContext(RailInteractive);
  return <SidebarAssistants live={interactive} onNavigate={onNavigate} />;
}

export function Sidebar({ interactive = true, ...props }: SidebarProps) {
  return (
    <RailInteractive.Provider value={interactive}>
      <SidebarContents {...props} />
    </RailInteractive.Provider>
  );
}

const SidebarContents = memo(function SidebarContents({
  onCreateSession = createWorkspaceChat,
  inSheet = false,
  onNavigate,
  id = 'flint-sidebar',
  visible,
}: SidebarProps) {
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
      .map(wsId => workspacesById[wsId])
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const seen = new Set(opened.map(ws => ws.id));
    const extras = assistantWorkspaces.filter(ws => !seen.has(ws.id));
    return [...opened, ...extras];
  }, [openedIds, workspacesById, assistantWorkspaces]);

  const activeRootPath = activeWorkspace?.rootPath ?? null;
  const activeWsId = activeWorkspace?.id ?? null;

  // Draft content is owned by the editor. The rail only needs the transition
  // empty ↔ nonempty (for otherwise hidden new sessions), not every character.
  const listedWithoutDraft = useCallback(
    (s: SessionMetadata) =>
      isListedSession(s, activeSessionId, undefined, activityBySessionId[s.sessionId]?.state),
    [activeSessionId, activityBySessionId],
  );
  const candidates = useMemo(
    () => Object.values(sessionsById).filter(s => !listedWithoutDraft(s)),
    [sessionsById, listedWithoutDraft],
  );
  const draftIds = useChatInteractionStore(
    useShallow(s =>
      candidates
        .filter(row =>
          isListedSession(row, activeSessionId, s.draftsBySession[row.sessionId], activityBySessionId[row.sessionId]?.state),
        )
        .map(row => row.sessionId),
    ),
  );
  const withDraft = useMemo(() => new Set(draftIds), [draftIds]);
  const listed = useCallback(
    (s: SessionMetadata) => withDraft.has(s.sessionId) || listedWithoutDraft(s),
    [withDraft, listedWithoutDraft],
  );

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

  const reportWorkspaceError = useCallback((error: unknown) => {
    if (error instanceof Error && error.name === 'AbortError') return;
    useAppShellStore.getState().pushToast({
      tone: 'danger',
      title: '工作区操作未完成',
      description: error instanceof Error ? error.message : String(error),
    });
  }, []);

  const renderSessionList = (items: readonly SessionMetadata[], grouped = false) => (
    <LayoutList
      items={items}
      getKey={session => session.sessionId}
      renderItem={(session, index) => {
        const badge = activityBySessionId[session.sessionId];
        return (
          <>
            {grouped && (index === 0 || index === pinnedSessions.length) && (
              <h2 className="px-2 pb-0.5 pt-1 text-meta font-medium tracking-[0.04em] text-text-muted">
                {index < pinnedSessions.length ? '置顶会话' : '会话目录'}
              </h2>
            )}
            <SidebarSessionRow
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
            />
          </>
        );
      }}
    />
  );

  return (
    <SidebarFrame
      id={id ?? undefined}
      className="max-w-full border-r-[length:var(--flint-hairline)] border-[var(--flint-chrome-border)] bg-transparent [-webkit-app-region:no-drag]"
      width={sidebarWidth}
      collapsed={visible === undefined ? !inSheet && !sidebarOpen : !visible}
      header={
        <div className="space-y-2.5 border-b-[length:var(--flint-hairline)] border-border px-3 pb-3 pt-2.5">
          <SidebarWorkspaceMenu
            activeWorkspace={activeWorkspace}
            workspaceChoices={workspaceChoices}
            openedIds={openedIds}
            onSwitchWorkspace={switchWorkspace}
            onOpenSettings={openSettings}
            onNavigate={onNavigate}
            onReportError={reportWorkspaceError}
          />

          <SceneNavRail onNavigate={onNavigate} />
          <Separator />

          <div className="flex items-center gap-1.5">
            <Button
              variant="primary"
              size="sm"
              className="h-8 flex-1 rounded-lg"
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
            className="h-8 bg-surface-elevated/75 text-label"
          />
        </div>
      }
      footer={
        <div className="flex items-center justify-between gap-1.5 px-2.5 py-2">
          <Button
            variant="ghost"
            size="sm"
            className="flex-1 justify-start text-label"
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
      <div className="space-y-4 px-2.5 py-3">
        <RailAssistants onNavigate={onNavigate} />
        <section aria-label="会话目录" className="space-y-0.5">
          {renderSessionList([...pinnedSessions, ...regularSessions], true)}
          {!regularSessions.length && !pinnedSessions.length && (
            <p className="px-2 py-4 text-center text-xs text-text-muted">暂无会话，点击上方新建</p>
          )}
        </section>

        {hasMore && (
          <Button
            size="sm"
            variant="ghost"
            disabled={loadingMore}
            className="w-full justify-center"
            onClick={async () => {
              setLoadingMore(true);
              try {
                await loadMorePersisted();
              } catch (error) {
                reportWorkspaceError(error);
              } finally {
                setLoadingMore(false);
              }
            }}
          >
            加载更多会话
          </Button>
        )}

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
