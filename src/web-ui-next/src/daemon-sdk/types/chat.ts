export interface StartDialogTurnRequest {
  sessionId: string;
  content: string;
  userInput?: string;
  originalUserInput?: string;
  workspacePath?: string;
  workspaceId?: string;
  modelId?: string;
  mode?: string;
  permissionMode?: string;
  reasoningEffort?: string;
  imageContexts?: Array<Record<string, unknown>>;
  attachments?: Array<Record<string, unknown>>;
  clientTurnId?: string;
  turnId?: string;
}

export interface StartDialogTurnResponse {
  sessionId: string;
  turnId: string;
  queued?: boolean;
}

export interface TurnQueueItem {
  id: string;
  sessionId: string;
  content: string;
  mode?: 'queue' | 'steer';
  createdAt: number;
}

export interface TurnCheckpointInfo {
  checkpointId: string;
  turnId: string;
  turnIndex?: number;
  createdAt: number;
  label?: string;
  filesChanged?: number;
}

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
  scope?: 'once' | 'session' | 'workspace';
  reason?: string;
}

export interface UserQuestionAnswerRequest {
  sessionId: string;
  questionId: string;
  answers: Record<string, string | string[]>;
}
