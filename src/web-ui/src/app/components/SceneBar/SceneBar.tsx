/**
 * SceneBar — horizontally scrollable scene-level tab bar.
 *
 * Delegates state to useSceneManager.
 * Session tabs show only the referenced session title.
 */

import React, { useCallback, useState, useEffect, useId, useMemo, useRef, useSyncExternalStore } from 'react';
import { Pin, CircleAlert } from 'lucide-react';
import { useSceneStore } from '../../stores/sceneStore';
import { useContextMenuStore } from '@/shared/context-menu-system/store/ContextMenuStore';
import { ContextType } from '@/shared/context-menu-system/types/context.types';
import type { MenuItem } from '@/shared/context-menu-system/types/menu.types';

import { Icon, IconButton, OverflowText, TabGroup, Tooltip, type TabGroupItem } from '@openbitfun/ui';
import { useSceneTabNavigation } from './useSceneTabNavigation';
import { useSceneManager } from '../../hooks/useSceneManager';
import { useSessionTabLabels } from '../../hooks/useSessionTabLabels';
import { isGlobalOverlaySceneId, isSceneTabClosable } from '../../scenes/registry';
import { useContentResourceStore } from '../../workbench/contentResourceStore';
import { dropSessionTabOnWorkbench, isSessionTabDrag, type WorkbenchTabDropTarget } from '../../workbench/canvasTabTransfer';
import { useAgentCanvasStore } from '../panels/content-canvas/stores';
import { getActiveSurfaceId, getActiveSurfaceScope, isLocalSurface, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { resolveDeviceNameFrom, useDeviceDirectory } from '@/infrastructure/account/deviceDirectory';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { activateProductAction } from '@/app/global-search/productActionActivator';
import { dropSceneTab, isSceneTabDrag, writeSceneTabDrag, endSceneTabDrag } from '../../workbench/sceneTabTransfer';
import type { WorkbenchPane } from '../../workbench/scenePaneModel';
import { observeTabDragLifecycle } from '../../workbench/tabDragLifecycle';
import { useOptionalWorkspaceContext, getWorkspaceDisplayName } from '@/infrastructure/contexts/WorkspaceContext';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import type { WorkspaceInfo } from '@/shared/types';
import { sessionSceneWorkspaceId, type SceneTab, type SceneTabDef, type SceneTabId } from './types';
import { SessionTabBadge } from './SessionTabBadge';
import { SceneTabArchiveDrawer } from './SceneTabArchiveDrawer';
import { useSceneTabAutoArchive } from './useSceneTabAutoArchive';
import './SceneBar.scss';

const TAB_HOVER_PREWARM_MS = 80;
const POINTER_CLICK_DEDUP_MS = 500;

function getSceneIdFromTabTarget(target: EventTarget | null): SceneTabId | undefined {
  if (!(target instanceof HTMLElement)) return undefined;
  const item = target.closest<HTMLElement>('[data-openbitfun-part="item"]');
  const tab = item?.querySelector<HTMLElement>('[role="tab"][data-openbitfun-value]');
  return tab?.dataset.openbitfunValue as SceneTabId | undefined;
}

function clearContainedSelection(container: HTMLElement | null): void {
  if (!container) return;
  const selection = container.ownerDocument.defaultView?.getSelection?.();
  if (!selection || selection.isCollapsed) return;
  if (
    (selection.anchorNode && container.contains(selection.anchorNode))
    || (selection.focusNode && container.contains(selection.focusNode))
  ) {
    selection.removeAllRanges();
  }
}

interface TabDeviceGroup {
  /** Position among the groups; keys the group's label element. */
  order: number;
  surfaceId: string;
  name: string;
  /** The rendered device: its scenes, not only its sessions, sit in this group. */
  current: boolean;
}

/**
 * Tabs ordered so each device's tabs sit together, with the group each first
 * tab opens. A tab without a session belongs to the rendered device. Groups
 * keep the order their device first appears in, tabs keep theirs within it,
 * and a window whose tabs share one device has no groups at all.
 */
function useTabDeviceGroups(tabs: readonly SceneTab[]): {
  tabs: readonly SceneTab[];
  groupStarts: ReadonlyMap<SceneTabId, TabDeviceGroup>;
} {
  const directory = useDeviceDirectory();
  const activeSurfaceId = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceId, getActiveSurfaceId);
  return useMemo(() => {
    const bySurface = new Map<string, SceneTab[]>();
    for (const tab of tabs) {
      const surfaceId = tab.session?.surfaceId ?? activeSurfaceId;
      const group = bySurface.get(surfaceId);
      if (group) group.push(tab);
      else bySurface.set(surfaceId, [tab]);
    }
    const groupStarts = new Map<SceneTabId, TabDeviceGroup>();
    if (bySurface.size < 2) return { tabs, groupStarts };
    const ordered: SceneTab[] = [];
    for (const [surfaceId, group] of bySurface) {
      const deviceId = isLocalSurface(surfaceId) ? directory.localId : surfaceId;
      groupStarts.set(group[0].id, {
        order: groupStarts.size,
        surfaceId,
        name: deviceId ? resolveDeviceNameFrom(directory.devices, deviceId) : surfaceId,
        current: surfaceId === activeSurfaceId,
      });
      ordered.push(...group);
    }
    return { tabs: ordered, groupStarts };
  }, [activeSurfaceId, directory.devices, directory.localId, tabs]);
}

interface SceneBarProps {
  className?: string;
  pane?: WorkbenchPane;
  showDropHint?: boolean;
  /** Hide background unpinned global-navigation pages so they do not clutter the tab bar. */
  hideInactiveGlobalTabs?: boolean;
}

const SceneBar: React.FC<SceneBarProps> = ({
  className = '',
  pane = 'primary',
  showDropHint = true,
  hideInactiveGlobalTabs = false,
}) => {
  const {
    openTabs,
    activeTabId,
    pendingTabId,
    navigationMotion,
    tabDefs,
    activateScene,
    closeScene,
  } = useSceneManager(pane);
  const latestSceneStateRef = useRef({ openTabs, activeTabId, tabDefs });
  latestSceneStateRef.current = { openTabs, activeTabId, tabDefs };
  const hoverPrewarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPointerActivatedRef = useRef<{ tabId: SceneTabId; at: number } | null>(null);
  const pointerDownOnCloseRef = useRef(false);
  const selectedTabId = pendingTabId ?? activeTabId;

  const cancelTabHoverPrewarm = useCallback(() => {
    if (hoverPrewarmTimerRef.current !== null) {
      clearTimeout(hoverPrewarmTimerRef.current);
      hoverPrewarmTimerRef.current = null;
    }
  }, []);

  const scheduleSessionTabPrewarm = useCallback((tab: SceneTab | undefined, immediate = false) => {
    cancelTabHoverPrewarm();
    if (!tab?.session || tab.id === selectedTabId) return;
    if (tab.session.surfaceId !== getActiveSurfaceId()) return;
    const sessionId = tab.session.sessionId;
    if (immediate) {
      flowChatManager.prewarmHistoricalSession?.(sessionId);
      return;
    }
    hoverPrewarmTimerRef.current = setTimeout(() => {
      hoverPrewarmTimerRef.current = null;
      flowChatManager.prewarmHistoricalSession?.(sessionId);
    }, TAB_HOVER_PREWARM_MS);
  }, [cancelTabHoverPrewarm, selectedTabId]);

  useEffect(() => cancelTabHoverPrewarm, [cancelTabHoverPrewarm]);
  const visibleTabs = useMemo(
    () => (hideInactiveGlobalTabs
      ? openTabs.filter(tab => tab.id === selectedTabId || tab.pinned || !isGlobalOverlaySceneId(tab.id))
      : openTabs),
    [hideInactiveGlobalTabs, openTabs, selectedTabId],
  );
  const sessionLabels = useSessionTabLabels(visibleTabs);
  const { tabs: shownTabs, groupStarts } = useTabDeviceGroups(visibleTabs);
  const groupLabelId = useId();
  const resources = useContentResourceStore(state => state.resources);
  const archivedTabs = useSceneStore(state => state.archivedTabs);
  const restoreArchivedTab = useSceneStore(state => state.restoreArchivedTab);
  const workspaceContext = useOptionalWorkspaceContext();
  const openedWorkspaces = workspaceContext?.openedWorkspaces;
  const allAssistantWorkspaces = workspaceContext?.allAssistantWorkspacesList;
  const workspacesById = useMemo(() => {
    const map = new Map<string, WorkspaceInfo>();
    if (openedWorkspaces) {
      for (const [id, ws] of openedWorkspaces) map.set(id, ws);
    }
    if (allAssistantWorkspaces) {
      for (const ws of allAssistantWorkspaces) {
        if (!map.has(ws.id)) map.set(ws.id, ws);
      }
    }
    return map;
  }, [allAssistantWorkspaces, openedWorkspaces]);
  const { t } = useI18n('common');
  const { t: tComponents } = useI18n('components');
  const [offeredSceneTab, setOfferedSceneTab] = useState(false);
  const [offeredCanvasTabId, setOfferedCanvasTabId] = useState<string | null>(null);
  const draggingCanvasTabId = useAgentCanvasStore(state => {
    const group = state.draggingFromGroupId === 'primary' ? state.primaryGroup
      : state.draggingFromGroupId === 'secondary' ? state.secondaryGroup : state.tertiaryGroup;
    return group.tabs.some(tab => tab.id === state.draggingTabId) ? state.draggingTabId : null;
  });
  const [canvasDrop, setCanvasDrop] = useState<{ target?: WorkbenchTabDropTarget } | null>(null);
  const canAcceptCanvasTab = Boolean(offeredCanvasTabId && offeredCanvasTabId === draggingCanvasTabId);
  const canAcceptTab = canAcceptCanvasTab || offeredSceneTab;
  const activeCanvasDrop = canAcceptTab ? canvasDrop : null;
  const sceneBarClassName = `openbitfun-scene-bar ${className}`.trim();
  const openTabIds = useMemo(() => shownTabs.map(tab => tab.id), [shownTabs]);
  const {
    tabRegionRef,
    tabsRef,
    scrollState: tabScrollState,
    handleScroll: handleTabsScroll,
    handleWheel: handleTabsWheel,
  } = useSceneTabNavigation({
    activeTabId: selectedTabId,
    navigationMotion,
    openTabIds,
  });

  const {
    compressed,
    canClearIdle,
    clearIdleTabs,
    undoNotice,
  } = useSceneTabAutoArchive({
    trackRef: tabsRef,
    visibleTabs: shownTabs,
    tabDefs,
    sessionLabels,
    enabled: pane === 'primary',
  });

  /**
   * A hovered tab grows to reveal its close action. Near the scroll end that
   * growth lands past the visible edge, so bring the grown tab fully in view
   * once it has grown (or at once when the growth is not animated).
   */
  const revealGrownTab = useCallback((item: HTMLElement) => {
    const scroller = tabsRef.current;
    if (!scroller || !item.matches(':hover')) return;
    // The visible edge is the scroller's, or the forward arrow's when it shows.
    const arrow = scroller.parentElement?.querySelector<HTMLElement>('[data-openbitfun-part="scrollNext"]:not(:disabled)');
    const edge = Math.min(scroller.getBoundingClientRect().right, arrow?.getBoundingClientRect().left ?? Infinity);
    const overflow = item.getBoundingClientRect().right - edge;
    if (overflow <= 0) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    scroller.scrollBy({ left: Math.ceil(overflow) + 2, behavior: reduced ? 'auto' : 'smooth' });
  }, [tabsRef]);

  const handleTabValueChange = useCallback((value: string) => {
    const tabId = value as SceneTabId;
    const recent = lastPointerActivatedRef.current;
    if (recent && recent.tabId === tabId && performance.now() - recent.at < POINTER_CLICK_DEDUP_MS) {
      lastPointerActivatedRef.current = null;
      return;
    }
    activateScene(tabId);
  }, [activateScene]);

  useEffect(() => {
    // The source has written its transfer format and committed its drag state
    // before dragstart bubbles here. Advertise the destination immediately.
    const offerDrop = (event: DragEvent) => {
      setOfferedSceneTab(Boolean(event.dataTransfer && isSceneTabDrag(event.dataTransfer)));
      setOfferedCanvasTabId(event.dataTransfer && isSessionTabDrag(event.dataTransfer)
        ? useAgentCanvasStore.getState().draggingTabId : null);
      setCanvasDrop(null);
    };
    const clearDrop = () => {
      setOfferedCanvasTabId(null);
      setOfferedSceneTab(false);
      setCanvasDrop(null);
    };
    const stopDragListener = observeTabDragLifecycle(offerDrop, clearDrop);
    const stopSurfaceListener = onSurfaceActivated(() => {
      clearDrop();
      const menuState = useContextMenuStore.getState();
      if (menuState.visible && menuState.context?.type === ContextType.CUSTOM && (
        menuState.context.customType === 'workbench-tab'
        || menuState.context.customType === 'workbench-tab-device-group'
      )) {
        menuState.hideMenu();
      }
    });
    return () => {
      stopDragListener();
      stopSurfaceListener();
    };
  }, []);

  const getCanvasDropTarget = (event: React.DragEvent): WorkbenchTabDropTarget | undefined => {
    const item = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-scene-tab-id]') : null;
    const tabId = item?.dataset.sceneTabId as SceneTabId | undefined;
    if (item && tabId) {
      const rect = item.getBoundingClientRect();
      return { tabId, placement: event.clientX < rect.left + rect.width / 2 ? 'before' : 'after' };
    }
    const last = shownTabs[shownTabs.length - 1];
    return last ? { tabId: last.id, placement: 'after' } : undefined;
  };

  const handleTabsMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 1) return;
    if ((e.target as HTMLElement | null)?.closest('[data-scene-bar-part="closeTab"]')) return;
    const sceneId = getSceneIdFromTabTarget(e.target);
    if (!sceneId || !isSceneTabClosable(tabDefs.find(def => def.id === sceneId))) return;
    e.preventDefault();
  }, [tabDefs]);

  const handleTabsAuxClick = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 1) return;
    if ((e.target as HTMLElement | null)?.closest('[data-scene-bar-part="closeTab"]')) return;
    const sceneId = getSceneIdFromTabTarget(e.target);
    if (!sceneId || !isSceneTabClosable(tabDefs.find(def => def.id === sceneId))) return;
    e.preventDefault();
    e.stopPropagation();
    closeScene(sceneId);
  }, [closeScene, tabDefs]);

  const handleTabsKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Delete') return;
    const sceneId = getSceneIdFromTabTarget(e.target);
    if (!sceneId || !isSceneTabClosable(tabDefs.find(def => def.id === sceneId))) return;
    e.preventDefault();
    e.stopPropagation();
    closeScene(sceneId);
  }, [closeScene, tabDefs]);

  const handleContextMenu = (event: React.MouseEvent, id: SceneTabId) => {
    event.preventDefault();
    event.stopPropagation();
    clearContainedSelection(
      (event.currentTarget as HTMLElement).closest<HTMLElement>('[data-openbitfun-component="scene-bar"]')
        ?? (event.currentTarget as HTMLElement),
    );
    const tab = openTabs.find(candidate => candidate.id === id);
    if (!tab) return;
    const resource = tab.contentId ? resources[tab.contentId] : undefined;
    const closeContentTabs = async (except?: SceneTabId) => {
      const state = useSceneStore.getState();
      const targets = state.openTabs.filter(candidate => candidate.contentId && candidate.id !== except && !candidate.pinned)
        .sort((a, b) => Number(a.id === state.activeTabId) - Number(b.id === state.activeTabId));
      for (const target of targets) {
        await useSceneStore.getState().closeScene(target.id);
        if (useSceneStore.getState().openTabs.some(candidate => candidate.id === target.id)) break;
      }
    };
    const items: MenuItem[] = [
      { id: 'close', label: tComponents('tabs.close'), disabled: !isSceneTabClosable(tabDefs.find(def => def.id === id)), onClick: () => closeScene(id) },
      { id: 'pin', label: tComponents(tab.pinned ? 'tabs.unpin' : 'tabs.pin'), onClick: () => useSceneStore.getState().togglePinScene(id) },
    ];
    if (pane === 'primary') {
      items.push({
        id: 'clear-idle',
        label: t('sceneBar.clearIdleTabs'),
        disabled: !canClearIdle,
        onClick: () => clearIdleTabs(),
      });
    }
    if (resource) items.push(
      { id: 'close-others', label: tComponents('workbench.closeOtherContent'), onClick: () => { void closeContentTabs(id); } },
      { id: 'close-all', label: tComponents('workbench.closeAllContent'), onClick: () => { void closeContentTabs(); } },
    );
    if (resource?.target.kind === 'file') {
      const path = resource.target.path;
      items.push({ id: 'copy-path', label: t('file.copyPath'), onClick: () => navigator.clipboard.writeText(path) });
    }
    useContextMenuStore.getState().showMenu({ x: event.clientX, y: event.clientY }, items, {
      type: ContextType.CUSTOM, customType: 'workbench-tab', data: { tabId: id },
      event, targetElement: event.currentTarget as HTMLElement,
      position: { x: event.clientX, y: event.clientY }, timestamp: Date.now(),
    });
  };

  const handleDeviceGroupContextMenu = (event: React.MouseEvent<HTMLElement>, group: TabDeviceGroup) => {
    event.preventDefault();
    event.stopPropagation();
    clearContainedSelection(
      event.currentTarget.closest<HTMLElement>('[data-openbitfun-component="scene-bar"]')
        ?? event.currentTarget,
    );
    const scope = getActiveSurfaceScope();
    const getClosableDeviceTabs = (tabs: readonly SceneTab[], defs: readonly SceneTabDef[]) =>
      tabs.filter(candidate =>
        (candidate.session?.surfaceId ?? scope.surfaceId) === group.surfaceId
        && isSceneTabClosable(defs.find(def => def.id === candidate.id)),
      );
    const initialClosable = getClosableDeviceTabs(openTabs, tabDefs);
    const closeDeviceTabs = async () => {
      if (!scope.isCurrent()) return;
      const { openTabs: currentTabs, activeTabId: currentActiveId, tabDefs: currentDefs } = latestSceneStateRef.current;
      const targets = getClosableDeviceTabs(currentTabs, currentDefs).sort(
        (a, b) => Number(a.id === currentActiveId) - Number(b.id === currentActiveId),
      );
      for (const target of targets) {
        if (!scope.isCurrent()) break;
        const trackedInStore = useSceneStore.getState().openTabs.some(candidate => candidate.id === target.id);
        await closeScene(target.id);
        if (!scope.isCurrent()) break;
        if (trackedInStore && useSceneStore.getState().openTabs.some(candidate => candidate.id === target.id)) {
          break;
        }
      }
    };
    useContextMenuStore.getState().showMenu(
      { x: event.clientX, y: event.clientY },
      [{
        id: 'close-device-tabs',
        label: t('sceneBar.closeDeviceTabs'),
        disabled: initialClosable.length === 0,
        onClick: () => { void closeDeviceTabs(); },
      }],
      {
        type: ContextType.CUSTOM,
        customType: 'workbench-tab-device-group',
        data: { surfaceId: group.surfaceId, deviceName: group.name },
        event,
        targetElement: event.currentTarget,
        position: { x: event.clientX, y: event.clientY },
        timestamp: Date.now(),
      },
    );
  };

  // Each tab names its device through the label that opens its group.
  const tabItems = useMemo<TabGroupItem[]>(() => {
    let groupLabel: string | undefined;
    return shownTabs.reduce<TabGroupItem[]>((items, tab) => {
      const group = groupStarts.get(tab.id);
      if (group) groupLabel = `${groupLabelId}-${group.order}`;
      const def = tabDefs.find(candidate => candidate.id === tab.id);
      if (!def) return items;

      const translatedLabel = def.labelKey ? t(def.labelKey) : def.label;
      const sessionLabel = sessionLabels[tab.id];
      const displayLabel = sessionLabel?.title || translatedLabel;
      const closeLabel = t('sceneBar.closeTab', { label: displayLabel });
      const closable = isSceneTabClosable(def);
      const sessionWorkspaceId = tab.session ? sessionSceneWorkspaceId(tab.session) : undefined;
      const sessionWorkspace = sessionWorkspaceId ? workspacesById.get(sessionWorkspaceId) : undefined;

      items.push({
        value: tab.id,
        label: displayLabel,
        icon: tab.session && sessionWorkspace ? (
          <SessionTabBadge
            sessionId={tab.session.sessionId}
            workspace={sessionWorkspace}
            size={16}
          />
        ) : undefined,
        tabProps: groupLabel ? { 'aria-describedby': groupLabel } : undefined,
        labelSuffix: tab.pinned || (tab.contentId && (resources[tab.contentId]?.isDirty || resources[tab.contentId]?.fileMissing)) ? <>
          {tab.pinned && <Pin size={11} className="openbitfun-scene-bar__pin-mark" aria-label={tComponents('tabs.unpin')} />}
          {tab.contentId && resources[tab.contentId]?.isDirty && <span aria-label={tComponents('tabs.unsaved')}>•</span>}
          {tab.contentId && resources[tab.contentId]?.fileMissing && <CircleAlert size={12} aria-label={tComponents('tabs.fileDeleted')} />}
        </> : undefined,
        labelTransitionKey: tab.session?.sessionId,
        // Keep the close hit target stationary between pointer down and up;
        // shrinking it can retarget the click at the button edge (issue #2210).
        endAction: closable ? (
          <button
            type="button"
            aria-label={closeLabel}
            data-motion="none"
            data-scene-bar-part="closeTab"
            data-scene-id={tab.id}
            onClick={(event) => {
              event.stopPropagation();
              closeScene(tab.id);
            }}
            tabIndex={-1}
          >
            <Icon name="xmark" size="xs" aria-hidden="true" />
          </button>
        ) : undefined,
      });
      return items;
    }, []);
  }, [closeScene, groupLabelId, groupStarts, resources, sessionLabels, shownTabs, t, tComponents, tabDefs, workspacesById]);

  return (
    <div data-openbitfun-component="scene-bar" data-openbitfun-part="root"
      className={sceneBarClassName}
      data-workbench-pane={pane}
      data-canvas-drop-state={canAcceptTab ? (activeCanvasDrop ? 'active' : 'available') : undefined}
      data-canvas-drop-target={activeCanvasDrop ? 'true' : undefined}
      onContextMenuCapture={event => clearContainedSelection(event.currentTarget)}
      onDragOver={event => {
        if (isSceneTabDrag(event.dataTransfer)) setOfferedSceneTab(true);
        if (!isSessionTabDrag(event.dataTransfer) && !isSceneTabDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        // Also recover the offer if this header mounted during an existing drag.
        setOfferedCanvasTabId(useAgentCanvasStore.getState().draggingTabId);
        const target = getCanvasDropTarget(event);
        setCanvasDrop(previous => previous && previous.target?.tabId === target?.tabId
          && previous.target?.placement === target?.placement ? previous : { target });
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setCanvasDrop(null);
      }}
      onDrop={event => {
        if (isSceneTabDrag(event.dataTransfer)) { event.preventDefault(); event.stopPropagation(); void dropSceneTab(event.dataTransfer, pane, getCanvasDropTarget(event)); return; }
        if (!isSessionTabDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
        dropSessionTabOnWorkbench(event.dataTransfer, getCanvasDropTarget(event), pane);
        setCanvasDrop(null);
      }}
    >
      <div
        ref={tabRegionRef}
        className="openbitfun-scene-bar__tab-region"
        data-overflow={tabScrollState.hasOverflow ? 'true' : 'false'}
        data-compressed={compressed ? 'true' : 'false'}
        data-openbitfun-component="scene-bar"
        data-openbitfun-part="tabs"
      >
        <TabGroup
          ref={tabsRef}
          className="openbitfun-scene-bar__tabs"
          aria-label={t('sceneBar.tabsLabel')}
          items={tabItems}
          renderItem={(item, node) => {
            const tabId = item.value as SceneTabId;
            const tab = openTabs.find(candidate => candidate.id === tabId);
            const resource = tab?.contentId ? resources[tab.contentId] : undefined;
            const wsId = tab?.session ? sessionSceneWorkspaceId(tab.session) : undefined;
            const ws = wsId ? workspacesById.get(wsId) : undefined;
            const wsName = getWorkspaceDisplayName(ws ?? null);
            const title = resource?.target.kind === 'file'
              ? [resource.scope.surfaceId, resource.scope.remoteConnectionId, resource.target.path].filter(Boolean).join(' · ')
              : wsName && typeof item.label === 'string'
                ? `${wsName} · ${item.label}`
                : typeof item.label === 'string'
                  ? item.label
                  : undefined;
            const group = groupStarts.get(tabId);
            const itemNode = <div className="openbitfun-scene-bar__item" draggable title={title}
              data-scene-tab-id={tabId}
              data-pinned={tab?.pinned ? 'true' : undefined}
              data-ephemeral={tab?.ephemeral ? 'true' : undefined}
              data-pending={pendingTabId === tabId || undefined}
              data-canvas-drop-position={activeCanvasDrop?.target?.tabId === tabId ? activeCanvasDrop.target.placement : undefined}
              onPointerDown={event => {
                const isCloseTarget = event.target instanceof Element
                  && Boolean(event.target.closest('[data-scene-bar-part="closeTab"]'));
                pointerDownOnCloseRef.current = isCloseTarget;
                if (isCloseTarget) return;
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                if (event.target instanceof Element && event.target.closest('[role="tab"]:disabled')) return;
                scheduleSessionTabPrewarm(tab, true);
                if (tabId !== selectedTabId) {
                  lastPointerActivatedRef.current = { tabId, at: performance.now() };
                  activateScene(tabId);
                }
              }}
              onPointerUp={() => {
                pointerDownOnCloseRef.current = false;
              }}
              onPointerCancel={() => {
                pointerDownOnCloseRef.current = false;
              }}
              onClick={event => {
                // TabGroup falls back to its first item when the controlled
                // value is empty. In the shell idle state that fallback must
                // not swallow clicks on a retained background tab.
                const recent = lastPointerActivatedRef.current;
                if (recent && recent.tabId === tabId && performance.now() - recent.at < POINTER_CLICK_DEDUP_MS) {
                  lastPointerActivatedRef.current = null;
                  return;
                }
                if (selectedTabId !== null) return;
                if (event.target instanceof Element
                  && event.target.closest('[data-scene-bar-part="closeTab"]')) return;
                activateScene(tabId);
              }}
              onContextMenu={event => handleContextMenu(event, tabId)}
              onPointerEnter={event => {
                scheduleSessionTabPrewarm(tab);
                if (!tabScrollState.hasOverflow) return;
                const item = event.currentTarget;
                requestAnimationFrame(() => revealGrownTab(item));
              }}
              onPointerLeave={() => {
                cancelTabHoverPrewarm();
              }}
              onTransitionEnd={event => {
                if (event.propertyName === 'padding-inline-end') revealGrownTab(event.currentTarget);
              }}
              onDragStart={event => {
                if (pointerDownOnCloseRef.current) {
                  pointerDownOnCloseRef.current = false;
                  event.preventDefault();
                  return;
                }
                writeSceneTabDrag(event.dataTransfer, tabId);
              }}
              onDragEnd={() => {
                pointerDownOnCloseRef.current = false;
                endSceneTabDrag();
              }}
            >{node}</div>;
            if (!group) return itemNode;
            // Named once, ahead of the device's tabs; the tabs carry the name
            // to assistive tech through aria-describedby.
            return <>
              <span className="openbitfun-scene-bar__device-group" role="presentation"
                id={`${groupLabelId}-${group.order}`}
                data-current={group.current || undefined}
                data-first={group.order === 0 || undefined}
                data-openbitfun-component="scene-bar" data-openbitfun-part="tabDevice"
                onContextMenu={event => handleDeviceGroupContextMenu(event, group)}>
                <OverflowText className="openbitfun-scene-bar__device-group-name">{group.name}</OverflowText>
              </span>
              {itemNode}
            </>;
          }}
          size="sm"
          value={selectedTabId ?? undefined}
          aria-busy={Boolean(pendingTabId)}
          onValueChange={handleTabValueChange}
          onScroll={handleTabsScroll}
          onWheel={handleTabsWheel}
          onKeyDown={handleTabsKeyDown}
          onMouseDown={handleTabsMouseDown}
          onAuxClick={handleTabsAuxClick}
          data-scene-bar-part="tabs"
          data-compressed={compressed ? 'true' : undefined}
        />

        {pane === 'primary' && (
          <div className="openbitfun-scene-bar__end-actions">
            <Tooltip content={t('nav.sessions.newSession')} placement="bottom">
              <IconButton
                className="openbitfun-scene-bar__new-tab"
                size="xs"
                variant="quiet"
                aria-label={t('nav.sessions.newSession')}
                onClick={() => { void activateProductAction('session.new'); }}
                data-testid="scene-bar-new-tab"
                icon={<Icon name="plus" size="sm" />}
              />
            </Tooltip>
            <SceneTabArchiveDrawer
              openTabs={shownTabs}
              archivedTabs={archivedTabs}
              activeTabId={selectedTabId}
              tabDefs={tabDefs}
              sessionLabels={sessionLabels}
              workspacesById={workspacesById}
              canClearIdle={canClearIdle}
              onActivateTab={activateScene}
              onRestoreArchived={restoreArchivedTab}
              onClearIdle={clearIdleTabs}
              undoNotice={undoNotice}
            />
          </div>
        )}
      </div>
      {showDropHint && canAcceptTab && (
        <div className="openbitfun-scene-bar__drop-hint" role="status"
          data-openbitfun-component="scene-bar" data-openbitfun-part="dropHint">
          {/* Both labels reserve the same slot, keeping drop geometry stable. */}
          <span aria-hidden={Boolean(activeCanvasDrop)}>{tComponents(offeredSceneTab ? 'canvas.dragTabHere' : 'workbench.dragToPopOut')}</span>
          <span aria-hidden={!activeCanvasDrop}>{tComponents(offeredSceneTab ? 'canvas.dragTabHere' : 'workbench.releaseToPopOut')}</span>
        </div>
      )}
    </div>
  );
};

export default SceneBar;
