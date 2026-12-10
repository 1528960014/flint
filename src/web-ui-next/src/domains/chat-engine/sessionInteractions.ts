import { updateComposer, type ComposerDraft } from './composerDraft';
import { daemonSdk } from '@/daemon-sdk';
import type { RestoredSessionView, SessionInteractionSnapshot } from '@/daemon-sdk/types/session';
import { domainEventBus } from '../events/domainEventBus';
import { useChatInteractionStore, type PendingQuestionItem } from '../stores/chatInteractionStore';
import { useChatStreamStore } from '../stores/chatStreamStore';
import { parseSessionPermissions, parseUserQuestion } from './streamEventParsers';
import { phaseFromTurnStatus } from './turnReducer';

// The transcript and the live interaction mailbox have different owners.
export function refreshInteractionPhase(sessionId: string) {
  const { sessionsById, turnsById, setSessionPhase } = useChatStreamStore.getState();
  const slice = sessionsById[sessionId];
  const interactions = useChatInteractionStore.getState();
  if (interactions.permissionOrder.some(id => interactions.pendingPermissionsById[id]?.sessionId === sessionId)) {
    setSessionPhase(sessionId, 'waiting_approval');
  } else if (interactions.questionOrder.some(id => interactions.pendingQuestionsById[id]?.sessionId === sessionId)) {
    setSessionPhase(sessionId, 'waiting_question');
  } else if (slice?.phase === 'waiting_approval' || slice?.phase === 'waiting_question') {
    const lastId = slice.turnIds.at(-1);
    const last = lastId && turnsById[lastId];
    setSessionPhase(sessionId, last ? phaseFromTurnStatus(last.status) : 'idle');
  }
}

export function syncInteractionSnapshot(sessionId: string, snapshot?: SessionInteractionSnapshot | null) {
  const state = useChatInteractionStore.getState();
  const items = parseSessionPermissions(snapshot, sessionId);
  if (items !== null) state.syncSessionPermissions(sessionId, items);
  if (snapshot?.sessionId === sessionId && Array.isArray(snapshot.userQuestions?.questions)) {
    state.syncSessionQuestions(sessionId, snapshot.userQuestions.questions.flatMap(raw => {
      const q = parseUserQuestion(raw, sessionId);
      return q ? [q] : [];
    }));
  }
  refreshInteractionPhase(sessionId);
}

export function applySessionView(view: RestoredSessionView) {
  if (!useChatStreamStore.getState().applyRestoredView(view)) return;
  const metadata = view.metadata;
  if (metadata?.mode || metadata?.modelId) {
    const draft: ComposerDraft | undefined = useChatInteractionStore.getState().draftsBySession[view.sessionId];
    if (metadata.mode !== draft?.restoredMode || metadata.modelId !== draft?.restoredModelId) {
      updateComposer(view.sessionId, () => ({ restoredMode: metadata.mode, restoredModelId: metadata.modelId }));
    }
  }
  domainEventBus.emit('session:historyRestored', { sessionId: view.sessionId });
  syncInteractionSnapshot(view.sessionId, view.interactionSnapshot);
}

export async function answerSessionQuestion(item: PendingQuestionItem, answers: Record<string, string | string[]>, cancelled: boolean) {
  const reply = await daemonSdk.chat.answerUserQuestion({
    sessionId: item.sessionId, toolId: item.questionId, answers, cancelled,
  });
  if (!reply.success || !reply.resolved || reply.toolId !== item.questionId) {
    throw new Error('未确认回答，请刷新会话查看问题状态。');
  }
  useChatInteractionStore.getState().removeQuestion(item.questionId);
  refreshInteractionPhase(item.sessionId);
}
