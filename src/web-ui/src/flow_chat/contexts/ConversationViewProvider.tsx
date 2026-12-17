import { useCallback, useLayoutEffect, useState, type PropsWithChildren } from 'react';
import { getActiveSurfaceId, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { createConversationContextStore, ConversationContextStoreContext } from '@/shared/stores/contextStore';
import { flowChatStore } from '../store/FlowChatStore';
import { createModernFlowChatStore, ModernFlowChatStoreContext } from '../store/modernFlowChatStore';
import { createChatInputStateStore, ChatInputStateStoreContext } from '../store/chatInputStateStore';
import {
  ConversationViewActiveContext,
  ConversationViewScopeContext,
  isSameProjectedSession,
  type ConversationViewScope,
} from './conversationViewScope';

export interface ConversationViewProviderProps {
  scope: ConversationViewScope;
  /**
   * Whether this conversation view is currently visible/active.
   * When false, high-frequency streaming projection updates are paused while
   * lightweight deletion/eviction/surface-switch cleanup remains active.
   */
  isActive?: boolean;
}

/** View-local projections and geometry; all sessions and execution remain shared. */
export function ConversationViewProvider({
  scope,
  isActive = true,
  children,
}: PropsWithChildren<ConversationViewProviderProps>) {
  const selectSession = useCallback(() => getActiveSurfaceId() === scope.surfaceId
    ? flowChatStore.getState().sessions.get(scope.sessionId) ?? null : null, [scope.surfaceId, scope.sessionId]);
  const [projection] = useState(() => createModernFlowChatStore(selectSession()));
  const [contexts] = useState(createConversationContextStore);
  const [geometry] = useState(createChatInputStateStore);

  useLayoutEffect(() => {
    const sync = () => {
      const session = selectSession();
      if (!isSameProjectedSession(projection.getState().activeSession, session)) {
        projection.getState().setActiveSession(session);
      }
    };

    if (!isActive) {
      // While inactive, pause high-frequency streaming projection rebuilds,
      // but still react immediately to deletion, surface switch, or eviction
      // so stale snapshots do not pin evicted turns in memory.
      const syncEvictionOrRemoval = () => {
        const current = selectSession();
        const projected = projection.getState().activeSession;
        if (!projected) return;
        if (!current || (current.historyState === 'metadata-only' && current.dialogTurns.length === 0)) {
          projection.getState().clear();
          return;
        }
        if (current.sessionId !== projected.sessionId) {
          projection.getState().clear();
          return;
        }
        if (current.dialogTurns.length < projected.dialogTurns.length) {
          projection.getState().setActiveSession(current);
        }
      };

      syncEvictionOrRemoval();
      const unsubscribe = typeof flowChatStore.subscribeSelector === 'function'
        ? flowChatStore.subscribeSelector(
            state => {
              if (getActiveSurfaceId() !== scope.surfaceId) return 'surface-inactive';
              const s = state.sessions.get(scope.sessionId);
              if (!s) return 'missing';
              return `${s.historyState}:${s.dialogTurns.length}:${s.isPartial ? 1 : 0}`;
            },
            syncEvictionOrRemoval,
          )
        : flowChatStore.subscribe(syncEvictionOrRemoval);
      const stopSurface = onSurfaceActivated(syncEvictionOrRemoval);
      return () => { unsubscribe(); stopSurface(); };
    }

    sync();
    const unsubscribe = typeof flowChatStore.subscribeSelector === 'function'
      ? flowChatStore.subscribeSelector(
          state => (getActiveSurfaceId() === scope.surfaceId ? state.sessions.get(scope.sessionId) ?? null : null),
          () => sync(),
        )
      : flowChatStore.subscribe(sync);
    const stopSurface = onSurfaceActivated(sync);
    return () => { unsubscribe(); stopSurface(); };
  }, [isActive, scope.surfaceId, scope.sessionId, selectSession, projection]);

  return <ConversationViewScopeContext.Provider value={scope}>
    <ConversationViewActiveContext.Provider value={isActive}>
      <ModernFlowChatStoreContext.Provider value={projection}>
        <ConversationContextStoreContext.Provider value={contexts}>
          <ChatInputStateStoreContext.Provider value={geometry}>{children}</ChatInputStateStoreContext.Provider>
        </ConversationContextStoreContext.Provider>
      </ModernFlowChatStoreContext.Provider>
    </ConversationViewActiveContext.Provider>
  </ConversationViewScopeContext.Provider>;
}
