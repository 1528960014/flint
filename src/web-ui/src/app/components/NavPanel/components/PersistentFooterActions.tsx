import React, { useState, useCallback, useRef } from 'react';

import {
  createOverlayPortal,
  Icon,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  Tooltip,
} from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { activateProductAction } from '@/app/global-search/productActionActivator';
import { useToolbarModeContext } from '@/flow_chat/components/toolbar-mode/ToolbarModeContext';
import NotificationButton from '../../TitleBar/NotificationButton';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useAnchoredPopoverPosition } from '@/shared/utils/useAnchoredPopoverPosition';
import { buildPublicFeedbackFormUrl } from '@/infrastructure/feedback/publicFeedbackForm';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { notificationService } from '@/shared/notification-system';
import { getVersionInfo } from '@/shared/utils/version';
import { moduleRegistry, SETTINGS_MODULE_ID } from '@/app/scenes/modules';
import ThemeQuickSwitcher from './ThemeQuickSwitcher';

const settingsModule = moduleRegistry.getSnapshot().find(entry => entry.definition.id === SETTINGS_MODULE_ID)!.definition;

const PersistentFooterActions: React.FC = () => {
  const { t } = useI18n('common');
  const { enableToolbarMode } = useToolbarModeContext();
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuClosing, setMenuClosing] = useState(false);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const menuLayout = useAnchoredPopoverPosition({
    open: menuOpen,
    anchorRef: menuTriggerRef,
    popoverRef: menuPopoverRef,
    preferredPlacement: 'top',
    alignment: 'end',
    gap: 6,
  });

  const closeMenu = useCallback(() => {
    setMenuClosing(true);
    setTimeout(() => {
      setMenuOpen(false);
      setMenuClosing(false);
    }, 150);
  }, []);

  const toggleMenu = () => {
    if (menuOpen) {
      closeMenu();
    } else {
      setMenuOpen(true);
    }
  };

  const handleOpenSettings = useCallback(() => {
    closeMenu();
    void activateProductAction('settings.open');
  }, [closeMenu]);

  const handleShowAbout = () => {
    closeMenu();
    window.dispatchEvent(new Event('nav:show-about'));
  };

  const handleOpenFeedback = useCallback(() => {
    closeMenu();
    const url = buildPublicFeedbackFormUrl(import.meta.env.VITE_OPENBITFUN_FEEDBACK_FORM_URL, {
      version: getVersionInfo().version,
      deviceInfo: typeof navigator === 'undefined' ? undefined : navigator.userAgent,
    });
    if (!url) {
      notificationService.error(t('nav.settingsMenu.feedbackUnavailable'));
      return;
    }
    void systemAPI.openExternal(url).catch(() => {
      notificationService.error(t('nav.settingsMenu.feedbackOpenFailed'));
    });
  }, [closeMenu, t]);

  const handleFloatingMode = () => {
    closeMenu();
    enableToolbarMode();
  };

  const versionLabel = `v${getVersionInfo().version}`;

  return (
    <div className="openbitfun-nav-panel__footer" data-openbitfun-component="nav-panel" data-openbitfun-part="footer">
      <div className="openbitfun-nav-panel__footer-left">
        <span className="openbitfun-nav-panel__footer-brand">
          {versionLabel}
        </span>
      </div>

      <div className="openbitfun-nav-panel__footer-right">
        <ThemeQuickSwitcher />
        <div className="openbitfun-nav-panel__footer-menu-wrap">
          <Tooltip
            content={t('actions.more')}
            placement="right"
            followCursor
            disabled={menuOpen}
          >
            <IconButton
              ref={menuTriggerRef}
              className={`openbitfun-nav-panel__footer-btn openbitfun-nav-panel__footer-btn--icon${menuOpen ? ' is-active' : ''}`}
              aria-label={t('actions.more')}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              onClick={toggleMenu}
              data-testid="nav-footer-settings-item"
              data-openbitfun-component="nav-panel"
              data-openbitfun-part="settingsEntry"
              data-openbitfun-state={menuOpen ? 'open' : undefined}
              icon={<Icon name="gear" size="sm" aria-hidden="true" />}
              size="sm"
              variant="quiet"
            />
          </Tooltip>

          {menuOpen && createOverlayPortal(
            <>
              <div
                className="openbitfun-nav-panel__footer-backdrop"
                onClick={closeMenu}
              />
              <Menu
                ref={menuPopoverRef}
                className={`openbitfun-nav-panel__footer-menu${menuClosing ? ' is-closing' : ''}`}
                inlineSize="content"
                aria-label={t('actions.more')}
                data-testid="nav-settings-menu"
                onKeyDown={(event) => {
                  if (event.key !== 'Escape') return;
                  event.preventDefault();
                  closeMenu();
                  menuTriggerRef.current?.focus();
                }}
                style={{
                  top: `${menuLayout?.top ?? 0}px`,
                  left: `${menuLayout?.left ?? 0}px`,
                  visibility: menuLayout ? 'visible' : 'hidden',
                }}
              >
                <MenuItem
                  leading={<Icon name="floating-window" size="sm" aria-hidden="true" />}
                  onClick={handleFloatingMode}
                  data-testid="nav-settings-floating-item"
                >
                  {t('nav.settingsMenu.floatingWindow')}
                </MenuItem>
                <NotificationButton menuItem onActivate={closeMenu} />
                <MenuSeparator />
                <MenuItem
                  leading={<Icon name="messages-square" size="sm" aria-hidden="true" />}
                  onClick={handleOpenFeedback}
                  data-testid="nav-settings-feedback-item"
                >
                  {t('nav.settingsMenu.feedback')}
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  leading={<Icon name={settingsModule.icon} size="sm" aria-hidden="true" />}
                  onClick={handleOpenSettings}
                  data-testid="nav-settings-open-item"
                >
                  {t('nav.settingsMenu.openSettings')}
                </MenuItem>
                <MenuItem
                  leading={<Icon name="info" size="sm" aria-hidden="true" />}
                  onClick={handleShowAbout}
                  data-testid="nav-settings-about-item"
                >
                  {t('nav.settingsMenu.about')}
                </MenuItem>
              </Menu>
            </>,
            getAppearanceOverlayHost(),
            null,
            { open: !menuClosing, ownerRef: menuTriggerRef, surfaceRef: menuPopoverRef, onDismiss: closeMenu },
          )}
        </div>
      </div>
    </div>
  );
};

export default PersistentFooterActions;
