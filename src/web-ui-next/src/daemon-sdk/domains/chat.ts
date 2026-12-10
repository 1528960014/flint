import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  ModelConfigSummary,
  PermissionDecisionRequest,
  StartDialogTurnRequest,
  StartDialogTurnResponse,
  CheckpointScope, CheckpointList, ScopedRewindRequest, RewindResult,
  TurnQueueItem, TurnControlResult, ChatModelCatalog, ModelSelectionResult, ModeSelectionResult, PermissionModeResult, KernelPermissionMode,
  UserQuestionAnswerRequest,
} from '../types/chat';

export function createChatDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    startTurn(request: StartDialogTurnRequest): Promise<StartDialogTurnResponse> {
      return rpc.invoke('start_dialog_turn', { request }, { timeoutTier: 'long', idempotent: false });
    },
    cancelTurn(sessionId: string, dialogTurnId: string): Promise<TurnControlResult> {
      return rpc.invoke('cancel_dialog_turn', { sessionId, dialogTurnId }, { timeoutTier: 'standard', idempotent: false });
    },
    interruptTurn(sessionId: string, dialogTurnId: string): Promise<TurnControlResult> {
      return rpc.invoke('interrupt_dialog_turn', { sessionId, dialogTurnId }, { timeoutTier: 'standard', idempotent: false });
    },
    cancelSession(sessionId: string): Promise<{ cancelled: boolean; dialogTurnId: string | null }> {
      return rpc.invoke('cancel_session', { sessionId }, { timeoutTier: 'standard', idempotent: false });
    },
    steerTurn(sessionId: string, content: string, options?: { workspacePath?: string; workspaceId?: string;
      remoteConnectionId?: string; imageContexts?: Record<string, unknown>[] }): Promise<{ success: boolean; steeringId: string }> {
      return rpc.invoke('steer_dialog_turn', { sessionId, content, ...options }, { timeoutTier: 'standard', idempotent: false });
    },
    enqueueOrSteer(sessionId: string, content: string, mode: 'queue' | 'steer' = 'queue',
      options?: Pick<TurnQueueItem, 'workspaceId' | 'workspacePath' | 'imageContexts' | 'origin' | 'composerDraft'>): Promise<TurnQueueItem> {
      return rpc.invoke('flint_turn_enqueue_or_steer', { sessionId, content, mode, ...options }, { timeoutTier: 'standard', idempotent: false });
    },
    listTurnQueue(sessionId: string, signal?: AbortSignal): Promise<TurnQueueItem[]> {
      return rpc.invoke('flint_turn_queue_list', { sessionId }, { timeoutTier: 'fast', idempotent: true, signal });
    },
    compactSession(sessionId: string, options?: { turnId?: string; workspacePath?: string; workspaceId?: string; remoteConnectionId?: string }):
      Promise<{ success: boolean; message: string; alreadyApplied: boolean; turnId: string }> {
      return rpc.invoke('compact_session', { sessionId, ...options }, { timeoutTier: 'heavy', idempotent: false });
    },
    confirmTool({ approved, ...request }: PermissionDecisionRequest): Promise<{ success: boolean; resolved: boolean; requestId: string }> {
      return rpc.invoke(approved ? 'confirm_tool_execution' : 'reject_tool_execution',
        { request }, { timeoutTier: 'standard', idempotent: false });
    },
    answerUserQuestion(request: UserQuestionAnswerRequest): Promise<{ success: boolean; resolved: boolean; toolId: string }> {
      return rpc.invoke('submit_user_answer', { request }, { timeoutTier: 'standard', idempotent: false });
    },
    getCheckpoints(request: CheckpointScope, signal?: AbortSignal): Promise<CheckpointList> {
      return rpc.invoke('get_turn_checkpoints', { request }, { timeoutTier: 'standard', idempotent: true, signal });
    },
    rewindToTurn({ targetTurnIndex, rewindMode, ...scope }: ScopedRewindRequest): Promise<RewindResult> {
      // Public bridge DTO (not the internal RewindRequest).
      return rpc.invoke('rewind_session_to_turn', { request: {
        ...scope, expectedStorageTurnIndex: targetTurnIndex,
        workspaceScope: rewindMode === 'conversation_only' ? 'conversation' : 'conversationAndWorkspace',
      } }, { timeoutTier: 'heavy', idempotent: false });
    },
    async getModelConfigs(signal?: AbortSignal): Promise<ModelConfigSummary[]> {
      const raw = await rpc.invoke<unknown[]>('get_model_configs', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
      if (!Array.isArray(raw)) return [];
      return raw
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map(item => {
          const capabilities = Array.isArray(item.capabilities) ? item.capabilities : [];
          return {
            id: typeof item.id === 'string' ? item.id : '',
            name:
              typeof item.name === 'string' && item.name
                ? item.name
                : String(item.modelName ?? item.model_name ?? item.id ?? 'Model'),
            provider: typeof item.provider === 'string' ? item.provider : 'custom',
            modelName: String(item.modelName ?? item.model_name ?? item.name ?? ''),
            enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
            supportsReasoning: Boolean(
              item.supportsReasoning ?? item.reasoning ?? capabilities.includes('reasoning'),
            ),
            supportsVision: Boolean(
              item.supportsVision ?? capabilities.includes('vision'),
            ),
            contextWindow:
              typeof item.contextWindow === 'number'
                ? item.contextWindow
                : typeof item.context_window === 'number'
                  ? item.context_window
                  : undefined,
          };
        })
        .filter(m => m.id.length > 0);
    },
    getModelCatalog(signal?: AbortSignal): Promise<ChatModelCatalog> {
      return rpc.invoke('get_ai_model_catalog', undefined, { timeoutTier: 'standard', idempotent: true, signal });
    },
    updateSessionModel(sessionId: string, modelId: string, options?: { reasoningPreset?: string | null; routingMode?: string }): Promise<ModelSelectionResult> {
      return rpc.invoke('update_session_model_selection', { sessionId, selection: { modelId, ...options } }, { timeoutTier: 'standard', idempotent: false });
    },
    updateSessionMode(sessionId: string, modeId: string): Promise<ModeSelectionResult> {
      return rpc.invoke('update_session_mode', { sessionId, modeId }, { timeoutTier: 'standard', idempotent: false });
    },
    setPermissionMode(sessionId: string, mode: KernelPermissionMode | null, scope?: { workspaceId?: string; workspacePath?: string }): Promise<PermissionModeResult> {
      return rpc.invoke('set_session_permission_mode', { sessionId, mode, ...scope }, { timeoutTier: 'standard', idempotent: false });
    },
  };
}

export const chatDomain = createChatDomain();
