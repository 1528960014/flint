import { useEffect } from 'react';

import { getActiveSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import type { SessionComposerState } from '@/flow_chat/store/sessionComposerStore';

import {
  attachDraftFlushListeners,
  draftPersistenceStore,
} from './draftPersistenceStore';

/**
 * Mirrors the in-memory composer draft store into crash-safe local persistence.
 *
 * Mount this once near the app shell: it subscribes to `sessionComposerStore`,
 * persists the active session's composer text with a 250ms debounce, clears the
 * persisted draft when the composer empties (send), rehydrates the persisted
 * draft when a session activates with an empty composer, and flushes
 * synchronously on `beforeunload` / `visibilitychange`.
 */
export function useDraftPersistenceBridge(): void {
  useEffect(() => {
    const store = draftPersistenceStore;
    const detachFlush = attachDraftFlushListeners(store);

    const mirrorActiveDraft = (state: SessionComposerState) => {
      const sessionId = flowChatStore.getState().activeSessionId;
      if (!sessionId) return;
      const surfaceId = getActiveSurfaceId();
      const draft = state.getDraft(sessionId, surfaceId);
      if (draft.value.length === 0) {
        store.clearDraft('session', sessionId, surfaceId);
      } else {
        store.saveDraft('session', sessionId, { text: draft.value }, surfaceId);
      }
    };

    const seedFromPersistence = (sessionId: string | null) => {
      if (!sessionId) return;
      const surfaceId = getActiveSurfaceId();
      const composerState = sessionComposerStore.getState();
      if (composerState.getDraft(sessionId, surfaceId).value.length > 0) return;
      const persisted = store.getDraft('session', sessionId, surfaceId);
      if (!persisted) return;
      composerState.setValue(sessionId, persisted.text, surfaceId);
    };

    seedFromPersistence(flowChatStore.getState().activeSessionId);

    const unsubscribeComposer = sessionComposerStore.subscribe((state) => {
      mirrorActiveDraft(state);
    });
    const unsubscribeFlowChat = flowChatStore.subscribeSelector(
      (state) => state.activeSessionId,
      (activeSessionId) => {
        seedFromPersistence(activeSessionId);
      },
    );

    return () => {
      // Flush the tail so a hot reload keeps the newest keystrokes.
      mirrorActiveDraft(sessionComposerStore.getState());
      unsubscribeComposer();
      unsubscribeFlowChat();
      detachFlush();
    };
  }, []);
}
