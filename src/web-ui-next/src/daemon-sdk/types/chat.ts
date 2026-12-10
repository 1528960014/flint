export interface StartDialogTurnRequest {
  sessionId: string;
  userInput: string;
  turnId: string;
  originalUserInput?: string;
  workspacePath?: string;
  workspaceId?: string;
  remoteConnectionId?: string;
  modelId?: string;
  agentType?: string;
  assistantId?: string;
  userMessageMetadata?: Record<string, unknown>;
  imageContexts?: Array<Record<string, unknown>>;
}

export interface StartDialogTurnResponse { success: boolean; message: string }
export interface TurnControlResult { status: 'cancelled' | 'stale_turn' | 'already_settled'; dialogTurnId: string }
export interface ModelSelectionResult {
  success: boolean; sessionId: string; modelId: string; reasoningPreset: string | null; routingMode: string | null;
}
export interface ModeSelectionResult { success: boolean; sessionId: string; modeId: string; presetId: string }
export type KernelPermissionMode = 'ask' | 'auto_approve' | 'full_access' | 'read_only';
export interface PermissionModeResult { mode: KernelPermissionMode | null; turnMode: KernelPermissionMode | null; activeTurnId: string | null }
export interface ChatModelCatalog {
  version: number;
  models: { id: string; name: string; provider: string; model_name: string; enabled: boolean; capabilities: string[];
    context_window?: number; reasoning?: Record<string, unknown> }[];
  default_models: Record<string, string | null>;
  session_model_id?: string;
}

export interface TurnQueueItem {
  id: string;
  sessionId: string;
  content: string;
  mode: 'queue' | 'steer';
  createdAt: string;
  status: string;
  origin?: string;
  composerDraft?: Record<string, unknown>;
  imageContexts?: Record<string, unknown>[];
  workspaceId?: string;
  workspacePath?: string;
}

export interface CheckpointScope {
  sessionId: string;
  workspacePath: string;
  workspaceId?: string;
}

export interface TurnCheckpointInfo {
  checkpointId: string;
  sessionId: string;
  turnId: string;
  turnIndex: number;
  boundary: 'before_turn' | 'after_turn';
  quality: 'exact' | 'trackedOnly' | 'unavailable';
  capturedAtMs: number;
  checkpointCommit?: string;
  gitHead?: string;
  omittedPaths?: string[];
}

export interface CheckpointList {
  checkpoints: TurnCheckpointInfo[];
  capabilities?: { conversationOnlyRewind: boolean };
}

export interface ScopedRewindRequest extends CheckpointScope {
  targetTurnId: string;
  targetTurnIndex: number;
  rewindMode: 'conversation_only' | 'code_and_conversation';
}

export type RewindResult =
  | { status: 'completed'; sessionId: string; retiredTurnIds: string[]; restoredFiles: string[];
      composer: { kind: 'preserve' | 'clear' } | { kind: 'replace'; text: string };
      boundaryStorageTurnIndex?: number; workspaceCheckpointTruncated: boolean; undoSnapshotId?: string }
  | { status: 'recovery_required'; mutationId: string; affectedFiles: string[]; reason: string };

export interface ModelConfigSummary {
  id: string;
  name: string;
  provider: string;
  modelName: string;
  enabled?: boolean;
  supportsReasoning?: boolean;
  supportsVision?: boolean;
  contextWindow?: number;
}

export interface PermissionDecisionRequest {
  sessionId: string;
  requestId: string;
  approved: boolean;
  always?: boolean;
  reason?: string;
}

export interface UserQuestionAnswerRequest {
  sessionId: string;
  toolId: string;
  cancelled?: boolean;
  answers: Record<string, string | string[]>;
}
