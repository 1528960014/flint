import React, { type RefObject } from 'react';
import { CalendarClock, Goal, Loader2, Play, RotateCcw, Square } from 'lucide-react';
import {
  createOverlayPortal,
  Icon,
  Menu,
  MenuItem,
  MenuSeparator,
  Tooltip,
} from '@openbitfun/ui';
import {
  ChatComposerActionButton,
} from '@openbitfun/ui/flow-chat';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import type { AnchoredPopoverLayout } from '@/shared/utils/useAnchoredPopoverPosition';
import { isAntigravityAgentType } from '@/features/antigravity/types';
import { lazyWithRecovery } from '@/shared/utils/lazyWithRecovery';

const AntigravityAccountSwitcherChip = lazyWithRecovery(() =>
  import('@/features/antigravity/AntigravityAccountSwitcherChip').then(module => ({
    default: module.AntigravityAccountSwitcherChip,
  }))
);
import type { SessionDerivedState } from '../../state-machine/types';
import type { ContextUsageSource } from '../../utils/tokenUsageDisplay';
import { ChatInputBoostSubmenu } from '../ChatInputBoostSubmenu';
import { KernelPresetSelector } from '../KernelPresetSelector';
import { ModelSelector, type ModelSelectorAvailability } from '../ModelSelector';
import {
  ComposerContextUsageRing,
  ComposerEngineOrPermissionBadge,
  type ComposerEngineOrPermissionBadgeProps,
} from './ComposerFooterControls';
import ComposerPlanToggle from './ComposerPlanToggle';
import { ChatInputVoiceTrigger, type ChatInputVoiceController } from './ChatInputVoiceSlot';

export interface BoostSkillItem {
  key: string;
  name: string;
  description?: string | null;
  argumentHint?: string | null;
}

export interface ChatInputSendActionProps {
  derivedState: Pick<SessionDerivedState, 'sendButtonMode' | 'hasQueuedInput'> | null;
  hasInterruptedTurnRecovery: boolean;
  isInterruptedTurnRecoveryInFlight: boolean;
  hasSendableInput: boolean;
  isModelSwitching: boolean;
  isModeChangePending: boolean;
  transferInFlight: boolean;
  targetCanSubmit: boolean;
  modelCanSend: boolean;
  onRecoverInterruptedTurn: () => void;
  onSendOrCancel: () => void;
  onCancelCurrentTask: () => void;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export const ChatInputSendAction: React.FC<ChatInputSendActionProps> = ({
  derivedState,
  hasInterruptedTurnRecovery,
  isInterruptedTurnRecoveryInFlight,
  hasSendableInput,
  isModelSwitching,
  isModeChangePending,
  transferInFlight,
  targetCanSubmit,
  modelCanSend,
  onRecoverInterruptedTurn,
  onSendOrCancel,
  onCancelCurrentTask,
  t,
}) => {
  if (!derivedState) {
    return (
      <span
        className="openbitfun-chat-input__send-action"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="sendButton"
        data-openbitfun-action="send"
        data-openbitfun-state="disabled"
      >
        <ChatComposerActionButton
          aria-label={t('input.sendShortcut')}
          className="openbitfun-chat-input__send-button"
          disabled
          icon={<Icon name="arrow-up" size="lg" />}
          variant="primary"
        />
      </span>
    );
  }

  const { sendButtonMode, hasQueuedInput } = derivedState;
  const blocked =
    isModelSwitching
    || isModeChangePending
    || transferInFlight
    || !targetCanSubmit
    || !modelCanSend;
  const sendDisabled = !hasSendableInput || blocked;

  if (hasInterruptedTurnRecovery) {
    return (
      <span
        className="openbitfun-chat-input__send-action"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="sendButton"
        data-openbitfun-action="continue-interrupted"
        data-openbitfun-state={isInterruptedTurnRecoveryInFlight ? 'disabled' : undefined}
      >
        <Tooltip content={t('input.continueInterrupted')}>
          <ChatComposerActionButton
            aria-label={t('input.continueInterrupted')}
            className="openbitfun-chat-input__send-button"
            onClick={onRecoverInterruptedTurn}
            disabled={isInterruptedTurnRecoveryInFlight}
            data-testid="chat-input-continue-interrupted-btn"
            icon={isInterruptedTurnRecoveryInFlight
              ? <Loader2 className="openbitfun-spin" />
              : <Play fill="currentColor" />}
            variant="primary"
          />
        </Tooltip>
      </span>
    );
  }

  if (sendButtonMode === 'cancel') {
    return (
      <span
        className="openbitfun-chat-input__send-action"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="sendButton"
        data-openbitfun-action="cancel"
      >
        <Tooltip content={t('input.stopGeneration')}>
          <ChatComposerActionButton
            aria-label={t('input.stopGeneration')}
            className="openbitfun-chat-input__send-button"
            onClick={onSendOrCancel}
            data-testid="chat-input-cancel-btn"
            icon={<Square fill="currentColor" />}
            variant="primary"
          />
        </Tooltip>
        {hasQueuedInput && (
          <span
            className="openbitfun-chat-input__queued-badge"
            data-openbitfun-component="chat-input"
            data-openbitfun-part="queuedBadge"
          >
            1
          </span>
        )}
      </span>
    );
  }

  if (sendButtonMode === 'retry') {
    return (
      <span
        className="openbitfun-chat-input__send-action"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="sendButton"
        data-openbitfun-action="retry"
        data-openbitfun-state={blocked ? 'disabled' : undefined}
      >
        <Tooltip content={t('input.retry')}>
          <ChatComposerActionButton
            aria-label={t('input.retry')}
            className="openbitfun-chat-input__send-button openbitfun-chat-input__send-button--retry"
            onClick={onSendOrCancel}
            disabled={blocked}
            icon={<RotateCcw />}
            variant="primary"
          />
        </Tooltip>
      </span>
    );
  }

  if (sendButtonMode === 'split') {
    return (
      <div
        data-openbitfun-component="chat-input"
        data-openbitfun-part="sendActions"
        data-openbitfun-action="split"
        className="openbitfun-chat-input__split-actions"
      >
        <span
          className="openbitfun-chat-input__send-action"
          data-openbitfun-component="chat-input"
          data-openbitfun-part="sendButton"
          data-openbitfun-action="cancel"
        >
          <Tooltip content={t('input.stopGeneration')}>
            <ChatComposerActionButton
              aria-label={t('input.stopGeneration')}
              className="openbitfun-chat-input__send-button"
              onClick={onCancelCurrentTask}
              data-testid="chat-input-cancel-btn"
              icon={<Square fill="currentColor" />}
              variant="primary"
            />
          </Tooltip>
        </span>
        <span
          className="openbitfun-chat-input__send-action"
          data-openbitfun-component="chat-input"
          data-openbitfun-part="sendButton"
          data-openbitfun-action="send"
          data-openbitfun-state={sendDisabled ? 'disabled' : undefined}
        >
          <Tooltip content={t('input.sendShortcut')}>
            <ChatComposerActionButton
              aria-label={t('input.sendShortcut')}
              className="openbitfun-chat-input__send-button"
              onClick={onSendOrCancel}
              disabled={sendDisabled}
              data-testid="chat-input-send-btn"
              icon={<Icon name="arrow-up" size="lg" />}
              variant="primary"
            />
          </Tooltip>
        </span>
      </div>
    );
  }

  return (
    <span
      className="openbitfun-chat-input__send-action"
      data-openbitfun-component="chat-input"
      data-openbitfun-part="sendButton"
      data-openbitfun-action="send"
      data-openbitfun-state={sendDisabled ? 'disabled' : undefined}
    >
      <Tooltip content={t('input.sendShortcut')}>
        <ChatComposerActionButton
          aria-label={t('input.sendShortcut')}
          className="openbitfun-chat-input__send-button"
          onClick={onSendOrCancel}
          disabled={sendDisabled}
          data-testid="chat-input-send-btn"
          icon={<Icon name="arrow-up" size="lg" />}
          variant="primary"
        />
      </Tooltip>
    </span>
  );
};

export interface ChatInputStartToolbarProps {
  agentBoostRef: RefObject<HTMLDivElement>;
  boostTriggerRef: RefObject<HTMLSpanElement>;
  boostMenuRef: RefObject<HTMLDivElement>;
  boostMenuLayout: AnchoredPopoverLayout | null;
  dropdownOpen: boolean;
  planToggleArmed: boolean;
  canUseSkillsForTarget: boolean;
  isAcpTargetSession: boolean;
  acpClientId: string | null | undefined;
  footerPermissionControl: ComposerEngineOrPermissionBadgeProps['permissionControl'];
  kernelPresetControl?: {
    sessionId?: string | null;
    workspacePath?: string | null;
    currentPresetId?: string;
    currentModelName?: string | null;
    /** Locks the selector while a turn is actively running. */
    locked?: boolean;
    /** True when the session already has turns; shows a cache-rebuild hint inside the menu. */
    hasHistory?: boolean;
    onPresetSynced?: (presetId: string) => void;
    onPresetChange?: (presetId: string) => void | Promise<void>;
  } | null;
  activeBoostSubmenu: 'skills' | null;
  onBoostSubmenuOpenChange: (id: 'skills', open: boolean) => void;
  resolvedModeSkillsLoading: boolean;
  resolvedModeSkillsLoaded: boolean;
  resolvedModeSkillsLoadFailed: boolean;
  userInvocableSkills: BoostSkillItem[];
  onWarmModeSkills: () => void;
  onToggleBoostDropdown: (event: React.MouseEvent) => void;
  onCloseBoostDropdown: () => void;
  onRetryModeSkills: () => void;
  onOpenAtContext: (event: React.SyntheticEvent) => void;
  onPickImage: (event: React.MouseEvent) => void;
  onInsertSkill: (skillName: string) => void;
  onOpenSkillsLibrary: (event: React.MouseEvent) => void;
  onPlanToggle: () => void;
  showThreadGoalAction: boolean;
  onOpenThreadGoal: (event: React.MouseEvent) => void;
  showStartBtwAction: boolean;
  onStartBtw: (event: React.MouseEvent) => void;
  onNewSession: (event: React.MouseEvent) => void;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export const ChatInputStartToolbar: React.FC<ChatInputStartToolbarProps> = ({
  agentBoostRef,
  boostTriggerRef,
  boostMenuRef,
  boostMenuLayout,
  dropdownOpen,
  planToggleArmed,
  canUseSkillsForTarget,
  isAcpTargetSession,
  acpClientId,
  footerPermissionControl,
  kernelPresetControl,
  activeBoostSubmenu,
  onBoostSubmenuOpenChange,
  resolvedModeSkillsLoading,
  resolvedModeSkillsLoaded,
  resolvedModeSkillsLoadFailed,
  userInvocableSkills,
  onWarmModeSkills,
  onToggleBoostDropdown,
  onCloseBoostDropdown,
  onRetryModeSkills,
  onOpenAtContext,
  onPickImage,
  onInsertSkill,
  onOpenSkillsLibrary,
  onPlanToggle,
  showThreadGoalAction,
  onOpenThreadGoal,
  showStartBtwAction,
  onStartBtw,
  onNewSession,
  t,
}) => (
  <div
    className="openbitfun-chat-input__actions-left"
    data-openbitfun-component="chat-input"
    data-openbitfun-part="actionsLeft"
  >
      <div
        className="openbitfun-chat-input__agent-boost"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="boost"
        data-testid="chat-input-agent-boost"
        ref={agentBoostRef}
      >
        <span
          className="openbitfun-chat-input__agent-boost-trigger"
          ref={boostTriggerRef}
          onPointerEnter={onWarmModeSkills}
          data-openbitfun-component="chat-input"
          data-openbitfun-part="boostTrigger"
          data-openbitfun-state={dropdownOpen ? 'open' : undefined}
          data-plan-armed={planToggleArmed ? 'true' : undefined}
        >
          <Tooltip content={t('chatInput.addBoostTooltip')}>
            <ChatComposerActionButton
              aria-label={t('chatInput.addBoostTooltip')}
              className="openbitfun-chat-input__agent-boost-add"
              data-testid="chat-input-agent-boost-trigger"
              aria-haspopup="menu"
              aria-expanded={dropdownOpen}
              onClick={onToggleBoostDropdown}
              icon={<Icon name="plus" size="lg" />}
              variant="quiet"
            />
          </Tooltip>
        </span>

        {dropdownOpen && createOverlayPortal(
          <Menu
            ref={boostMenuRef}
            className="openbitfun-chat-input__mode-dropdown openbitfun-chat-input__mode-dropdown--agent-boost"
            data-openbitfun-component="chat-input"
            data-openbitfun-part="boostMenu"
            data-openbitfun-state="open"
            data-openbitfun-placement={boostMenuLayout?.placement ?? 'top'}
            style={{
              top: `${boostMenuLayout?.top ?? 0}px`,
              left: `${boostMenuLayout?.left ?? 0}px`,
              visibility: boostMenuLayout ? 'visible' : 'hidden',
            }}
            autoFocusFirstItem
            aria-label={t('chatInput.addBoostTooltip')}
          >
            <>
              <MenuItem
                data-openbitfun-component="chat-input"
                data-openbitfun-part="boostItem"
                data-openbitfun-boost-item-kind="context"
                leading={<Icon name="files" size="sm" aria-hidden />}
                onClick={onOpenAtContext}
              >
                {t('chatInput.boostAddContext')}
              </MenuItem>

              <MenuItem
                data-openbitfun-component="chat-input"
                data-openbitfun-part="boostItem"
                data-openbitfun-boost-item-kind="context"
                leading={<Icon name="image" size="sm" aria-hidden />}
                onClick={onPickImage}
              >
                {t('input.addImage')}
              </MenuItem>

              {canUseSkillsForTarget && (
                <ChatInputBoostSubmenu
                  label={t('chatInput.boostSkills')}
                  icon={<Icon name="book-open" size="sm" aria-hidden />}
                  testId="chat-input-skills"
                  open={activeBoostSubmenu === 'skills'}
                  onOpenChange={open => onBoostSubmenuOpenChange('skills', open)}
                >
                  {resolvedModeSkillsLoading && !resolvedModeSkillsLoaded ? (
                    <div
                      className="openbitfun-chat-input__boost-submenu-loading"
                      data-openbitfun-component="chat-input"
                      data-openbitfun-part="boostSubmenuState"
                      data-openbitfun-state="loading"
                    >
                      <Icon glyph={Loader2} size="sm" className="openbitfun-chat-input__boost-submenu-spinner" aria-hidden />
                      <span>{t('chatInput.boostSkillsLoading')}</span>
                    </div>
                  ) : resolvedModeSkillsLoadFailed ? (
                    <MenuItem
                      data-openbitfun-component="chat-input"
                      data-openbitfun-part="boostSubmenuState"
                      leading={<RotateCcw size={13} aria-hidden />}
                      onClick={event => {
                        event.stopPropagation();
                        onRetryModeSkills();
                      }}
                    >
                      {t('chatInput.boostSkillsLoadFailed')}
                    </MenuItem>
                  ) : userInvocableSkills.length === 0 ? (
                    <div
                      className="openbitfun-chat-input__boost-submenu-empty"
                      data-openbitfun-component="chat-input"
                      data-openbitfun-part="boostSubmenuState"
                      data-openbitfun-state="empty"
                    >
                      {t('chatInput.boostSkillsEmpty')}
                    </div>
                  ) : (
                    userInvocableSkills.map(skill => (
                      <MenuItem
                        key={skill.key}
                        data-openbitfun-component="chat-input"
                        data-openbitfun-part="boostSubmenuItem"
                        data-openbitfun-boost-item-kind="skill"
                        title={skill.description || skill.name}
                        leading={<Icon name="book-open" size="xs" aria-hidden />}
                        onClick={event => {
                          event.stopPropagation();
                          onInsertSkill(skill.name);
                        }}
                      >
                        {[skill.name, skill.argumentHint?.trim()].filter(Boolean).join(' ')}
                      </MenuItem>
                    ))
                  )}
                  <MenuSeparator />
                  <MenuItem
                    data-openbitfun-component="chat-input"
                    data-openbitfun-part="boostSubmenuManage"
                    data-openbitfun-boost-item-kind="manage"
                    onClick={onOpenSkillsLibrary}
                  >
                    {t('chatInput.openSkillsLibrary')}
                  </MenuItem>
                </ChatInputBoostSubmenu>
              )}

              <MenuSeparator data-openbitfun-component="chat-input" data-openbitfun-part="boostDivider" />
              <MenuItem
                role="menuitemcheckbox"
                checked={planToggleArmed}
                disabled={isAcpTargetSession || !kernelPresetControl || kernelPresetControl.locked}
                data-openbitfun-component="chat-input"
                data-openbitfun-part="boostItem"
                data-openbitfun-boost-item-kind="plan"
                data-testid="chat-input-boost-plan-toggle"
                leading={<CalendarClock size={14} aria-hidden />}
                metadata={planToggleArmed ? (
                  <Icon name="check-line" size="sm" aria-hidden />
                ) : null}
                onClick={event => {
                  event.stopPropagation();
                  if (isAcpTargetSession || !kernelPresetControl || kernelPresetControl.locked) return;
                  onPlanToggle();
                  onCloseBoostDropdown();
                }}
              >
                {t('chatInput.planToggle.idle')}
              </MenuItem>

              {showThreadGoalAction && (
                <>
                  <MenuSeparator data-openbitfun-component="chat-input" data-openbitfun-part="boostDivider" />
                  <MenuItem
                    data-openbitfun-component="chat-input"
                    data-openbitfun-part="boostItem"
                    data-openbitfun-boost-item-kind="thread-goal"
                    data-testid="chat-input-boost-thread-goal"
                    leading={<Icon glyph={Goal} size="sm" aria-hidden />}
                    onClick={onOpenThreadGoal}
                  >
                    {t('chatInput.boostThreadGoal')}
                  </MenuItem>
                </>
              )}

              {showStartBtwAction && (
                <>
                  <MenuSeparator data-openbitfun-component="chat-input" data-openbitfun-part="boostDivider" />
                  <MenuItem
                    data-openbitfun-component="chat-input"
                    data-openbitfun-part="boostItem"
                    data-openbitfun-boost-item-kind="context"
                    data-testid="chat-input-boost-start-btw"
                    leading={<Icon name="side-chat" size="sm" aria-hidden />}
                    onClick={onStartBtw}
                  >
                    {t('chatInput.boostStartBtw')}
                  </MenuItem>
                </>
              )}

              {!showStartBtwAction && (
                <MenuSeparator data-openbitfun-component="chat-input" data-openbitfun-part="boostDivider" />
              )}
              <MenuItem
                data-openbitfun-component="chat-input"
                data-openbitfun-part="boostItem"
                data-openbitfun-boost-item-kind="context"
                data-testid="chat-input-boost-new-session"
                leading={<Icon name="plus" size="sm" aria-hidden />}
                onClick={onNewSession}
              >
                {t('chatInput.boostNewSession')}
              </MenuItem>
            </>
          </Menu>,
          getAppearanceOverlayHost(),
        )}
      </div>
      <ComposerEngineOrPermissionBadge
        isExternalEngine={isAcpTargetSession}
        externalEngineId={acpClientId}
        permissionControl={footerPermissionControl}
      />
      {!isAcpTargetSession && kernelPresetControl ? (
        <KernelPresetSelector
          sessionId={kernelPresetControl.sessionId}
          workspacePath={kernelPresetControl.workspacePath}
          currentPresetId={kernelPresetControl.currentPresetId}
          currentModelName={kernelPresetControl.currentModelName}
          locked={kernelPresetControl.locked}
          hasHistory={kernelPresetControl.hasHistory}
          liveSwitch={false}
          onPresetSynced={kernelPresetControl.onPresetSynced}
          onPresetChange={kernelPresetControl.onPresetChange}
        />
      ) : null}
      {planToggleArmed ? (
        <ComposerPlanToggle
          armed={planToggleArmed}
          disabled={!kernelPresetControl || kernelPresetControl.locked}
          onToggle={onPlanToggle}
          t={t}
        />
      ) : null}
    </div>
);

export interface ChatInputEndToolbarProps {
  presentation: 'standard' | 'conversation';
  acpTargetAgentType: string | null | undefined;
  effectiveSendAgentType: string;
  isSceneActive: boolean;
  effectiveTargetSessionId: string | null;
  isSubagentInputTarget: boolean;
  tokenUsage: {
    current: number;
    max: number;
    source: ContextUsageSource;
  };
  onModelLoadingChange: (loading: boolean) => void;
  onModelAvailabilityChange: (availability: ModelSelectorAvailability) => void;
  dispatchModelSelection: React.ComponentProps<typeof ModelSelector>['externalSelection'];
  modeDefaultModelId: string | undefined;
  persistSharedModeDefault: boolean;
  modelSelectorDisabled: boolean;
  modelSelectorDisabledReason: string | undefined;
  modelMenuOpenRequest: number;
  onModelMenuClosed: () => void;
  footerUsageReport: React.ComponentProps<typeof ComposerContextUsageRing> | undefined;
  voiceDictation: ChatInputVoiceController;
  voiceDisabled: boolean;
  sendAction: ChatInputSendActionProps;
}

export const ChatInputEndToolbar: React.FC<ChatInputEndToolbarProps> = ({
  presentation,
  acpTargetAgentType,
  effectiveSendAgentType,
  isSceneActive,
  effectiveTargetSessionId,
  isSubagentInputTarget,
  tokenUsage,
  onModelLoadingChange,
  onModelAvailabilityChange,
  dispatchModelSelection,
  modeDefaultModelId,
  persistSharedModeDefault,
  modelSelectorDisabled,
  modelSelectorDisabledReason,
  modelMenuOpenRequest,
  onModelMenuClosed,
  footerUsageReport,
  voiceDictation,
  voiceDisabled,
  sendAction,
}) => (
  <div
    className="openbitfun-chat-input__actions-right"
    data-openbitfun-component="chat-input"
    data-openbitfun-part="actionsRight"
  >
      {isAntigravityAgentType(acpTargetAgentType) && (
        <React.Suspense fallback={null}>
          <AntigravityAccountSwitcherChip agentType={acpTargetAgentType} />
        </React.Suspense>
      )}
      {presentation !== 'conversation' && (
        <div
          className="openbitfun-chat-input__model-action"
          data-openbitfun-component="chat-input"
          data-openbitfun-part="model"
        >
          <ModelSelector
            currentMode={effectiveSendAgentType}
            isSceneActive={isSceneActive}
            sessionId={effectiveTargetSessionId || undefined}
            isSubagentSession={isSubagentInputTarget}
            currentTokens={tokenUsage.current}
            maxTokens={tokenUsage.max}
            contextUsageSource={tokenUsage.source}
            onLoadingChange={onModelLoadingChange}
            onAvailabilityChange={onModelAvailabilityChange}
            externalSelection={dispatchModelSelection}
            modeDefaultModelId={modeDefaultModelId}
            persistSharedModeDefault={persistSharedModeDefault}
            disabled={modelSelectorDisabled}
            disabledReason={modelSelectorDisabledReason}
            openRequest={modelMenuOpenRequest}
            onRequestMenuClosed={onModelMenuClosed}
            reasoningTriggerPresentation="label"
          />
        </div>
      )}
      {footerUsageReport ? (
        <ComposerContextUsageRing {...footerUsageReport} />
      ) : null}
      <ChatInputVoiceTrigger
        dictation={voiceDictation}
        disabled={voiceDisabled}
      />
      <ChatInputSendAction {...sendAction} />
    </div>
);
