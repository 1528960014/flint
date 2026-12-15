import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import type { KernelPermissionMode, ModelConfigSummary } from '@/daemon-sdk/types/chat';
import type { AcpPermissionOption } from '@/daemon-sdk/types/acp';
import type { ChatInteractionActions, SessionComposerDraft } from '../contracts/chat';
import {
  clearPersistedDrafts,
  COMPOSER_DRAFTS_STORAGE_KEY,
  flushPendingDraftWrite,
  mergeRecoveredDrafts,
  readPersistedDrafts,
  writePersistedDrafts,
} from './chatDraftStorage';

export interface PendingPermissionItem {
  requestId: string;
  /** Present only for agent-advertised ACP choices. */
  acpOptions?: AcpPermissionOption[];
  sessionId: string;
  turnId?: string;
  toolName: string;
  description?: string;
  commandPreview?: string;
  filePath?: string;
  riskLevel?: 'low' | 'medium' | 'high';
  createdAt: number;
}

export interface PendingQuestionItem {
  questionId: string;
  sessionId: string;
  questions: Array<{ question: string; options: string[]; multiSelect: boolean }>;
  createdAt: number;
}

export interface RewindConfirmationTarget {
  sessionId: string;
  turnId: string;
  checkpointId?: string;
  turnPreview?: string;
  targetTurnIndex: number;
  workspacePath: string;
  workspaceId?: string;
  canRestoreFiles: boolean;
  canRewindConversation: boolean;
}

export interface ChatInteractionState extends ChatInteractionActions {
  draftsBySession: Record<string, SessionComposerDraft>;
  availableModels: ModelConfigSummary[];
  modelsLoading: boolean;
  pendingPermissionsById: Record<string, PendingPermissionItem>;
  permissionOrder: string[];
  pendingQuestionsById: Record<string, PendingQuestionItem>;
  questionOrder: string[];
  rewindTarget: RewindConfirmationTarget | null;
  rewinding: boolean;

  addDraftAttachment(sessionId: string, filePath: string): void;
  removeDraftAttachment(sessionId: string, filePath: string): void;
  setSessionModeOverride(sessionId: string, mode: string | undefined): void;
  setSessionPermissionMode(sessionId: string, permissionMode: KernelPermissionMode | undefined): void;
  setSessionReasoningEffort(sessionId: string, reasoningEffort: string | undefined): void;
  syncDraftsFromStorage(): void;
  setAvailableModels(models: ModelConfigSummary[]): void;
  setModelsLoading(loading: boolean): void;
  enqueuePermission(item: PendingPermissionItem): void;
  removePermission(requestId: string): void;
  syncSessionPermissions(sessionId: string, items: PendingPermissionItem[]): void;
  syncSessionQuestions(sessionId: string, items: PendingQuestionItem[]): void;
  enqueueQuestion(item: PendingQuestionItem): void;
  removeQuestion(questionId: string): void;
  openRewindDialog(target: RewindConfirmationTarget): void;
  closeRewindDialog(): void;
  setRewinding(rewinding: boolean): void;
  clearSessionInteractions(sessionId: string): void;
  resetAll(): void;
}

const createEmptyDraft = (now = Date.now()): SessionComposerDraft => ({
  text: '',
  attachmentPaths: [],
  updatedAt: now,
});

function patchDraft(
  drafts: Record<string, SessionComposerDraft>,
  sessionId: string,
  patch: Partial<SessionComposerDraft>,
) {
  const current = drafts[sessionId] ?? createEmptyDraft();
  return { draftsBySession: { ...drafts, [sessionId]: { ...current, ...patch, updatedAt: Date.now() } } };
}

export const useChatInteractionStore = create<ChatInteractionState>()(
  subscribeWithSelector(set => ({
    draftsBySession: readPersistedDrafts(),
    availableModels: [],
    modelsLoading: false,
    pendingPermissionsById: {},
    permissionOrder: [],
    pendingQuestionsById: {},
    questionOrder: [],
    rewindTarget: null,
    rewinding: false,

    setDraftText: (sessionId, text) => set(s => patchDraft(s.draftsBySession, sessionId, { text })),

    addDraftAttachment(sessionId, filePath) {
      const normalized = filePath.trim();
      if (!normalized) return;
      set(s => {
        const current = s.draftsBySession[sessionId] ?? createEmptyDraft();
        if (current.attachmentPaths.includes(normalized)) return s;
        return patchDraft(s.draftsBySession, sessionId, { attachmentPaths: [...current.attachmentPaths, normalized] });
      });
    },

    removeDraftAttachment(sessionId, filePath) {
      set(s => {
        const current = s.draftsBySession[sessionId];
        if (!current) return s;
        return patchDraft(s.draftsBySession, sessionId, {
          attachmentPaths: current.attachmentPaths.filter(p => p !== filePath),
        });
      });
    },

    clearDraft(sessionId) {
      set(s => (s.draftsBySession[sessionId] ? patchDraft(s.draftsBySession, sessionId, { text: '', attachmentPaths: [] }) : s));
    },

    setSessionModelOverride: (sessionId, modelId) => set(s => patchDraft(s.draftsBySession, sessionId, { modelId })),
    setSessionModeOverride: (sessionId, mode) => set(s => patchDraft(s.draftsBySession, sessionId, { mode })),
    setSessionPermissionMode: (sessionId, permissionMode) => set(s => patchDraft(s.draftsBySession, sessionId, { permissionMode })),
    setSessionReasoningEffort: (sessionId, reasoningEffort) => set(s => patchDraft(s.draftsBySession, sessionId, { reasoningEffort })),

    syncDraftsFromStorage() {
      flushPendingDraftWrite();
      const recovered = readPersistedDrafts();
      set(s => {
        const merged = mergeRecoveredDrafts(s.draftsBySession, recovered);
        return merged === s.draftsBySession ? s : { draftsBySession: merged };
      });
    },

    setAvailableModels: availableModels => set({ availableModels }),
    setModelsLoading: modelsLoading => set({ modelsLoading }),

    enqueuePermission(item) {
      set(s => ({
        pendingPermissionsById: { ...s.pendingPermissionsById, [item.requestId]: item },
        permissionOrder: s.pendingPermissionsById[item.requestId] ? s.permissionOrder : [...s.permissionOrder, item.requestId],
      }));
    },

    removePermission(requestId) {
      set(s => {
        if (!s.pendingPermissionsById[requestId]) return s;
        const nextMap = { ...s.pendingPermissionsById };
        delete nextMap[requestId];
        return { pendingPermissionsById: nextMap, permissionOrder: s.permissionOrder.filter(id => id !== requestId) };
      });
    },

    syncSessionPermissions(sessionId, items) {
      set(s => {
        const nextMap: Record<string, PendingPermissionItem> = {};
        const nextOrder: string[] = [];
        for (const id of s.permissionOrder) {
          const existing = s.pendingPermissionsById[id];
          // The kernel interaction snapshot does not own pending ACP options.
          if (existing && (existing.sessionId !== sessionId || existing.acpOptions)) {
            nextMap[id] = existing;
            nextOrder.push(id);
          }
        }
        for (const item of items) {
          nextMap[item.requestId] = item;
          if (!nextOrder.includes(item.requestId)) nextOrder.push(item.requestId);
        }
        return { pendingPermissionsById: nextMap, permissionOrder: nextOrder };
      });
    },

    syncSessionQuestions(sessionId, items) {
      set(s => {
        const next = { ...s.pendingQuestionsById };
        const order = s.questionOrder.filter(id => {
          if (next[id]?.sessionId !== sessionId) return true;
          delete next[id];
          return false;
        });
        for (const item of items) {
          if (!next[item.questionId]) order.push(item.questionId);
          next[item.questionId] = item;
        }
        return { pendingQuestionsById: next, questionOrder: order };
      });
    },

    enqueueQuestion(item) {
      set(s => ({
        pendingQuestionsById: { ...s.pendingQuestionsById, [item.questionId]: item },
        questionOrder: s.pendingQuestionsById[item.questionId] ? s.questionOrder : [...s.questionOrder, item.questionId],
      }));
    },

    removeQuestion(questionId) {
      set(s => {
        if (!s.pendingQuestionsById[questionId]) return s;
        const nextMap = { ...s.pendingQuestionsById };
        delete nextMap[questionId];
        return { pendingQuestionsById: nextMap, questionOrder: s.questionOrder.filter(id => id !== questionId) };
      });
    },

    openRewindDialog: rewindTarget => set({ rewindTarget, rewinding: false }),
    closeRewindDialog: () => set({ rewindTarget: null, rewinding: false }),
    setRewinding: rewinding => set({ rewinding }),

    clearSessionInteractions(sessionId) {
      set(s => {
        const nextDrafts = { ...s.draftsBySession };
        delete nextDrafts[sessionId];
        const nextPerms: Record<string, PendingPermissionItem> = {};
        const nextPermOrder: string[] = [];
        for (const id of s.permissionOrder) {
          const p = s.pendingPermissionsById[id];
          if (p && p.sessionId !== sessionId) { nextPerms[id] = p; nextPermOrder.push(id); }
        }
        const nextQuestions: Record<string, PendingQuestionItem> = {};
        const nextQuestionOrder: string[] = [];
        for (const id of s.questionOrder) {
          const q = s.pendingQuestionsById[id];
          if (q && q.sessionId !== sessionId) { nextQuestions[id] = q; nextQuestionOrder.push(id); }
        }
        return {
          draftsBySession: nextDrafts,
          pendingPermissionsById: nextPerms,
          permissionOrder: nextPermOrder,
          pendingQuestionsById: nextQuestions,
          questionOrder: nextQuestionOrder,
          rewindTarget: s.rewindTarget?.sessionId === sessionId ? null : s.rewindTarget,
        };
      });
    },

    resetAll() {
      clearPersistedDrafts();
      set({
        draftsBySession: {},
        availableModels: [],
        modelsLoading: false,
        pendingPermissionsById: {},
        permissionOrder: [],
        pendingQuestionsById: {},
        questionOrder: [],
        rewindTarget: null,
        rewinding: false,
      });
    },
  })),
);

useChatInteractionStore.subscribe(
  s => s.draftsBySession,
  drafts => { writePersistedDrafts(drafts); },
);

if (typeof window !== 'undefined') {
  const syncFromWindow = () => {
    useChatInteractionStore.getState().syncDraftsFromStorage();
  };
  window.addEventListener('storage', event => {
    if (event.key === COMPOSER_DRAFTS_STORAGE_KEY) syncFromWindow();
  });
  window.addEventListener('focus', syncFromWindow);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) syncFromWindow();
    });
  }
}
