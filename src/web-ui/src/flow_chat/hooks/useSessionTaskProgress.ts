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
  hasActiveAgentWaitTool,
  type SessionTaskModeId,
  type SessionTaskProgress,
} from '../services/sessionTaskProgress';
import { sessionLineageLifecycleForSession } from '../utils/sessionLineage';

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
  const [, setChildWaitSignature] = useState('');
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

  const waitingForAgents = Boolean(session && hasActiveAgentWaitTool(session.dialogTurns));

  // 仅在存在活跃 AgentWait 时按需订阅子代理生命周期变化，避免无关会话流式更新触发重渲染。
  useEffect(() => {
    if (!sessionId || !waitingForAgents) {
      setChildWaitSignature('');
      return;
    }

    const selectSignature = (state: { sessions: Map<string, Session> }) => {
      const parts: string[] = [];
      for (const candidate of state.sessions.values()) {
        if (candidate.parentSessionId !== sessionId) continue;
        parts.push(`${candidate.sessionId}:${sessionLineageLifecycleForSession(candidate)}`);
      }
      parts.sort();
      return parts.join('|');
    };

    setChildWaitSignature(selectSignature(flowChatStore.getState()));
    return flowChatStore.subscribeSelector(selectSignature, (nextSignature) => {
      setChildWaitSignature(nextSignature);
    });
  }, [sessionId, waitingForAgents]);

  // The signature triggers renders; the projection reads the current session snapshot.
  const waitSessions = waitingForAgents ? flowChatStore.getState().sessions : undefined;
  const progress = useMemo(() => {
    if (!session) return null;
    const mode = sessionTaskModeFromSession(session);
    if (!mode) return null;
    return deriveSessionTaskProgress({
      mode,
      turns: session.dialogTurns,
      runningBgJobCount,
      nowMs,
      sessions: waitSessions,
      parentSessionId: sessionId ?? undefined,
    });
  }, [session, runningBgJobCount, nowMs, waitSessions, sessionId]);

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
