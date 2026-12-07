import { useEffect, useState } from 'react';
import { stateMachineManager } from '../state-machine';
import { flowChatStore } from '../store/FlowChatStore';
import {
  deriveSessionReviewActivity,
  type SessionReviewActivity,
} from '../utils/sessionReviewActivity';

function sameReviewActivity(
  a: SessionReviewActivity | null,
  b: SessionReviewActivity | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.parentSessionId === b.parentSessionId &&
    a.childSessionId === b.childSessionId &&
    a.kind === b.kind &&
    a.lifecycle === b.lifecycle &&
    a.isBlocking === b.isBlocking &&
    a.startedAt === b.startedAt
  );
}

function resolveCurrentActivity(parentSessionId?: string | null): SessionReviewActivity | null {
  if (!parentSessionId) return null;
  const state = flowChatStore.getState();
  // Fast exit: avoid allocating intermediate arrays/objects on every streaming chunk
  // when the session has no child review sessions.
  let hasChild = false;
  for (const session of state.sessions.values()) {
    if (session.parentSessionId === parentSessionId) {
      hasChild = true;
      break;
    }
  }
  if (!hasChild) return null;
  return deriveSessionReviewActivity(
    state,
    parentSessionId,
    sessionId => stateMachineManager.getCurrentState(sessionId),
  );
}

export function useSessionReviewActivity(
  parentSessionId?: string | null,
): SessionReviewActivity | null {
  const [activity, setActivity] = useState<SessionReviewActivity | null>(() =>
    resolveCurrentActivity(parentSessionId),
  );

  useEffect(() => {
    const sync = () => {
      const next = resolveCurrentActivity(parentSessionId);
      setActivity(prev => (sameReviewActivity(prev, next) ? prev : next));
    };

    sync();
    const unsubscribeStore = flowChatStore.subscribe(sync);
    const unsubscribeMachine = stateMachineManager.subscribeGlobal(sync);
    return () => {
      unsubscribeStore();
      unsubscribeMachine();
    };
  }, [parentSessionId]);

  return activity;
}
