import { useShallow } from 'zustand/react/shallow';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { emptyDraft, type ComposerDraft } from '@/domains/chat-engine/composerDraft';
import type { ComposerModel } from '@/domains/chat-engine/composerControls';

export function useComposerRouting(sessionId: string, workspaceId?: string | null, controlsOnly = false) {
  const draft: ComposerDraft = useChatInteractionStore(useShallow(s => {
    const value: ComposerDraft = s.draftsBySession[sessionId] ?? emptyDraft;
    // Admission may update receipt metadata in multiple tasks. The editor
    // doesn't display those stamps; edit-last reads the receipt on demand.
    if (!controlsOnly) return { ...value, updatedAt: 0, lastSubmission: undefined };
    const { restoredMode, restoredModelId, modelId, mode, reasoningEffort, serviceTier } = value;
    return { ...emptyDraft, restoredMode, restoredModelId, modelId, mode, reasoningEffort, serviceTier };
  }));
  const models: ComposerModel[] = useChatInteractionStore(s => s.availableModels);
  const session = useSessionCatalogStore(s => s.sessionsById[sessionId]);
  const harness = useWorkspaceStore(s => workspaceId ? s.workspacesById[workspaceId]?.harnessType : null);
  const defaultId = useSettingsConfigStore(s => s.defaultModelId);
  const engine = draft.restoredMode ?? session?.mode ?? harness;
  const clientId = engine?.startsWith('acp:') ? engine.slice(4) : undefined;
  const modelId = draft.modelId ?? draft.restoredModelId ?? session?.modelId ?? defaultId ?? models.find(m => m.primary)?.id;
  const model = models.find(m => m.enabled !== false && m.id === modelId) ??
    models.find(m => m.enabled !== false && m.modelName === modelId);
  const mode = draft.mode ?? (engine && !clientId ? engine.replace(/^(kernel|flint):/i, '').toLowerCase() : undefined);
  const supportsTier = !!model && !/^(anthropic|claude|gemini(?:[-_]native)?|google)$/i.test(model.provider);
  return { draft, models, model, modelId: model?.id ?? modelId, clientId, mode, supportsTier };
}
