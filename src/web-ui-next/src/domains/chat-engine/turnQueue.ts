import { daemonSdk } from '@/daemon-sdk';
import { useChatInteractionStore } from '../stores/chatInteractionStore';
import { useChatStreamStore } from '../stores/chatStreamStore';
import { prepareWorkspacePrompt, type WorkspacePrompt } from './workspaceAttachments';
import { acpImages, partitionChatAttachments, clearAfterAdmission } from './composerDraft';
import { isFlintQueueItem } from './streamEventParsers';

type QueueSdk = Pick<typeof daemonSdk, 'chat' | 'rpc'>;

export async function loadTurnQueue(sessionId: string, signal: AbortSignal, sdk: QueueSdk = daemonSdk) {
  useChatStreamStore.getState().ensureSession(sessionId);
  const prior = useChatStreamStore.getState().sessionsById[sessionId]?.queue;
  const result = await sdk.chat.listTurnQueue(sessionId, signal);
  if (!signal.aborted && Array.isArray(result) && prior === useChatStreamStore.getState().sessionsById[sessionId]?.queue) {
    useChatStreamStore.getState().setSessionQueue(sessionId, result.filter(row => isFlintQueueItem(row) && row.sessionId === sessionId));
  }
}

export async function submitFollowUp(input: WorkspacePrompt & { sessionId: string; workspacePath?: string | null; workspaceId?: string | null; clientId?: string },
  mode: 'queue' | 'steer', sdk: QueueSdk = daemonSdk) {
  const { sessionId } = input;
  if (mode === 'steer' && input.clientId && (input.snapshots?.some(f => f.kind === 'image') ||
      partitionChatAttachments(input.attachmentPaths ?? []).imageContexts.length)) {
    throw new Error('ACP 插队仅接收文字。请将图片加入队列，以免附件丢失。');
  }
  const submitted = useChatInteractionStore.getState().draftsBySession[sessionId];
  const prompt = await prepareWorkspacePrompt(input, sdk);
  if (!prompt) return null;
  const before = useChatStreamStore.getState().sessionsById[sessionId]?.queue;
  const item = await sdk.chat.enqueueOrSteer(sessionId, prompt.userInput, mode, {
    workspacePath: input.workspacePath ?? undefined, workspaceId: input.workspaceId ?? undefined,
    imageContexts: input.clientId ? acpImages(prompt.imageContexts) : prompt.imageContexts, origin: 'composer', composerDraft: { text: prompt.displayContent },
  }).catch(e => {
    if (prompt.copiedPaths.length) throw new Error(String(e) + '；已保存附件：' + prompt.copiedPaths.join('、'));
    throw e;
  });
  if (!isFlintQueueItem(item) || item.sessionId !== sessionId || item.mode !== mode ||
    (item.status !== 'pending' && item.status !== 'dispatched')) {
    throw new Error('队列未确认接收，草稿已保留');
  }
  const store = useChatStreamStore.getState();
  if (store.sessionsById[sessionId]?.queue === before && item.status === 'pending') {
    store.setSessionQueue(sessionId, [...(before ?? []).filter(row => row.id !== item.id), item]);
  }
  clearAfterAdmission(sessionId, submitted);
  return item;
}

export async function changePendingPrompt(sessionId: string, messageId: string, action: 'cancel' | 'steer', clientId?: string, sdk: QueueSdk = daemonSdk) {
  const before = useChatStreamStore.getState().sessionsById[sessionId]?.queue;
  const pending = before?.find(r => r.id === messageId && r.sessionId === sessionId && r.status === 'pending');
  if (!before || !pending) throw new Error('消息已不在当前会话队列中');
  let after;
  if (action === 'cancel') {
    const cancelled = await sdk.rpc.invoke<boolean>('flint_turn_queue_cancel', { messageId }, { idempotent: false });
    if (cancelled !== true) throw new Error('消息已开始执行或取消未获确认');
    after = before.filter(r => r.id !== messageId);
  } else {
    if (clientId && pending.imageContexts?.length) throw new Error('ACP 不支持带图片插队');
    const receipt = await sdk.rpc.invoke('flint_turn_queue_set_mode', { messageId, mode: 'steer', interruptActive: false }, { idempotent: false });
    if (!isFlintQueueItem(receipt) || receipt.sessionId !== sessionId || receipt.id !== messageId || receipt.mode !== 'steer') {
      throw new Error('插队未获确认');
    }
    after = before.map(r => r.id === messageId ? receipt : r);
  }
  const store = useChatStreamStore.getState();
  if (store.sessionsById[sessionId]?.queue === before) store.setSessionQueue(sessionId, after);
}
