import { daemonSdk } from '@/daemon-sdk';
import type { ModelConfigSummary, TurnCheckpointInfo } from '@/daemon-sdk/types/chat';
import type { ReadFileContentResult } from '@/daemon-sdk/types/workspace';
import {
  useChatInteractionStore,
  type PendingPermissionItem,
} from '../stores/chatInteractionStore';
import { useChatStreamStore } from '../stores/chatStreamStore';

export type ChatSdkLike = Pick<typeof daemonSdk, 'chat' | 'sessions' | 'workspace' | 'git'>;

export type PermissionUserDecision = 'allow_once' | 'allow_always' | 'deny';

export async function loadSessionHistory(
  sessionId: string,
  signal?: AbortSignal,
  sdk: ChatSdkLike = daemonSdk,
  workspacePath?: string | null,
): Promise<void> {
  const streamStore = useChatStreamStore.getState();
  streamStore.ensureSession(sessionId);
  streamStore.setSessionLoading(sessionId, true);
  streamStore.setSessionError(sessionId, null);
  try {
    const view = await sdk.sessions.restoreView(
      sessionId,
      signal,
      workspacePath ?? undefined,
    );
    if (signal?.aborted) return;
    useChatStreamStore.getState().applyRestoredView(view);
  } catch (error) {
    if (signal?.aborted) return;
    useChatStreamStore.getState().setSessionLoading(sessionId, false);
    useChatStreamStore
      .getState()
      .setSessionError(sessionId, error instanceof Error ? error.message : String(error));
  }
}

export interface SendChatMessageInput {
  sessionId: string;
  content: string;
  workspacePath?: string | null;
  workspaceId?: string | null;
  modelId?: string;
  mode?: string;
  permissionMode?: string;
  reasoningEffort?: string;
  attachmentPaths?: string[];
}

const IMAGE_ATTACHMENT_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;

export function partitionChatAttachments(attachmentPaths: readonly string[]): {
  imageContexts: Array<{ imagePath?: string; dataUrl?: string }>;
  filePaths: string[];
} {
  const imageContexts: Array<{ imagePath?: string; dataUrl?: string }> = [];
  const filePaths: string[] = [];

  for (const raw of attachmentPaths) {
    const entry = raw.trim();
    if (!entry) continue;
    if (/^data:image\//i.test(entry)) {
      imageContexts.push({ dataUrl: entry });
    } else if (IMAGE_ATTACHMENT_EXT_RE.test(entry)) {
      imageContexts.push({ imagePath: entry });
    } else {
      filePaths.push(entry);
    }
  }
  return { imageContexts, filePaths };
}

export async function sendChatMessage(
  input: SendChatMessageInput,
  sdk: ChatSdkLike = daemonSdk,
): Promise<{ turnId: string } | null> {
  const trimmed = input.content.trim();
  const { imageContexts, filePaths } = partitionChatAttachments(input.attachmentPaths ?? []);
  if (!trimmed && imageContexts.length === 0 && filePaths.length === 0) return null;

  // Real daemon `start_dialog_turn` only reads image contexts via `extract_image_parts`.
  // Non-image file attachments are folded into `userInput` context references so they are
  // never silently dropped, while `originalUserInput` preserves the raw user prompt.
  const fileContextBlock =
    filePaths.length > 0
      ? `<attached_files>\n${filePaths.map(p => `- ${p}`).join('\n')}\n</attached_files>`
      : '';
  const effectiveUserInput =
    trimmed && fileContextBlock
      ? `${trimmed}\n\n${fileContextBlock}`
      : trimmed || fileContextBlock;
  const displayContent = trimmed || filePaths.map(p => `@${p}`).join(' ') || '[图片]';

  const clientTurnId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  useChatStreamStore.getState().addOptimisticTurn({
    sessionId: input.sessionId,
    clientTurnId,
    content: displayContent,
  });
  useChatInteractionStore.getState().clearDraft(input.sessionId);

  try {
    const res = await sdk.chat.startTurn({
      sessionId: input.sessionId,
      content: displayContent,
      userInput: effectiveUserInput,
      ...(fileContextBlock ? { originalUserInput: trimmed || displayContent } : {}),
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      modelId: input.modelId,
      mode: input.mode,
      permissionMode: input.permissionMode,
      reasoningEffort: input.reasoningEffort,
      ...(imageContexts.length > 0 ? { imageContexts } : {}),
      clientTurnId,
      turnId: clientTurnId,
    });
    const finalTurnId = res.turnId || clientTurnId;
    useChatStreamStore.getState().claimOptimisticTurn(input.sessionId, clientTurnId, finalTurnId);
    return { turnId: finalTurnId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    useChatStreamStore.getState().setTurnStatus(input.sessionId, clientTurnId, 'failed', message);
    return null;
  }
}

export async function cancelActiveTurn(
  sessionId: string,
  turnId?: string,
  sdk: ChatSdkLike = daemonSdk,
): Promise<void> {
  await sdk.chat.cancelTurn(sessionId, turnId);
  if (turnId) {
    useChatStreamStore.getState().setTurnStatus(sessionId, turnId, 'cancelled');
  } else {
    useChatStreamStore.getState().setSessionPhase(sessionId, 'idle');
  }
}

export async function respondToPermission(
  permission: PendingPermissionItem,
  decision: PermissionUserDecision,
  sdk: ChatSdkLike = daemonSdk,
): Promise<void> {
  const approved = decision !== 'deny';
  const scope = decision === 'allow_always' ? 'workspace' : 'once';

  await sdk.chat.confirmTool({
    sessionId: permission.sessionId,
    requestId: permission.requestId,
    approved,
    scope,
  });

  useChatInteractionStore.getState().removePermission(permission.requestId);
  const remaining = useChatInteractionStore
    .getState()
    .permissionOrder.some(
      id =>
        useChatInteractionStore.getState().pendingPermissionsById[id]?.sessionId ===
        permission.sessionId,
    );
  if (!remaining) {
    useChatStreamStore.getState().setSessionPhase(permission.sessionId, 'streaming');
  }
}

export async function loadTurnCheckpoints(
  sessionId: string,
  signal?: AbortSignal,
  sdk: ChatSdkLike = daemonSdk,
): Promise<TurnCheckpointInfo[]> {
  const checkpoints = await sdk.chat.getCheckpoints(sessionId, signal);
  if (!signal?.aborted) {
    useChatStreamStore.getState().setSessionCheckpoints(sessionId, checkpoints);
  }
  return checkpoints;
}

export async function executeScopedRewind(
  sessionId: string,
  turnId: string,
  sdk: ChatSdkLike = daemonSdk,
): Promise<boolean> {
  useChatInteractionStore.getState().setRewinding(true);
  try {
    await sdk.chat.rewindToTurn(sessionId, turnId);
    useChatStreamStore.getState().truncateAfterTurn(sessionId, turnId);
    useChatInteractionStore.getState().closeRewindDialog();
    return true;
  } catch (error) {
    useChatInteractionStore.getState().setRewinding(false);
    useChatStreamStore
      .getState()
      .setSessionError(sessionId, error instanceof Error ? error.message : String(error));
    return false;
  }
}

export async function loadAvailableModels(
  signal?: AbortSignal,
  sdk: ChatSdkLike = daemonSdk,
): Promise<ModelConfigSummary[]> {
  useChatInteractionStore.getState().setModelsLoading(true);
  try {
    const models = await sdk.chat.getModelConfigs(signal);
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
): Promise<void> {
  useChatInteractionStore.getState().setSessionModelOverride(sessionId, modelId);
  await sdk.chat.updateSessionModel(sessionId, modelId);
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
