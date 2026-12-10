import { useSyncExternalStore } from 'react';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import { SessionActivitySync } from '@/flow_chat/services/sessionActivitySync';
import { sessionAPI } from '@/infrastructure/api/service-api/SessionAPI';
import { sessionOwningWorkspaceId } from '@/flow_chat/utils/sessionOrdering';
import { createLogger } from '@/shared/utils/logger';
import { sessionNavStatusService } from '@/flow_chat/services/sessionNavStatusService';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { sessionActivityStore } from '@/flow_chat/store/sessionActivityStore';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import type { WorkspaceInfo } from '@/shared/types';
import { settledActivityTurnId, projectRunningSessions, type RunningSessionProjection } from './sessionNavigationProjection';

const log = createLogger('NavSessionProjection');
const NO_IDS: ReadonlySet<string> = new Set();
const EMPTY: RunningSessionProjection = { sessionIds: NO_IDS, byWorkspace: new Map(), assistantIds: NO_IDS };
let projection = EMPTY;
let owner = getActiveSurfaceScope();
const settledTurns = new Map<string, string | undefined>();
const listeners = new Set<() => void>();
let dispose: (() => void) | undefined;
let scheduled = false;

function stableIds(previous: ReadonlySet<string> | undefined, next: ReadonlySet<string>) {
  if (!next.size) return NO_IDS;
  return next.size === previous?.size && [...next].every(id => previous.has(id)) ? previous : next;
}

function rebuild(): void {
  owner = getActiveSurfaceScope();
  const { activeDelegations } = useSuperAgentStore.getState();
  settledTurns.clear();
  const next = projectRunningSessions(flowChatStore.getState().sessions.values(), sessionNavStatusService.isRunning,
    activeDelegations, id => {
      const activity = sessionActivityStore.get(id, owner.surfaceId)?.summary;
      settledTurns.set(id, settledActivityTurnId(activity));
      return activity;
    });
  // A new run in one assistant must not invalidate other assistants' lists.
  const byWorkspace = new Map(next.byWorkspace);
  for (const [id, ids] of byWorkspace) byWorkspace.set(id, stableIds(projection.byWorkspace.get(id), ids));
  projection = { ...next, byWorkspace, sessionIds: stableIds(projection.sessionIds, next.sessionIds) };
  for (const notify of listeners) notify();
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  // Catalog adoption can publish many ordering changes in one batch. Index
  // it once for all avatars/lists, not once per row or per streaming chunk.
  queueMicrotask(() => {
    scheduled = false;
    if (listeners.size) rebuild();
  });
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  if (!dispose) {
    // Some headless hosts deliver the overview terminal but not the turn
    // event. Reconcile just those bound Sessions (also when history is folded)
    // so stale running evidence cannot outlive the run. Never invent unread.
    const reconcile = new SessionActivitySync(async targets => {
      const scope = getActiveSurfaceScope();
      const read = sessionActivityStore.beginRead(scope.surfaceId);
      try {
        const page = await sessionAPI.listSessionsPage({
          workspaceId: targets[0].workspaceId, limit: 1, sessionIds: targets.map(target => target.sessionId),
        });
        if (scope.isCurrent() && page.activities) sessionActivityStore.applyRead(read, page.activities);
      } catch (error) {
        if (scope.isCurrent()) log.warn('Could not reconcile settled delegation activity', { error });
      }
    });
    const releases = [
      () => reconcile.dispose(),
      sessionNavStatusService.subscribeOrdering(schedule),
      useSuperAgentStore.subscribe((state, previous) => {
        if (state.activeDelegations === previous.activeDelegations) return;
        schedule();
        if (!previous.activeDelegations.length || !state.overview || state.overview === previous.overview) return;
        const stillBound = new Set(state.activeDelegations.map(run => run.sessionId));
        for (const run of previous.activeDelegations) {
          if (!run.sessionId || stillBound.has(run.sessionId)) continue;
          if (run.turnId && run.turnId === settledActivityTurnId(sessionActivityStore.get(run.sessionId)?.summary)) continue;
          const session = flowChatStore.getState().sessions.get(run.sessionId);
          const workspaceId = run.targetWorkspaceId || (session && sessionOwningWorkspaceId(session));
          if (workspaceId) reconcile.request({ workspaceId, sessionId: run.sessionId });
        }
      }),
      sessionActivityStore.subscribe((surfaceId, id) => {
        if (surfaceId !== owner.surfaceId || !settledTurns.has(id)) return;
        // Most reads/invalidation hints do not change the matching terminal turn.
        if (settledTurns.get(id) !== settledActivityTurnId(sessionActivityStore.get(id, surfaceId)?.summary)) schedule();
      }),
      onSurfaceActivated(() => { reconcile.clear(); rebuild(); }),
      useSuperAgentStore.getState().ensureSubscribed(),
    ];
    dispose = () => releases.forEach(release => release());
    rebuild();
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size) return;
    dispose?.();
    dispose = undefined;
    projection = EMPTY;
    settledTurns.clear();
  };
}

const current = () => owner.isCurrent() ? projection : EMPTY;
export function useRunningSessionIds(workspaceId?: string): ReadonlySet<string> {
  const read = () => workspaceId ? current().byWorkspace.get(workspaceId) ?? NO_IDS : current().sessionIds;
  return useSyncExternalStore(subscribe, read, read);
}

export function useAssistantRunning(workspace: Pick<WorkspaceInfo, 'id' | 'assistantId'>): boolean {
  const read = () => {
    const { byWorkspace, assistantIds } = current();
    return byWorkspace.has(workspace.id) || assistantIds.has(workspace.id)
      || (!!workspace.assistantId && assistantIds.has(workspace.assistantId));
  };
  return useSyncExternalStore(subscribe, read, read);
}
