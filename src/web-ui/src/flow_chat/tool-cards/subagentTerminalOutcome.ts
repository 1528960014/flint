import type { Session } from '../types/flow-chat';
import { sessionTaskBaseToolName } from '../services/sessionTaskProgress';
import { projectEffectiveToolItem } from '../utils/toolInvocationIdentity';
import { readToolRecord, toolString } from './toolInteractionModel';

/** 归一化后的子代理终态结果（区分轮次上限与超时，避免误归为已取消）。 */
export type SubagentTerminalOutcome =
  | 'completed'
  | 'max_rounds'
  | 'timed_out'
  | 'cancelled'
  | 'error';

/**
 * 将后端 finishReason / AgentWait outcome / status 归一化为统一的终态语义。
 * 与 Batch A 契约对齐：
 * - finishReason: complete | max_rounds | timed_out | error | failed | cancelled
 * - AgentWait results[].outcome / status: completed | stopped_max_turns | max_rounds | timed_out | cancelled | interrupted | failed | error
 */
export function normalizeSubagentTerminalOutcome(raw: unknown): SubagentTerminalOutcome | undefined {
  const value = toolString(raw).toLowerCase();
  switch (value) {
    case 'complete':
    case 'completed':
      return 'completed';
    case 'max_rounds':
    case 'stopped_max_turns':
      return 'max_rounds';
    case 'timed_out':
      return 'timed_out';
    case 'cancelled':
    case 'interrupted':
      return 'cancelled';
    case 'error':
    case 'failed':
      return 'error';
    default:
      return undefined;
  }
}

export interface AgentWaitReceiptMatch {
  bgTaskId?: string;
  sessionId?: string;
}

/**
 * 在父会话的 AgentWait 历史回执中，倒序查找匹配目标子代理的最新终态结果。
 * 支持通过 `bg_task_id` / `task_id` 或 `session_id` / `child_session_id` 关联。
 */
export function findAgentWaitReceiptOutcome(
  parentSession: Pick<Session, 'dialogTurns'> | undefined,
  match: AgentWaitReceiptMatch,
): SubagentTerminalOutcome | undefined {
  const targetBgTaskId = toolString(match.bgTaskId);
  const targetSessionId = toolString(match.sessionId);
  if (!parentSession || (!targetBgTaskId && !targetSessionId)) {
    return undefined;
  }

  const turns = parentSession.dialogTurns ?? [];
  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const rounds = turns[turnIndex]?.modelRounds ?? [];
    for (let roundIndex = rounds.length - 1; roundIndex >= 0; roundIndex -= 1) {
      const round = rounds[roundIndex];
      const items = round?.attempts?.length
        ? round.attempts.flatMap(attempt => attempt.items ?? [])
        : round?.items ?? [];
      for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
        const candidate = items[itemIndex];
        if (!candidate || candidate.type !== 'tool') continue;
        const effective = projectEffectiveToolItem(candidate);
        if (sessionTaskBaseToolName(effective.toolName) !== 'AgentWait') continue;
        const results = readToolRecord(candidate.toolResult?.result).results;
        if (!Array.isArray(results)) continue;

        for (let resultIndex = results.length - 1; resultIndex >= 0; resultIndex -= 1) {
          const entry = readToolRecord(results[resultIndex]);
          const entryTaskId = toolString(entry.bg_task_id) || toolString(entry.task_id);
          const entrySessionId = toolString(
            entry.session_id ?? entry.sessionId ?? entry.child_session_id ?? entry.childSessionId,
          );
          const matchedByTask = Boolean(targetBgTaskId && entryTaskId && entryTaskId === targetBgTaskId);
          const matchedBySession = Boolean(targetSessionId && entrySessionId && entrySessionId === targetSessionId);
          if (!matchedByTask && !matchedBySession) continue;

          const outcome = normalizeSubagentTerminalOutcome(entry.outcome)
            ?? normalizeSubagentTerminalOutcome(entry.status);
          if (outcome) {
            return outcome;
          }
        }
      }
    }
  }

  return undefined;
}

export interface CalibratedSubagentOutcomeInput {
  turnFinishReason?: string;
  waitReceiptOutcome?: SubagentTerminalOutcome;
}

/**
 * 综合子代理最新 turn 的 finishReason 与父会话 AgentWait 回执校准终态。
 * - max_rounds / timed_out / error 等具体原因优先级最高，防止旧状态误显示为「已取消」。
 * - 当 turnFinishReason 缺失或仅为笼统的 cancelled/completed 时，优先采用 AgentWait 真实回执。
 */
export function resolveCalibratedSubagentOutcome(
  input: CalibratedSubagentOutcomeInput,
): SubagentTerminalOutcome | undefined {
  const finishOutcome = normalizeSubagentTerminalOutcome(input.turnFinishReason);
  const receiptOutcome = input.waitReceiptOutcome;

  if (finishOutcome === 'max_rounds' || finishOutcome === 'timed_out' || finishOutcome === 'error') {
    return finishOutcome;
  }
  if (receiptOutcome === 'max_rounds' || receiptOutcome === 'timed_out' || receiptOutcome === 'error') {
    return receiptOutcome;
  }
  if (receiptOutcome) {
    return receiptOutcome;
  }
  return finishOutcome;
}
