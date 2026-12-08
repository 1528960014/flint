import { createElement, useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ToolCardParticipant } from '@openbitfun/ui/flow-chat';
import { flowChatStore } from '../store/FlowChatStore';
import type { FlowChatState } from '../types/flow-chat';
import { SubagentCharacterTile } from '@/app/scenes/agents/components/SubagentCharacterTile';
import {
  resolveSubagentCharacterFromMeta,
  resolveSubagentDisplayName,
} from '@/app/scenes/agents/components/subagentCharacterIdentity';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { openBtwSessionInAuxPane } from '../services/btwSessionPane';
import { notificationService } from '@/shared/notification-system';

export function subscribeToToolSessions(listener: () => void): () => void {
  const unsubscribe = flowChatStore.subscribe(() => listener());
  const unsubscribeSurface = onSurfaceActivated(listener);
  return () => { unsubscribe(); unsubscribeSurface(); };
}

/** The actor is identified by its position in this conversation, never its title. */
export function useCurrentToolSessionParticipant(sessionId: string | undefined, t: (key: string) => string): ToolCardParticipant {
  const label = t('toolCards.interaction.currentSession');
  const participant = useToolSessionParticipant(sessionId, label, t, 'session', {});
  return useMemo(() => ({ ...participant, label }), [participant, label]);
}

interface ToolSessionParticipantSnapshot {
  title: string;
  subagent: boolean;
  available: boolean;
  parentAvailable: boolean;
  detached: boolean;
  epoch: number;
  resolvedParentId: string;
  subagentType: string;
  agentType: string;
}

function readToolSessionParticipantSnapshot(
  state: FlowChatState,
  sessionId: string | undefined,
  parentSessionId: string | undefined,
): ToolSessionParticipantSnapshot {
  const { sessions } = state;
  const session = sessionId ? sessions.get(sessionId) : undefined;
  const resolvedParentId = session?.parentSessionId || parentSessionId || '';
  const parent = resolvedParentId ? sessions.get(resolvedParentId) : undefined;
  return {
    title: session?.title?.trim() ?? '',
    subagent: session?.sessionKind === 'subagent',
    available: Boolean(session),
    parentAvailable: Boolean(parent),
    detached: Boolean(
      session?.config?.dispatchTarget
      || session?.config?.dispatchJobId
      || parent?.config?.dispatchTarget
      || parent?.config?.dispatchJobId,
    ),
    epoch: getActiveSurfaceScope().epoch,
    resolvedParentId,
    subagentType: session?.subagentType?.trim() ?? '',
    agentType: session?.mode?.trim() || session?.config?.agentType?.trim() || '',
  };
}

function areParticipantSnapshotsEqual(
  a: ToolSessionParticipantSnapshot,
  b: ToolSessionParticipantSnapshot,
): boolean {
  return (
    a.title === b.title
    && a.subagent === b.subagent
    && a.available === b.available
    && a.parentAvailable === b.parentAvailable
    && a.detached === b.detached
    && a.epoch === b.epoch
    && a.resolvedParentId === b.resolvedParentId
    && a.subagentType === b.subagentType
    && a.agentType === b.agentType
  );
}

/** Uses the active host's hydrated state only; never fetches from a local fallback. */
export function useToolSessionParticipant(
  sessionId: string | undefined,
  fallback: string,
  t: (key: string) => string,
  kind: 'agent' | 'session' = 'session',
  navigation?: { parentSessionId?: string; parentToolCallId?: string; enabled?: boolean },
): ToolCardParticipant {
  const hasNavigation = Boolean(navigation);
  const parentSessionId = navigation?.parentSessionId;
  const parentToolCallId = navigation?.parentToolCallId;
  const navigationEnabled = navigation?.enabled;
  const cachedSnapshotRef = useRef<ToolSessionParticipantSnapshot | null>(null);
  const subscribe = useCallback((listener: () => void) => {
    const unsubscribeStore = typeof flowChatStore.subscribeSelector === 'function'
      ? flowChatStore.subscribeSelector(
          state => readToolSessionParticipantSnapshot(state, sessionId, parentSessionId),
          () => listener(),
          { isEqual: areParticipantSnapshotsEqual },
        )
      : flowChatStore.subscribe(() => listener());
    const unsubscribeSurface = onSurfaceActivated(listener);
    return () => {
      unsubscribeStore();
      unsubscribeSurface();
    };
  }, [sessionId, parentSessionId]);
  const readSnapshot = useCallback(() => {
    const next = readToolSessionParticipantSnapshot(
      flowChatStore.getState(),
      sessionId,
      parentSessionId,
    );
    const prev = cachedSnapshotRef.current;
    if (prev && areParticipantSnapshotsEqual(prev, next)) {
      return prev;
    }
    cachedSnapshotRef.current = next;
    return next;
  }, [sessionId, parentSessionId]);
  const snapshot = useSyncExternalStore(subscribe, readSnapshot, readSnapshot);
  return useMemo<ToolCardParticipant>(() => {
    const {
      title,
      subagent,
      available,
      parentAvailable,
      detached,
      epoch,
      resolvedParentId,
      subagentType,
      agentType,
    } = snapshot;
    const agent = subagent || kind === 'agent';
    const character = agent && sessionId
      ? resolveSubagentCharacterFromMeta({ subagentType, agentType, sessionId })
      : undefined;
    const label = agent
      ? character
        ? resolveSubagentDisplayName({ subagentType, agentType, title, character })
        : fallback
      : title || fallback;
    const canOpen = hasNavigation && navigationEnabled !== false && !detached && sessionId
      && (agent ? parentAvailable && resolvedParentId !== sessionId : available);
    const link = canOpen ? {
      openLabel: t(agent ? 'toolCards.taskTool.openInPanel' : 'toolCards.builtin.links.openSession'),
      onOpen: () => {
        const scope = getActiveSurfaceScope();
        if (scope.epoch !== epoch) return;
        const child = flowChatStore.getState().sessions.get(sessionId);
        const parentId = child?.parentSessionId || resolvedParentId;
        const parent = parentId ? flowChatStore.getState().sessions.get(parentId) : undefined;
        if (child?.config?.dispatchTarget || child?.config?.dispatchJobId
          || parent?.config?.dispatchTarget || parent?.config?.dispatchJobId) return;
        if (agent) {
          if (!parent || parentId === sessionId) {
            notificationService.error(t('toolCards.interaction.sessionUnavailable'));
            return;
          }
          openBtwSessionInAuxPane({ childSessionId: sessionId, parentSessionId: parentId, sessionKind: 'subagent',
            sessionTitle: label, workspaceId: child?.workspaceId, workspacePath: parent.workspacePath,
            parentToolCallId: child?.parentToolCallId || parentToolCallId,
            agentType: child?.mode || child?.config?.agentType || undefined, subagentType: child?.subagentType,
            remoteConnectionId: parent.remoteConnectionId, remoteSshHost: parent.remoteSshHost, includeInternal: true });
          return;
        }
        void import('../services/sessionActivation').then(async ({ openMainSession }) => {
          if (!scope.isCurrent()) return;
          if (!flowChatStore.getState().sessions.has(sessionId)) throw new Error('Session is no longer available');
          await openMainSession(sessionId, { isCurrent: scope.isCurrent });
        }).catch(() => { if (scope.isCurrent()) notificationService.error(t('toolCards.interaction.sessionUnavailable')); });
      },
    } : {};
    if (subagent || kind === 'agent') {
      return {
        ...link,
        id: sessionId,
        label,
        kind: 'agent',
        avatar: character ? createElement(SubagentCharacterTile, {
          character,
          className: 'flint-agent-wait__tile',
        }) : undefined,
      };
    }
    return { ...link, id: sessionId, label, kind: 'session' };
  }, [snapshot, sessionId, kind, fallback, t, hasNavigation, navigationEnabled, parentToolCallId]);
}
