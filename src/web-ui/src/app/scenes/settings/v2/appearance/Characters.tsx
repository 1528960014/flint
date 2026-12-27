import { Button } from '@openbitfun/ui';
import { Paintbrush } from 'lucide-react';
import { useRef, useState } from 'react';
import { flowChatSessionConfigForWorkspace, pickPrimaryAssistantWorkspace } from '@/app/utils/projectSessionWorkspace';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { pendingQueueManager } from '@/flow_chat/services/flow-chat-manager/PendingQueueModule';
import { openMainSession } from '@/flow_chat/services/sessionActivation';
import { SessionExecutionState, stateMachineManager } from '@/flow_chat/state-machine';
import { isComposerSubmissionPending, sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import { canRestoreQueuedMessageToComposer } from '@/flow_chat/utils/pendingQueueDraft';
import { isSessionBindingLocked } from '@/flow_chat/utils/sessionLifecycle';
import { compareSessionsForNavStable, sessionBelongsToWorkspaceNavRow } from '@/flow_chat/utils/sessionOrdering';
import { FlintSkinEditor } from '@/infrastructure/config/components/FlintSkinEditor';
import { VisualSkinConfigSection } from '@/infrastructure/config/components/VisualSkinConfigSection';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope, isSurfaceChangedError, type DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { notificationService } from '@/shared/notification-system';
import CharacterPacksSettingsSection from '../../pages/application/CharacterPacksSettingsSection';
import { SettingsPageHeader, SettingsRowGroup } from '../primitives';
import { appearanceCopy } from './copy';

// Prefer an existing design draft over an empty chat, even if the empty chat is active.
function findSkinDesignSession(workspaceId: string, surfaceId: DeviceSurfaceId) {
  const { activeSessionId, sessions } = flowChatManager.getFlowChatState();
  const composer = sessionComposerStore.getState();
  const candidates = Array.from(sessions.values()).filter(session => (
    sessionBelongsToWorkspaceNavRow(session, workspaceId)
    && session.mode?.toLowerCase() === 'claw'
    && session.sessionKind === 'normal' && !session.parentSessionId && !session.isTransient
    && !session.externalHistory && !session.config.dispatchTarget && !session.config.dispatchJobId
    && session.status !== 'error' && session.persistedStatus !== 'archived' && session.persistedStatus !== 'completed'
    && !session.isPartial && !session.persistedTurnCount && !isSessionBindingLocked(session)
    && (!session.draft || session.draft.phase === 'editing')
  )).sort(compareSessionsForNavStable);

  let emptySessionId: string | undefined;
  for (const { sessionId } of candidates) {
    const machine = stateMachineManager.getSnapshot(sessionId);
    if (isComposerSubmissionPending(sessionId, surfaceId)
      || (machine && machine.currentState !== SessionExecutionState.IDLE)
      || machine?.context.queuedInput || pendingQueueManager.listForSurface(surfaceId, sessionId).length) continue;
    const draft = composer.getDraft(sessionId, surfaceId);
    if (draft.prefillSource === 'skin-design') return { sessionId, needsPrefill: false };
    if (canRestoreQueuedMessageToComposer(draft) && (!emptySessionId || sessionId === activeSessionId)) {
      emptySessionId = sessionId;
    }
  }
  return emptySessionId ? { sessionId: emptySessionId, needsPrefill: true } : undefined;
}

function CreateSkinButton() {
  const { t } = useI18n('settings/appearance');
  const creationPending = useRef(false);
  const [creating, setCreating] = useState(false);

  async function createSkin() {
    if (creationPending.current) return;
    const scope = getActiveSurfaceScope();
    const { assistantWorkspaces, openedWorkspaces, primaryAssistantWorkspaceId } = workspaceManager.getState();
    const workspace = pickPrimaryAssistantWorkspace(
      assistantWorkspaces ?? Array.from(openedWorkspaces.values()),
      primaryAssistantWorkspaceId,
    );
    if (!workspace) {
      notificationService.error(t('skin.assistantUnavailable'));
      return;
    }

    creationPending.current = true;
    setCreating(true);
    try {
      const existing = findSkinDesignSession(workspace.id, scope.surfaceId);
      const sessionId = existing?.sessionId
        ?? await flowChatManager.createChatDraft(flowChatSessionConfigForWorkspace(workspace), 'Claw');
      if (!scope.isCurrent()) return;
      if (existing?.needsPrefill !== false) {
        sessionComposerStore.getState().setPrefill(
          sessionId,
          t('skin.createPrompt', { skill: 'flint-skin-designer' }),
          'skin-design',
          scope.surfaceId,
        );
      }
      await openMainSession(sessionId, { workspaceId: workspace.id, isCurrent: scope.isCurrent });
    } catch (error) {
      if (scope.isCurrent() && !isSurfaceChangedError(error)) {
        notificationService.error(error instanceof Error ? error.message : t('skin.createFailed'));
      }
    } finally {
      creationPending.current = false;
      setCreating(false);
    }
  }

  return (
    <Button type="button" variant="outline" size="sm" leadingIcon={<Paintbrush size={14} aria-hidden="true" />}
      loading={creating} disabled={creating} onClick={() => void createSkin()}>
      {t('skin.create')}
    </Button>
  );
}

export function Characters() {
  const { i18n } = useI18n('settings/appearance');
  const copy = appearanceCopy(i18n?.language);
  return (
    <div className="flint-appearance-packs" data-testid="appearance-characters-subpage">
      <SettingsPageHeader title={copy.skinsAndPacksTitle} description={copy.skinsAndPacksDesc} />
      <VisualSkinConfigSection createAction={<CreateSkinButton />} />
      <SettingsRowGroup title="Flint / T3 / VS Code">
        <div style={{ padding: '12px 16px' }}>
          <FlintSkinEditor disabled={false} />
        </div>
      </SettingsRowGroup>
      <CharacterPacksSettingsSection />
    </div>
  );
}
