import React, {
  useCallback,
  useRef,
  useSyncExternalStore,
} from 'react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';

import { flowChatStore } from '../store/FlowChatStore';
import type { FlowChatState, FlowToolItem, ToolCardProps } from '../types/flow-chat';
import {
  sessionLineageLifecycleForSession,
  type SessionLineageLifecycle,
} from '../utils/sessionLineage';
import { openBtwSessionInAuxPane } from '../services/btwSessionPane';
import { useActiveInspectorSubagentSessionId } from '../hooks/useActiveInspectorSubagentSessionId';
import {
  areSubagentTelemetryEqual,
  deriveSubagentCardTelemetry,
  EMPTY_SUBAGENT_TELEMETRY,
  extractSubagentTaskTitle,
  type SubagentCardTelemetry,
} from '../utils/subagentCardSummary';
import { AgentInteractionToolCard } from './AgentInteractionToolCard';
import { SubagentElementDealStrip, type SubagentDealStripState } from './SubagentElementDealStrip';
import { readToolRecord, resolveInteractionAgentSessionId, toolString } from './toolInteractionModel';
import {
  findAgentWaitReceiptOutcome,
  resolveCalibratedSubagentOutcome,
} from './subagentTerminalOutcome';

const PARAMETER_STREAMING_STATUSES = new Set<FlowToolItem['status']>([
  'preparing',
  'streaming',
  'receiving',
]);

function readString(source: unknown, ...keys: string[]): string {
  if (!source || typeof source !== 'object') {
    return '';
  }

  const record = source as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function fallbackLifecycle(status: FlowToolItem['status']): SessionLineageLifecycle {
  switch (status) {
    case 'completed':
    case 'confirmed':
      return 'completed';
    case 'cancelled':
    case 'rejected':
      return 'cancelled';
    case 'error':
      return 'error';
    case 'waiting':
      return 'waiting';
    case 'pending':
    case 'queued':
      return 'idle';
    default:
      return 'running';
  }
}

function statusForLifecycle(
  lifecycle: SessionLineageLifecycle,
  fallback: FlowToolItem['status'],
): FlowToolItem['status'] {
  switch (lifecycle) {
    case 'running':
    case 'finishing':
      return 'running';
    case 'waiting':
      return 'waiting';
    case 'completed':
      return 'completed';
    case 'error':
      return 'error';
    case 'cancelled':
      return 'cancelled';
    default:
      return fallback;
  }
}

interface LinkedAgentSnapshot {
  title: string;
  mode: string;
  subagentType: string;
  agentType: string;
  modelName: string;
  needsUserAttention: string;
  status: string;
  persistedStatus: string;
  hasUnreadCompletion: string;
  turnId: string;
  turnStatus: string;
  turnFinishReason: string;
  isStreaming: boolean;
  telemetry: SubagentCardTelemetry;
}

const EMPTY_LINKED_AGENT_SNAPSHOT: LinkedAgentSnapshot = {
  title: '',
  mode: '',
  subagentType: '',
  agentType: '',
  modelName: '',
  needsUserAttention: '',
  status: '',
  persistedStatus: '',
  hasUnreadCompletion: '',
  turnId: '',
  turnStatus: '',
  turnFinishReason: '',
  isStreaming: false,
  telemetry: EMPTY_SUBAGENT_TELEMETRY,
};

function selectLinkedAgentSnapshot(
  state: FlowChatState,
  sessionId: string,
  toolItem: FlowToolItem,
  t: (key: string, options?: Record<string, unknown>) => string,
): LinkedAgentSnapshot {
  if (!sessionId) {
    return EMPTY_LINKED_AGENT_SNAPSHOT;
  }

  const session = state.sessions.get(sessionId);
  const latestTurn = session?.dialogTurns?.[session.dialogTurns.length - 1];
  return {
    title: session?.title ?? '',
    mode: session?.mode ?? '',
    subagentType: session?.subagentType ?? '',
    agentType: session?.config?.agentType ?? '',
    modelName: session?.config?.modelName ?? '',
    needsUserAttention: session?.needsUserAttention ?? '',
    status: session?.status ?? '',
    persistedStatus: session?.persistedStatus ?? '',
    hasUnreadCompletion: session?.hasUnreadCompletion ?? '',
    turnId: latestTurn?.id ?? '',
    turnStatus: latestTurn?.status ?? '',
    turnFinishReason: latestTurn?.finishReason ?? '',
    isStreaming: latestTurn?.modelRounds?.some(round => round.isStreaming) ?? false,
    telemetry: deriveSubagentCardTelemetry(session, toolItem, t),
  };
}

function areLinkedAgentSnapshotsEqual(a: LinkedAgentSnapshot, b: LinkedAgentSnapshot): boolean {
  return (
    a.title === b.title
    && a.mode === b.mode
    && a.subagentType === b.subagentType
    && a.agentType === b.agentType
    && a.modelName === b.modelName
    && a.needsUserAttention === b.needsUserAttention
    && a.status === b.status
    && a.persistedStatus === b.persistedStatus
    && a.hasUnreadCompletion === b.hasUnreadCompletion
    && a.turnId === b.turnId
    && a.turnStatus === b.turnStatus
    && a.turnFinishReason === b.turnFinishReason
    && a.isStreaming === b.isStreaming
    && areSubagentTelemetryEqual(a.telemetry, b.telemetry)
  );
}

const AgentSpawnCard: React.FC<ToolCardProps> = ({
  toolItem,
  sessionId,
}) => {
  const { t, currentLanguage } = useI18n('flow-chat');
  const { toolCall, status } = toolItem;
  const toolId = toolItem.id ?? toolCall?.id;
  const params = toolItem.partialParams ?? toolCall?.input;
  const inputAgentType = readString(params, 'agent', 'agent_type', 'agentType');
  const selectLinkedSession = useCallback((state: FlowChatState) => {
    const { sessions } = state;
    return resolveInteractionAgentSessionId(toolItem, sessionId ? sessions.get(sessionId) : undefined,
      { sessions, parentSessionId: sessionId });
  }, [toolItem, sessionId]);
  const readLinkedSession = useCallback(
    () => selectLinkedSession(flowChatStore.getState()),
    [selectLinkedSession],
  );
  const subscribeLinkedSession = useCallback((listener: () => void) => (
    typeof flowChatStore.subscribeSelector === 'function'
      ? flowChatStore.subscribeSelector(selectLinkedSession, () => listener())
      : flowChatStore.subscribe(() => listener())
  ), [selectLinkedSession]);
  const linkedSubagentSessionId = useSyncExternalStore(
    subscribeLinkedSession, readLinkedSession, readLinkedSession,
  );
  const cachedSnapshotRef = useRef<LinkedAgentSnapshot>(EMPTY_LINKED_AGENT_SNAPSHOT);
  const subscribeAgentSnapshot = useCallback((listener: () => void) => {
    if (!linkedSubagentSessionId) {
      return () => {};
    }
    return typeof flowChatStore.subscribeSelector === 'function'
      ? flowChatStore.subscribeSelector(
          state => selectLinkedAgentSnapshot(state, linkedSubagentSessionId, toolItem, t),
          () => listener(),
          { isEqual: areLinkedAgentSnapshotsEqual },
        )
      : flowChatStore.subscribe(() => listener());
  }, [linkedSubagentSessionId, t, toolItem]);
  const readSnapshot = useCallback(() => {
    const next = selectLinkedAgentSnapshot(flowChatStore.getState(), linkedSubagentSessionId, toolItem, t);
    const prev = cachedSnapshotRef.current;
    if (areLinkedAgentSnapshotsEqual(prev, next)) {
      return prev;
    }
    cachedSnapshotRef.current = next;
    return next;
  }, [linkedSubagentSessionId, t, toolItem]);

  const linkedSnapshot = useSyncExternalStore(
    subscribeAgentSnapshot,
    readSnapshot,
    readSnapshot,
  );
  const activeInspectorSessionId = typeof useActiveInspectorSubagentSessionId === 'function'
    ? useActiveInspectorSubagentSessionId()
    : null;

  const spawnResult = readToolRecord(toolItem.toolResult?.result);
  const bgTaskId = toolString(spawnResult.bg_task_id ?? spawnResult.task_id)
    || toolString(readToolRecord(params).bg_task_id ?? readToolRecord(params).task_id);
  const selectWaitReceiptOutcome = useCallback(
    (state: FlowChatState) => findAgentWaitReceiptOutcome(
      sessionId ? state.sessions.get(sessionId) : undefined,
      { bgTaskId, sessionId: linkedSubagentSessionId },
    ) ?? '',
    [sessionId, bgTaskId, linkedSubagentSessionId],
  );
  const readWaitReceiptOutcome = useCallback(
    () => selectWaitReceiptOutcome(flowChatStore.getState()),
    [selectWaitReceiptOutcome],
  );
  const subscribeWaitReceiptOutcome = useCallback((listener: () => void) => (
    !sessionId || (!bgTaskId && !linkedSubagentSessionId)
      ? () => {}
      : typeof flowChatStore.subscribeSelector === 'function'
        ? flowChatStore.subscribeSelector(selectWaitReceiptOutcome, () => listener())
        : flowChatStore.subscribe(() => listener())
  ), [sessionId, bgTaskId, linkedSubagentSessionId, selectWaitReceiptOutcome]);
  const rawWaitReceiptOutcome = useSyncExternalStore(
    subscribeWaitReceiptOutcome,
    readWaitReceiptOutcome,
    readWaitReceiptOutcome,
  );
  const waitReceiptOutcome = rawWaitReceiptOutcome || undefined;

  const isParameterStreaming = Boolean(toolItem.isParamsStreaming)
    || PARAMETER_STREAMING_STATUSES.has(status);
  const linkedSession = linkedSubagentSessionId
    ? flowChatStore.getState().sessions.get(linkedSubagentSessionId)
    : undefined;
  const linkedLifecycle = linkedSession
    ? sessionLineageLifecycleForSession(linkedSession)
    : undefined;
  const latestTurn = linkedSession?.dialogTurns?.[linkedSession.dialogTurns.length - 1];
  // A successful spawn receipt completes the launch, not the background task.
  // Keep the active display until the child's first turn or an AgentWait receipt supplies its lifecycle.
  const launchResultStatus = spawnResult.status;
  const launchStarted = (status === 'completed' || status === 'confirmed')
    && toolItem.toolResult?.success !== false
    && (launchResultStatus === 'started' || launchResultStatus === 'running');
  const awaitingFirstTurn = !linkedSession?.dialogTurns.length
    && (!linkedSession || linkedLifecycle === 'idle');
  const isActivelyRunning = !isParameterStreaming
    && (
      (awaitingFirstTurn && (status === 'running' || launchStarted) && !waitReceiptOutcome)
      || linkedLifecycle === 'running'
      || linkedLifecycle === 'finishing'
      || linkedLifecycle === 'waiting'
    );
  const calibratedOutcome = isParameterStreaming || isActivelyRunning
    ? undefined
    : resolveCalibratedSubagentOutcome({
        turnFinishReason: latestTurn?.finishReason,
        waitReceiptOutcome,
      });
  const lifecycle: SessionLineageLifecycle = awaitingFirstTurn && (status === 'running' || launchStarted) && !waitReceiptOutcome
    ? 'running'
    : calibratedOutcome === 'max_rounds' || calibratedOutcome === 'timed_out' || calibratedOutcome === 'error'
      ? 'error'
      : calibratedOutcome === 'cancelled'
        ? 'cancelled'
        : calibratedOutcome === 'completed'
          ? 'completed'
          : linkedLifecycle ?? fallbackLifecycle(status);
  const dealStripIdentity = linkedSubagentSessionId || toolId || 'subagent';
  const stableAgentType = linkedSession?.mode?.trim()
    || linkedSession?.config?.agentType?.trim()
    || inputAgentType;
  const stableSubagentType = linkedSession?.subagentType?.trim() || inputAgentType;
  const agentTypeLabel = stableSubagentType || stableAgentType || t('toolCards.taskTool.defaultAgentKind');
  const agentDisplayName = agentTypeLabel;
  const modelName = toolItem.subagentModelDisplayName?.trim()
    || linkedSession?.config?.modelName?.trim()
    || toolItem.subagentModelId?.trim()
    || readString(params, 'model_id', 'modelId')
    || '';
  const displayStatus = isParameterStreaming
    ? status
    : statusForLifecycle(lifecycle, status);
  const canOpenSession = Boolean(linkedSubagentSessionId && sessionId);

  const handleOpenSession = useCallback((event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!linkedSubagentSessionId || !sessionId) {
      return;
    }

    const parentSession = flowChatStore.getState().sessions.get(sessionId);
    openBtwSessionInAuxPane({
      childSessionId: linkedSubagentSessionId,
      parentSessionId: sessionId,
      workspacePath: parentSession?.workspacePath,
      sessionKind: 'subagent',
      sessionTitle: agentDisplayName,
      agentType: stableAgentType || undefined,
      parentToolCallId: toolCall?.id || toolItem.id,
      subagentType: stableSubagentType || undefined,
      remoteConnectionId: parentSession?.remoteConnectionId,
      remoteSshHost: parentSession?.remoteSshHost,
      includeInternal: true,
    });
  }, [
    agentDisplayName,
    linkedSubagentSessionId,
    sessionId,
    stableAgentType,
    stableSubagentType,
    toolCall?.id,
    toolItem.id,
  ]);

  const dealStripState: SubagentDealStripState = isParameterStreaming
    ? 'running'
    : calibratedOutcome === 'max_rounds' || calibratedOutcome === 'timed_out' || lifecycle === 'error'
      ? 'failed'
      : lifecycle === 'cancelled'
        ? 'cancelled'
        : lifecycle === 'waiting'
          ? 'waiting'
          : ['running', 'finishing'].includes(lifecycle)
            ? 'running'
            : 'completed';

  const statusLabel = isParameterStreaming
    ? t('toolCards.default.preparing')
    : calibratedOutcome === 'max_rounds'
      ? t('toolCards.agentOutcome.maxRounds')
      : calibratedOutcome === 'timed_out'
        ? t('toolCards.agentOutcome.timedOut')
        : lifecycle === 'completed'
          ? undefined
          : t(`flowChatHeader.agentTreeStatus.${lifecycle === 'finishing' ? 'running' : lifecycle}`);

  const elapsedMs = latestTurn?.startTime && latestTurn?.endTime
    ? Math.max(0, latestTurn.endTime - latestTurn.startTime)
    : undefined;
  const elapsedLabel = elapsedMs !== undefined
    ? elapsedMs >= 60_000
      ? `${Math.floor(elapsedMs / 60_000)}m ${Math.round((elapsedMs % 60_000) / 1000)}s`
      : `${Math.max(1, Math.round(elapsedMs / 1000))}s`
    : undefined;

  const rawDescription = readString(params, 'description', 'title', 'prompt', 'message', 'input') || undefined;
  const derivedTaskTitle = extractSubagentTaskTitle(
    readString(params, 'description', 'title'),
    readString(params, 'prompt', 'message', 'input'),
  ) || undefined;
  const telemetry = linkedSubagentSessionId
    ? linkedSnapshot.telemetry
    : deriveSubagentCardTelemetry(undefined, toolItem, t);

  return (
    <div
      lang={currentLanguage}
      data-openbitfun-adapter="agent-control-tool-card"
      data-openbitfun-status={displayStatus}
      data-tool-card-id={toolId ?? ''}
    >
      <SubagentElementDealStrip
        identity={dealStripIdentity}
        subagentType={stableSubagentType || stableAgentType || undefined}
        agentTypeLabel={agentTypeLabel}
        modelName={modelName || undefined}
        description={rawDescription}
        taskTitle={derivedTaskTitle}
        liveActivity={telemetry.liveActivity || undefined}
        resultSnippet={telemetry.resultSnippet || undefined}
        errorSummary={telemetry.errorSummary || undefined}
        stepCount={telemetry.stepCount || undefined}
        searchCount={telemetry.searchCount || undefined}
        readCount={telemetry.readCount || undefined}
        startedAtMs={telemetry.startedAtMs}
        isSelected={Boolean(linkedSubagentSessionId && activeInspectorSessionId === linkedSubagentSessionId)}
        state={dealStripState}
        statusLabel={statusLabel}
        elapsedLabel={elapsedLabel}
        onOpenAgent={canOpenSession ? handleOpenSession : undefined}
        openAgentLabel={t('toolCards.taskTool.openInPanel')}
      />
    </div>
  );
};

export const AgentControlToolCard: React.FC<ToolCardProps> = props => ['AgentSpawn', 'AgentFork'].includes(props.toolItem.toolName)
  ? <AgentSpawnCard {...props} /> : <AgentInteractionToolCard {...props} />;
