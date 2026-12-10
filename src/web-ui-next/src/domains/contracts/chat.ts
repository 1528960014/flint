import type { KernelPermissionMode, TurnCheckpointInfo, TurnQueueItem } from '@/daemon-sdk/types/chat';

export type ChatItemKind =
  | 'user_text'
  | 'assistant_text'
  | 'thinking'
  | 'tool_call'
  | 'permission_card'
  | 'error_card';

export type ChatItemStatus = 'streaming' | 'completed' | 'failed' | 'cancelled';

export interface NormalizedChatItem {
  itemId: string;
  turnId: string;
  roundId?: string;
  kind: ChatItemKind;
  status: ChatItemStatus;
  text: string;
  toolCallId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolOutput?: unknown;
  durationMs?: number;
  createdAt: number;
  updatedAt: number;
}

export interface NormalizedRound {
  roundId: string;
  turnId: string;
  attemptId?: string;
  itemIds: string[];
  status: ChatItemStatus;
}

export interface NormalizedTurn {
  visualHistory?: import('../visual-tools/visual/writeSnapshot').VisualHistory;
  turnId: string;
  sessionId: string;
  clientTurnId?: string;
  userItemId: string;
  roundIds: string[];
  status: 'pending' | 'streaming' | 'completed' | 'cancelled' | 'failed' | 'interrupted';
  createdAt: number;
  completedAt?: number;
}

export interface SessionUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  contextLimit?: number;
}

export interface SessionStreamSlice {
  sessionId: string;
  streamId: string | null;
  cursor: number;
  turnIds: string[];
  phase: 'idle' | 'streaming' | 'waiting_approval' | 'waiting_question' | 'error';
  usage: SessionUsageSummary | null;
  queue: TurnQueueItem[];
  checkpoints: TurnCheckpointInfo[];
  conversationOnlyRewind?: boolean;
}

export interface StreamThrottlePolicy {
  readonly streamAfterEveryNTokens: number;
  readonly streamMaxBatchDelayMs: number;
  readonly toolReplaceMaxLatencyMs: number;
  readonly newlineJoinOverlapChars: number;
}

export const DEFAULT_STREAM_THROTTLE_POLICY: StreamThrottlePolicy = {
  streamAfterEveryNTokens: 4,
  streamMaxBatchDelayMs: 32,
  toolReplaceMaxLatencyMs: 100,
  newlineJoinOverlapChars: 2,
};

export interface SessionComposerDraft {
  text: string;
  modelId?: string;
  mode?: string;
  permissionMode?: KernelPermissionMode;
  reasoningEffort?: string;
  attachmentPaths: string[];
  updatedAt: number;
}

export interface ChatStreamActions {
  ensureSession(sessionId: string): void;
  setWatermark(sessionId: string, streamId: string, cursor: number): void;
  clearSession(sessionId: string): void;
}

export interface ChatInteractionActions {
  setDraftText(sessionId: string, text: string): void;
  clearDraft(sessionId: string): void;
  setSessionModelOverride(sessionId: string, modelId: string | undefined): void;
}
