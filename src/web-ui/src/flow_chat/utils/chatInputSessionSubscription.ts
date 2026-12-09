import type { FlowChatState, Session } from '../types/flow-chat';
import { sessionWorktreeBindingSubscriptionKey } from './sessionWorktree';

type DispatchTargetLike = NonNullable<
  Session['config']['dispatchTarget'] | Session['config']['dispatchTargetRequest']
>;

function serializeDispatchTarget(target: DispatchTargetLike | null | undefined): string {
  if (!target) return '';
  if (typeof target === 'string') return `s:${target}`;
  const kind = (target as { kind?: unknown }).kind ?? '';
  const connectionId = (target as { connectionId?: unknown }).connectionId ?? '';
  const deviceId = (target as { deviceId?: unknown }).deviceId ?? '';
  const sshHost = (target as { sshHost?: unknown }).sshHost ?? '';
  const workspaceId = (target as { workspaceId?: unknown }).workspaceId ?? '';
  const workspacePath = (target as { workspacePath?: unknown }).workspacePath ?? '';
  const host = (target as { host?: unknown }).host ?? '';
  return `${String(kind)}/${String(connectionId)}/${String(deviceId)}/${String(sshHost)}/${String(workspaceId)}/${String(workspacePath)}/${String(host)}`;
}

function areDispatchTargetsEqual(
  a: DispatchTargetLike | null | undefined,
  b: DispatchTargetLike | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return serializeDispatchTarget(a) === serializeDispatchTarget(b);
}

export interface ChatInputSessionFactSnapshot {
  sessionId: string;
  sessionKind: Session['sessionKind'];
  parentSessionId: string | undefined;
  subagentType: string | undefined;
  continuationPolicy: Session['continuationPolicy'];
  isTransient: boolean | undefined;
  agentBackedTransient: boolean | undefined;
  draftWorkspaceId: string | undefined;
  draftPhase: NonNullable<Session['draft']>['phase'] | undefined;
  draftPermissionMode: NonNullable<Session['draft']>['permissionMode'] | undefined;
  historyState: Session['historyState'];
  contextRestoreState: Session['contextRestoreState'];
  status: Session['status'];
  persistedStatus: Session['persistedStatus'];
  hasUnreadCompletion: Session['hasUnreadCompletion'];
  agentType: string | undefined;
  modelName: string | undefined;
  configRemoteConnectionId: string | undefined;
  configRemoteSshHost: string | undefined;
  dispatchJobId: string | undefined;
  threadGoalStatus: NonNullable<Session['threadGoal']>['status'] | undefined;
  latestTurnId: string | undefined;
  latestTurnAgentType: string | undefined;
  latestTurnStatus: string | undefined;
  latestTurnFinishReason: string | undefined;
  latestTurnRecoveryStatus: string | undefined;
  latestTurnRecoveryGeneration: number | undefined;
  latestTurnRecoveryModelId: string | undefined;
  mode: string | undefined;
  title: string | undefined;
  workspacePath: string | undefined;
  remoteConnectionId: string | undefined;
  remoteSshHost: string | undefined;
  lastSubmittedMode: string | undefined;
  acpUsed: number | undefined;
  acpSize: number | undefined;
  inputTokens: number | undefined;
  maxContextTokens: number | undefined;
  needsUserAttention: boolean;
  turnCount: number;
  totalTurnCount: number | undefined;
  catalogTotalTurnCount: number | undefined;
  dispatchTarget: DispatchTargetLike | undefined;
  dispatchTargetRequest: DispatchTargetLike | undefined;
  dispatchApprovalPolicy: Session['config']['dispatchApprovalPolicy'];
  dispatchJobState: Session['config']['dispatchJobState'];
  worktreeKey: string;
}

export function extractChatInputSessionFacts(session: Session): ChatInputSessionFactSnapshot {
  const latestTurn = session.dialogTurns.at(-1);
  return {
    sessionId: session.sessionId,
    sessionKind: session.sessionKind,
    parentSessionId: session.parentSessionId,
    subagentType: session.subagentType,
    continuationPolicy: session.continuationPolicy,
    isTransient: session.isTransient,
    agentBackedTransient: session.agentBackedTransient,
    draftWorkspaceId: session.draft?.workspaceId,
    draftPhase: session.draft?.phase,
    draftPermissionMode: session.draft?.permissionMode,
    historyState: session.historyState,
    contextRestoreState: session.contextRestoreState,
    status: session.status,
    persistedStatus: session.persistedStatus,
    hasUnreadCompletion: session.hasUnreadCompletion,
    agentType: session.config.agentType,
    modelName: session.config.modelName,
    configRemoteConnectionId: session.config.remoteConnectionId,
    configRemoteSshHost: session.config.remoteSshHost,
    dispatchJobId: session.config.dispatchJobId,
    threadGoalStatus: session.threadGoal?.status,
    latestTurnId: latestTurn?.id,
    latestTurnAgentType: latestTurn?.agentType,
    latestTurnStatus: latestTurn?.status,
    latestTurnFinishReason: latestTurn?.finishReason,
    latestTurnRecoveryStatus: latestTurn?.recovery?.status,
    latestTurnRecoveryGeneration: latestTurn?.recovery?.executionGeneration,
    latestTurnRecoveryModelId: latestTurn?.recovery?.modelId,
    mode: session.mode,
    title: session.title,
    workspacePath: session.workspacePath,
    remoteConnectionId: session.remoteConnectionId,
    remoteSshHost: session.remoteSshHost,
    lastSubmittedMode: session.lastSubmittedMode,
    acpUsed: session.currentAcpContextUsage?.used,
    acpSize: session.currentAcpContextUsage?.size,
    inputTokens: session.currentTokenUsage?.inputTokens,
    maxContextTokens: session.maxContextTokens,
    needsUserAttention: Boolean(session.needsUserAttention),
    turnCount: session.dialogTurns.length,
    totalTurnCount: session.totalTurnCount,
    catalogTotalTurnCount: session.turnCatalog?.totalTurnCount,
    dispatchTarget: session.config.dispatchTarget,
    dispatchTargetRequest: session.config.dispatchTargetRequest,
    dispatchApprovalPolicy: session.config.dispatchApprovalPolicy,
    dispatchJobState: session.config.dispatchJobState,
    worktreeKey: sessionWorktreeBindingSubscriptionKey(session),
  };
}

export function areChatInputSessionFactsEqual(
  a: ChatInputSessionFactSnapshot,
  b: ChatInputSessionFactSnapshot,
): boolean {
  return (
    a.sessionId === b.sessionId
    && a.sessionKind === b.sessionKind
    && a.parentSessionId === b.parentSessionId
    && a.subagentType === b.subagentType
    && a.continuationPolicy === b.continuationPolicy
    && a.isTransient === b.isTransient
    && a.agentBackedTransient === b.agentBackedTransient
    && a.draftWorkspaceId === b.draftWorkspaceId
    && a.draftPhase === b.draftPhase
    && a.draftPermissionMode === b.draftPermissionMode
    && a.historyState === b.historyState
    && a.contextRestoreState === b.contextRestoreState
    && a.status === b.status
    && a.persistedStatus === b.persistedStatus
    && a.hasUnreadCompletion === b.hasUnreadCompletion
    && a.agentType === b.agentType
    && a.modelName === b.modelName
    && a.configRemoteConnectionId === b.configRemoteConnectionId
    && a.configRemoteSshHost === b.configRemoteSshHost
    && a.dispatchJobId === b.dispatchJobId
    && a.threadGoalStatus === b.threadGoalStatus
    && a.latestTurnId === b.latestTurnId
    && a.latestTurnAgentType === b.latestTurnAgentType
    && a.latestTurnStatus === b.latestTurnStatus
    && a.latestTurnFinishReason === b.latestTurnFinishReason
    && a.latestTurnRecoveryStatus === b.latestTurnRecoveryStatus
    && a.latestTurnRecoveryGeneration === b.latestTurnRecoveryGeneration
    && a.latestTurnRecoveryModelId === b.latestTurnRecoveryModelId
    && a.mode === b.mode
    && a.title === b.title
    && a.workspacePath === b.workspacePath
    && a.remoteConnectionId === b.remoteConnectionId
    && a.remoteSshHost === b.remoteSshHost
    && a.lastSubmittedMode === b.lastSubmittedMode
    && a.acpUsed === b.acpUsed
    && a.acpSize === b.acpSize
    && a.inputTokens === b.inputTokens
    && a.maxContextTokens === b.maxContextTokens
    && a.needsUserAttention === b.needsUserAttention
    && a.turnCount === b.turnCount
    && a.totalTurnCount === b.totalTurnCount
    && a.catalogTotalTurnCount === b.catalogTotalTurnCount
    && a.dispatchApprovalPolicy === b.dispatchApprovalPolicy
    && a.dispatchJobState === b.dispatchJobState
    && a.worktreeKey === b.worktreeKey
    && areDispatchTargetsEqual(a.dispatchTarget, b.dispatchTarget)
    && areDispatchTargetsEqual(a.dispatchTargetRequest, b.dispatchTargetRequest)
  );
}

export interface ChatInputSessionsSnapshot {
  activeSessionId: string | null;
  facts: ChatInputSessionFactSnapshot[];
}

/** A mounted composer must not pin the old map (and every inactive transcript)
 * between changes to its own controls. Keep only its two possible targets. */
export function createChatInputSessionProjection(targetIds: Array<string | null | undefined>) {
  const ids = [...new Set(targetIds.filter((id): id is string => Boolean(id)))];
  let facts: ReturnType<typeof selectChatInputSessionsSnapshot> | undefined;
  let sessions: Map<string, Session> | undefined;
  let epoch: number | undefined;
  return (state: FlowChatState, currentEpoch: number): ReadonlyMap<string, Session> => {
    const previous = sessions;
    if (previous && epoch === currentEpoch && ids.every(id => previous.get(id) === state.sessions.get(id))) return previous;
    const next = selectChatInputSessionsSnapshot(state, ids, null);
    if (!sessions || epoch !== currentEpoch || !facts || !areChatInputSessionsSnapshotsEqual(facts, next)) {
      facts = next;
      epoch = currentEpoch;
      sessions = new Map();
      for (const id of ids) {
        const target = state.sessions.get(id);
        if (target) sessions.set(id, target);
      }
    }
    return sessions;
  };
}

export function selectChatInputSessionsSnapshot(
  state: FlowChatState,
  trackedIds: ReadonlyArray<string | null | undefined>,
  activeSessionId = state.activeSessionId,
): ChatInputSessionsSnapshot {
  const seen = new Set<string>();
  const facts: ChatInputSessionFactSnapshot[] = [];
  const candidates = [activeSessionId, ...trackedIds];
  for (const id of candidates) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const session = state.sessions.get(id);
    if (session) {
      facts.push(extractChatInputSessionFacts(session));
    }
  }
  return { activeSessionId: activeSessionId ?? null, facts };
}

export function areChatInputSessionsSnapshotsEqual(
  a: ChatInputSessionsSnapshot,
  b: ChatInputSessionsSnapshot,
): boolean {
  if (a.activeSessionId !== b.activeSessionId) return false;
  if (a.facts.length !== b.facts.length) return false;
  for (let i = 0; i < a.facts.length; i += 1) {
    if (!areChatInputSessionFactsEqual(a.facts[i], b.facts[i])) {
      return false;
    }
  }
  return true;
}

/**
 * Render-relevant Session facts consumed directly by ChatInput.
 *
 * Keep this key in sync with the component's render reads. Mode changes and
 * in-place interruption/recovery must invalidate the snapshot even though the
 * Session id and Turn count stay unchanged. Streamed content is not a composer
 * input and must not invalidate it on every chunk.
 */
export function chatInputSessionSubscriptionKey(session: Session): string {
  const latestTurn = session.dialogTurns.at(-1);
  const recoveryFacts = [
    session.sessionKind ?? '',
    session.parentSessionId ?? '',
    session.subagentType ?? '',
    session.continuationPolicy ?? '',
    session.isTransient ? '1' : '0',
    session.agentBackedTransient ? '1' : '0',
    session.draft?.workspaceId ?? '',
    session.draft?.phase ?? '',
    session.draft?.permissionMode ?? '',
    session.historyState ?? '',
    session.contextRestoreState ?? '',
    session.status ?? '',
    session.persistedStatus ?? '',
    session.hasUnreadCompletion ?? '',
    session.config.agentType ?? '',
    session.config.modelName ?? '',
    session.config.remoteConnectionId ?? '',
    session.config.remoteSshHost ?? '',
    session.config.dispatchJobId ?? '',
    session.threadGoal?.status ?? '',
    latestTurn?.id ?? '',
    latestTurn?.agentType ?? '',
    latestTurn?.status ?? '',
    latestTurn?.finishReason ?? '',
    latestTurn?.recovery?.status ?? '',
    latestTurn?.recovery?.executionGeneration ?? '',
    latestTurn?.recovery?.modelId ?? '',
  ].join('|');
  return (
    `${session.sessionId}|${session.mode ?? ''}|${session.title ?? ''}|${session.workspacePath ?? ''}|` +
    `${session.remoteConnectionId ?? ''}|${session.remoteSshHost ?? ''}|${session.lastSubmittedMode ?? ''}|` +
    `${session.currentAcpContextUsage?.used ?? ''}|${session.currentAcpContextUsage?.size ?? ''}|` +
    `${session.currentTokenUsage?.inputTokens ?? ''}|${session.maxContextTokens ?? ''}|` +
    `${session.needsUserAttention ? '1' : '0'}|${session.dialogTurns.length}|` +
    `${session.totalTurnCount ?? ''}|${session.turnCatalog?.totalTurnCount ?? ''}|` +
    `${serializeDispatchTarget(session.config.dispatchTarget)}|` +
    `${serializeDispatchTarget(session.config.dispatchTargetRequest)}|` +
    `${session.config.dispatchApprovalPolicy ?? ''}|${session.config.dispatchJobState ?? ''}|` +
    `${sessionWorktreeBindingSubscriptionKey(session)}|${recoveryFacts}`
  );
}
