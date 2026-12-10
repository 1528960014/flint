import type { TurnQueueItem } from '@/daemon-sdk/types/chat';
import type { AcpPermissionOption } from '@/daemon-sdk/types/acp';
import type { ChatItemKind, ChatItemStatus } from '../contracts/chat';
import type { PendingPermissionItem } from '../stores/chatInteractionStore';
import type { ToolBufferPatch } from './streamBufferPool';

export type PayloadRecord = Record<string, unknown>;

export function asRecord(value: unknown): PayloadRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as PayloadRecord)
    : null;
}

export function readStr(rec: PayloadRecord | null, ...keys: string[]): string | undefined {
  if (!rec) return undefined;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

export function readNum(rec: PayloadRecord | null, ...keys: string[]): number | undefined {
  if (!rec) return undefined;
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

export function parseAcpPermission(payload: PayloadRecord): PendingPermissionItem | null {
  const event = asRecord(payload.value) ?? payload;
  const permissionId = readStr(event, 'permissionId');
  const sessionId = readStr(event, 'sessionId');
  if (!permissionId || !sessionId || !Array.isArray(event.options)) return null;
  const acpOptions = event.options.flatMap((raw): AcpPermissionOption[] => {
    const option = asRecord(raw);
    const optionId = readStr(option, 'optionId');
    const name = readStr(option, 'name');
    const kind = option?.kind;
    if (!optionId || !name || (kind !== 'allow_once' && kind !== 'allow_always' &&
      kind !== 'reject_once' && kind !== 'reject_always')) return [];
    return [{ optionId, name, kind }];
  });
  return {
    sessionId, requestId: permissionId, acpOptions, createdAt: Date.now(),
    toolName: readStr(asRecord(event.toolCall), 'title', 'toolCallId') ?? 'ACP',
  };
}

export function parseToolStatus(raw: string | undefined): ChatItemStatus {
  switch ((raw ?? '').trim().toLowerCase()) {
    case 'completed':
    case 'succeeded':
    case 'tool_completed':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'rejected':
    case 'cancelled':
    case 'canceled':
      return 'cancelled';
    default:
      return 'streaming';
  }
}

export function parseToolInput(raw: unknown): PayloadRecord | undefined {
  const direct = asRecord(raw);
  if (direct) return direct;
  if (typeof raw === 'string' && raw.trim().startsWith('{')) {
    try {
      return asRecord(JSON.parse(raw)) ?? undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface ParsedTextChunk {
  sessionId: string;
  turnId: string;
  roundId: string;
  itemId: string;
  kind: Extract<ChatItemKind, 'assistant_text' | 'thinking'>;
  delta: string;
  isThinkingEnd: boolean;
}

export function parseTextChunkPayload(
  payload: PayloadRecord,
  sessionId: string,
): ParsedTextChunk | null {
  const turnId = readStr(payload, 'turnId', 'turn_id') ?? `${sessionId}:active`;
  const roundId = readStr(payload, 'roundId', 'round_id') ?? `${turnId}:r0`;
  const contentType = readStr(payload, 'contentType', 'content_type');
  const reasoningKind = readStr(payload, 'reasoningKind', 'reasoning_kind');
  const isThinkingEnd = payload.isThinkingEnd === true || payload.is_thinking_end === true;
  const isThinking = contentType === 'thinking' || Boolean(reasoningKind) || isThinkingEnd;
  const kind: ParsedTextChunk['kind'] = isThinking ? 'thinking' : 'assistant_text';
  const itemId = readStr(payload, 'itemId', 'item_id', 'messageId') ?? `${roundId}:${kind}`;
  const delta = readStr(payload, 'text', 'delta', 'chunk', 'content') ?? '';
  if (!delta && !isThinkingEnd) return null;

  return { sessionId, turnId, roundId, itemId, kind, delta, isThinkingEnd };
}

export function parseToolEventPayload(
  payload: PayloadRecord,
  sessionId: string,
  now = Date.now(),
): Omit<ToolBufferPatch, 'mergeKey'> {
  const turnId = readStr(payload, 'turnId', 'turn_id') ?? `${sessionId}:active`;
  const roundId = readStr(payload, 'roundId', 'round_id') ?? `${turnId}:r0`;
  const attemptId = readStr(payload, 'attemptId', 'attempt_id');
  // Real daemon-rpc wraps ToolEventData in payload.toolEvent with snake_case fields.
  const toolEvt = asRecord(payload.toolEvent ?? payload.tool_event) ?? payload;
  const toolCallId =
    readStr(toolEvt, 'tool_id', 'toolCallId', 'tool_call_id', 'callId', 'id') ??
    readStr(payload, 'toolCallId', 'tool_call_id', 'callId', 'id') ??
    `${roundId}:tool`;
  const toolName =
    readStr(
      toolEvt,
      'effective_tool_name',
      'effectiveToolName',
      'tool_name',
      'toolName',
      'name',
    ) ??
    readStr(payload, 'effectiveToolName', 'toolName', 'tool_name', 'name') ??
    'tool';
  const status = parseToolStatus(
    readStr(toolEvt, 'event_type', 'eventType', 'status', 'phase') ??
      readStr(payload, 'event_type', 'eventType', 'status', 'phase'),
  );
  const toolInput = parseToolInput(
    toolEvt.params ??
      toolEvt.toolInput ??
      toolEvt.input ??
      toolEvt.args ??
      payload.toolInput ??
      payload.input ??
      payload.args,
  );
  const toolOutput =
    status === 'failed'
      ? (toolEvt.error ?? toolEvt.toolOutput ?? toolEvt.output ?? payload.toolOutput)
      : status === 'cancelled'
        ? (toolEvt.reason ?? toolEvt.error ?? toolEvt.toolOutput ?? payload.toolOutput)
        : (toolEvt.result ??
          toolEvt.result_for_assistant ??
          toolEvt.resultForAssistant ??
          toolEvt.data ??
          toolEvt.toolOutput ??
          toolEvt.output ??
          payload.toolOutput ??
          payload.output ??
          payload.result);
  const text =
    readStr(toolEvt, 'message', 'summary', 'error', 'reason', 'text') ??
    readStr(payload, 'summary', 'message', 'text');
  const durationMs =
    readNum(toolEvt, 'duration_ms', 'durationMs') ?? readNum(payload, 'duration_ms', 'durationMs');

  return {
    sessionId,
    turnId,
    roundId,
    attemptId,
    itemId: `${roundId}:tool:${toolCallId}`,
    toolCallId,
    toolName,
    status,
    text,
    toolInput,
    toolOutput: toolOutput ?? (typeof toolEvt.percentage === 'number' ? { percentage: toolEvt.percentage } : undefined),
    durationMs,
    updatedAt: now,
  };
}

export function parsePermissionRecord(
  raw: PayloadRecord,
  fallbackSessionId?: string,
): PendingPermissionItem | null {
  const requestId = readStr(raw, 'requestId', 'request_id', 'confirmationId', 'id');
  const sessionId = readStr(raw, 'sessionId', 'session_id') ?? fallbackSessionId;
  const display = asRecord(raw.displayMetadata);
  const toolName = readStr(raw, 'toolName', 'tool_name', 'name') ?? readStr(display, 'toolName') ?? 'tool';
  if (!requestId || !sessionId) return null;

  const rawRisk = readStr(raw, 'riskLevel', 'risk_level');
  const riskLevel =
    rawRisk === 'low' || rawRisk === 'medium' || rawRisk === 'high' ? rawRisk : undefined;

  return {
    requestId,
    sessionId,
    turnId: readStr(raw, 'turnId', 'turn_id'),
    toolName,
    description: readStr(raw, 'description', 'reason', 'message') ?? readStr(display, 'description'),
    commandPreview: readStr(raw, 'commandPreview', 'command', 'command_preview'),
    filePath: readStr(raw, 'filePath', 'file_path', 'path'),
    riskLevel,
    createdAt: readNum(raw, 'createdAtMs', 'createdAt', 'created_at') ?? Date.now(),
  };
}

/** null: this snapshot does not own the list; []: authoritative empty list. */
export function parseSessionPermissions(snapshot: unknown, sessionId: string): PendingPermissionItem[] | null {
  const rec = asRecord(snapshot);
  if (!rec || (rec.sessionId !== undefined && rec.sessionId !== sessionId)) return null;
  const requests = asRecord(rec.permissions)?.requests ?? rec.pendingPermissions;
  if (!Array.isArray(requests)) return null;
  return requests.flatMap(raw => {
    const record = asRecord(raw);
    const item = record && parsePermissionRecord(record, sessionId);
    return item?.sessionId === sessionId ? [item] : [];
  });
}

export function eventWatermark(payload: PayloadRecord) {
  const streamId = readStr(payload, '__openbitfunRuntimeStreamId', 'streamId', 'stream_id');
  const cursor = readNum(payload, '__openbitfunRuntimeEventCursor', 'cursor', 'seq');
  return streamId && cursor !== undefined && Number.isSafeInteger(cursor) && cursor >= 0
    ? { streamId, cursor } : null;
}

export function isFlintQueueItem(value: unknown): value is TurnQueueItem {
  const rec = asRecord(value);
  return !!(rec && readStr(rec, 'id') && readStr(rec, 'sessionId') &&
    typeof rec.content === 'string' && typeof rec.createdAt === 'string' &&
    typeof rec.status === 'string' && (rec.mode === 'queue' || rec.mode === 'steer'));
}

export function parseUserQuestion(raw: PayloadRecord, owner?: string): import('../stores/chatInteractionStore').PendingQuestionItem | null {
  const sessionId = readStr(raw, 'sessionId', 'session_id') ?? owner;
  const questionId = readStr(raw, 'toolId', 'tool_id', 'callId');
  if (!sessionId || (owner && owner !== sessionId) || !questionId || !Array.isArray(raw.questions)) return null;
  const questions = raw.questions.map(value => {
    const q = asRecord(value);
    if (!q || typeof q.question !== 'string' || !q.question.trim()) return null;
    const options = Array.isArray(q.options) ? q.options.flatMap(option => {
      const label = readStr(asRecord(option), 'label');
      return label ? [label] : [];
    }) : [];
    return { question: q.question, options, multiSelect: (q.multiSelect ?? q.multi_select) === true };
  });
  // Keep the original indexes: filtering out a malformed row would address the wrong question.
  if (!questions.length || questions.some(q => q === null)) return null;
  return { sessionId, questionId, questions: questions.filter(q => q !== null),
    createdAt: readNum(raw, 'registeredAtMs', 'registered_at_ms') ?? Date.now() };
}

export function terminalTurnStatus(eventName: string) {
  switch (eventName) {
    case 'agentic://dialog-turn-completed': return 'completed';
    case 'agentic://dialog-turn-cancelled': return 'cancelled';
    case 'agentic://dialog-turn-failed': return 'failed';
    case 'agentic://dialog-turn-interrupted': return 'interrupted';
    default: return null;
  }
}
