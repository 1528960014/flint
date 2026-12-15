import {
  Command as CommandIcon,
  Compass,
  FolderKanban,
  MessageSquare,
  Pin,
  Search,
  Settings,
} from 'lucide-react';
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { createWorkspaceChat } from '@/domains/createWorkspaceChat';
import { isListedSession } from '@/domains/sessionVisibility';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { sessionInSearchScope } from '@/domains/sessionContentSearch';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { FLINT_OBSIDIAN_ID, FLINT_PAPER_ID, spaceThemeStyle } from '@/tokens';
import { Button, EmptyState, ErrorCard, Skeleton, Dialog, DialogContent, DialogDescription, DialogTitle, Command, CommandEmpty, CommandInput, CommandItem, CommandList, Kbd, Separator } from '@/ui';
import {
  buildPaletteCatalog,
  CATEGORY_LABELS,
  contentHitItems,
  filterPaletteItems,
  type PaletteCommandItem,
  type PaletteItemCategory,
} from './commandCatalog';
import { literalMatch, MatchText } from './MatchText';
import { useSessionContentSearch } from './useSessionContentSearch';

const CATEGORY_ORDER: readonly PaletteItemCategory[] = [
  'session',
  'workspace',
  'scene',
  'command',
  'settings',
  'content',
];

function renderCategoryIcon(category: PaletteItemCategory): ReactNode {
  switch (category) {
    case 'content':
      return <Search className="h-3.5 w-3.5 text-accent" />;
    case 'session':
      return <MessageSquare className="h-3.5 w-3.5 text-text-muted" />;
    case 'workspace':
      return <FolderKanban className="h-3.5 w-3.5 text-text-muted" />;
    case 'scene':
      return <Compass className="h-3.5 w-3.5 text-accent" />;
    case 'settings':
      return <Settings className="h-3.5 w-3.5 text-text-muted" />;
    case 'command':
      return <CommandIcon className="h-3.5 w-3.5 text-accent" />;
  }
}

const asEntry = (item: PaletteCommandItem) => ({ ...item, label:item.title });
const ResultRow = memo(function ResultRow({ item, pattern }: {
  item: ReturnType<typeof asEntry>; pattern: RegExp | null;
}) {
  return <CommandItem entry={item} data-command-id={item.id}
    className="relative gap-3 py-2 ps-3 data-[highlighted]:before:absolute data-[highlighted]:before:inset-y-2 data-[highlighted]:before:start-0 data-[highlighted]:before:w-0.5 data-[highlighted]:before:rounded-full data-[highlighted]:before:bg-focus">
    {renderCategoryIcon(item.category)}
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-1.5 font-medium"><span className="min-w-0 break-words">{pattern ? <MatchText text={item.title} pattern={pattern} /> : item.title}</span>
        {item.pinned && <Pin aria-hidden size={12} className="shrink-0 text-accent" />}</div>
      {item.subtitle && <div className="line-clamp-2 break-words text-label text-text-muted" title={item.subtitle}>{pattern ? <MatchText text={item.subtitle} pattern={pattern} /> : item.subtitle}</div>}
    </div>
    {item.shortcut && <Kbd>{item.shortcut}</Kbd>}
  </CommandItem>;
});

const CommandResultsList = memo(function CommandResultsList({
  sections,
  pattern,
}: {
  sections: readonly { category: PaletteItemCategory; entries: readonly ReturnType<typeof asEntry>[] }[];
  pattern: RegExp | null;
}) {
  return (
    <CommandList aria-label="搜索结果" className="min-h-0 max-h-96 space-y-2 overflow-auto overscroll-contain scroll-py-2 px-2">
      {sections.map(({ category, entries: group }) => <div key={category} role="group" aria-label={CATEGORY_LABELS[category]}>
        <div aria-hidden className="px-2.5 pt-3 pb-1 text-xs font-medium text-text-muted">{CATEGORY_LABELS[category]}</div>
        {group.map(item => <ResultRow key={item.id} item={item}
          pattern={pattern && (pattern.test(item.title) || pattern.test(item.subtitle ?? '')) ? pattern : null} />)}
      </div>)}
    </CommandList>
  );
});

export interface CommandPaletteProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onToggleSidebar?: () => void;
  onCreateSession?: () => Promise<void> | void;
}

export function CommandPalette({
  open: controlledOpen,
  onOpenChange,
  onCreateSession = createWorkspaceChat,
  onToggleSidebar,
}: CommandPaletteProps) {
  const { searchOpen, setActiveScene, setSearchOpen, openSettings, toggleSidebar } = useAppShellStore(
    useShallow(s => ({
      searchOpen: s.searchOpen,
      setActiveScene: s.setActiveScene,
      setSearchOpen: s.setSearchOpen,
      openSettings: s.openSettings,
      toggleSidebar: s.toggleSidebar,
    })),
  );

  const { sessionsById, pinnedIds, unpinnedIds, activeSessionId, selectSession } =
    useSessionCatalogStore(
      useShallow(s => ({
        sessionsById: s.sessionsById,
        pinnedIds: s.pinnedIds,
        unpinnedIds: s.unpinnedIds,
        activeSessionId: s.activeSessionId,
        selectSession: s.selectSession,
      })),
    );

  const { workspacesById, activeWorkspaceId, switchWorkspace } = useWorkspaceStore(
    useShallow(s => ({
      workspacesById: s.workspacesById,
      activeWorkspaceId: s.activeWorkspaceId,
      switchWorkspace: s.switchWorkspace,
    })),
  );

  const { secondaryVisible, closeSecondaryPane } = useWorkbenchLayoutStore(
    useShallow(s => ({
      secondaryVisible: s.secondaryVisible,
      closeSecondaryPane: s.closeSecondaryPane,
    })),
  );

  const { resolvedMode, selectSkin, customSkins } = useSettingsConfigStore(
    useShallow(s => ({
      resolvedMode: s.resolvedMode,
      selectSkin: s.selectSkin,
      customSkins: s.customSkinsById,
    })),
  );

  const isOpen = controlledOpen ?? searchOpen;
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const pattern = useMemo(() => literalMatch(deferredQuery), [deferredQuery]);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const workspacePath = activeWorkspaceId ? workspacesById[activeWorkspaceId]?.rootPath : undefined;
  const scope = useMemo(() => activeWorkspaceId?.trim() && workspacePath?.trim()
    ? { workspaceId: activeWorkspaceId, workspacePath } : null, [activeWorkspaceId, workspacePath]);
  const content = useSessionContentSearch(isOpen ? deferredQuery.trim() : '', scope);

  const drafts = useChatInteractionStore(s => s.draftsBySession);
  const activity = useSessionCatalogStore(s => s.activityBySessionId);
  const orderedSessions = useMemo(() => {
    const ids = [...pinnedIds, ...unpinnedIds];
    return ids
      .map(id => sessionsById[id])
      .filter((item): item is NonNullable<typeof item> => !!item && isListedSession(item, activeSessionId, drafts[item.sessionId], activity[item.sessionId]?.state) && (scope
        ? sessionInSearchScope(item, scope, workspacesById)
        : !activeWorkspaceId && !item.workspaceId && !item.workspacePath));
  }, [pinnedIds, unpinnedIds, sessionsById, activeWorkspaceId, scope, workspacesById, activeSessionId, drafts, activity]);

  const workspaces = useMemo(() => Object.values(workspacesById), [workspacesById]);

  const allItems = useMemo(
    () =>
      isOpen
        ? buildPaletteCatalog({
            sessions: orderedSessions,
            workspaces,
            activeSessionId,
            activeWorkspaceId,
            secondaryVisible,
            resolvedMode,
            customSkins,
          }).map(asEntry)
        : [],
    [isOpen, orderedSessions, workspaces, activeSessionId, activeWorkspaceId, secondaryVisible, resolvedMode, customSkins],
  );

  const filteredItems = useMemo(() => (
    isOpen
      ? [
          ...filterPaletteItems(allItems, deferredQuery),
          ...contentHitItems(content.hits).map(asEntry),
        ]
      : []
  ), [isOpen, allItems, deferredQuery, content.hits]);

  // Keep the catalog's scored order within each group; remote snippet hits
  // have already matched even when the query isn't in their display label.
  const sections = useMemo(() => CATEGORY_ORDER.map(category => ({
    category, entries: filteredItems.filter(item => item.category === category),
  })).filter(section => section.entries.length > 0), [filteredItems]);
  const entries = useMemo(() => sections.flatMap(section => section.entries), [sections]);
  useEffect(() => { if (!isOpen) setQuery(''); }, [isOpen]);

  const closePalette = () => {
    content.cancel();
    setSearchOpen(false);
    onOpenChange?.(false);
  };

  const executeItem = async (item: PaletteCommandItem) => {
    if (item.action.kind === 'open-content-hit') {
      if (await content.openHit(item.action.sessionId,item.action.turnId,item.action.turnIndex)) {
        closePalette();
        setActiveScene('chat');
      }
      return;
    }
    closePalette();
    switch (item.action.kind) {
      case 'select-session':
        selectSession(item.action.sessionId);
        setActiveScene('chat');
        return;
      case 'switch-workspace':
        await switchWorkspace(item.action.workspaceId);
        return;
      case 'switch-scene':
        setActiveScene(item.action.scene);
        return;
      case 'open-settings':
        openSettings(item.action.tab);
        return;
      case 'new-session':
        await onCreateSession();
        return;
      case 'toggle-sidebar':
        (onToggleSidebar ?? toggleSidebar)();
        return;
      case 'select-skin':
        await selectSkin(item.action.skinId);
        return;
      case 'toggle-skin-mode': {
        const nextMode = resolvedMode === 'dark' ? 'light' : 'dark';
        const nextSkin = nextMode === 'light' ? FLINT_PAPER_ID : FLINT_OBSIDIAN_ID;
        await selectSkin(nextSkin);
        return;
      }
      case 'close-preview':
        closeSecondaryPane();
        return;
    }
  };

  const run = (item: PaletteCommandItem) => {
    void executeItem(item).catch(error => {
      if (error instanceof Error && error.name === 'AbortError') return;
      useAppShellStore.getState().pushToast({
        tone: 'danger', title: '命令未执行', description: error instanceof Error ? error.message : String(error),
      });
    });
  };

  return (
    <Dialog
      open={isOpen}
      onOpenChange={nextOpen => {
        if (!nextOpen) content.cancel();
        setSearchOpen(nextOpen);
        onOpenChange?.(nextOpen);
      }}
    >
      <DialogContent data-scene="search" initialFocus={inputRef}
        style={spaceThemeStyle(activeWorkspaceId, activeWorkspaceId && workspacesById[activeWorkspaceId]?.metadata?.spaceColor)}
        className="flint-space flex max-h-[min(34rem,calc(100dvh-2rem))] w-[min(40rem,calc(100vw-2rem))] max-w-none flex-col overflow-hidden rounded-[var(--flint-radius-modal)] bg-surface-elevated p-0">
        <DialogTitle className="sr-only">全局命令面板</DialogTitle>
        <DialogDescription className="sr-only">
          搜索当前工作区的会话及内容、切换工作区、直达设置页或执行快捷命令
        </DialogDescription>

        <Command prefiltered items={entries} query={query} onQueryChange={setQuery}
          onExecute={id => { const item = entries.find(entry => entry.id === id); if (item) run(item); }}
          className="flex min-h-0 flex-col gap-0 bg-transparent p-0">
          <div className="flex shrink-0 items-center gap-3 px-4 py-3">
            <Search aria-hidden size={16} className="shrink-0 text-text-muted" />
            <CommandInput ref={inputRef} aria-label="搜索会话、工作区或命令"
              placeholder="搜索会话内容、工作区、设置页或命令…" className="min-w-0 border-0 bg-transparent px-1" />
            <Kbd>Esc</Kbd>
          </div>
          <Separator />
          {content.pending && <div role="status" aria-busy="true" className="flex items-center gap-3 px-4 py-2 text-label text-text-muted">
            正在搜索会话内容…<Skeleton className="h-2 w-16" />
          </div>}
          {content.error && <ErrorCard title="会话内容暂不可用" detail={content.error} className="mx-2"
            action={<Button size="sm" onClick={() => { inputRef.current?.focus(); content.retry(); }}>重新搜索</Button>} />}
          {content.truncated && <p role="status" className="px-4 py-2 text-xs text-text-muted">仅显示部分内容命中，请缩小搜索范围。</p>}
          {!content.pending && !content.error && <CommandEmpty className="max-h-48 overflow-auto">
            <EmptyState kind="no-match" title={`未找到匹配「${query}」的会话或命令`} description="试试会话名、工作区名或设置项。" />
          </CommandEmpty>}
          <CommandResultsList sections={sections} pattern={pattern} />
          <Separator />
          <footer className="flex shrink-0 items-center justify-between gap-2 bg-surface px-4 py-2 text-xs text-text-muted">
            <span className="flex items-center gap-1.5"><Kbd>↑↓</Kbd> 选择 <Kbd>Enter</Kbd> 执行</span>
            <span className="tabular-nums">共{entries.length}项</span>
          </footer>
        </Command>
      </DialogContent>
    </Dialog>
  );
}

export default CommandPalette;
