import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Archive, Pin, Search, Sparkles, X } from 'lucide-react';
import { createOverlayPortal, Icon, subscribeOverlayInteraction, Tooltip } from '@openbitfun/ui';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { getWorkspaceDisplayName } from '@/infrastructure/contexts/WorkspaceContext';
import type { WorkspaceInfo } from '@/shared/types';
import { sessionSceneWorkspaceId, type ArchivedSceneTab, type SceneTab, type SceneTabDef, type SceneTabId } from './types';
import { SessionTabBadge } from './SessionTabBadge';
import './SceneTabArchiveDrawer.scss';

export interface SceneTabArchiveDrawerProps {
  openTabs: readonly SceneTab[];
  archivedTabs: readonly ArchivedSceneTab[];
  activeTabId: SceneTabId | null;
  tabDefs: readonly SceneTabDef[];
  sessionLabels: Readonly<Record<string, { title: string }>>;
  workspacesById: ReadonlyMap<string, WorkspaceInfo>;
  canClearIdle: boolean;
  onActivateTab: (id: SceneTabId) => void;
  onRestoreArchived: (id: SceneTabId) => void;
  onClearIdle: () => void;
  undoNotice?: { count: number; onUndo: () => void; onDismiss: () => void } | null;
}

function resolveTabTitle(
  tab: SceneTab,
  tabDefs: readonly SceneTabDef[],
  sessionLabels: Readonly<Record<string, { title: string }>>,
  t: (key: string) => string,
  fallbackTitle?: string,
): string {
  const sessionTitle = sessionLabels[tab.id]?.title;
  if (sessionTitle) return sessionTitle;
  const def = tabDefs.find(candidate => candidate.id === tab.id);
  if (def) return def.labelKey ? t(def.labelKey) : def.label;
  return fallbackTitle || tab.id;
}

export const SceneTabArchiveDrawer: React.FC<SceneTabArchiveDrawerProps> = ({
  openTabs,
  archivedTabs,
  activeTabId,
  tabDefs,
  sessionLabels,
  workspacesById,
  canClearIdle,
  onActivateTab,
  onRestoreArchived,
  onClearIdle,
  undoNotice,
}) => {
  const { t } = useI18n('common');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [bump, setBump] = useState(false);
  const [anchorRect, setAnchorRect] = useState<{ top: number; right: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const prevArchiveCountRef = useRef(archivedTabs.length);

  // Subtle badge bump when a tab silently tucks into the archive drawer
  useEffect(() => {
    const prev = prevArchiveCountRef.current;
    prevArchiveCountRef.current = archivedTabs.length;
    if (archivedTabs.length > prev) {
      setBump(true);
      const timer = window.setTimeout(() => setBump(false), 260);
      return () => window.clearTimeout(timer);
    }
  }, [archivedTabs.length]);

  const updateAnchorPosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setAnchorRect({
      top: Math.round(rect.bottom + 6),
      right: Math.max(8, Math.round(window.innerWidth - rect.right)),
    });
  }, []);

  const closeDrawer = useCallback(() => {
    setOpen(false);
    setQuery('');
  }, []);

  const toggleDrawer = useCallback(() => {
    setOpen(prev => {
      const next = !prev;
      if (next) {
        updateAnchorPosition();
        setQuery('');
      }
      return next;
    });
  }, [updateAnchorPosition]);

  useEffect(() => {
    if (!open) return;
    updateAnchorPosition();
    const focusTimer = window.setTimeout(() => searchInputRef.current?.focus(), 16);
    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      closeDrawer();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      closeDrawer();
    };
    const handleResize = () => updateAnchorPosition();
    const removeOverlay = subscribeOverlayInteraction(popoverRef, 'mousedown', handleOutside);
    const removeOverlayKeyDown = subscribeOverlayInteraction(popoverRef, 'keydown', handleKeyDown);
    window.addEventListener('resize', handleResize);
    return () => {
      window.clearTimeout(focusTimer);
      removeOverlay?.();
      removeOverlayKeyDown();
      window.removeEventListener('resize', handleResize);
    };
  }, [closeDrawer, open, updateAnchorPosition]);

  const normalizedQuery = query.trim().toLowerCase();

  const resolveWorkspace = useCallback((tab: SceneTab): WorkspaceInfo | undefined => {
    if (!tab.session) return undefined;
    const workspaceId = sessionSceneWorkspaceId(tab.session);
    return workspaceId ? workspacesById.get(workspaceId) : undefined;
  }, [workspacesById]);

  const filteredArchived = useMemo(() => {
    return archivedTabs.filter(entry => {
      if (!normalizedQuery) return true;
      const title = resolveTabTitle(entry.tab, tabDefs, sessionLabels, t, entry.titleSnapshot).toLowerCase();
      const ws = resolveWorkspace(entry.tab);
      const wsName = getWorkspaceDisplayName(ws ?? null).toLowerCase();
      return title.includes(normalizedQuery) || wsName.includes(normalizedQuery);
    });
  }, [archivedTabs, normalizedQuery, resolveWorkspace, sessionLabels, t, tabDefs]);

  const filteredOpen = useMemo(() => {
    return [...openTabs]
      .sort((a, b) => b.lastUsed - a.lastUsed)
      .filter(tab => {
        if (!normalizedQuery) return true;
        const title = resolveTabTitle(tab, tabDefs, sessionLabels, t).toLowerCase();
        const ws = resolveWorkspace(tab);
        const wsName = getWorkspaceDisplayName(ws ?? null).toLowerCase();
        return title.includes(normalizedQuery) || wsName.includes(normalizedQuery);
      });
  }, [normalizedQuery, openTabs, resolveWorkspace, sessionLabels, t, tabDefs]);

  const overlayHost = typeof document !== 'undefined' ? getAppearanceOverlayHost() ?? document.body : null;

  const drawerNode = open && anchorRect && overlayHost
    ? createOverlayPortal(
      <div
        ref={popoverRef}
        className="openbitfun-scene-archive-drawer"
        data-openbitfun-component="scene-bar"
        data-openbitfun-part="archiveDrawer"
        role="dialog"
        aria-label={t('sceneBar.archiveDrawerLabel')}
        data-testid="scene-bar-archive-drawer"
        data-openbitfun-native-webview-occlusion="true"
        style={{ top: anchorRect.top, right: anchorRect.right }}
      >
        <div
          className="openbitfun-scene-archive-drawer__head"
          data-openbitfun-component="scene-bar"
          data-openbitfun-part="archiveHead"
        >
          <div className="openbitfun-scene-archive-drawer__search-wrap">
            <Search size={13} className="openbitfun-scene-archive-drawer__search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              className="openbitfun-scene-archive-drawer__search"
              placeholder={t('sceneBar.archiveSearchPlaceholder')}
              value={query}
              onChange={event => setQuery(event.target.value)}
              data-testid="scene-bar-archive-search"
            />
            {query && (
              <button
                type="button"
                className="openbitfun-scene-archive-drawer__search-clear"
                aria-label={t('actions.clear')}
                onClick={() => setQuery('')}
              >
                <X size={11} aria-hidden="true" />
              </button>
            )}
          </div>
          <button
            type="button"
            className="openbitfun-scene-archive-drawer__clear-idle"
            disabled={!canClearIdle}
            onClick={() => {
              onClearIdle();
              closeDrawer();
            }}
            data-testid="scene-bar-clear-idle"
          >
            {t('sceneBar.clearIdleTabs')}
          </button>
        </div>

        <div className="openbitfun-scene-archive-drawer__body" data-openbitfun-component="scene-bar" data-openbitfun-part="archiveBody">
          {filteredArchived.length > 0 && (
            <div className="openbitfun-scene-archive-drawer__section">
              <div className="openbitfun-scene-archive-drawer__section-head">
                <span>{t('sceneBar.archivedSectionTitle')}</span>
                <span>{filteredArchived.length}</span>
              </div>
              {filteredArchived.map(entry => {
                const title = resolveTabTitle(entry.tab, tabDefs, sessionLabels, t, entry.titleSnapshot);
                const ws = resolveWorkspace(entry.tab);
                const wsName = getWorkspaceDisplayName(ws ?? null);
                return (
                  <button
                    key={entry.tab.id}
                    type="button"
                    className="openbitfun-scene-archive-drawer__row"
                    data-testid={`scene-archive-row-${entry.tab.id}`}
                    onClick={() => {
                      closeDrawer();
                      onRestoreArchived(entry.tab.id);
                    }}
                  >
                    <span className="openbitfun-scene-archive-drawer__row-icon">
                      {entry.tab.session && ws ? (
                        <SessionTabBadge sessionId={entry.tab.session.sessionId} workspace={ws} size={16} />
                      ) : (
                        <Sparkles size={13} aria-hidden="true" />
                      )}
                    </span>
                    <span className="openbitfun-scene-archive-drawer__row-info">
                      <span className="openbitfun-scene-archive-drawer__row-title">{title}</span>
                      <span className="openbitfun-scene-archive-drawer__row-sub">
                        {[wsName, t('sceneBar.clickToRestore')].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {filteredOpen.length > 0 && (
            <div className="openbitfun-scene-archive-drawer__section">
              <div className="openbitfun-scene-archive-drawer__section-head">
                <span>{t('sceneBar.openTabsSectionTitle')}</span>
                <span>{filteredOpen.length}</span>
              </div>
              {filteredOpen.map(tab => {
                const title = resolveTabTitle(tab, tabDefs, sessionLabels, t);
                const ws = resolveWorkspace(tab);
                const wsName = getWorkspaceDisplayName(ws ?? null);
                const isActive = tab.id === activeTabId;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    className={`openbitfun-scene-archive-drawer__row${isActive ? ' is-active' : ''}`}
                    onClick={() => {
                      closeDrawer();
                      onActivateTab(tab.id);
                    }}
                  >
                    <span className="openbitfun-scene-archive-drawer__row-icon">
                      {tab.session && ws ? (
                        <SessionTabBadge sessionId={tab.session.sessionId} workspace={ws} size={16} />
                      ) : (
                        <Sparkles size={13} aria-hidden="true" />
                      )}
                    </span>
                    <span className="openbitfun-scene-archive-drawer__row-info">
                      <span className="openbitfun-scene-archive-drawer__row-title">{title}</span>
                      <span className="openbitfun-scene-archive-drawer__row-sub">
                        {[
                          wsName,
                          tab.pinned ? t('sceneBar.pinnedTag') : undefined,
                          isActive ? t('sceneBar.activeTag') : undefined,
                        ].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    {tab.pinned && <Pin size={11} className="openbitfun-scene-archive-drawer__pin" aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          )}

          {filteredArchived.length === 0 && filteredOpen.length === 0 && (
            <div className="openbitfun-scene-archive-drawer__empty">
              {t('sceneBar.archiveEmpty')}
            </div>
          )}
        </div>
      </div>,
      overlayHost,
    )
    : null;

  const undoNode = undoNotice && overlayHost
    ? createOverlayPortal(
      <div
        className="openbitfun-scene-archive-undo"
        data-openbitfun-component="scene-bar"
        data-openbitfun-part="archiveUndo"
        role="status"
        data-testid="scene-bar-clear-undo"
        data-openbitfun-native-webview-occlusion="true"
      >
        <span>{t('sceneBar.clearedIdleToast', { count: undoNotice.count })}</span>
        <button
          type="button"
          className="openbitfun-scene-archive-undo__btn"
          onClick={undoNotice.onUndo}
        >
          {t('sceneBar.undoClearIdle')}
        </button>
        <button
          type="button"
          className="openbitfun-scene-archive-undo__dismiss"
          aria-label={t('actions.close')}
          onClick={undoNotice.onDismiss}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>,
      overlayHost,
    )
    : null;

  return (
    <>
      <Tooltip content={t('sceneBar.archiveButtonTitle')} placement="bottom">
        <button
          ref={triggerRef}
          type="button"
          className={`openbitfun-scene-bar__archive-btn${open ? ' is-open' : ''}${archivedTabs.length > 0 ? ' has-count' : ''}`}
          aria-label={t('sceneBar.archiveButtonTitle')}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-openbitfun-component="scene-bar"
          data-openbitfun-part="archiveButton"
          data-testid="scene-bar-archive-trigger"
          onClick={toggleDrawer}
        >
          <Icon glyph={Archive} size="sm" />
          {archivedTabs.length > 0 && (
            <span
              className={`openbitfun-scene-bar__archive-count${bump ? ' is-bump' : ''}`}
              data-testid="scene-bar-archive-count"
            >
              {archivedTabs.length}
            </span>
          )}
        </button>
      </Tooltip>
      {drawerNode}
      {undoNode}
    </>
  );
};

export default SceneTabArchiveDrawer;
