/**
 * KeepAliveFlowChatHost — LRU keep-alive pool for hot main-pane sessions.
 *
 * Keeps the most recently active conversation views mounted in hidden slots
 * (`visibility: hidden; contain: strict`) while sharing the single main
 * composer (`ChatInput`) and context store. Switching among hot sessions
 * becomes a pure visibility flip with zero VirtualMessageList remount, zero
 * Markdown re-parsing, and zero Opening Reveal frame stall.
 *
 * Background slots pause FlowChatStore subscriptions so 60Hz streaming in
 * inactive sessions causes zero offscreen React renders; activating a slot
 * flushes the latest session snapshot synchronously in `useLayoutEffect`.
 */

import React, { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getActiveSurfaceId, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import {
  createModernFlowChatStore,
  ModernFlowChatStoreContext,
} from '@/flow_chat/store/modernFlowChatStore';
import {
  ConversationViewActiveContext,
  ConversationViewScopeContext,
  isSameProjectedSession,
  type ConversationViewScope,
} from '@/flow_chat/contexts/conversationViewScope';
import { ModernFlowChatContainer as FlowChatContainer } from '@/flow_chat/components/modern/ModernFlowChatContainer';
import { useFlowChatSync } from '@/flow_chat/components/modern/useFlowChatSync';
import { claimScopedActiveSessionProjection } from '@/flow_chat/services/storeSync';
import { recordFlowChatDiagnostic } from '@/flow_chat/services/flowChatDiagnosticsBridge';
import { useSceneStore } from '@/app/stores/sceneStore';
import { parseSessionSceneTabId } from '@/app/components/SceneBar/types';
import type { LineRange } from '@/shared/editor/LineRange';

export const MAX_HOT_SESSION_SLOTS = 3;

export interface KeepAliveFlowChatHostProps {
  className?: string;
  isSceneActive: boolean;
  resizeSuspended?: boolean;
  contentWidth?: number;
  isRightPanelOpen?: boolean;
  onToggleRightPanel?: () => void;
  emptyState?: React.ReactNode;
  onOpenVisualization?: (type: string, data: any) => void;
  onFileViewRequest?: (filePath: string, fileName: string, lineRange?: LineRange) => void;
  onTabOpen?: (tabInfo: any) => void;
  /** Override max keep-alive slots (defaults to MAX_HOT_SESSION_SLOTS). */
  maxHotSessions?: number;
}

interface HotSessionViewProviderProps {
  surfaceId: string;
  sessionId: string;
  /** Whether this slot is the currently selected main session (independent of scene visibility). */
  isSelectedSlot: boolean;
  /** Whether this slot is both selected and in a visible/active scene. */
  isActive: boolean;
  children: React.ReactNode;
}

const HotSessionViewProvider: React.FC<HotSessionViewProviderProps> = ({
  surfaceId,
  sessionId,
  isSelectedSlot,
  isActive,
  children,
}) => {
  const scope = useMemo<ConversationViewScope>(
    () => ({
      surfaceId,
      sessionId,
      viewId: `hot-main:${sessionId}`,
      presentation: 'standard',
    }),
    [surfaceId, sessionId],
  );

  const selectSession = useCallback(
    () => (
      getActiveSurfaceId() === surfaceId
        ? flowChatStore.getState().sessions.get(sessionId) ?? null
        : null
    ),
    [surfaceId, sessionId],
  );

  const [projection] = useState(() => createModernFlowChatStore(selectSession()));

  // Keep ownership of the scoped projection claim tied to slot selection
  // rather than scene visibility. Leaving the session scene pauses our own
  // projection updates below (`isActive=false`) without releasing the claim
  // back to the always-on global `defaultModernFlowChatStore`, which would
  // otherwise rebuild `virtualItems` on every background streaming chunk.
  useLayoutEffect(() => {
    if (!isSelectedSlot) return;
    return claimScopedActiveSessionProjection(sessionId);
  }, [isSelectedSlot, sessionId]);

  useLayoutEffect(() => {
    if (!isActive) {
      // While hidden (either inactive slot OR inactive scene), stay paused on
      // normal streaming updates, but release retained projections immediately
      // if FlowChatStore evicts this session or switches surfaces.
      const syncEvictionOrRemoval = () => {
        const current = selectSession();
        const projected = projection.getState().activeSession;
        if (!projected) return;
        if (!current || (current.historyState === 'metadata-only' && current.dialogTurns.length === 0)) {
          projection.getState().clear();
          return;
        }
        if (current.dialogTurns.length < projected.dialogTurns.length) {
          // Stage-1 eviction trimmed older turns; drop the pre-eviction
          // Session/VirtualItems snapshot so evicted turns can be GC'd.
          projection.getState().setActiveSession(current);
        }
      };
      syncEvictionOrRemoval();
      const unsubscribe = typeof flowChatStore.subscribeSelector === 'function'
        ? flowChatStore.subscribeSelector(
            state => {
              if (getActiveSurfaceId() !== surfaceId) return 'surface-inactive';
              const s = state.sessions.get(sessionId);
              if (!s) return 'missing';
              return `${s.historyState}:${s.dialogTurns.length}:${s.isPartial ? 1 : 0}`;
            },
            syncEvictionOrRemoval,
          )
        : flowChatStore.subscribe(syncEvictionOrRemoval);
      const stopSurface = onSurfaceActivated(syncEvictionOrRemoval);
      return () => { unsubscribe(); stopSurface(); };
    }

    const sync = () => {
      const session = selectSession();
      if (!isSameProjectedSession(projection.getState().activeSession, session)) {
        projection.getState().setActiveSession(session);
      }
    };

    // Flush synchronously on reactivation so background updates appear on the
    // very first painted frame without any stale flash.
    sync();

    const unsubscribe = typeof flowChatStore.subscribeSelector === 'function'
      ? flowChatStore.subscribeSelector(
          state => (getActiveSurfaceId() === surfaceId ? state.sessions.get(sessionId) ?? null : null),
          () => sync(),
        )
      : flowChatStore.subscribe(sync);
    const stopSurface = onSurfaceActivated(sync);

    return () => {
      unsubscribe();
      stopSurface();
    };
  }, [isActive, projection, selectSession, surfaceId, sessionId]);

  return (
    <ConversationViewScopeContext.Provider value={scope}>
      <ConversationViewActiveContext.Provider value={isActive}>
        <ModernFlowChatStoreContext.Provider value={projection}>
          {children}
        </ModernFlowChatStoreContext.Provider>
      </ConversationViewActiveContext.Provider>
    </ConversationViewScopeContext.Provider>
  );
};

interface HotSessionSlotProps extends Omit<KeepAliveFlowChatHostProps, 'maxHotSessions'> {
  surfaceId: string;
  sessionId: string;
  isActive: boolean;
}

const HotSessionSlot = memo<HotSessionSlotProps>(({
  surfaceId,
  sessionId,
  isActive,
  isSceneActive,
  className,
  resizeSuspended,
  contentWidth,
  isRightPanelOpen,
  onToggleRightPanel,
  emptyState,
  onOpenVisualization,
  onFileViewRequest,
  onTabOpen,
}) => {
  const slotRef = useRef<HTMLDivElement>(null);
  const slotActive = isActive && isSceneActive;

  const prevSlotActiveRef = useRef<boolean>(slotActive);
  useLayoutEffect(() => {
    const element = slotRef.current;
    if (element) {
      element.inert = !slotActive;
      if (slotActive) {
        // Self-heal any stale inert attribute left behind across modal/scene flips.
        element.removeAttribute('inert');
      }
    }
    if (prevSlotActiveRef.current !== slotActive) {
      prevSlotActiveRef.current = slotActive;
      recordFlowChatDiagnostic('keep_alive_slot_activation', {
        sessionId,
        surfaceId,
        isActive,
        isSceneActive,
        slotActive,
      });
    }
  }, [slotActive, isActive, isSceneActive, sessionId, surfaceId]);
  return (
    <div
      ref={slotRef}
      className={[
        'openbitfun-chat-pane__session-slot',
        isActive ? 'openbitfun-chat-pane__session-slot--active' : 'openbitfun-chat-pane__session-slot--inactive',
      ].join(' ')}
      data-testid="chat-pane-session-slot"
      data-hot-session-id={sessionId}
      data-session-slot-active={isActive ? 'true' : 'false'}
      aria-hidden={!isActive}
    >
      <HotSessionViewProvider
        surfaceId={surfaceId}
        sessionId={sessionId}
        isSelectedSlot={isActive}
        isActive={slotActive}
      >
        <FlowChatContainer
          className={className}
          isViewportActive={slotActive}
          resizeSuspended={resizeSuspended}
          contentWidth={contentWidth}
          isRightPanelOpen={isRightPanelOpen}
          onToggleRightPanel={onToggleRightPanel}
          emptyState={emptyState}
          onOpenVisualization={onOpenVisualization}
          onFileViewRequest={onFileViewRequest}
          onTabOpen={onTabOpen}
        />
      </HotSessionViewProvider>
    </div>
  );
});
HotSessionSlot.displayName = 'HotSessionSlot';

interface PoolSnapshot {
  activeSessionId: string | null;
  activeSessionExists: boolean;
  sessionCount: number;
}

const EMPTY_POOL_SNAPSHOT: PoolSnapshot = {
  activeSessionId: null,
  activeSessionExists: false,
  sessionCount: 0,
};

function hasLiveFlowChatStore(): boolean {
  return (
    typeof flowChatStore?.getState === 'function'
    && typeof flowChatStore?.subscribe === 'function'
  );
}

function readPoolSnapshot(previous: PoolSnapshot): PoolSnapshot {
  if (!hasLiveFlowChatStore()) return EMPTY_POOL_SNAPSHOT;
  const state = flowChatStore.getState();
  const activeSessionId = state.activeSessionId ?? null;
  const activeSessionExists = Boolean(activeSessionId && state.sessions?.has(activeSessionId));
  const sessionCount = state.sessions?.size ?? 0;
  if (
    previous.activeSessionId === activeSessionId
    && previous.activeSessionExists === activeSessionExists
    && previous.sessionCount === sessionCount
  ) {
    return previous;
  }
  return { activeSessionId, activeSessionExists, sessionCount };
}

function collectOpenSurfaceSessionIds(surfaceId: string): { ids: Set<string>; hasSurfaceSessionTabs: boolean } {
  const sceneState = useSceneStore.getState();
  const ids = new Set<string>();
  let hasSurfaceSessionTabs = false;

  for (const tab of sceneState.openTabs) {
    if (tab.session?.surfaceId === surfaceId) {
      hasSurfaceSessionTabs = true;
      ids.add(tab.session.sessionId);
    }
  }
  if (sceneState.pendingTabId) {
    const pendingTarget = parseSessionSceneTabId(sceneState.pendingTabId);
    if (pendingTarget?.surfaceId === surfaceId) {
      hasSurfaceSessionTabs = true;
      ids.add(pendingTarget.sessionId);
    }
  }
  return { ids, hasSurfaceSessionTabs };
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * Reconciles the hot session LRU pool while keeping DOM slot order stable so
 * activating an already-mounted slot never reorders DOM nodes.
 */
export function reconcileHotSessionPool(
  currentSlots: readonly string[],
  lruOrder: string[],
  params: {
    activeSessionId: string | null;
    existingSessionIds: ReadonlySet<string>;
    openTabSessionIds: ReadonlySet<string>;
    hasSurfaceSessionTabs: boolean;
    maxSlots: number;
  },
): { slots: string[]; lruOrder: string[] } {
  const { activeSessionId, existingSessionIds, openTabSessionIds, hasSurfaceSessionTabs, maxSlots } = params;
  const limit = Math.max(1, maxSlots);

  const shouldRetain = (id: string): boolean => {
    if (!existingSessionIds.has(id)) return false;
    if (id === activeSessionId) return true;
    if (hasSurfaceSessionTabs && !openTabSessionIds.has(id)) return false;
    return true;
  };

  let slots = currentSlots.filter(shouldRetain);
  let nextLru = lruOrder.filter(id => slots.includes(id));

  if (activeSessionId && existingSessionIds.has(activeSessionId)) {
    if (!slots.includes(activeSessionId)) {
      slots = [...slots, activeSessionId];
    }
    nextLru = [...nextLru.filter(id => id !== activeSessionId), activeSessionId];
  }

  // Ensure every remaining slot appears in LRU order.
  for (const id of slots) {
    if (!nextLru.includes(id)) {
      nextLru = [id, ...nextLru];
    }
  }

  while (slots.length > limit) {
    const evictId = nextLru.find(id => id !== activeSessionId);
    if (!evictId) break;
    slots = slots.filter(id => id !== evictId);
    nextLru = nextLru.filter(id => id !== evictId);
  }

  return { slots, lruOrder: nextLru };
}

const MainSessionSyncBridge: React.FC<{ syncDefaultStore: boolean }> = ({ syncDefaultStore }) => {
  useFlowChatSync({ syncDefaultStore });
  return null;
};

export const KeepAliveFlowChatHost: React.FC<KeepAliveFlowChatHostProps> = ({
  maxHotSessions = MAX_HOT_SESSION_SLOTS,
  ...containerProps
}) => {
  const liveStore = hasLiveFlowChatStore();

  const surfaceId = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceId, getActiveSurfaceId);

  const poolSnapshotRef = useRef<PoolSnapshot>(EMPTY_POOL_SNAPSHOT);
  const getPoolSnapshot = useCallback(() => {
    poolSnapshotRef.current = readPoolSnapshot(poolSnapshotRef.current);
    return poolSnapshotRef.current;
  }, []);
  const subscribePoolSnapshot = useCallback((notify: () => void) => {
    if (!hasLiveFlowChatStore()) return () => {};
    if (typeof flowChatStore.subscribeSelector === 'function') {
      return flowChatStore.subscribeSelector(
        state => `${state.activeSessionId ?? ''}:${state.sessions.has(state.activeSessionId ?? '') ? '1' : '0'}:${state.sessions.size}`,
        notify,
      );
    }
    return flowChatStore.subscribe(notify);
  }, []);
  const poolSnapshot = useSyncExternalStore(subscribePoolSnapshot, getPoolSnapshot, getPoolSnapshot);

  // Track which sessions remain open in the top tab strip so closed tabs are
  // immediately evicted from the keep-alive pool.
  const openTabsRef = useRef<{ surfaceId: string; ids: Set<string>; hasSurfaceSessionTabs: boolean }>({
    surfaceId,
    ids: new Set(),
    hasSurfaceSessionTabs: false,
  });
  const getOpenTabsSnapshot = useCallback(() => {
    const next = collectOpenSurfaceSessionIds(surfaceId);
    const prev = openTabsRef.current;
    if (
      prev.surfaceId === surfaceId
      && prev.hasSurfaceSessionTabs === next.hasSurfaceSessionTabs
      && sameSet(prev.ids, next.ids)
    ) {
      return prev;
    }
    openTabsRef.current = { surfaceId, ...next };
    return openTabsRef.current;
  }, [surfaceId]);
  const subscribeOpenTabs = useCallback((notify: () => void) => useSceneStore.subscribe(notify), []);
  const openTabsSnapshot = useSyncExternalStore(subscribeOpenTabs, getOpenTabsSnapshot, getOpenTabsSnapshot);

  const slotSurfaceRef = useRef<string>(surfaceId);
  const slotsRef = useRef<string[]>([]);
  const lruOrderRef = useRef<string[]>([]);

  if (slotSurfaceRef.current !== surfaceId) {
    slotSurfaceRef.current = surfaceId;
    slotsRef.current = [];
    lruOrderRef.current = [];
  }

  let keptSlots: string[] = [];
  if (liveStore) {
    const sessions = flowChatStore.getState().sessions;
    const existingIds = new Set<string>(sessions.keys());
    const reconciled = reconcileHotSessionPool(slotsRef.current, lruOrderRef.current, {
      activeSessionId: poolSnapshot.activeSessionExists ? poolSnapshot.activeSessionId : null,
      existingSessionIds: existingIds,
      openTabSessionIds: openTabsSnapshot.ids,
      hasSurfaceSessionTabs: openTabsSnapshot.hasSurfaceSessionTabs,
      maxSlots: maxHotSessions,
    });
    if (!sameStringArray(slotsRef.current, reconciled.slots)) {
      slotsRef.current = reconciled.slots;
    }
    lruOrderRef.current = reconciled.lruOrder;
    keptSlots = slotsRef.current;
  }

  // Fallback for uninitialized/mocked store environments or empty-session state
  // with no retained slots: render the single container directly.
  if (!liveStore || (!poolSnapshot.activeSessionExists && keptSlots.length === 0)) {
    return (
      <FlowChatContainer
        className={containerProps.className}
        isViewportActive={containerProps.isSceneActive}
        resizeSuspended={containerProps.resizeSuspended}
        contentWidth={containerProps.contentWidth}
        isRightPanelOpen={containerProps.isRightPanelOpen}
        onToggleRightPanel={containerProps.onToggleRightPanel}
        emptyState={containerProps.emptyState}
        onOpenVisualization={containerProps.onOpenVisualization}
        onFileViewRequest={containerProps.onFileViewRequest}
        onTabOpen={containerProps.onTabOpen}
      />
    );
  }

  return (
    <div
      className="openbitfun-chat-pane__session-stack"
      data-testid="chat-pane-session-stack"
      data-hot-session-count={keptSlots.length}
    >
      {/* Preserve session-title-generated listener without duplicating active-session
          projection into defaultModernFlowChatStore while a HotSessionSlot owns it. */}
      <MainSessionSyncBridge syncDefaultStore={!poolSnapshot.activeSessionExists} />
      {keptSlots.map(sessionId => (
        <HotSessionSlot
          key={`${surfaceId}:${sessionId}`}
          surfaceId={surfaceId}
          sessionId={sessionId}
          isActive={poolSnapshot.activeSessionExists && poolSnapshot.activeSessionId === sessionId}
          {...containerProps}
        />
      ))}
      {!poolSnapshot.activeSessionExists && (
        <div
          className="openbitfun-chat-pane__session-slot openbitfun-chat-pane__session-slot--active"
          data-testid="chat-pane-session-slot"
          data-session-slot-active="true"
        >
          <FlowChatContainer
            className={containerProps.className}
            isViewportActive={containerProps.isSceneActive}
            resizeSuspended={containerProps.resizeSuspended}
            contentWidth={containerProps.contentWidth}
            isRightPanelOpen={containerProps.isRightPanelOpen}
            onToggleRightPanel={containerProps.onToggleRightPanel}
            emptyState={containerProps.emptyState}
            onOpenVisualization={containerProps.onOpenVisualization}
            onFileViewRequest={containerProps.onFileViewRequest}
            onTabOpen={containerProps.onTabOpen}
          />
        </div>
      )}
    </div>
  );
};

KeepAliveFlowChatHost.displayName = 'KeepAliveFlowChatHost';
