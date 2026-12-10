import { applySessionView, refreshInteractionPhase } from './sessionInteractions';
import { daemonSdk } from '@/daemon-sdk';
import type { ModelConfigSummary, CheckpointScope, ScopedRewindRequest, RewindResult, KernelPermissionMode } from '@/daemon-sdk/types/chat';
import type { ReadFileContentResult } from '@/daemon-sdk/types/workspace';
import {
  useChatInteractionStore,
  type PendingPermissionItem,
} from '../stores/chatInteractionStore';
import { useChatStreamStore } from '../stores/chatStreamStore';

import { acpImages, clearAfterAdmission, clearComposerContent, type ServiceTier, updateComposer } from './composerDraft';
import { prepareWorkspacePrompt, type WorkspacePrompt } from './workspaceAttachments';
import { prepareKernelTurn, readComposerModels } from './composerControls';
export { partitionChatAttachments } from './composerDraft';

export type ChatSdkLike = Pick<typeof daemonSdk, 'rpc' | 'chat' | 'sessions' | 'workspace' | 'git' | 'acp'>;

export type PermissionUserDecision = 'allow_once' | 'allow_always' | 'deny' | { optionId: string };

export async function loadSessionHistory(
  sessionId: string,
  signal?: AbortSignal,
  sdk: ChatSdkLike = daemonSdk,
  scope?: import('@/daemon-sdk/types/session').SessionScope | string | null,
): Promise<void> {
  const streamStore = useChatStreamStore.getState();
  streamStore.ensureSession(sessionId);
  streamStore.setSessionLoading(sessionId, true);
  streamStore.setSessionError(sessionId, null);
  try {
    const view = await sdk.sessions.restoreView(
      sessionId,
      signal,
      scope ?? undefined,
    );
    if (signal?.aborted) return;
    applySessionView(view);
  } catch (error) {
    if (signal?.aborted) return;
    useChatStreamStore.getState().setSessionLoading(sessionId, false);
    useChatStreamStore
      .getState()
      .setSessionError(sessionId, error instanceof Error ? error.message : String(error));
  }
}

export interface SendChatMessageInput extends WorkspacePrompt {
  sessionId: string;
  modelId?: string;
  mode?: string;
  permissionMode?: KernelPermissionMode;
  reasoningEffort?: string;
  serviceTier?: ServiceTier;
  clientId?: string;
}

export async function sendChatMessage(
  input: SendChatMessageInput,
  sdk: ChatSdkLike = daemonSdk,
): Promise<{ turnId: string } | null> {
  const submittedDraft = useChatInteractionStore.getState().draftsBySession[input.sessionId];
  const prompt = await prepareWorkspacePrompt(input, sdk);
  if (!prompt) return null;
  const { displayContent, userInput, imageContexts } = prompt;
  const scope = { workspaceId: input.workspaceId ?? undefined, workspacePath: input.workspacePath ?? undefined };
  const clientTurnId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  useChatStreamStore.getState().addOptimisticTurn({
    sessionId: input.sessionId,
    clientTurnId,
    content: displayContent,
  });

  try {
    if (input.permissionMode) {
      await sdk.chat.setPermissionMode(input.sessionId, input.permissionMode, {
        workspaceId: input.workspaceId ?? undefined, workspacePath: input.workspacePath ?? undefined,
      });
    }
    const common = {
      sessionId: input.sessionId, userInput, turnId: clientTurnId, ...scope,
      ...(userInput !== displayContent ? { originalUserInput: displayContent } : {}),
    };
    if (input.clientId) {
      await sdk.rpc.invoke('start_acp_dialog_turn', { request: { ...common, clientId: input.clientId,
        imageContexts: acpImages(imageContexts) } }, { timeoutTier: 'long', idempotent: false });
    } else {
      const prepare = !!(input.serviceTier || input.reasoningEffort);
      if (prepare) await prepareKernelTurn({ ...input, ...scope }, sdk);
      // start_dialog_turn does not read reasoningEffort/serviceTier. Re-sending
      // modelId after preparation would reset the kernel's chosen reasoning level.
      const res = await sdk.chat.startTurn({ ...common, ...(prepare ? {} : { modelId: input.modelId }),
        agentType: input.mode, ...(imageContexts.length ? { imageContexts } : {}) });
      if (!res.success) throw new Error(res.message);
    }
    clearAfterAdmission(input.sessionId, submittedDraft);
    if (useChatStreamStore.getState().sessionsById[input.sessionId]?.turnIds.at(-1) === clientTurnId) {
      updateComposer(input.sessionId, () => ({ lastSubmission: { turnId: clientTurnId, content: input.content,
        attachmentPaths: input.attachmentPaths, snapshots: input.snapshots } }));
    }
    // Kernel acknowledges admission; the id is the one we submitted, not a server response field.
    return { turnId: clientTurnId };
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)) +
      (prompt.copiedPaths.length ? '\n已保存的附件副本：' + prompt.copiedPaths.join('、') : '');
    useChatStreamStore.getState().setTurnStatus(input.sessionId, clientTurnId, 'failed', message);
    return null;
  }
}

export async function cancelActiveTurn(
  sessionId: string,
  turnId?: string,
  sdk: ChatSdkLike = daemonSdk,
): Promise<void> {
  // Admission/settlement races are resolved by the executor. Only its events change phase.
  return turnId ? void await sdk.chat.cancelTurn(sessionId, turnId) : void await sdk.chat.cancelSession(sessionId);
}

export async function respondToPermission(
  permission: PendingPermissionItem,
  decision: PermissionUserDecision,
  sdk: ChatSdkLike = daemonSdk,
): Promise<void> {
  if (permission.acpOptions) {
    const option = typeof decision === 'object'
      ? permission.acpOptions.find(item => item.optionId === decision.optionId) : undefined;
    if (!option) throw new Error('Invalid ACP permission option');
    const reply = await sdk.acp.submitPermissionResponse({
      permissionId: permission.requestId, optionId: option.optionId,
      approve: option.kind === 'allow_once' || option.kind === 'allow_always',
    });
    if (!reply.resolved || reply.permissionId !== permission.requestId) throw new Error('Unresolved ACP permission');
  } else {
    if (typeof decision !== 'string') throw new Error('Unexpected ACP option on a kernel request');
    const reply = await sdk.chat.confirmTool({
      sessionId: permission.sessionId, requestId: permission.requestId,
      approved: decision !== 'deny', always: decision === 'allow_always',
    });
    if (reply.success === false || !reply.resolved || reply.requestId !== permission.requestId) throw new Error('权限请求未被处理，请刷新会话');
  }
  useChatInteractionStore.getState().removePermission(permission.requestId);
  refreshInteractionPhase(permission.sessionId);
}

export async function loadTurnCheckpoints(
  scope: CheckpointScope, signal?: AbortSignal, sdk: ChatSdkLike = daemonSdk,
): Promise<void> {
  const result = await sdk.chat.getCheckpoints(scope, signal);
  if (!signal?.aborted) {
    useChatStreamStore.getState().setSessionCheckpoints(scope.sessionId,
      result.checkpoints, result.capabilities?.conversationOnlyRewind);
  }
}

export async function executeScopedRewind(
  request: ScopedRewindRequest, sdk: ChatSdkLike = daemonSdk,
): Promise<RewindResult> {
  const { sessionId } = request;
  const interaction = useChatInteractionStore.getState();
  const submittedDraft = interaction.draftsBySession[sessionId];
  interaction.setRewinding(true);
  try {
    const result = await sdk.chat.rewindToTurn(request);
    if (result.status === 'completed') {
      if (result.sessionId !== sessionId) throw new Error('回退响应不属于当前会话');
      useChatStreamStore.getState().retireTurns(sessionId, result.retiredTurnIds,
        result.workspaceCheckpointTruncated ? result.boundaryStorageTurnIndex : undefined);
      if (useChatInteractionStore.getState().draftsBySession[sessionId] === submittedDraft) {
        if (result.composer.kind === 'replace') {
          const { text } = result.composer;
          updateComposer(sessionId, () => ({ text, snapshots: undefined, attachmentPaths: [] }));
        }
        if (result.composer.kind === 'clear') clearComposerContent(sessionId);
      }
      interaction.closeRewindDialog();
    }
    return result;
  } finally {
    interaction.setRewinding(false);
  }
}

export async function loadAvailableModels(
  signal?: AbortSignal,
  sdk: ChatSdkLike = daemonSdk,
): Promise<ModelConfigSummary[]> {
  useChatInteractionStore.getState().setModelsLoading(true);
  try {
    const models = await readComposerModels(signal, sdk);
    if (!signal?.aborted) {
      useChatInteractionStore.getState().setAvailableModels(models);
    }
    return models;
  } finally {
    if (!signal?.aborted) {
      useChatInteractionStore.getState().setModelsLoading(false);
    }
  }
}

export async function selectSessionModel(
  sessionId: string,
  modelId: string,
  sdk: ChatSdkLike = daemonSdk,
  reasoningPreset?: string | null,
): Promise<void> {
  const result = await sdk.chat.updateSessionModel(sessionId, modelId, reasoningPreset === undefined ? undefined : { reasoningPreset });
  if (!result.success || result.sessionId !== sessionId || !result.modelId) throw new Error('模型切换未获确认');
  updateComposer(sessionId, () => ({ modelId: result.modelId, reasoningEffort: result.reasoningPreset ?? undefined }));
  if (reasoningPreset && reasoningPreset !== result.reasoningPreset) throw new Error('该模型没有确认所选思考强度');
}

export async function selectSessionMode(sessionId: string, modeId: string, sdk: ChatSdkLike = daemonSdk) {
  const result = await sdk.chat.updateSessionMode(sessionId, modeId);
  if (!result.success || result.sessionId !== sessionId || !result.presetId) throw new Error('Harness 切换未获确认');
  useChatInteractionStore.getState().setSessionModeOverride(sessionId, result.presetId);
}

export function loadReadonlyFilePreview(
  filePath: string,
  signal?: AbortSignal,
  sdk: ChatSdkLike = daemonSdk,
  options?: { workspacePath?: string | null; workspaceId?: string | null },
): Promise<ReadFileContentResult> {
  return sdk.workspace.readFileContent(
    filePath,
    {
      ...(options?.workspacePath ? { workspacePath: options.workspacePath } : {}),
      ...(options?.workspaceId ? { workspaceId: options.workspaceId } : {}),
    },
    signal,
  );
}

export function loadReadonlyDiffPreview(
  repoPath: string,
  options?: { filePath?: string; staged?: boolean },
  signal?: AbortSignal,
  sdk: ChatSdkLike = daemonSdk,
): Promise<string> {
  return sdk.git.getDiff(repoPath, options, signal);
}
