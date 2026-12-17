import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { getActiveSurfaceId, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { flowChatStore } from '../store/FlowChatStore';
import { stateMachineManager } from '../state-machine';
import { ProcessingPhase } from '../state-machine/types';
import { useConversationViewActive, useConversationViewScope } from '../contexts/conversationViewScope';

export interface ActiveSessionState {
  sessionId: string | null;
  isProcessing: boolean;
  processingPhase: ProcessingPhase | null;
  error: string | null;
  status: 'active' | 'idle' | 'error';
}

/** Explicit view selection takes precedence over the main scene selection. */
export const useActiveSessionState = (): ActiveSessionState => {
  const scope = useConversationViewScope();
  const isViewActive = useConversationViewActive();
  const surfaceId = scope?.surfaceId;
  const sessionId = scope?.sessionId;
  const getSnapshot = useMemo(() => {
    let previous: ActiveSessionState | undefined;
    return () => {
      const state = flowChatStore.getState();
      const session = sessionId !== undefined && surfaceId !== undefined
        ? (surfaceId === getActiveSurfaceId() ? state.sessions.get(sessionId) : undefined)
        : state.sessions.get(state.activeSessionId ?? '');
      const machine = session ? stateMachineManager.get(session.sessionId) : undefined;
      const next: ActiveSessionState = {
        sessionId: session?.sessionId ?? null,
        isProcessing: machine?.getCurrentState() === 'processing',
        processingPhase: machine?.getContext().processingPhase ?? null,
        error: session?.error ?? null,
        status: session?.status ?? 'idle',
      };
      if (!previous || Object.keys(next).some(key => next[key as keyof ActiveSessionState] !== previous![key as keyof ActiveSessionState])) previous = next;
      return previous;
    };
  }, [surfaceId, sessionId]);
  const subscribe = useCallback((notify: () => void) => {
    // While this conversation view is inactive (background scene or hidden
    // keep-alive slot), pause live streaming/state-machine wakeups so hidden
    // subtrees cannot bypass the provider active gate and re-render per chunk.
    // Reactivating flips `isViewActive` -> `subscribe` re-runs and reads the
    // latest snapshot synchronously via `useSyncExternalStore`.
    if (!isViewActive) {
      return () => {};
    }
    // Only wake when target session's status/error/sessionId changes, avoiding
    // re-evaluation on unrelated background sessions or streaming text flushes
    // where session identity changes every chunk while metadata is unchanged.
    const stopStore = typeof flowChatStore.subscribeSelector === 'function'
      ? flowChatStore.subscribeSelector(
          state => {
            const targetId = sessionId !== undefined && surfaceId !== undefined
              ? (surfaceId === getActiveSurfaceId() ? sessionId : undefined)
              : state.activeSessionId ?? '';
            const target = targetId ? state.sessions.get(targetId) : undefined;
            if (!target) return '';
            return `${target.sessionId}\u0000${target.status ?? 'idle'}\u0000${target.error ?? ''}`;
          },
          () => notify(),
        )
      : flowChatStore.subscribe(notify);
    const stopMachine = stateMachineManager.subscribeGlobal((changedSessionId) => {
      const activeId = sessionId ?? flowChatStore.getState().activeSessionId;
      if (!activeId || changedSessionId === activeId) notify();
    });
    const stopSurface = onSurfaceActivated(notify);
    return () => { stopStore(); stopMachine(); stopSurface(); };
  }, [isViewActive, surfaceId, sessionId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
};
