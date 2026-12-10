import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import type { KernelPermissionMode, ModelConfigSummary } from '@/daemon-sdk/types/chat';
import type { AcpPermissionOption } from '@/daemon-sdk/types/acp';
import type { ChatInteractionActions, SessionComposerDraft } from '../contracts/chat';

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

function createEmptyDraft(now = Date.now()): SessionComposerDraft {
  return {
    text: '',
    attachmentPaths: [],
    updatedAt: now,
  };
}

export const useChatInteractionStore = create<ChatInteractionState>()(
  subscribeWithSelector(set => ({
    draftsBySession: {},
    availableModels: [],
    modelsLoading: false,
    pendingPermissionsById: {},
    permissionOrder: [],
    pendingQuestionsById: {},
    questionOrder: [],
    rewindTarget: null,
    rewinding: false,

    setDraftText(sessionId, text) {
      set(state => {
        const current = state.draftsBySession[sessionId] ?? createEmptyDraft();
        return {
          draftsBySession: {
            ...state.draftsBySession,
            [sessionId]: { ...current, text, updatedAt: Date.now() },
          },
        };
      });
    },

    addDraftAttachment(sessionId, filePath) {
      const normalized = filePath.trim();
      if (!normalized) return;
      set(state => {
        const current = state.draftsBySession[sessionId] ?? createEmptyDraft();
        if (current.attachmentPaths.includes(normalized)) return state;
        return {
          draftsBySession: {
            ...state.draftsBySession,
            [sessionId]: {
              ...current,
              attachmentPaths: [...current.attachmentPaths, normalized],
              updatedAt: Date.now(),
            },
          },
        };
      });
    },

    removeDraftAttachment(sessionId, filePath) {
      set(state => {
        const current = state.draftsBySession[sessionId];
        if (!current) return state;
        return {
          draftsBySession: {
            ...state.draftsBySession,
            [sessionId]: {
              ...current,
              attachmentPaths: current.attachmentPaths.filter(p => p !== filePath),
              updatedAt: Date.now(),
            },
          },
        };
      });
    },

    clearDraft(sessionId) {
      set(state => {
        const current = state.draftsBySession[sessionId];
        if (!current) return state;
        return {
          draftsBySession: {
            ...state.draftsBySession,
            [sessionId]: {
              ...current,
              text: '',
              attachmentPaths: [],
              updatedAt: Date.now(),
            },
          },
        };
      });
    },

    setSessionModelOverride(sessionId, modelId) {
      set(state => {
        const current = state.draftsBySession[sessionId] ?? createEmptyDraft();
        return {
          draftsBySession: {
            ...state.draftsBySession,
            [sessionId]: { ...current, modelId, updatedAt: Date.now() },
          },
        };
      });
    },

    setSessionModeOverride(sessionId, mode) {
      set(state => {
        const current = state.draftsBySession[sessionId] ?? createEmptyDraft();
        return {
          draftsBySession: {
            ...state.draftsBySession,
            [sessionId]: { ...current, mode, updatedAt: Date.now() },
          },
        };
      });
    },

    setSessionPermissionMode(sessionId, permissionMode) {
      set(state => {
        const current = state.draftsBySession[sessionId] ?? createEmptyDraft();
        return {
          draftsBySession: {
            ...state.draftsBySession,
            [sessionId]: { ...current, permissionMode, updatedAt: Date.now() },
          },
        };
      });
    },

    setSessionReasoningEffort(sessionId, reasoningEffort) {
      set(state => {
        const current = state.draftsBySession[sessionId] ?? createEmptyDraft();
        return {
          draftsBySession: {
            ...state.draftsBySession,
            [sessionId]: { ...current, reasoningEffort, updatedAt: Date.now() },
          },
        };
      });
    },

    setAvailableModels(models) {
      set({ availableModels: models });
    },

    setModelsLoading(loading) {
      set({ modelsLoading: loading });
    },

    enqueuePermission(item) {
      set(state => {
        const exists = Boolean(state.pendingPermissionsById[item.requestId]);
        return {
          pendingPermissionsById: {
            ...state.pendingPermissionsById,
            [item.requestId]: item,
          },
          permissionOrder: exists
            ? state.permissionOrder
            : [...state.permissionOrder, item.requestId],
        };
      });
    },

    removePermission(requestId) {
      set(state => {
        if (!state.pendingPermissionsById[requestId]) return state;
        const nextMap = { ...state.pendingPermissionsById };
        delete nextMap[requestId];
        return {
          pendingPermissionsById: nextMap,
          permissionOrder: state.permissionOrder.filter(id => id !== requestId),
        };
      });
    },

    syncSessionPermissions(sessionId, items) {
      set(state => {
        const nextMap: Record<string, PendingPermissionItem> = {};
        const nextOrder: string[] = [];

        for (const id of state.permissionOrder) {
          const existing = state.pendingPermissionsById[id];
          // The kernel interaction snapshot does not own pending ACP options.
          if (existing && (existing.sessionId !== sessionId || existing.acpOptions)) {
            nextMap[id] = existing;
            nextOrder.push(id);
          }
        }
        for (const item of items) {
          nextMap[item.requestId] = item;
          if (!nextOrder.includes(item.requestId)) {
            nextOrder.push(item.requestId);
          }
        }
        return { pendingPermissionsById: nextMap, permissionOrder: nextOrder };
      });
    },

    syncSessionQuestions(sessionId, items) {
      set(state => {
        const next = { ...state.pendingQuestionsById };
        const order = state.questionOrder.filter(id => {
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
      set(state => {
        const exists = Boolean(state.pendingQuestionsById[item.questionId]);
        return {
          pendingQuestionsById: {
            ...state.pendingQuestionsById,
            [item.questionId]: item,
          },
          questionOrder: exists
            ? state.questionOrder
            : [...state.questionOrder, item.questionId],
        };
      });
    },

    removeQuestion(questionId) {
      set(state => {
        if (!state.pendingQuestionsById[questionId]) return state;
        const nextMap = { ...state.pendingQuestionsById };
        delete nextMap[questionId];
        return {
          pendingQuestionsById: nextMap,
          questionOrder: state.questionOrder.filter(id => id !== questionId),
        };
      });
    },

    openRewindDialog(target) {
      set({ rewindTarget: target, rewinding: false });
    },

    closeRewindDialog() {
      set({ rewindTarget: null, rewinding: false });
    },

    setRewinding(rewinding) {
      set({ rewinding });
    },

    clearSessionInteractions(sessionId) {
      set(state => {
        const nextDrafts = { ...state.draftsBySession };
        delete nextDrafts[sessionId];

        const nextPerms: Record<string, PendingPermissionItem> = {};
        const nextPermOrder: string[] = [];
        for (const id of state.permissionOrder) {
          const p = state.pendingPermissionsById[id];
          if (p && p.sessionId !== sessionId) {
            nextPerms[id] = p;
            nextPermOrder.push(id);
          }
        }

        const nextQuestions: Record<string, PendingQuestionItem> = {};
        const nextQuestionOrder: string[] = [];
        for (const id of state.questionOrder) {
          const q = state.pendingQuestionsById[id];
          if (q && q.sessionId !== sessionId) {
            nextQuestions[id] = q;
            nextQuestionOrder.push(id);
          }
        }

        return {
          draftsBySession: nextDrafts,
          pendingPermissionsById: nextPerms,
          permissionOrder: nextPermOrder,
          pendingQuestionsById: nextQuestions,
          questionOrder: nextQuestionOrder,
          rewindTarget:
            state.rewindTarget?.sessionId === sessionId ? null : state.rewindTarget,
        };
      });
    },

    resetAll() {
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
