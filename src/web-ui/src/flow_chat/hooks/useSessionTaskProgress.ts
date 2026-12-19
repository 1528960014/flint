/**
 * React binding for the session-level task progress projection.
 *
 * Subscribes to the one FlowChatStore session (by object identity, so
 * unrelated state updates never re-render the dock) plus running background
 * jobs, and drives a 1s heartbeat only while a turn is in flight.
 */

import { useEffect, useMemo, useState } from 'react';
import { flowChatStore } from '../store/FlowChatStore';
import type { Session } from '../types/flow-chat';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import { resolveKernelPresetIdFromMode } from '../components/KernelPresetSelector';
import {
  deriveSessionTaskProgress,
  type SessionTaskModeId,
  type SessionTaskProgress,
} from '../services/sessionTaskProgress';

const SESSION_TASK_MODE_IDS: ReadonlySet<string> = new Set([
  'standard',
  'plan',
  'research',
  'review',
  'autopilot',
  'freehand',
]);

function sessionTaskModeFromSession(session: Session): SessionTaskModeId | null {
  const mapped = resolveKernelPresetIdFromMode(session.mode ?? session.lastUserDialogMode);
  return SESSION_TASK_MODE_IDS.has(mapped) ? (mapped as SessionTaskModeId) : null;
}

export function useSessionTaskProgress(
  sessionId: string | null | undefined,
): SessionTaskProgress | null {
  const [session, setSession] = useState<Session | undefined>(() => {
    if (!sessionId) return undefined;
    return flowChatStore.getState().sessions.get(sessionId);
  });
  const [nowMs, setNowMs] = useState(() => Date.now());
  const allBgJobs = useOrchestrationStore((state) => state.bgJobs);

  useEffect(() => {
    if (!sessionId) {
      setSession(undefined);
      return;
    }

    setSession(flowChatStore.getState().sessions.get(sessionId));
    const unsubscribe = flowChatStore.subscribeSelector(
      (state) => state.sessions.get(sessionId),
      (nextSession) => {
        setSession(nextSession);
      },
    );
    return unsubscribe;
  }, [sessionId]);

  const runningBgJobCount = useMemo(
    () => (sessionId
      ? allBgJobs.filter((job) => job.sessionId === sessionId && job.status === 'running').length
      : 0),
    [allBgJobs, sessionId],
  );

  const progress = useMemo(() => {
    if (!session) return null;
    const mode = sessionTaskModeFromSession(session);
    if (!mode) return null;
    return deriveSessionTaskProgress({
      mode,
      turns: session.dialogTurns,
      runningBgJobCount,
      nowMs,
    });
  }, [session, runningBgJobCount, nowMs]);

  // Heartbeat only while a turn is actually running; idle sessions never tick.
  const turnInProgress = progress?.heartbeat.turnInProgress === true;
  useEffect(() => {
    if (!turnInProgress) {
      setNowMs(Date.now());
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [turnInProgress]);

  return progress;
}
