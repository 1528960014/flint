import type { ActiveDelegationBinding } from '@/core/super-agent/useSuperAgentStore';
import type { Session } from '@/flow_chat/types/flow-chat';
import { sessionOwningWorkspaceId } from '@/flow_chat/utils/sessionOrdering';
import type { SessionActivitySummary } from '@/shared/types/session-history';
import type { WorkspaceInfo } from '@/shared/types';
import type { ContentResourceScope } from '@/shared/types/contentResource';
import { isSessionSceneId, type SceneTab } from '../SceneBar/types';
import { sessionSceneWorkspaceKey } from '@/app/services/sessionSceneTarget';
import { isInternalNavigationSession } from './sessionCatalogVisibility';

export interface RunningSessionProjection {
  sessionIds: ReadonlySet<string>;
  /** An unbound start has an owner even before there is a Session row. */
  byWorkspace: ReadonlyMap<string, ReadonlySet<string>>;
  /** Older delegations may identify their assistant but not its workspace. */
  assistantIds: ReadonlySet<string>;
}

export function settledActivityTurnId(activity: SessionActivitySummary | undefined): string | undefined {
  return activity?.execution === 'running' || activity?.lastTurn?.status === 'inprogress'
    ? undefined : activity?.lastTurn?.turnId;
}

export function delegationTargetsWorkspace(
  run: ActiveDelegationBinding, workspace: Pick<WorkspaceInfo, 'id' | 'assistantId'>,
): boolean {
  return run.targetWorkspaceId ? run.targetWorkspaceId === workspace.id
    : run.targetAssistantId === workspace.assistantId || run.targetAssistantId === workspace.id;
}

/** Join execution evidence by the actual bound Session (also valid for reuse).
 * Never reconstruct a session ID from a delegation/mission ID or a title.
 * Unbound starts can light the owning avatar, but cannot light a session row.
 */
export function projectRunningSessions(
  sessions: Iterable<Session>,
  isRunning: (sessionId: string) => boolean,
  activeDelegations: readonly ActiveDelegationBinding[],
  activityFor: (sessionId: string) => SessionActivitySummary | undefined,
): RunningSessionProjection {
  const sessionIds = new Set<string>();
  const byWorkspace = new Map<string, Set<string>>();
  const addOwner = (id: string, sessionId?: string | null) => {
    let owned = byWorkspace.get(id);
    if (!owned) byWorkspace.set(id, owned = new Set());
    if (sessionId) owned.add(sessionId);
  };
  const assistantIds = new Set<string>();
  for (const run of activeDelegations) {
    if (run.sessionId) {
      const activity = activityFor(run.sessionId);
      // A terminal event/receipt for this turn can beat the overview refresh.
      // Conversely, an unread result for a previous turn must not hide a new run.
      if (run.turnId && run.turnId === settledActivityTurnId(activity)) continue;
      sessionIds.add(run.sessionId);
    }
    if (run.targetWorkspaceId) addOwner(run.targetWorkspaceId, run.sessionId);
    else assistantIds.add(run.targetAssistantId);
  }
  for (const session of sessions) {
    if (isInternalNavigationSession(session)) continue;
    const delegated = sessionIds.has(session.sessionId);
    if (!delegated && !isRunning(session.sessionId)) continue;
    sessionIds.add(session.sessionId);
    const owner = sessionOwningWorkspaceId(session);
    // A provisional external row can still carry the previously selected
    // workspace. Do not attach the known delegation to that second avatar.
    if (owner && !(delegated && session.externalPlaceholder)) addOwner(owner, session.sessionId);
  }
  return { sessionIds, byWorkspace, assistantIds };
}

export type SessionNavigationScope = 'all' | 'assistants' | 'projects';
export type WorkspaceBackedSessionGroupKind = 'assistant' | 'project';

/**
 * Navigation-facing projection of a session owner.
 *
 * Projects and assistants currently share the WorkspaceInfo persistence model,
 * but the sidebar treats them as peer session groups. Long-term tracking should
 * join this projection through its own durable owner identity once that contract
 * exists; it must not be inferred from a session title.
 */
export interface WorkspaceBackedSessionGroup {
  groupId: `workspace:${string}`;
  kind: WorkspaceBackedSessionGroupKind;
  workspace: WorkspaceInfo;
}

/** Resolve the active sidebar group by its stable workspace identity. */
export function isWorkspaceBackedSessionGroupActive(
  workspace: WorkspaceInfo,
  activeWorkspace: WorkspaceInfo | null | undefined,
): boolean {
  return Boolean(activeWorkspace && workspace.id === activeWorkspace.id);
}

/** Sidebar selection follows the visible resource, independently of runtime context. */
export function isWorkspaceBackedSessionGroupSelected(
  workspace: WorkspaceInfo,
  {
    activeTab,
    contentScope,
    surfaceId,
    activeWorkspaceId,
  }: {
    activeTab: SceneTab | undefined;
    contentScope: ContentResourceScope | undefined;
    surfaceId: string;
    activeWorkspaceId: string | null;
  },
): boolean {
  if (!activeTab) return false;
  if (isSessionSceneId(activeTab.id)) {
    return activeTab.session?.surfaceId === surfaceId
      && activeTab.session.workspaceKey === sessionSceneWorkspaceKey(workspace.id);
  }
  if (activeTab.contentId) {
    return contentScope?.surfaceId === surfaceId && contentScope.workspaceId === workspace.id;
  }
  // Git renders the current workspace; global pages have no workspace selection.
  return activeTab.id === 'git' && workspace.id === activeWorkspaceId;
}

const isWorkspaceInScope = (
  workspace: WorkspaceInfo,
  scope: SessionNavigationScope,
): boolean => {
  if (scope === 'all') return true;
  return scope === 'assistants'
    ? workspace.workspaceKind === 'assistant'
    : workspace.workspaceKind !== 'assistant';
};

export function projectWorkspaceBackedSessionGroups(
  openedWorkspaces: readonly WorkspaceInfo[],
  scope: SessionNavigationScope,
): WorkspaceBackedSessionGroup[] {
  const scopedWorkspaces = openedWorkspaces.filter(workspace => (
    isWorkspaceInScope(workspace, scope)
  ));

  const projectedGroups = scopedWorkspaces.map(workspace => ({
    groupId: `workspace:${workspace.id}` as const,
    kind: workspace.workspaceKind === 'assistant' ? 'assistant' as const : 'project' as const,
    workspace,
  }));

  return projectedGroups;
}
