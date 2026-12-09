import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  ModelConfigSummary,
  PermissionDecisionRequest,
  StartDialogTurnRequest,
  StartDialogTurnResponse,
  TurnCheckpointInfo,
  TurnQueueItem,
  UserQuestionAnswerRequest,
} from '../types/chat';

export function createChatDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    async startTurn(request: StartDialogTurnRequest): Promise<StartDialogTurnResponse> {
      const turnId = request.turnId ?? request.clientTurnId;
      const payload = {
        ...request,
        userInput: request.userInput ?? request.content,
        ...(request.originalUserInput ? { originalUserInput: request.originalUserInput } : {}),
        ...(turnId ? { turnId } : {}),
        ...(request.mode ? { agentType: request.mode } : {}),
      };
      const raw = await rpc.invoke<Record<string, unknown>>(
        'start_dialog_turn',
        { request: payload },
        { timeoutTier: 'long', idempotent: false },
      );
      const resolvedTurnId =
        typeof raw?.turnId === 'string' && raw.turnId.length > 0
          ? raw.turnId
          : typeof raw?.turn_id === 'string' && raw.turn_id.length > 0
            ? raw.turn_id
            : (turnId ?? '');
      return {
        sessionId: typeof raw?.sessionId === 'string' ? raw.sessionId : request.sessionId,
        turnId: resolvedTurnId,
        queued: typeof raw?.queued === 'boolean' ? raw.queued : undefined,
      };
    },
    cancelTurn(sessionId: string, turnId?: string): Promise<void> {
      return rpc.invoke<void>(
        'cancel_dialog_turn',
        { sessionId, ...(turnId ? { turnId } : {}) },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    interruptTurn(sessionId: string): Promise<void> {
      return rpc.invoke<void>(
        'interrupt_dialog_turn',
        { sessionId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    steerTurn(sessionId: string, content: string): Promise<void> {
      return rpc.invoke<void>(
        'steer_dialog_turn',
        { sessionId, content },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    enqueueOrSteer(
      sessionId: string,
      content: string,
      mode: 'queue' | 'steer' = 'queue',
    ): Promise<TurnQueueItem> {
      return rpc.invoke<TurnQueueItem>(
        'flint_turn_enqueue_or_steer',
        { sessionId, content, mode },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    async listTurnQueue(sessionId: string, signal?: AbortSignal): Promise<TurnQueueItem[]> {
      const raw = await rpc.invoke<unknown>(
        'flint_turn_queue_list',
        { sessionId },
        { timeoutTier: 'fast', idempotent: true, signal },
      );
      if (Array.isArray(raw)) return raw as TurnQueueItem[];
      const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      return Array.isArray(rec?.items)
        ? (rec.items as TurnQueueItem[])
        : Array.isArray(rec?.queue)
          ? (rec.queue as TurnQueueItem[])
          : [];
    },
    compactSession(sessionId: string): Promise<void> {
      return rpc.invoke<void>(
        'compact_session',
        { sessionId },
        { timeoutTier: 'heavy', idempotent: false },
      );
    },
    confirmTool(request: PermissionDecisionRequest): Promise<void> {
      const command = request.approved ? 'confirm_tool_execution' : 'reject_tool_execution';
      const always = request.scope === 'workspace' || request.scope === 'session';
      return rpc.invoke<void>(
        command,
        { request: { ...request, always } },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    answerUserQuestion(request: UserQuestionAnswerRequest): Promise<void> {
      return rpc.invoke<void>(
        'start_user_question_interaction',
        { request },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    async getCheckpoints(sessionId: string, signal?: AbortSignal): Promise<TurnCheckpointInfo[]> {
      const raw = await rpc.invoke<unknown>(
        'get_turn_checkpoints',
        { sessionId },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
      if (Array.isArray(raw)) return raw as TurnCheckpointInfo[];
      const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      return Array.isArray(rec?.checkpoints)
        ? (rec.checkpoints as TurnCheckpointInfo[])
        : Array.isArray(rec?.items)
          ? (rec.items as TurnCheckpointInfo[])
          : [];
    },
    rewindToTurn(sessionId: string, turnId: string): Promise<void> {
      return rpc.invoke<void>(
        'rewind_session_to_turn',
        { sessionId, turnId },
        { timeoutTier: 'heavy', idempotent: false },
      );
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
    getModelCatalog(signal?: AbortSignal): Promise<Record<string, unknown>> {
      return rpc.invoke<Record<string, unknown>>('get_ai_model_catalog', undefined, {
        timeoutTier: 'standard',
        idempotent: true,
        signal,
      });
    },
    updateSessionModel(sessionId: string, modelId: string): Promise<void> {
      return rpc.invoke<void>(
        'update_session_model_selection',
        { sessionId, modelId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    updateSessionMode(sessionId: string, mode: string): Promise<void> {
      return rpc.invoke<void>(
        'update_session_mode',
        { sessionId, modeId: mode },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
  };
}

export const chatDomain = createChatDomain();
