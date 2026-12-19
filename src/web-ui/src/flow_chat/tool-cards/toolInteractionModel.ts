import type { FlowChatState, FlowToolItem, Session } from '../types/flow-chat';
import { findProjectedSession } from '../utils/subagentProjection';
import { projectEffectiveToolItem } from '../utils/toolInvocationIdentity';

export interface ToolSessionContext {
  sessions: FlowChatState['sessions'];
  parentSessionId?: string;
}

/** History and remote transports can carry either JSON text or a decoded record. */
export function readToolRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { return readToolRecord(JSON.parse(value)); } catch { return {}; }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function toolString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** A completed tool call says nothing about the target's later runtime lifecycle. */
export function interactionOutcome(status: FlowToolItem['status'], t: (key: string) => string, completed: string, active: string): string {
  switch (status) {
    case 'completed': case 'confirmed': return completed;
    case 'error': return t('toolCards.default.failed');
    case 'cancelled': return t('toolCards.default.cancelled');
    case 'rejected': return t('toolCards.default.rejected');
    case 'pending_confirmation': return t('toolCards.default.waitingConfirm');
    case 'queued': return t('toolCards.default.queued');
    default: return active;
  }
}

export function readInteractionInput(item: FlowToolItem): Record<string, unknown> {
  const input = readToolRecord(item.toolCall?.input);
  const partial = readToolRecord(item.partialParams);
  const params = partial.tool_name === item.toolName ? readToolRecord(partial.args) : partial;
  return item.isParamsStreaming ? { ...input, ...params }
    : Object.keys(input).length ? input : params;
}

/** Agent IDs are not session IDs. Only follow explicit links from recorded calls. */
export function resolveInteractionAgentSessionId(
  item: FlowToolItem,
  parent?: Pick<Session, 'dialogTurns'>,
  context?: ToolSessionContext,
): string {
  const input = readInteractionInput(item);
  const result = readToolRecord(item.toolResult?.result);
  const direct = toolString(item.subagentSessionId)
    || toolString(result.session_id ?? result.sessionId ?? result.child_session_id ?? result.childSessionId)
    || toolString(input.session_id ?? input.sessionId ?? input.child_session_id ?? input.childSessionId);
  if (direct) return direct;
  const projected = context && findProjectedSession(context, {
    parentSessionId: context.parentSessionId,
    parentToolIds: new Set([item.id, item.toolCall?.id].filter((id): id is string => Boolean(id))),
  });
  if (projected) return projected.sessionId;
  // A new launch cannot borrow a former session merely by reusing its alias.
  if (['AgentSpawn', 'AgentFork'].includes(projectEffectiveToolItem(item).toolName)) return '';
  const targetTaskId = toolString(input.task_id ?? input.bg_task_id) || toolString(result.task_id ?? result.bg_task_id);
  const agentId = toolString(input.agent_id ?? input.agentId) || toolString(result.agent_id ?? result.agentId);
  if (!agentId && !targetTaskId) return '';
  if (!parent) return '';

  let linkedSessionId = '';
  for (const turn of parent.dialogTurns) {
    for (const round of turn.modelRounds) {
      for (const candidate of round.items) {
        // A later relaunch with the same alias must not rewrite a historical send.
        if (candidate.id === item.id) return linkedSessionId;
        if (candidate.type !== 'tool') continue;
        const effective = projectEffectiveToolItem(candidate);
        if (!['Task', 'AgentSpawn', 'AgentFork', 'AgentSendInput'].includes(effective.toolName)) continue;
        const data = readToolRecord(effective.toolResult?.result);
        const params = readInteractionInput(effective);
        const candidateTaskId = toolString(data.bg_task_id ?? data.task_id);
        const candidateAgentId = toolString(data.agent_id ?? data.agentId) || toolString(params.agent_id ?? params.agentId);
        const matchedByTask = Boolean(targetTaskId && candidateTaskId && candidateTaskId === targetTaskId);
        const matchedByAlias = Boolean(agentId && candidateAgentId && candidateAgentId === agentId);
        if (!matchedByTask && !matchedByAlias) continue;
        const linked = toolString(effective.subagentSessionId)
          || toolString(data.session_id ?? data.sessionId ?? data.child_session_id ?? data.childSessionId)
          || (context && findProjectedSession(context, {
            parentSessionId: context.parentSessionId,
            parentToolIds: new Set([candidate.id, candidate.toolCall?.id].filter((id): id is string => Boolean(id))),
          })?.sessionId);
        if (linked || ['AgentSpawn', 'AgentFork'].includes(effective.toolName)) linkedSessionId = linked || '';
      }
    }
  }
  return linkedSessionId;
}
