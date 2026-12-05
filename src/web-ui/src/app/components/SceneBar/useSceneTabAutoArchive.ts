import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { sessionNavStatusService } from '@/flow_chat/services/sessionNavStatusService';
import { isSceneTabClosable } from '../../scenes/registry';
import { useSceneStore } from '../../stores/sceneStore';
import { selectedScene, workbenchPanes } from '../../workbench/scenePaneModel';
import {
  isTrackCompressed,
  selectClearableIdleTabIds,
  selectOverflowArchiveIds,
  type ArchiveProtectionContext,
} from './sceneTabCapacity';
import type { ArchivedSceneTab, SceneTab, SceneTabDef, SceneTabId } from './types';

const UNDO_TOAST_DURATION_MS = 4500;
const BUSY_STATUS_KINDS = new Set(['running', 'queued', 'approval', 'input']);

interface UseSceneTabAutoArchiveOptions {
  trackRef: RefObject<HTMLDivElement | null>;
  visibleTabs: readonly SceneTab[];
  tabDefs: readonly SceneTabDef[];
  sessionLabels: Readonly<Record<string, { title: string }>>;
  enabled: boolean;
}

export interface UndoClearNotice {
  count: number;
  onUndo: () => void;
  onDismiss: () => void;
}

function collectRunningSessionIds(tabs: readonly SceneTab[]): Set<string> {
  const running = new Set<string>();
  for (const tab of tabs) {
    if (!tab.session) continue;
    const { surfaceId, sessionId } = tab.session;
    const snapshot = sessionNavStatusService.getSnapshot(sessionId);
    if (
      BUSY_STATUS_KINDS.has(snapshot.kind)
      || sessionNavStatusService.isSurfaceRunning(surfaceId, sessionId)
      || sessionNavStatusService.isRunning(sessionId)
    ) {
      running.add(sessionId);
    }
  }
  return running;
}

function buildTitleSnapshots(
  tabs: readonly SceneTab[],
  sessionLabels: Readonly<Record<string, { title: string }>>,
  tabDefs: readonly SceneTabDef[],
): Record<string, string> {
  const snapshots: Record<string, string> = {};
  for (const tab of tabs) {
    const title = sessionLabels[tab.id]?.title ?? tabDefs.find(def => def.id === tab.id)?.label;
    if (title) snapshots[tab.id] = title;
  }
  return snapshots;
}

export function useSceneTabAutoArchive({
  trackRef,
  visibleTabs,
  tabDefs,
  sessionLabels,
  enabled,
}: UseSceneTabAutoArchiveOptions) {
  const [compressed, setCompressed] = useState(false);
  const [undoEntries, setUndoEntries] = useState<ArchivedSceneTab[] | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const suspendedAfterUndoRef = useRef(false);
  const prevTabCountRef = useRef(visibleTabs.length);
  const prevWidthRef = useRef(0);

  const latestRef = useRef({ visibleTabs, tabDefs, sessionLabels, enabled });
  latestRef.current = { visibleTabs, tabDefs, sessionLabels, enabled };

  const buildProtectionContext = useCallback((): ArchiveProtectionContext => {
    const storeState = useSceneStore.getState();
    const { visibleTabs: tabs, tabDefs: defs } = latestRef.current;
    const protectedIds = new Set<SceneTabId>();
    if (storeState.activeTabId) protectedIds.add(storeState.activeTabId);
    if (storeState.pendingTabId) protectedIds.add(storeState.pendingTabId);
    for (const pane of workbenchPanes) {
      const id = selectedScene(storeState.paneSelections[pane]);
      if (id) protectedIds.add(id);
    }
    return {
      protectedIds,
      runningSessionIds: collectRunningSessionIds(tabs),
      isClosable: (id: SceneTabId) => isSceneTabClosable(defs.find(def => def.id === id)),
    };
  }, []);

  const evaluateCapacity = useCallback(() => {
    const track = trackRef.current;
    const width = track?.clientWidth ?? 0;
    const { visibleTabs: tabs, tabDefs: defs, sessionLabels: labels, enabled: isEnabled } = latestRef.current;

    const nextCompressed = isTrackCompressed(width, tabs.length);
    setCompressed(prev => (prev === nextCompressed ? prev : nextCompressed));

    if (!isEnabled || width <= 0) return;

    // Resume auto-archive after an undo once the user adds another tab or shrinks the window.
    if (suspendedAfterUndoRef.current) {
      if (tabs.length > prevTabCountRef.current || (prevWidthRef.current > 0 && width < prevWidthRef.current - 8)) {
        suspendedAfterUndoRef.current = false;
      } else {
        prevTabCountRef.current = tabs.length;
        prevWidthRef.current = width;
        return;
      }
    }

    prevTabCountRef.current = tabs.length;
    prevWidthRef.current = width;

    const overflowIds = selectOverflowArchiveIds(tabs, width, buildProtectionContext());
    if (overflowIds.length > 0) {
      const snapshots = buildTitleSnapshots(tabs, labels, defs);
      useSceneStore.getState().archiveSceneTabs(overflowIds, 'auto', snapshots);
    }
  }, [buildProtectionContext, trackRef]);

  useLayoutEffect(() => {
    evaluateCapacity();
  }, [evaluateCapacity, visibleTabs]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => evaluateCapacity());
    observer.observe(track);
    return () => observer.disconnect();
  }, [evaluateCapacity, trackRef]);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
      }
    };
  }, []);

  const dismissUndo = useCallback(() => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setUndoEntries(null);
  }, []);

  const handleUndoClear = useCallback(() => {
    setUndoEntries(current => {
      if (current && current.length > 0) {
        suspendedAfterUndoRef.current = true;
        useSceneStore.getState().restoreArchivedBatch(current);
      }
      return null;
    });
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  }, []);

  const clearIdleTabs = useCallback(() => {
    const { visibleTabs: tabs, tabDefs: defs, sessionLabels: labels } = latestRef.current;
    const idleIds = selectClearableIdleTabIds(tabs, buildProtectionContext());
    if (idleIds.length === 0) return;
    const snapshots = buildTitleSnapshots(tabs, labels, defs);
    const archived = useSceneStore.getState().archiveSceneTabs(idleIds, 'cleared', snapshots);
    if (archived.length === 0) return;

    setUndoEntries(archived);
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
    }
    undoTimerRef.current = window.setTimeout(() => {
      undoTimerRef.current = null;
      setUndoEntries(null);
    }, UNDO_TOAST_DURATION_MS);
  }, [buildProtectionContext]);

  const canClearIdle = selectClearableIdleTabIds(visibleTabs, buildProtectionContext()).length > 0;

  const undoNotice: UndoClearNotice | null = undoEntries && undoEntries.length > 0
    ? { count: undoEntries.length, onUndo: handleUndoClear, onDismiss: dismissUndo }
    : null;

  return {
    compressed,
    canClearIdle,
    clearIdleTabs,
    undoNotice,
  };
}
