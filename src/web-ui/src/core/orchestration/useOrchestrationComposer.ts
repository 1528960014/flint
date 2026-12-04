/**
 * useOrchestrationComposer — composer-side slice of the unified orchestration
 * store.
 *
 * Local mid-turn sends use the host's Flint orchestration path. The delivery
 * preference is per session:
 *  - `steer` (default) injects the message into the live turn immediately;
 *  - `queue` parks it for the next turn boundary.
 */

import { useCallback } from 'react';
import type { ImageContextData } from '@/infrastructure/api/service-api/ImageContextTypes';
import { useOrchestrationStore } from './useOrchestrationStore';
import type { PromptDeliveryMode, QueuedPromptMessage } from './types';

export interface OrchestrationComposerApi {
  /** Owner's current mid-turn delivery preference for this session. */
  deliveryMode: PromptDeliveryMode;
  setDeliveryMode: (mode: PromptDeliveryMode) => void;
  /** Pending + injected M8 queue entries for this session, oldest first. */
  queuedMessages: QueuedPromptMessage[];
  /** True when this session has at least one parked message. */
  hasQueued: boolean;
  enqueueOrSteer: (content: string, imageContexts?: ImageContextData[], composerDraft?: QueuedPromptMessage['composerDraft']) => Promise<void>;
  setQueueMessageMode: (messageId: string, mode: PromptDeliveryMode) => Promise<void>;
  cancelQueueMessage: (messageId: string) => Promise<boolean>;
  refresh: () => Promise<void>;
}

export function useOrchestrationComposer(sessionId: string | null | undefined): OrchestrationComposerApi {
  const deliveryMode = useOrchestrationStore(state =>
    (sessionId ? state.deliveryModeBySession[sessionId] : undefined) ?? 'queue');
  const queuedMessages = useOrchestrationStore(state =>
    sessionId ? state.queueBySession[sessionId] : undefined) ?? [];

  const setDeliveryMode = useCallback((mode: PromptDeliveryMode) => {
    if (!sessionId) return;
    useOrchestrationStore.getState().setDeliveryMode(sessionId, mode);
  }, [sessionId]);

  const enqueueOrSteer = useCallback(async (content: string, imageContexts?: ImageContextData[], composerDraft?: QueuedPromptMessage['composerDraft']) => {
    if (!sessionId) return;
    await useOrchestrationStore.getState().enqueueOrSteer(sessionId, content, imageContexts, composerDraft);
  }, [sessionId]);

  const setQueueMessageMode = useCallback(async (messageId: string, mode: PromptDeliveryMode) => {
    if (!sessionId) return;
    await useOrchestrationStore.getState().setQueueMessageMode(sessionId, messageId, mode);
  }, [sessionId]);

  const cancelQueueMessage = useCallback(async (messageId: string) => {
    if (!sessionId) return false;
    return useOrchestrationStore.getState().cancelQueueMessage(sessionId, messageId);
  }, [sessionId]);

  const refresh = useCallback(async () => {
    if (!sessionId) return;
    await useOrchestrationStore.getState().loadQueue(sessionId);
  }, [sessionId]);

  return {
    deliveryMode,
    setDeliveryMode,
    queuedMessages,
    hasQueued: queuedMessages.length > 0,
    enqueueOrSteer,
    setQueueMessageMode,
    cancelQueueMessage,
    refresh,
  };
}
