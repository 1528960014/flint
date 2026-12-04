import React, {
  useCallback,
  useSyncExternalStore,
} from 'react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';

import { flowChatStore } from '../store/FlowChatStore';
import type { FlowToolItem, ToolCardProps } from '../types/flow-chat';
import {
  sessionLineageLifecycleForSession,
  type SessionLineageLifecycle,
} from '../utils/sessionLineage';
import { openBtwSessionInAuxPane } from '../services/btwSessionPane';
import { AgentInteractionToolCard } from './AgentInteractionToolCard';
import { SubagentElementDealStrip, type SubagentDealStripState } from './SubagentElementDealStrip';
import { readToolRecord, resolveInteractionAgentSessionId } from './toolInteractionModel';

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

function subscribeToFlowChatStore(listener: () => void): () => void {
  return flowChatStore.subscribe(() => listener());
}

function readLinkedAgentSnapshot(sessionId: string): string {
  if (!sessionId) {
    return '';
  }

  const session = flowChatStore.getState().sessions.get(sessionId);
  const latestTurn = session?.dialogTurns?.[session.dialogTurns.length - 1];
  return JSON.stringify([
    session?.title ?? '',
    session?.mode ?? '',
    session?.subagentType ?? '',
    session?.config?.agentType ?? '',
    session?.config?.modelName ?? '',
    session?.needsUserAttention ?? false,
    session?.status ?? '',
    session?.persistedStatus ?? '',
    session?.hasUnreadCompletion ?? '',
    latestTurn?.id ?? '',
    latestTurn?.status ?? '',
    latestTurn?.modelRounds?.some(round => round.isStreaming) ?? false,
  ]);
}

const AgentSpawnCard: React.FC<ToolCardProps> = ({
  toolItem,
  sessionId,
}) => {
  const { t, currentLanguage } = useI18n('flow-chat');
  const { toolCall, status } = toolItem;
  const toolId = toolItem.id ?? toolCall?.id;
  const params = toolItem.partialParams ?? toolCall?.input;
  const inputAgentType = readString(params, 'agent_type', 'agentType');
  const readLinkedSession = useCallback(() => {
    const { sessions } = flowChatStore.getState();
    return resolveInteractionAgentSessionId(toolItem, sessionId ? sessions.get(sessionId) : undefined,
      { sessions, parentSessionId: sessionId });
  }, [toolItem, sessionId]);
  const linkedSubagentSessionId = useSyncExternalStore(
    subscribeToFlowChatStore, readLinkedSession, readLinkedSession,
  );
  const readSnapshot = useCallback(
    () => readLinkedAgentSnapshot(linkedSubagentSessionId),
    [linkedSubagentSessionId],
  );

  useSyncExternalStore(
    subscribeToFlowChatStore,
    readSnapshot,
    readSnapshot,
  );

  const linkedSession = linkedSubagentSessionId
    ? flowChatStore.getState().sessions.get(linkedSubagentSessionId)
    : undefined;
  const linkedLifecycle = linkedSession
    ? sessionLineageLifecycleForSession(linkedSession)
    : undefined;
  // A successful spawn receipt completes the launch, not the background task.
  // Keep the active display until the child's first turn supplies its lifecycle.
  const launchStarted = (status === 'completed' || status === 'confirmed')
    && toolItem.toolResult?.success !== false
    && readToolRecord(toolItem.toolResult?.result).status === 'started';
  const awaitingFirstTurn = !linkedSession?.dialogTurns.length
    && (!linkedSession || linkedLifecycle === 'idle');
  const lifecycle = awaitingFirstTurn && (status === 'running' || launchStarted)
    ? 'running'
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
  const isParameterStreaming = Boolean(toolItem.isParamsStreaming)
    || PARAMETER_STREAMING_STATUSES.has(status);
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
    : lifecycle === 'error'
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
    : lifecycle === 'completed'
      ? undefined
      : t(`flowChatHeader.agentTreeStatus.${lifecycle === 'finishing' ? 'running' : lifecycle}`);

  const latestTurn = linkedSession?.dialogTurns?.[linkedSession.dialogTurns.length - 1];
  const elapsedMs = latestTurn?.startTime && latestTurn?.endTime
    ? Math.max(0, latestTurn.endTime - latestTurn.startTime)
    : undefined;
  const elapsedLabel = elapsedMs !== undefined
    ? elapsedMs >= 60_000
      ? `${Math.floor(elapsedMs / 60_000)}m ${Math.round((elapsedMs % 60_000) / 1000)}s`
      : `${Math.max(1, Math.round(elapsedMs / 1000))}s`
    : undefined;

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
        description={readString(params, 'description', 'title', 'prompt', 'message', 'input') || undefined}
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
