/**
 * Welcome panel shown in the empty chat state.
 * The heading is centered above the floating composer; supporting content follows below.
 *
 * The former 4-mode harness selector (Minimal/Standard/Ultimate/Creative) is
 * retired from the welcome surface: the composer's bottom-left engine/agent
 * selector is the single place where the execution profile is chosen, and the
 * `/` palette covers Skills and commands.
 */

import React, { useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Button, Icon, MenuPopover, PageHeader, type MenuEntry } from '@openbitfun/ui';
import { createLogger } from '@/shared/utils/logger';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { WorkspaceKind, type WorkspaceInfo } from '@/shared/types';
import { canonicalHarnessId } from '@/shared/agents/identity';
import { HARNESS_PRESENTATION } from '@/shared/agents/harnessPresentation';
import { notificationService } from '@/shared/notification-system';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import CoworkExampleCards from './CoworkExampleCards';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import { useAgentIdentityDocument } from '@/app/scenes/my-agent/useAgentIdentityDocument';
import { flowChatSessionConfigForWorkspace } from '@/app/utils/projectSessionWorkspace';
import { useSessionWorkspaceSelection } from '../hooks/useSessionWorkspaceSelection';
import { FlowChatManager } from '../services/FlowChatManager';
import { sessionWorkspaceId } from '../utils/sessionWorkspace';
import type { Session } from '../types/flow-chat';
import { useChatInputState } from '../store/chatInputStateStore';
import { computeFlowChatInputOverlayInsetPx } from '../utils/flowChatScrollLayout';
import { WelcomeWorkspaceChanges } from './WelcomeWorkspaceChanges';
import { usePrismSuite } from '@/features/prism-suite/usePrismSuite';
import { LazyPrismHomeStudio as PrismHomeStudio } from '@/features/prism-suite/lazy';
import './WelcomePanel.css';

const log = createLogger('WelcomePanel');

interface WelcomePanelProps {
  onQuickAction?: (command: string) => void;
  className?: string;
  session?: Session | null;
  sessionMode?: string;
  /** Owning workspace ID of the session being welcomed; selects the assistant identity document. */
  workspaceId?: string;
  workspacePath?: string;
  isActive?: boolean;
}

export const WelcomePanel: React.FC<WelcomePanelProps> = ({
  onQuickAction,
  className = '',
  session,
  sessionMode: initialSessionMode,
  workspaceId: initialWorkspaceId,
  workspacePath: initialWorkspacePath = '',
  isActive = true,
}) => {
  const { t } = useTranslation('flow-chat');
  const { t: tCommon } = useTranslation('common');
  const { homeStudioActive } = usePrismSuite();
  const inputHeight = useChatInputState(state => state.inputHeight);
  const inputOverlayInsetPx = computeFlowChatInputOverlayInsetPx(inputHeight);
  const [isSelectingWorkspace, setIsSelectingWorkspace] = useState(false);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const workspaceTriggerRef = useRef<HTMLButtonElement>(null);
  const captionRef = useRef<HTMLDivElement>(null);
  const captionContentRef = useRef<HTMLDivElement>(null);

  const {
    hasWorkspace: hasActiveWorkspace,
    currentWorkspace,
    openedWorkspaces,
    openWorkspace,
    switchWorkspace,
  } = useWorkspaceContext();
  const { selectedWorkspace, workspaceControl } = useSessionWorkspaceSelection(session);
  const workspace = session ? selectedWorkspace
    : initialWorkspaceId ? openedWorkspaces.get(initialWorkspaceId) : currentWorkspace;
  const workspaceId = session ? workspaceControl.selectedId : initialWorkspaceId ?? workspace?.id;
  const workspacePath = session?.draft ? selectedWorkspace?.rootPath ?? ''
    : session?.workspacePath ?? initialWorkspacePath;
  const hasWorkspace = session ? Boolean(workspaceId) : hasActiveWorkspace;
  const sessionMode = session?.mode ?? session?.config.agentType ?? initialSessionMode;
  const sessionModeLower = (sessionMode || '').toLowerCase();
  const isCoworkSession = sessionModeLower === 'cowork';
  const isClawSession = sessionModeLower === 'claw';
  const executionWorkspaceId = session
    ? session.draft?.workspaceId ?? sessionWorkspaceId(session)
    : workspaceId;
  const executionWorkspace = (executionWorkspaceId ? openedWorkspaces.get(executionWorkspaceId) : undefined)
    ?? workspace;
  const isAssistantSession = isClawSession
    || workspace?.workspaceKind === WorkspaceKind.Assistant
    || executionWorkspace?.workspaceKind === WorkspaceKind.Assistant;
  const harnessProfile = canonicalHarnessId(sessionMode || 'Standard');
  const workspaceName = hasWorkspace ? workspace?.name.trim() : undefined;
  const showWorkspaceHeading = !isCoworkSession && !isAssistantSession && Boolean(workspaceName);
  const canSelectWorkspace = !isSelectingWorkspace && (!session?.draft || session.draft.phase === 'editing');
  const surface = getActiveSurfaceScope();

  useEffect(() => {
    setWorkspaceMenuOpen(false);
  }, [session?.sessionId, workspaceId, canSelectWorkspace]);

  const handleSelectWorkspace = useCallback(async (target: WorkspaceInfo) => {
    setWorkspaceMenuOpen(false);
    if (!surface.isCurrent() || !canSelectWorkspace || target.id === workspaceId) return;
    if (session && !workspaceControl.locked) {
      workspaceControl.onSelect(target.id);
      return;
    }
    setIsSelectingWorkspace(true);
    try {
      if (session) {
        // A persisted session keeps its owner. Enter the selected workspace
        // through the same fresh-draft/navigation path as the sidebar.
        const nextSessionId = await FlowChatManager.getInstance().createChatDraft(
          flowChatSessionConfigForWorkspace(target), harnessProfile ?? undefined,
        );
        surface.assertCurrent('open selected workspace conversation');
        const { openMainSession } = await import('../services/sessionActivation');
        surface.assertCurrent('navigate selected workspace conversation');
        await openMainSession(nextSessionId, {
          workspaceId: target.id,
          activateWorkspace: () => switchWorkspace(target),
          isCurrent: () => surface.isCurrent(),
        });
      } else {
        await switchWorkspace(target);
      }
    } catch (error) {
      if (!surface.isCurrent()) return;
      log.warn('Failed to switch workspace', error);
      notificationService.error(t('workspaceStrip.unavailable'));
    } finally {
      if (surface.isCurrent()) setIsSelectingWorkspace(false);
    }
  }, [session, workspaceControl, switchWorkspace, t, surface, canSelectWorkspace, workspaceId, harnessProfile]);

  const workspaceMenuItems = useMemo<MenuEntry[]>(() => {
    const options = session ? workspaceControl.options : [...openedWorkspaces.values()]
      .filter(item => item.workspaceKind !== WorkspaceKind.Assistant);
    return [
      ...options.map(target => ({
        id: target.id,
        label: target.name,
        role: 'menuitemradio' as const,
        checked: target.id === workspaceId,
        onSelect: () => { void handleSelectWorkspace(target); },
      })),
      { id: 'separator', label: '', separator: true },
      {
        id: 'open-other-project',
        label: t('welcome.openOtherProject'),
        onSelect: () => {
          setWorkspaceMenuOpen(false);
          window.dispatchEvent(new Event('nav:new-project'));
        },
      },
    ];
  }, [session, workspaceControl.options, openedWorkspaces, workspaceId, handleSelectWorkspace, t]);

  const identityWorkspace = useMemo(
    () => (isAssistantSession && workspaceId ? { id: workspaceId, rootPath: workspacePath } : null),
    [isAssistantSession, workspaceId, workspacePath],
  );
  const { document: identityDoc } = useAgentIdentityDocument(identityWorkspace);
  const assistantWorkspace = workspace?.workspaceKind === WorkspaceKind.Assistant
    ? workspace
    : executionWorkspace?.workspaceKind === WorkspaceKind.Assistant
      ? executionWorkspace
      : workspace;
  const assistantName = isAssistantSession
    ? (identityDoc.name?.trim() || assistantWorkspace?.identity?.name?.trim() || assistantWorkspace?.name?.trim() || '')
    : '';
  const assistantAvatarPreset = identityDoc.avatar?.trim() || assistantWorkspace?.identity?.avatar;
  const assistantAvatarEmoji = identityDoc.emoji?.trim() || assistantWorkspace?.identity?.emoji;
  const assistantStableKey = assistantWorkspace?.assistantId || assistantWorkspace?.id || workspaceId;

  const greeting = useMemo(() => {
    const hour = new Date().getHours();
    const showGreeting = isCoworkSession || isAssistantSession;
    if (hour >= 5 && hour < 12) return {
      title: showGreeting ? t('welcome.greetingMorning') : t('welcome.openingMorning'),
      subtitle: isCoworkSession ? t('welcome.subtitleMorningCowork') : undefined,
    };
    if (hour >= 12 && hour < 18) return {
      title: showGreeting ? t('welcome.greetingAfternoon') : t('welcome.openingAfternoon'),
      subtitle: isCoworkSession ? t('welcome.subtitleAfternoonCowork') : undefined,
    };
    if (hour >= 18 && hour < 23) return {
      title: showGreeting ? t('welcome.greetingEvening') : t('welcome.openingEvening'),
      subtitle: isCoworkSession ? t('welcome.subtitleEveningCowork') : undefined,
    };
    return {
      title: showGreeting ? t('welcome.greetingNight') : t('welcome.openingNight'),
      subtitle: isCoworkSession ? t('welcome.subtitleNightCowork') : undefined,
    };
  }, [t, isCoworkSession, isAssistantSession]);

  const showNarrative = !isAssistantSession && !hasWorkspace;
  const showDetails = Boolean(greeting.subtitle) || showNarrative || isCoworkSession;

  const aiPartnerKey = isCoworkSession ? 'welcome.aiPartnerCowork' : isAssistantSession ? 'welcome.aiPartnerClaw' : null;

  // Measure the caption independently of its animated shell, so it can give
  // the mode choices its exact space without wrapping or jumping mid-motion.
  useLayoutEffect(() => {
    const shell = captionRef.current;
    const content = captionContentRef.current;
    if (!shell || !content) return;
    const measure = () => {
      const width = content.getBoundingClientRect().width;
      if (width > 0) shell.style.setProperty('--_welcome-caption-width', `${width}px`);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(content);
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [greeting.title, workspaceName, aiPartnerKey, assistantName, t]);

  const handleOpenOtherFolder = useCallback(async () => {
    try {
      setIsSelectingWorkspace(true);
      const { pickWorkspaceDirectory } = await import(
        '@/infrastructure/peer-device/pickWorkspaceDirectory'
      );
      const selected = await pickWorkspaceDirectory({
        title: tCommon('header.selectProjectDirectory'),
      });
      if (selected) await openWorkspace(selected);
    } catch (err) {
      log.warn('Failed to open workspace folder', err);
    } finally {
      setIsSelectingWorkspace(false);
    }
  }, [openWorkspace, tCommon]);

  const handleQuickActionClick = useCallback((cmd: string) => {
    onQuickAction?.(cmd);
  }, [onQuickAction]);

  if (homeStudioActive && !isAssistantSession && !isCoworkSession) {
    return (
      <div
        ref={rootRef}
        data-openbitfun-product-component="welcome-panel"
        data-openbitfun-product-part="root"
        data-prism-studio="active"
        className={`welcome-panel welcome-panel--prism-studio ${className}`}
        style={{ '--_prism-studio-bottom-inset': `${inputOverlayInsetPx}px` } as React.CSSProperties}
      >
        <PrismHomeStudio
          workspaceName={workspaceName}
          isActive={isActive}
          onWorkspaceClick={
            showWorkspaceHeading && canSelectWorkspace
              ? () => setWorkspaceMenuOpen(open => !open)
              : undefined
          }
          workspaceButtonRef={workspaceTriggerRef}
          workspaceMenuOpen={workspaceMenuOpen && canSelectWorkspace}
          workspaceTitle={tCommon('header.selectProjectDirectory')}
        />
        <MenuPopover
          anchorRef={workspaceTriggerRef}
          items={workspaceMenuItems}
          open={workspaceMenuOpen && showWorkspaceHeading && canSelectWorkspace}
          onClose={() => setWorkspaceMenuOpen(false)}
          placement="bottom"
          aria-label={tCommon('header.selectProjectDirectory')}
          data-openbitfun-product-component="welcome-panel"
          data-openbitfun-product-part="workspaceMenu"
        />
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      data-openbitfun-product-component="welcome-panel"
      data-openbitfun-product-part="root"
      className={`welcome-panel ${className}`}
      style={{ height: `max(0px, calc(100% - ${inputOverlayInsetPx}px))` }}
    >
      <div data-openbitfun-product-component="welcome-panel" data-openbitfun-product-part="content" className="welcome-panel__content">
        {/* Greeting: a single static identity mark plus the workspace heading.
            The mode picker is gone from the welcome surface; the composer's
            engine/agent selector owns execution-profile selection. */}
        <div data-openbitfun-product-component="welcome-panel" data-openbitfun-product-part="greeting"
          className="welcome-panel__greeting">
          <span
            className="welcome-panel__mode-mark"
            data-openbitfun-product-component="welcome-panel"
            data-openbitfun-product-part="modeIcon"
            data-harness-profile={harnessProfile ?? 'other'}
            aria-hidden
          >
            {isAssistantSession
              ? (
                <AssistantAvatar
                  size="lg"
                  presetId={assistantAvatarPreset}
                  emoji={assistantAvatarEmoji}
                  stableKey={assistantStableKey}
                  name={assistantName}
                  animate={isActive}
                  pedestal
                  className="welcome-panel__assistant-avatar"
                />
              )
              : <Icon name={harnessProfile ? HARNESS_PRESENTATION[harnessProfile].icon : 'user'} size="lg" />}
          </span>
          <div ref={captionRef} className="welcome-panel__caption"
            data-openbitfun-product-component="welcome-panel" data-openbitfun-product-part="caption">
            <PageHeader
              ref={captionContentRef}
              className="welcome-panel__caption-content"
              align="start"
              size="display"
              title={<span data-openbitfun-product-component="welcome-panel" data-openbitfun-product-part="heading">
                {showWorkspaceHeading ? (
                  <Trans
                    i18nKey="welcome.openingWorkspace"
                    t={t}
                    values={{ workspace: workspaceName }}
                    components={{
                      workspace: (
                        <button
                          ref={workspaceTriggerRef}
                          type="button"
                          className="welcome-panel__workspace-name"
                          data-openbitfun-product-component="welcome-panel"
                          data-openbitfun-product-part="workspaceAction"
                          data-openbitfun-state={workspaceMenuOpen ? 'open' : undefined}
                          onClick={() => setWorkspaceMenuOpen(open => !open)}
                          disabled={!canSelectWorkspace}
                          aria-haspopup="menu"
                          aria-expanded={workspaceMenuOpen && canSelectWorkspace}
                          title={tCommon('header.selectProjectDirectory')}
                        >
                          {workspaceName}
                        </button>
                      ),
                    }}
                  />
                ) : greeting.title}
                {aiPartnerKey && <>，{t(aiPartnerKey)}{isAssistantSession && assistantName ? `，${assistantName}` : ''}</>}
              </span>}
            />
          </div>
        </div>

        {isActive && hasWorkspace && !isCoworkSession && !isAssistantSession && executionWorkspaceId && (
          <WelcomeWorkspaceChanges workspaceId={executionWorkspaceId}
            remoteWorkspace={executionWorkspace?.workspaceKind === WorkspaceKind.Remote} />
        )}

        <MenuPopover
          anchorRef={workspaceTriggerRef}
          items={workspaceMenuItems}
          open={workspaceMenuOpen && showWorkspaceHeading && canSelectWorkspace}
          onClose={() => setWorkspaceMenuOpen(false)}
          placement="bottom"
          aria-label={tCommon('header.selectProjectDirectory')}
          data-openbitfun-product-component="welcome-panel"
          data-openbitfun-product-part="workspaceMenu"
        />

        {showDetails && (
          <div className={`welcome-panel__details${greeting.subtitle ? ' welcome-panel__details--with-tagline' : ''}`}>
            {greeting.subtitle && (
              <p data-openbitfun-product-component="welcome-panel" data-openbitfun-product-part="tagline" className="welcome-panel__tagline">{greeting.subtitle}</p>
            )}
            <div data-openbitfun-product-component="welcome-panel" data-openbitfun-product-part="divider" className="welcome-panel__divider" />

            {showNarrative && (
              <div data-openbitfun-product-component="welcome-panel" data-openbitfun-product-part="narrative" className="welcome-panel__narrative">
                <p className="welcome-panel__narrative-text">
                  {t('welcome.noWorkspaceHint')}
                  <Button labelBehavior="static" variant="text"
                    type="button"
                    data-openbitfun-product-component="welcome-panel"
                    data-openbitfun-product-part="openWorkspaceAction"
                    className="welcome-panel__inline-btn welcome-panel__inline-btn--interactive"
                    onClick={() => { void handleOpenOtherFolder(); }}
                    disabled={isSelectingWorkspace}
                  >
                    {t('welcome.openOne')}
                  </Button>
                  {' '}{t('welcome.toStart')}
                </p>
              </div>
            )}

            {/* Cowork examples */}
            {isCoworkSession && (
              <div data-openbitfun-product-component="welcome-panel" data-openbitfun-product-part="cowork" className="welcome-panel__cowork">
                <CoworkExampleCards resetKey={0} onSelectPrompt={p => handleQuickActionClick(p)} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default WelcomePanel;
