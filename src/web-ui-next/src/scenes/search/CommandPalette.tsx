import {
  Command,
  Compass,
  FolderKanban,
  MessageSquare,
  Pin,
  Search,
  Settings,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { FLINT_OBSIDIAN_ID, FLINT_PAPER_ID } from '@/tokens';
import { Dialog, DialogContent, DialogDescription, DialogTitle, ScrollArea } from '@/ui';
import {
  buildPaletteCatalog,
  CATEGORY_LABELS,
  filterPaletteItems,
  type PaletteCommandItem,
  type PaletteItemCategory,
} from './commandCatalog';

const CATEGORY_ORDER: readonly PaletteItemCategory[] = [
  'session',
  'workspace',
  'scene',
  'command',
  'settings',
];

function renderCategoryIcon(category: PaletteItemCategory): ReactNode {
  switch (category) {
    case 'session':
      return <MessageSquare className="h-3.5 w-3.5 text-text-muted" />;
    case 'workspace':
      return <FolderKanban className="h-3.5 w-3.5 text-text-muted" />;
    case 'scene':
      return <Compass className="h-3.5 w-3.5 text-accent" />;
    case 'settings':
      return <Settings className="h-3.5 w-3.5 text-text-muted" />;
    case 'command':
      return <Command className="h-3.5 w-3.5 text-accent" />;
  }
}

export interface CommandPaletteProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCreateSession?: () => Promise<void> | void;
}

export function CommandPalette({
  open: controlledOpen,
  onOpenChange,
  onCreateSession,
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

  const { sessionsById, pinnedIds, unpinnedIds, activeSessionId, selectSession, createSession } =
    useSessionCatalogStore(
      useShallow(s => ({
        sessionsById: s.sessionsById,
        pinnedIds: s.pinnedIds,
        unpinnedIds: s.unpinnedIds,
        activeSessionId: s.activeSessionId,
        selectSession: s.selectSession,
        createSession: s.createSession,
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

  const { resolvedMode, selectSkin, setAppearancePreference } = useSettingsConfigStore(
    useShallow(s => ({
      resolvedMode: s.resolvedMode,
      selectSkin: s.selectSkin,
      setAppearancePreference: s.setAppearancePreference,
    })),
  );

  const isOpen = controlledOpen ?? searchOpen;
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const orderedSessions = useMemo(() => {
    const ids = [...pinnedIds, ...unpinnedIds];
    return ids
      .map(id => sessionsById[id])
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
  }, [pinnedIds, unpinnedIds, sessionsById]);

  const workspaces = useMemo(() => Object.values(workspacesById), [workspacesById]);

  const allItems = useMemo(
    () =>
      buildPaletteCatalog({
        sessions: orderedSessions,
        workspaces,
        activeSessionId,
        activeWorkspaceId,
        secondaryVisible,
        resolvedMode,
      }),
    [orderedSessions, workspaces, activeSessionId, activeWorkspaceId, secondaryVisible, resolvedMode],
  );

  const filteredItems = useMemo(() => filterPaletteItems(allItems, query), [allItems, query]);

  const groupedSections = useMemo(() => {
    const groups: Array<{
      category: PaletteItemCategory;
      label: string;
      entries: Array<{ item: PaletteCommandItem; flatIndex: number }>;
    }> = [];
    let flatIndex = 0;

    for (const category of CATEGORY_ORDER) {
      const matched = filteredItems.filter(item => item.category === category);
      if (matched.length === 0) continue;
      groups.push({
        category,
        label: CATEGORY_LABELS[category],
        entries: matched.map(item => ({ item, flatIndex: flatIndex++ })),
      });
    }
    return groups;
  }, [filteredItems]);

  const flatVisibleItems = useMemo(
    () => groupedSections.flatMap(section => section.entries.map(entry => entry.item)),
    [groupedSections],
  );

  const clampedIndex =
    flatVisibleItems.length === 0 ? 0 : Math.min(selectedIndex, flatVisibleItems.length - 1);

  useEffect(() => {
    if (!isOpen) return;
    setQuery('');
    setSelectedIndex(0);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [isOpen]);

  const closePalette = () => {
    setSearchOpen(false);
    onOpenChange?.(false);
  };

  const executeItem = async (item: PaletteCommandItem) => {
    closePalette();
    switch (item.action.kind) {
      case 'select-session':
        selectSession(item.action.sessionId);
        setActiveScene('chat');
        return;
      case 'switch-workspace':
        await switchWorkspace(item.action.workspaceId).catch(() => undefined);
        return;
      case 'switch-scene':
        setActiveScene(item.action.scene);
        return;
      case 'open-settings':
        openSettings(item.action.tab);
        return;
      case 'new-session':
        if (onCreateSession) {
          await onCreateSession();
        } else {
          const activeWs = activeWorkspaceId ? workspacesById[activeWorkspaceId] : undefined;
          await createSession({ workspacePath: activeWs?.rootPath }).catch(() => undefined);
        }
        return;
      case 'toggle-sidebar':
        toggleSidebar();
        return;
      case 'toggle-skin-mode': {
        const nextMode = resolvedMode === 'dark' ? 'light' : 'dark';
        const nextSkin = nextMode === 'light' ? FLINT_PAPER_ID : FLINT_OBSIDIAN_ID;
        await setAppearancePreference(nextMode);
        await selectSkin(nextSkin);
        return;
      }
      case 'close-preview':
        closeSecondaryPane();
        return;
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (flatVisibleItems.length === 0) return;

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelectedIndex(prev => (prev + 1) % flatVisibleItems.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelectedIndex(prev => (prev - 1 + flatVisibleItems.length) % flatVisibleItems.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setSelectedIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setSelectedIndex(flatVisibleItems.length - 1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = flatVisibleItems[clampedIndex];
      if (target) {
        void executeItem(target);
      }
    }
  };

  return (
    <Dialog
      open={isOpen}
      onOpenChange={nextOpen => {
        setSearchOpen(nextOpen);
        onOpenChange?.(nextOpen);
      }}
    >
      <DialogContent className="flex max-h-[540px] w-[min(640px,calc(100vw-32px))] max-w-none flex-col overflow-hidden p-0">
        <DialogTitle className="sr-only">全局命令面板</DialogTitle>
        <DialogDescription className="sr-only">
          搜索会话、切换工作区、直达设置页或执行快捷命令
        </DialogDescription>

        <div className="flex items-center gap-2.5 border-b-[length:var(--flint-hairline)] border-border px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-text-muted" />
          <input
            ref={inputRef}
            type="text"
            aria-label="搜索会话、工作区或命令"
            value={query}
            onChange={e => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder="搜索会话、工作区、设置页或命令…"
            className="h-7 w-full bg-transparent text-sm text-text placeholder:text-text-muted/70 outline-none"
          />
          <kbd className="shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
            ESC
          </kbd>
        </div>

        <ScrollArea className="min-h-0 flex-1" viewportClassName="max-h-[420px] p-2">
          {groupedSections.length === 0 ? (
            <div className="py-10 text-center text-xs text-text-muted">
              未找到匹配「{query}」的会话或命令
            </div>
          ) : (
            <div role="listbox" aria-label="命令结果" className="space-y-3">
              {groupedSections.map(section => (
                <div key={section.category} className="space-y-1">
                  <div className="px-2.5 text-[11px] font-medium text-text-muted">
                    {section.label}
                  </div>
                  {section.entries.map(({ item, flatIndex }) => {
                    const isSelected = flatIndex === clampedIndex;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        onMouseEnter={() => setSelectedIndex(flatIndex)}
                        onClick={() => {
                          void executeItem(item);
                        }}
                        className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors cursor-pointer ${
                          isSelected
                            ? 'bg-selection text-text'
                            : 'text-text hover:bg-surface'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="shrink-0">{renderCategoryIcon(item.category)}</span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 truncate text-sm font-medium">
                              <span className="truncate">{item.title}</span>
                              {item.pinned ? (
                                <Pin className="h-3 w-3 shrink-0 text-accent" />
                              ) : null}
                            </div>
                            {item.subtitle ? (
                              <div className="truncate text-xs text-text-muted">{item.subtitle}</div>
                            ) : null}
                          </div>
                        </div>
                        {item.shortcut ? (
                          <kbd className="shrink-0 rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-[10px] text-text-muted">
                            {item.shortcut}
                          </kbd>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </ScrollArea>

        <div className="flex items-center justify-between border-t-[length:var(--flint-hairline)] border-border bg-surface/60 px-3.5 py-1.5 text-[11px] text-text-muted">
          <span>↑↓ 选择 · Enter 执行</span>
          <span>共 {flatVisibleItems.length} 项</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export default CommandPalette;
