import '@/app/scenes/settings/pages/application/AppearanceSettingsPage.scss';
import { Button } from '@openbitfun/ui';
import { Paintbrush, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useSidebarNavigation } from '@/app/navigation/useSidebarNavigation';
import { useSettingsStore } from '@/app/scenes/settings/settingsStore';
import { openChatWithSettingsPrompt } from '@/app/scenes/settings/pages/shared/SettingsPage';
import { flowChatSessionConfigForWorkspace, pickPrimaryAssistantWorkspace } from '@/app/utils/projectSessionWorkspace';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { pendingQueueManager } from '@/flow_chat/services/flow-chat-manager/PendingQueueModule';
import { openMainSession } from '@/flow_chat/services/sessionActivation';
import { SessionExecutionState, stateMachineManager } from '@/flow_chat/state-machine';
import { isComposerSubmissionPending, sessionComposerStore } from '@/flow_chat/store/sessionComposerStore';
import { canRestoreQueuedMessageToComposer } from '@/flow_chat/utils/pendingQueueDraft';
import { isSessionBindingLocked } from '@/flow_chat/utils/sessionLifecycle';
import { compareSessionsForNavStable, sessionBelongsToWorkspaceNavRow } from '@/flow_chat/utils/sessionOrdering';
import { AppearancePackageConfigSection } from '@/infrastructure/config/components/AppearancePackageConfigSection';
import { VisualSkinConfigSection } from '@/infrastructure/config/components/VisualSkinConfigSection';
import {
  ConfigDisclosureGroup,
  ConfigPageContent,
  ConfigPageHeader,
  ConfigPageLayout,
  ConfigPageSectionStack
} from '@/infrastructure/config/components/common';
import { FontPreferencePanel } from '@/infrastructure/font-preference';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope, isSurfaceChangedError, type DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { notificationService } from '@/shared/notification-system';
import SessionPanelSettingsSection from './SessionPanelSettingsSection';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import FlowChatWidthSettingsSection from './FlowChatWidthSettingsSection';
import EffortVisualsSettingsSection from './EffortVisualsSettingsSection';
import SidebarSettingsSection from './SidebarSettingsSection';
import CharacterPacksSettingsSection from './CharacterPacksSettingsSection';
import DesktopCardsSettingsSection from './DesktopCardsSettingsSection';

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

function AppearanceSettingsPage() {
  const { t, currentLanguage } = useI18n('settings/appearance');
  const widthAnchor = useSettingsSectionAnchor('chat-width');
  const activeSectionId = useSettingsStore(state => state.activeSectionId);
  const { pinnedIds } = useSidebarNavigation();
  const creationPending = useRef(false);
  const [creatingSkin, setCreatingSkin] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => activeSectionId === 'sidebar-navigation');
  const [personalizationOpen, setPersonalizationOpen] = useState(() => activeSectionId === 'desktop-cards');

  useEffect(() => {
    if (activeSectionId === 'sidebar-navigation') setSidebarOpen(true);
    if (activeSectionId === 'desktop-cards') setPersonalizationOpen(true);
  }, [activeSectionId]);

  const isZh = currentLanguage?.startsWith('zh') ?? true;
  const visiblePinnedCount = pinnedIds.filter(id => !id.startsWith('plugin.')).length + 1;
  const sidebarSummary = isZh ? `已固定 ${visiblePinnedCount} 项` : `${visiblePinnedCount} pinned`;
  const personalizationSummary = isZh ? '皮肤 · 角色 · 面板布局' : 'Skins · Characters · Layout';
  const askAiPrompt = isZh
    ? '帮我调整一下界面外观，比如切换主题或调整全局字号。'
    : 'Help me adjust the app appearance, such as switching themes or changing the UI font size.';

  async function handleCreateSkin() {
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
    setCreatingSkin(true);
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
      setCreatingSkin(false);
    }
  }

  return (
    <ConfigPageLayout
      className="openbitfun-appearance-settings"
      data-openbitfun-component="appearance-settings"
      data-openbitfun-part="root"
    >
      <ConfigPageHeader
        title={t('title')}
        extra={(
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => openChatWithSettingsPrompt(askAiPrompt)}
          >
            <Sparkles size={14} aria-hidden="true" />
            <span>{isZh ? '让 AI 帮我配' : 'Configure with AI'}</span>
          </Button>
        )}
      />
      <ConfigPageContent
        className="openbitfun-appearance-settings__content"
        data-openbitfun-component="appearance-settings"
        data-openbitfun-part="content"
      >
        <ConfigPageSectionStack data-testid="appearance-settings">
          <AppearancePackageConfigSection />
          <FontPreferencePanel />
          <div id={widthAnchor}><FlowChatWidthSettingsSection /></div>
          <EffortVisualsSettingsSection />
          <ConfigDisclosureGroup
            title={t('sidebar.title')}
            summaryValue={sidebarSummary}
            open={sidebarOpen}
            onOpenChange={setSidebarOpen}
          >
            <SidebarSettingsSection />
          </ConfigDisclosureGroup>
          <ConfigDisclosureGroup
            title={isZh ? '个性化、皮肤包、角色体系与小卡片' : 'Skins, Characters & Desktop Cards'}
            summaryValue={personalizationSummary}
            open={personalizationOpen}
            onOpenChange={setPersonalizationOpen}
          >
            <ConfigPageSectionStack>
              <VisualSkinConfigSection createAction={(
                <Button
                  variant="outline"
                  size="sm"
                  leadingIcon={<Paintbrush size={14} aria-hidden="true" />}
                  loading={creatingSkin}
                  disabled={creatingSkin}
                  onClick={() => void handleCreateSkin()}
                >
                  {t('skin.create')}
                </Button>
              )} />
              <CharacterPacksSettingsSection />
              <SessionPanelSettingsSection />
              {isDesktopRuntime() && <DesktopCardsSettingsSection />}
            </ConfigPageSectionStack>
          </ConfigDisclosureGroup>
        </ConfigPageSectionStack>
      </ConfigPageContent>
    </ConfigPageLayout>
  );
}

export default AppearanceSettingsPage;
