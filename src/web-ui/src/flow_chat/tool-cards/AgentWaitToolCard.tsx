import React, { useCallback, useRef, useSyncExternalStore } from 'react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';

import { flowChatStore } from '../store/FlowChatStore';
import { SubagentCharacterTile } from '@/app/scenes/agents/components/SubagentCharacterTile';
import {
  getActiveSubagentRuntimeSlot,
  normalizeSubagentTypeKey,
  resolveSubagentCharacterFromMeta,
  resolveSubagentDisplayName,
} from '@/app/scenes/agents/components/subagentCharacterIdentity';
import { openBtwSessionInAuxPane } from '../services/btwSessionPane';
import { getToolCardStatus, getToolCardStatusDescription } from './toolCardStatus';
import type { FlowChatState, ToolCardProps } from '../types/flow-chat';
import { shouldShowAgentWaitSteeringHint } from './agentWaitSteeringHint';
import { resolveAgentWaitAvatarTargets, type AgentWaitAvatarTarget } from './agentWaitAvatarTargets';
import {
  AgentWaitToolCard as AgentWaitToolCardView,
  ToolCardDisclosure, ToolCardSection, ToolCardText,
} from '@openbitfun/ui/flow-chat';
import { useCurrentToolSessionParticipant } from './useToolSessionParticipant';
import { interactionOutcome, readInteractionInput, readToolRecord, toolString } from './toolInteractionModel';
import { normalizeSubagentTerminalOutcome } from './subagentTerminalOutcome';
import { formatRuntimeToolValue } from './runtimeToolCardModel';

interface AgentWaitResult {
  status?: string;
  results?: unknown[];
  pending_bg_task_ids?: string[];
}

function areAvatarTargetsEqual(
  a: readonly AgentWaitAvatarTarget[],
  b: readonly AgentWaitAvatarTarget[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id || a[i].sessionId !== b[i].sessionId) {
      return false;
    }
  }
  return true;
}

export const AgentWaitToolCard: React.FC<ToolCardProps> = ({
  toolItem,
  sessionId,
  displayContext,
}) => {
  const { t, formatNumber } = useI18n('flow-chat');
  const { toolCall, toolResult } = toolItem;
  const status = getToolCardStatus(toolItem);
  const toolId = toolItem.id ?? toolCall?.id;
  const result = readToolRecord(toolResult?.result) as AgentWaitResult;
  const source = useCurrentToolSessionParticipant(sessionId, t);
  const session = sessionId ? flowChatStore.getState().sessions.get(sessionId) : undefined;
  const showSteeringHint = shouldShowAgentWaitSteeringHint(status, displayContext, session);
  const steeringHint = t('toolCards.agentWait.steeringHint');
  const selectAvatarTargets = useCallback((state: FlowChatState) => {
    const { sessions } = state;
    return resolveAgentWaitAvatarTargets(
      readInteractionInput(toolItem),
      readToolRecord(toolResult?.result),
      sessionId ? sessions.get(sessionId) : undefined,
      { sessions, parentSessionId: sessionId },
    );
  }, [sessionId, toolItem, toolResult?.result]);
  const cachedAvatarTargetsRef = useRef<AgentWaitAvatarTarget[]>([]);
  const subscribeAvatarTargets = useCallback((listener: () => void) => (
    typeof flowChatStore.subscribeSelector === 'function'
      ? flowChatStore.subscribeSelector(
          selectAvatarTargets,
          () => listener(),
          { isEqual: areAvatarTargetsEqual },
        )
      : flowChatStore.subscribe(() => listener())
  ), [selectAvatarTargets]);
  const readAvatarTargets = useCallback(() => {
    const next = selectAvatarTargets(flowChatStore.getState());
    const prev = cachedAvatarTargetsRef.current;
    if (areAvatarTargetsEqual(prev, next)) {
      return prev;
    }
    cachedAvatarTargetsRef.current = next;
    return next;
  }, [selectAvatarTargets]);
  const avatarTargets = useSyncExternalStore(
    subscribeAvatarTargets,
    readAvatarTargets,
    readAvatarTargets,
  );
  const batchSeenByType = new Map<string, number>();
  const avatarCharacters = avatarTargets.map(target => {
    const child = target.sessionId ? flowChatStore.getState().sessions.get(target.sessionId) : undefined;
    const primaryType = child?.subagentType || child?.mode || child?.config?.agentType;
    const typeKey = normalizeSubagentTypeKey(primaryType);
    const activeSlot = typeKey && target.sessionId
      ? getActiveSubagentRuntimeSlot(primaryType, target.sessionId)
      : 0;
    let slotOffset = activeSlot;
    if (typeKey && activeSlot === 0) {
      const seenCount = batchSeenByType.get(typeKey) ?? 0;
      batchSeenByType.set(typeKey, seenCount + 1);
      slotOffset = seenCount;
    }
    return resolveSubagentCharacterFromMeta({
      subagentType: child?.subagentType,
      agentType: child?.mode || child?.config?.agentType,
      sessionId: target.sessionId,
      fallbackId: target.id || toolId || 'wait',
      slotOffset,
    });
  });
  const avatarNames = avatarTargets.map((target, index) => {
    if (!target.sessionId) return t('toolCards.interaction.unknownAgent');
    const child = flowChatStore.getState().sessions.get(target.sessionId);
    return resolveSubagentDisplayName({
      subagentType: child?.subagentType,
      agentType: child?.mode || child?.config?.agentType,
      title: child?.title,
      character: avatarCharacters[index],
    });
  });
  const surfaceScope = getActiveSurfaceScope();
  const canOpenAgents = Boolean(session && !session.config?.dispatchTarget && !session.config?.dispatchJobId);

  const handleOpenAgent = useCallback((target: AgentWaitAvatarTarget, name: string, event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!surfaceScope.isCurrent() || !sessionId || !target.sessionId) return;
    const sessions = flowChatStore.getState().sessions;
    const parentSession = sessions.get(sessionId);
    if (!parentSession || parentSession.config?.dispatchTarget || parentSession.config?.dispatchJobId) return;
    const childSession = sessions.get(target.sessionId);
    openBtwSessionInAuxPane({
      childSessionId: target.sessionId,
      parentSessionId: sessionId,
      workspaceId: childSession?.workspaceId,
      workspacePath: parentSession?.workspacePath,
      sessionKind: 'subagent',
      sessionTitle: name,
      agentType: childSession?.mode?.trim() || childSession?.config?.agentType?.trim() || undefined,
      parentToolCallId: childSession?.parentToolCallId || target.parentToolCallId,
      subagentType: childSession?.subagentType,
      remoteConnectionId: parentSession?.remoteConnectionId,
      remoteSshHost: parentSession?.remoteSshHost,
      includeInternal: true,
    });
  }, [sessionId, surfaceScope]);

  const waitDescription = status === 'completed' && result.status === 'steered'
    ? t('toolCards.agentWait.steered')
    : status === 'completed' && result.status === 'timed_out' && Array.isArray(result.pending_bg_task_ids)
      ? t('toolCards.agentWait.timedOut', { count: result.pending_bg_task_ids.length })
      : undefined;
  const summary = interactionOutcome(status, t, waitDescription ?? (Array.isArray(result.results)
    ? result.results.length ? t('toolCards.interaction.receivedResults', { value: formatNumber(result.results.length) })
      : t('toolCards.interaction.noResults') : t('toolCards.interaction.resultsReceived')),
    t('toolCards.interaction.waitingResults'));
  const outcomes = Array.isArray(result.results) ? result.results.map((value, index) => {
    const record = readToolRecord(value);
    const taskId = toolString(record.bg_task_id) || toolString(record.task_id);
    const targetIndex = avatarTargets.findIndex(target => target.id === taskId);
    const content = typeof value === 'string'
      ? value
      : typeof record.content === 'string'
        ? record.content
        : typeof record.summary === 'string'
          ? record.summary
          : undefined;
    const error = toolString(record.error);
    const outcomeKey = normalizeSubagentTerminalOutcome(record.outcome)
      ?? normalizeSubagentTerminalOutcome(record.status);
    const outcome = outcomeKey === 'completed' ? t('toolCards.default.completed')
      : outcomeKey === 'max_rounds' ? t('toolCards.agentOutcome.maxRounds')
        : outcomeKey === 'timed_out' ? t('toolCards.agentOutcome.timedOut')
          : outcomeKey === 'error' ? t('toolCards.default.failed')
            : outcomeKey === 'cancelled' ? t('toolCards.default.cancelled') : undefined;
    return <ToolCardSection key={taskId || index}
      label={result.results!.length > 1
        ? avatarNames[targetIndex] || toolString(record.agent_type) || toolString(record.subagent) || toolString(record.agent_id) || t('toolCards.interaction.unknownAgent')
        : undefined}>
      {content && <ToolCardText variant="prose">{content}</ToolCardText>}
      {error && error !== content && <ToolCardText variant="prose">{error}</ToolCardText>}
      {!error && outcome && (!content || outcomeKey !== 'completed') && <ToolCardText variant="prose">{outcome}</ToolCardText>}
      {!content && !error && !outcome && <ToolCardDisclosure summary={t('toolCards.builtin.rawResult')}>
        <ToolCardText>{formatRuntimeToolValue(value)}</ToolCardText>
      </ToolCardDisclosure>}
    </ToolCardSection>;
  }) : [];

  return (
      <AgentWaitToolCardView
        action={t('toolCards.agentWait.title')}
        data-tool-card-id={toolId ?? ''}
        status={status}
        interaction={{ operation: 'receive', source,
          target: {
            label: avatarNames.join(' · ') || t('toolCards.interaction.unknownAgent'), kind: 'agent',
            avatar: <SubagentCharacterTile character={avatarCharacters[0] ?? resolveSubagentCharacterFromMeta({ fallbackId: toolId || 'wait' })} className="flint-agent-wait__tile" />,
          } }}
        resultSummary={summary}
        resultLabel={t('toolCards.interaction.inspectResult')}
        detailsTitle={t('toolCards.builtin.fields.results')}
        details={<>
          {outcomes.length === 0 && !toolResult?.error && <ToolCardText variant="prose">{summary}</ToolCardText>}
          {outcomes}
          {showSteeringHint && <ToolCardText variant="prose">{steeringHint}</ToolCardText>}
          {toolResult?.error && <ToolCardText variant="prose">{toolResult.error}</ToolCardText>}
        </>}
        statusDescription={getToolCardStatusDescription(status, t, toolResult?.error)
          ?? (showSteeringHint ? steeringHint : waitDescription)}
        agents={{
          items: avatarTargets.map((target, index) => ({
            id: target.id, name: avatarNames[index], openLabel: t('toolCards.taskTool.openInPanel'),
            avatar: <SubagentCharacterTile character={avatarCharacters[index]} className="flint-agent-wait__tile" />,
            onOpen: target.sessionId && canOpenAgents ? event => handleOpenAgent(target, avatarNames[index], event) : undefined,
          })),
          previousLabel: t('toolCards.agentWait.scrollPrevious'),
          nextLabel: t('toolCards.agentWait.scrollNext'),
        }}
      />
  );
};
