import { manualStage, openUpdateRelease } from '@/infrastructure/api/service-api/appUpdatePolicy';
import React, { useState, useCallback, useRef, useEffect } from 'react';
import { useStore } from 'zustand';
import { LoaderCircle, RefreshCw } from 'lucide-react';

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
import { i18nService } from '@/infrastructure/i18n/core/I18nService';
import { activateProductAction } from '@/app/global-search/productActionActivator';
import { useToolbarModeContext } from '@/flow_chat/components/toolbar-mode/ToolbarModeContext';
import NotificationButton from '../../TitleBar/NotificationButton';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useAnchoredPopoverPosition } from '@/shared/utils/useAnchoredPopoverPosition';
import { appUpdateAPI, type AppUpdateStatus } from '@/infrastructure/api/service-api/AppUpdateAPI';
import {
  activeAppUpdateDownload,
  downloadUpdateWithProgress,
  runAppUpdateAction,
  updateDownloadInProgress,
} from '@/app/startup/deferredStartupSystems';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { isDesktopRuntime as checkDesktopRuntime, isElectronRuntime } from '@/infrastructure/runtime';
import { notificationService } from '@/shared/notification-system';
import { getVersionInfo, resolveEffectiveVersion } from '@/shared/utils/version';
import { moduleRegistry, SETTINGS_MODULE_ID } from '@/app/scenes/modules';
import ThemeQuickSwitcher from './ThemeQuickSwitcher';

const settingsModule = moduleRegistry.getSnapshot().find(entry => entry.definition.id === SETTINGS_MODULE_ID)!.definition;

const PersistentFooterActions: React.FC = () => {
  const { t } = useI18n('common');
  const { enableToolbarMode } = useToolbarModeContext();
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuClosing, setMenuClosing] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<AppUpdateStatus | null>(null);
  const activeDownload = useStore(activeAppUpdateDownload);
  const [nativeVersion, setNativeVersion] = useState<string | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const isDesktopRuntime = checkDesktopRuntime();
  const menuLayout = useAnchoredPopoverPosition({
    open: menuOpen,
    anchorRef: menuTriggerRef,
    popoverRef: menuPopoverRef,
    preferredPlacement: 'top',
    alignment: 'end',
    gap: 6,
  });

  useEffect(() => {
    if (!menuOpen || !isDesktopRuntime) return;
    let cancelled = false;
    void appUpdateAPI
      .getStatus()
      .then((status) => {
        if (!cancelled) {
          setUpdateStatus(status);
          if (updateDownloadInProgress(status)) {
            activeAppUpdateDownload.setState(status.download, true);
          } else if (activeAppUpdateDownload.getState() !== null) {
            activeAppUpdateDownload.setState(null, true);
          }
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [menuOpen, isDesktopRuntime]);

  useEffect(() => {
    if (!menuOpen || !isDesktopRuntime || nativeVersion !== null) return;
    let cancelled = false;
    void systemAPI
      .getAppVersion()
      .then((currentVersion) => {
        if (!cancelled && typeof currentVersion === 'string' && currentVersion.trim()) {
          setNativeVersion(currentVersion.trim());
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [menuOpen, isDesktopRuntime, nativeVersion]);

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

  const handleCheckForUpdates = useCallback(async () => {
    closeMenu();
    if (!isDesktopRuntime || checkingUpdates) {
      return;
    }
    setCheckingUpdates(true);
    try {
      const checked = await appUpdateAPI.checkForUpdates();
      setUpdateStatus(checked);

      if (checked.staged) {
        const isManual = manualStage(checked, isElectronRuntime());
        const isReveal = checked.staged.applyMode === 'reveal-package';
        notificationService.info(
          i18nService.t('settings/application:updates.messages.stagedReady'),
          {
            title: i18nService.t('settings/application:updates.title'),
            duration: 12000,
            actions: [
              {
                label: i18nService.t(
                  isManual
                    ? 'settings/application:updates.actions.openRelease'
                    : isReveal
                      ? 'common:file.reveal'
                      : 'settings/application:updates.actions.restartAndApply',
                ),
                variant: 'primary',
                onClick: () => {
                  void (isManual ? openUpdateRelease(checked.repo, checked.staged?.releaseTag) : appUpdateAPI.applyStagedAndRestart()).catch((error) => {
                    notificationService.error(
                      i18nService.t('settings/application:updates.messages.applyFailed', {
                        detail: error instanceof Error ? error.message : String(error),
                      }),
                    );
                  });
                },
              },
            ],
          },
        );
        return;
      }

      if (checked.updateAvailable && checked.latestRelease) {
        const releaseTag = checked.latestRelease.tagName;
        const sizeMb = Math.max(1, Math.round(checked.latestRelease.assetSize / (1024 * 1024)));
        notificationService.info(
          i18nService.t('settings/application:updates.messages.updateFound', { tag: releaseTag }),
          {
            title: i18nService.t('settings/application:updates.title'),
            duration: 12000,
            actions: checked.canSelfUpdate && (!isElectronRuntime() || checked.latestRelease.checksumsUrl)
              ? [
                  {
                    label: i18nService.t('settings/application:updates.actions.download', {
                      size: `${sizeMb} MB`,
                    }),
                    variant: 'primary',
                    onClick: () => {
                      void runAppUpdateAction('download', async () => {
                        const downloaded = await downloadUpdateWithProgress(releaseTag, {
                          assetSize: checked.latestRelease?.assetSize,
                        });
                        setUpdateStatus(downloaded);
                        if (downloaded.download.error || downloaded.download.phase === 'error') {
                          throw new Error(downloaded.download.error || i18nService.t('common:status.error'));
                        }
                        if (downloaded.download.phase === 'cancelled') return;
                        if (updateDownloadInProgress(downloaded) || !downloaded.staged || downloaded.staged.releaseTag !== releaseTag) {
                          return;
                        }
                        const isManual = manualStage(downloaded, isElectronRuntime());
                        const isReveal = downloaded.staged.applyMode === 'reveal-package';
                        notificationService.success(
                          i18nService.t(isManual
                            ? 'settings/application:updates.staged.githubTitle'
                            : 'settings/application:updates.messages.downloadComplete',
                          isManual ? { tag: releaseTag } : undefined),
                          {
                            title: i18nService.t('settings/application:updates.title'),
                            duration: 0,
                            actions: [
                              {
                                label: i18nService.t(
                                  isManual
                                    ? 'settings/application:updates.actions.openRelease'
                                    : isReveal
                                      ? 'common:file.reveal'
                                      : 'settings/application:updates.actions.restartAndApply',
                                ),
                                variant: 'primary',
                                onClick: () => {
                                  void (isManual
                                    ? openUpdateRelease(downloaded.repo, releaseTag)
                                    : appUpdateAPI.applyStagedAndRestart());
                                },
                              },
                            ],
                          },
                        );
                      }).catch((error) => {
                        notificationService.error(
                          i18nService.t('settings/application:updates.messages.downloadFailed', {
                            detail: error instanceof Error ? error.message : String(error),
                          }),
                        );
                      });
                    },
                  },
                ]
              : [{ label: i18nService.t('settings/application:updates.actions.openRelease'),
                  onClick: () => { void openUpdateRelease(checked.repo, releaseTag); } }],
          },
        );
        return;
      }

      notificationService.success(
        i18nService.t('settings/application:updates.messages.upToDate'),
        {
          title: i18nService.t('settings/application:updates.title'),
          duration: 4000,
        },
      );
    } catch (error) {
      notificationService.error(
        i18nService.t('settings/application:updates.messages.checkFailed', {
          detail: error instanceof Error ? error.message : String(error),
        }),
        {
          title: i18nService.t('settings/application:updates.title'),
        },
      );
    } finally {
      setCheckingUpdates(false);
    }
  }, [checkingUpdates, closeMenu, isDesktopRuntime]);

  const handleShowAbout = () => {
    closeMenu();
    window.dispatchEvent(new Event('nav:show-about'));
  };

  const handleFloatingMode = () => {
    closeMenu();
    enableToolbarMode();
  };

  const versionInfo = getVersionInfo();
  const rawVersion = resolveEffectiveVersion(
    versionInfo,
    nativeVersion,
    updateStatus?.currentVersion,
  ).replace(/^v/i, '');
  const versionMatch = /^(\d+\.\d+)(\..*)$/.exec(rawVersion);
  const versionMajorMinor = versionMatch ? versionMatch[1] : rawVersion;
  const versionPatch = versionMatch ? versionMatch[2] : '';
  const isDownloadingUpdate = Boolean(
    activeDownload && ['downloading', 'verifying', 'extracting'].includes(activeDownload.phase),
  );
  const downloadPercentLabel = isDownloadingUpdate && activeDownload?.phase === 'downloading'
    ? `${Math.round(activeDownload.percent ?? 0)}%`
    : null;
  const hasPendingUpdate = Boolean(updateStatus?.staged || updateStatus?.updateAvailable);
  const updateBadgeLabel = isDownloadingUpdate
    ? (downloadPercentLabel ?? '…')
    : updateStatus?.staged
      ? t('nav.settingsMenu.stagedUpdateBadge')
      : updateStatus?.updateAvailable
        ? t('nav.settingsMenu.updateAvailableBadge')
        : null;
  const checkUpdatesLabel = isDownloadingUpdate && activeDownload
    ? i18nService.t(`settings/application:updates.phases.${activeDownload.phase}`, {
        defaultValue: activeDownload.phase,
      })
    : checkingUpdates
      ? t('nav.settingsMenu.checkingUpdates')
      : t('nav.settingsMenu.checkForUpdates');

  return (
    <div className="openbitfun-nav-panel__footer" data-openbitfun-component="nav-panel" data-openbitfun-part="footer">
      <div className="openbitfun-nav-panel__footer-left" />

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
                  leading={<Icon name={settingsModule.icon} size="sm" aria-hidden="true" />}
                  onClick={handleOpenSettings}
                  data-testid="nav-settings-open-item"
                >
                  {t('nav.settingsMenu.openSettings')}
                </MenuItem>
                {isDesktopRuntime && (
                  <MenuItem
                    leading={(checkingUpdates || isDownloadingUpdate) ? (
                      <Icon glyph={LoaderCircle} size="sm" className="openbitfun-notification-btn__spinner" aria-hidden="true" />
                    ) : (
                      <Icon glyph={RefreshCw} size="sm" aria-hidden="true" />
                    )}
                    metadata={updateBadgeLabel ? (
                      <span className={isDownloadingUpdate ? 'openbitfun-notification-btn__menu-status' : 'openbitfun-notification-btn__menu-count'}>
                        {updateBadgeLabel}
                      </span>
                    ) : undefined}
                    disabled={checkingUpdates}
                    onClick={() => {
                      if (isDownloadingUpdate) {
                        closeMenu();
                        notificationService.toggleCenter(true);
                        return;
                      }
                      void handleCheckForUpdates();
                    }}
                    data-testid="nav-settings-check-updates-item"
                  >
                    {checkUpdatesLabel}
                  </MenuItem>
                )}
                <MenuItem
                  leading={<Icon name="info" size="sm" aria-hidden="true" />}
                  onClick={handleShowAbout}
                  data-testid="nav-settings-about-item"
                >
                  {t('nav.settingsMenu.about')}
                </MenuItem>
                <MenuSeparator />
                <button
                  type="button"
                  className="openbitfun-nav-panel__footer-menu-version"
                  onClick={handleShowAbout}
                  data-testid="nav-settings-version-item"
                  aria-label={`${t('about.versionLabel')} ${rawVersion}`}
                >
                  <span className="openbitfun-nav-panel__footer-menu-version-label">
                    {t('about.versionLabel')}
                  </span>
                  <span className="openbitfun-nav-panel__footer-menu-version-num">
                    {hasPendingUpdate && (
                      <span
                        className="openbitfun-nav-panel__footer-menu-version-dot"
                        aria-hidden="true"
                      />
                    )}
                    <span className="openbitfun-nav-panel__footer-menu-version-major">
                      {versionMajorMinor}
                    </span>
                    {versionPatch && (
                      <span className="openbitfun-nav-panel__footer-menu-version-patch">
                        {versionPatch}
                      </span>
                    )}
                  </span>
                </button>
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
