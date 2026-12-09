import React, { forwardRef, useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Circle, Shield, ShieldAlert, ShieldCheck, type LucideIcon } from 'lucide-react';
import {
  createOverlayPortal,
  Icon,
  Menu,
  MenuItem,
  MenuSection,
  OverflowText,
  subscribeOverlayInteraction,
  Tooltip,
} from '@openbitfun/ui';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useAnchoredPopoverPosition } from '@/shared/utils/useAnchoredPopoverPosition';
import type { UsageContextEstimate } from '@/infrastructure/api/service-api/SessionAPI';
import type { ChatInputPermissionMode, ChatInputWorkspaceStripProps } from '../ChatInputWorkspaceStrip';
import { formatCompactTokenCount, type ContextUsageSource } from '../../utils/tokenUsageDisplay';
import { resolveExternalEngineDisplayName } from '../../utils/composerEngineBadge';
import { ContextUsagePopover } from '../usage/ContextUsagePopover';
import { usePrismSuite } from '@/features/prism-suite/usePrismSuite';
import { LazyPrismContextVialGlyph as PrismContextVialGlyph } from '@/features/prism-suite/lazy';
import { resolveContextUsageRing } from '../usage/contextUsageRing';

const NATIVE_PERMISSION_MODES: Array<Exclude<ChatInputPermissionMode, 'acp' | 'reject' | 'read_only'>> = [
  'ask',
  'auto',
  'full_access',
];

export const ShieldZapIcon = forwardRef<SVGSVGElement, React.SVGProps<SVGSVGElement>>(
  function ShieldZapIcon({ width = 24, height = 24, strokeWidth = 2, ...props }, ref) {
    return (
      <svg
        ref={ref}
        xmlns="http://www.w3.org/2000/svg"
        width={width}
        height={height}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        {...props}
      >
        <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
        <path d="m13 8-3 4h4l-3 4" />
      </svg>
    );
  },
) as unknown as LucideIcon;

export const PERMISSION_MODE_ICONS: Record<ChatInputPermissionMode, LucideIcon> = {
  ask: ShieldAlert,
  auto: ShieldCheck,
  full_access: ShieldZapIcon,
  read_only: Shield,
  reject: Shield,
  acp: Shield,
};

export interface ComposerEngineOrPermissionBadgeProps {
  isExternalEngine: boolean;
  externalEngineId?: string | null;
  externalEngineName?: string | null;
  /** Optional engine icon slot ready for future engine brand icons. */
  externalEngineIcon?: React.ReactNode;
  permissionControl?: ChatInputWorkspaceStripProps['permissionControl'];
}

export const ComposerEngineOrPermissionBadge: React.FC<ComposerEngineOrPermissionBadgeProps> = ({
  isExternalEngine,
  externalEngineId,
  externalEngineName,
  externalEngineIcon,
  permissionControl,
}) => {
  const { t } = useTranslation('flow-chat');
  const permissionRootRef = useRef<HTMLDivElement>(null);
  const permissionTriggerRef = useRef<HTMLButtonElement>(null);
  const permissionMenuRef = useRef<HTMLDivElement>(null);
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);

  const permissionMenuLayout = useAnchoredPopoverPosition({
    open: permissionMenuOpen,
    anchorRef: permissionTriggerRef,
    popoverRef: permissionMenuRef,
    preferredPlacement: 'top',
    alignment: 'start',
    gap: 7,
    layoutRevision: `${permissionControl?.options?.length ?? 0}`,
  });

  const closePermissionMenu = useCallback(() => {
    setPermissionMenuOpen(false);
  }, []);

  useEffect(() => {
    if (!permissionMenuOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !permissionRootRef.current?.contains(target)
        && !permissionMenuRef.current?.contains(target)
      ) {
        closePermissionMenu();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePermissionMenu();
        permissionTriggerRef.current?.focus();
      }
    };

    const removePointerdown = subscribeOverlayInteraction(permissionMenuRef, 'pointerdown', handlePointerDown);
    const removeKeydown = subscribeOverlayInteraction(permissionMenuRef, 'keydown', handleKeyDown);
    return () => {
      removePointerdown?.();
      removeKeydown?.();
    };
  }, [closePermissionMenu, permissionMenuOpen]);

  const engineBadge = (() => {
    if (!isExternalEngine) return null;
    const engineLabel = resolveExternalEngineDisplayName(externalEngineId, externalEngineName);
    if (!engineLabel) return null;

    return (
      <Tooltip content={t('chatInput.engineBadge.tooltip', { engine: engineLabel })} placement="top">
        <span
          className="openbitfun-chat-input__engine-badge"
          data-openbitfun-component="chat-input"
          data-openbitfun-part="engineBadge"
          data-testid="chat-input-engine-badge"
          data-engine-id={externalEngineId ?? undefined}
        >
          {externalEngineIcon ? (
            <span className="openbitfun-chat-input__engine-badge-icon" aria-hidden="true">
              {externalEngineIcon}
            </span>
          ) : null}
          <OverflowText className="openbitfun-chat-input__engine-badge-label">
            {engineLabel}
          </OverflowText>
        </span>
      </Tooltip>
    );
  })();

  if (!permissionControl) {
    if (!engineBadge) return null;
    return (
      <div
        className="openbitfun-chat-input__engine-perm-dock"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="enginePermDock"
        data-dock-mode="single"
      >
        {engineBadge}
      </div>
    );
  }

  const permissionCopy = {
    ask: {
      label: t('chatInput.permissionMode.ask.label'),
      description: t('chatInput.permissionMode.ask.description'),
    },
    auto: {
      label: t('chatInput.permissionMode.auto.label'),
      description: t('chatInput.permissionMode.auto.description'),
    },
    full_access: {
      label: t('chatInput.permissionMode.fullAccess.label'),
      description: t('chatInput.permissionMode.fullAccess.description'),
    },
    read_only: {
      label: t('chatInput.permissionMode.readOnly.label'),
      description: t('chatInput.permissionMode.readOnly.description'),
    },
    reject: {
      label: t('chatInput.permissionMode.reject.label'),
      description: t('chatInput.permissionMode.reject.description'),
    },
    acp: {
      label: t('chatInput.permissionMode.acp.label'),
      description: t('chatInput.permissionMode.acp.tooltip'),
    },
  } satisfies Record<ChatInputPermissionMode, { label: string; description: string }>;

  const permissionMode = permissionControl.mode;
  const permissionModes = permissionControl.options ?? NATIVE_PERMISSION_MODES;
  const permissionDisabled = Boolean(
    permissionControl.disabled
    || permissionControl.saving
    || permissionMode === 'acp',
  );
  const permissionOverridden = Boolean(permissionControl.overridden) && permissionMode !== 'acp';
  const permissionUnread = Boolean(permissionControl.unread) && permissionMode !== 'acp';
  const permissionNextTurnMode = permissionMode === 'acp'
    ? null
    : permissionControl.nextTurnMode ?? null;
  const permissionNextTurnArmed = permissionNextTurnMode !== null;
  const permissionActiveTurn = permissionMode !== 'acp' && Boolean(permissionControl.activeTurn);
  const permissionDisplayMode = permissionNextTurnMode ?? permissionMode;
  const permissionModeLabel = (permissionCopy[permissionDisplayMode] ?? permissionCopy.ask).label;
  const permissionTooltip = permissionNextTurnArmed
    ? t(
        permissionActiveTurn
          ? 'chatInput.permissionMode.currentActiveTurnOverride'
          : 'chatInput.permissionMode.currentTurnOverride',
        { mode: permissionModeLabel },
      )
    : permissionOverridden
      ? t('chatInput.permissionMode.currentSessionOverride', { mode: permissionModeLabel })
      : permissionUnread
        ? t('chatInput.permissionMode.unreadTooltip', { mode: permissionModeLabel })
        : t('chatInput.permissionMode.current', { mode: permissionModeLabel });
  const PermissionIcon = PERMISSION_MODE_ICONS[permissionDisplayMode] ?? PERMISSION_MODE_ICONS.ask;
  const permissionScopeLabel = permissionControl.scopeLabel ?? t('chatInput.permissionMode.globalScope');

  const dockMode = engineBadge ? 'twin' : 'single';

  return (
    <div
      className="openbitfun-chat-input__engine-perm-dock"
      data-openbitfun-component="chat-input"
      data-openbitfun-part="enginePermDock"
      data-dock-mode={dockMode}
    >
      {engineBadge}
      {engineBadge ? (
        <span
          className="openbitfun-chat-input__engine-perm-divider"
          aria-hidden="true"
        />
      ) : null}
      <div
        ref={permissionRootRef}
        className="openbitfun-chat-input__permission"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="permissionBadge"
      >
      <Tooltip content={permissionTooltip} placement="top" disabled={permissionMenuOpen}>
        <button
          data-overflow-trigger
          ref={permissionTriggerRef}
          type="button"
          className={[
            'openbitfun-chat-input__permission-trigger',
            `openbitfun-chat-input__permission-trigger--${permissionDisplayMode}`,
            permissionMenuOpen && 'openbitfun-chat-input__permission-trigger--open',
          ].filter(Boolean).join(' ')}
          aria-label={permissionTooltip}
          aria-haspopup={permissionDisabled ? undefined : 'menu'}
          aria-expanded={permissionDisabled ? undefined : permissionMenuOpen}
          disabled={permissionDisabled}
          data-testid="chat-input-permission-trigger"
          data-permission-mode={permissionDisplayMode}
          data-permission-overridden={permissionOverridden ? 'true' : undefined}
          data-permission-unread={permissionUnread ? 'true' : undefined}
          data-permission-next-turn={permissionNextTurnArmed ? 'true' : undefined}
          data-permission-active-turn={permissionActiveTurn ? 'true' : undefined}
          onClick={event => {
            event.stopPropagation();
            if (!permissionDisabled) {
              setPermissionMenuOpen(open => !open);
            }
          }}
        >
          <Icon
            glyph={PermissionIcon}
            className="openbitfun-chat-input__permission-icon"
            size="xs"
            aria-hidden
          />
          <OverflowText className="openbitfun-chat-input__permission-label">
            {permissionModeLabel}
          </OverflowText>
          {permissionNextTurnArmed ? (
            <span
              className="openbitfun-chat-input__permission-next-turn-dot"
              data-testid="chat-input-permission-next-turn-dot"
              aria-hidden
            />
          ) : null}
          {!permissionDisabled ? (
            <ChevronDown
              size={11}
              className="openbitfun-chat-input__permission-chevron"
              aria-hidden
            />
          ) : null}
        </button>
      </Tooltip>

      {permissionMenuOpen && permissionMode !== 'acp' ? createOverlayPortal(
        <Menu
          ref={permissionMenuRef}
          data-openbitfun-component="chat-input"
          data-openbitfun-part="permissionMenu"
          data-openbitfun-state="open"
          data-openbitfun-placement={permissionMenuLayout?.placement ?? 'top'}
          className="openbitfun-chat-input__permission-menu"
          style={{
            top: `${permissionMenuLayout?.top ?? 0}px`,
            left: `${permissionMenuLayout?.left ?? 0}px`,
            visibility: permissionMenuLayout ? 'visible' : 'hidden',
          }}
          aria-label={`${t('chatInput.permissionMode.menuLabel')} · ${permissionScopeLabel}`}
          data-testid="chat-input-permission-menu"
          autoFocusFirstItem
        >
          <MenuSection
            title={`${t('chatInput.permissionMode.menuLabel')} · ${permissionScopeLabel}`}
            data-openbitfun-component="chat-input"
            data-openbitfun-part="permissionOptions"
          >
            {permissionUnread ? (
              <MenuItem
                disabled
                leading={<Icon name="info" size="sm" aria-hidden />}
                data-testid="chat-input-permission-unread-notice"
              >
                {t('chatInput.permissionMode.unreadMenuNotice')}
              </MenuItem>
            ) : null}
            {permissionModes.map(mode => {
              const selected = permissionMode === mode && !permissionUnread;
              const copy = permissionCopy[mode];
              const OptionIcon = PERMISSION_MODE_ICONS[mode];
              return (
                <Tooltip key={mode} content={copy.description} placement="right">
                  <MenuItem
                    role="menuitemradio"
                    checked={selected}
                    aria-label={`${copy.label} — ${copy.description}`}
                    leading={(
                      <Icon
                        glyph={OptionIcon}
                        size="sm"
                        className={`openbitfun-chat-input__permission-option-icon openbitfun-chat-input__permission-option-icon--${mode}`}
                        aria-hidden
                      />
                    )}
                    metadata={selected ? (
                      <Icon
                        name="check-line"
                        size="sm"
                        data-testid={`chat-input-permission-selected-${mode}`}
                        aria-hidden
                      />
                    ) : null}
                    disabled={permissionControl.saving}
                    data-testid={`chat-input-permission-option-${mode}`}
                    onClick={event => {
                      event.stopPropagation();
                      closePermissionMenu();
                      void permissionControl.onChange?.(mode);
                      if (permissionNextTurnMode === mode) {
                        void permissionControl.onChangeForNextTurn?.(mode);
                      }
                    }}
                  >
                    {copy.label}
                  </MenuItem>
                </Tooltip>
              );
            })}
          </MenuSection>
        </Menu>,
        getAppearanceOverlayHost(),
      ) : null}
      </div>
    </div>
  );
};

export interface ComposerContextUsageRingProps {
  currentTokens: number;
  maxTokens: number;
  usageSource?: ContextUsageSource;
  sessionKey?: string;
  anchorRef: React.RefObject<HTMLElement>;
  previewSession?: { sessionId: string; canvasSessionId?: string; workspaceId?: string };
  loadContext?: () => Promise<UsageContextEstimate | undefined>;
  compactDisabled?: boolean;
  onCompact?: () => void;
  onOpen: () => void;
}

export const ComposerContextUsageRing: React.FC<ComposerContextUsageRingProps> = ({
  currentTokens,
  maxTokens,
  usageSource,
  sessionKey,
  anchorRef,
  previewSession,
  loadContext,
  compactDisabled = false,
  onCompact,
  onOpen,
}) => {
  const { t } = useTranslation('flow-chat');
  const { contextVialActive } = usePrismSuite();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const [popoverOpen, setPopoverOpen] = useState(false);

  useEffect(() => {
    setPopoverOpen(false);
  }, [sessionKey]);

  const usageRing = resolveContextUsageRing(currentTokens, maxTokens);
  const usageTooltip = `${formatCompactTokenCount(usageRing.currentTokens)}/${formatCompactTokenCount(usageRing.maxTokens)} ${usageRing.percentage}%`;

  return (
    <>
      <Tooltip content={usageTooltip} placement="top" disabled={popoverOpen}>
        <button
          ref={triggerRef}
          type="button"
          className="openbitfun-chat-input__context-ring-btn"
          data-openbitfun-component="chat-input"
          data-openbitfun-part="contextRing"
          data-testid="chat-input-context-ring"
          data-usage-tone={usageRing.tone}
          aria-label={t('usage.context.title')}
          aria-haspopup="dialog"
          aria-expanded={popoverOpen}
          aria-controls={popoverOpen ? popoverId : undefined}
          onClick={event => {
            event.stopPropagation();
            setPopoverOpen(open => !open);
          }}
        >
          {contextVialActive ? (
            <PrismContextVialGlyph percentage={usageRing.percentage} tone={usageRing.tone} />
          ) : (
            <span
              className="openbitfun-chat-input__context-ring-glyph"
              data-usage-tone={usageRing.tone}
              aria-hidden="true"
            >
              <Circle className="is-track" size={13} strokeWidth={3} />
              {usageRing.percentage > 0 ? (
                <Circle
                  className="is-value"
                  size={13}
                  strokeWidth={3}
                  strokeDasharray={usageRing.dashArray}
                />
              ) : null}
            </span>
          )}
          <span className="openbitfun-chat-input__context-ring-percent">
            {t('usage.percent', { value: usageRing.percentage })}
          </span>
        </button>
      </Tooltip>
      {popoverOpen ? (
        <ContextUsagePopover
          id={popoverId}
          anchorRef={anchorRef}
          triggerRef={triggerRef}
          currentTokens={usageRing.currentTokens}
          maxTokens={usageRing.maxTokens}
          usageSource={usageSource}
          loadContext={loadContext}
          previewSession={previewSession}
          compactDisabled={compactDisabled}
          onCompact={onCompact ? () => {
            setPopoverOpen(false);
            onCompact();
          } : undefined}
          onClose={() => setPopoverOpen(false)}
          onViewReport={() => {
            setPopoverOpen(false);
            onOpen();
          }}
        />
      ) : null}
    </>
  );
};
