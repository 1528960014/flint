import {
  flowChatSessionConfigForWorkspace,
  pickPrimaryAssistantWorkspace,
} from '@/app/utils/projectSessionWorkspace';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { openMainSession } from '@/flow_chat/services/sessionActivation';
import { sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import { createSkillPromptReferenceToken } from '@/flow_chat/utils/skillPromptReference';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';

export interface TrySkillInChatOptions {
  skillName: string;
  prompt?: string;
}

/**
 * Opens an active or new chat session with the chosen skill reference token
 * and optional example prompt prefilled into the composer for immediate trial.
 */
export async function trySkillInChat({ skillName, prompt }: TrySkillInChatOptions): Promise<boolean> {
  const trimmedName = skillName.trim();
  if (!trimmedName) return false;

  const scope = getActiveSurfaceScope();
  const {
    currentWorkspace,
    assistantWorkspaces,
    openedWorkspaces,
    primaryAssistantWorkspaceId,
  } = workspaceManager.getState();

  const workspace = currentWorkspace
    ?? pickPrimaryAssistantWorkspace(
      assistantWorkspaces ?? Array.from(openedWorkspaces.values()),
      primaryAssistantWorkspaceId,
    );
  if (!workspace) {
    return false;
  }

  const token = createSkillPromptReferenceToken(trimmedName);
  const trimmedPrompt = prompt?.trim() ?? '';
  const composedText = trimmedPrompt ? `${token} ${trimmedPrompt}` : `${token} `;

  const { activeSessionId, sessions } = flowChatManager.getFlowChatState();
  const activeSession = activeSessionId ? sessions.get(activeSessionId) : undefined;
  const canReuseActive = Boolean(
    activeSession
    && !activeSession.parentSessionId
    && !activeSession.isTransient
    && activeSession.status !== 'error'
    && activeSession.persistedStatus !== 'archived'
    && activeSession.persistedStatus !== 'completed',
  );

  const sessionId = canReuseActive && activeSession
    ? activeSession.sessionId
    : await flowChatManager.createChatDraft(
        flowChatSessionConfigForWorkspace(workspace),
        workspace.workspaceKind === 'assistant' ? 'Claw' : 'agentic',
      );

  if (!scope.isCurrent()) {
    return false;
  }

  sessionComposerStore.getState().setPrefill(
    sessionId,
    composedText,
    'skill-try',
    scope.surfaceId,
  );
  await openMainSession(sessionId, {
    workspaceId: workspace.id,
    isCurrent: scope.isCurrent,
  });
  return true;
}
