import React, { useCallback, useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { getSettingsDraftSnapshot } from '@/infrastructure/config/settingsDraftRegistry';
import SettingsNav from './SettingsNav';
import SettingsScene from './SettingsScene';
import { preloadSettingsShell } from './settingsRegistry';
import './SettingsModalOverlay.scss';

export interface SettingsModalOverlayProps {
  isOpen: boolean;
  onClose: () => void;
}

const NESTED_OVERLAY_SELECTOR = [
  '[role="alertdialog"]',
  '[role="dialog"]:not([data-testid="settings-modal-dialog"])',
  '[data-openbitfun-component="select-popup"]',
  '[data-openbitfun-component="menu"][data-openbitfun-part="root"]',
  '[data-openbitfun-component="popover"][data-openbitfun-part="surface"]',
  '[data-openbitfun-component="dialog"][data-openbitfun-part="surface"]',
].join(', ');

function isEscapeConsumedByInnerControl(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return true;
  if (event.isComposing || event.keyCode === 229) return true;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return true;
  if (getSettingsDraftSnapshot().pendingNavigation !== null) return true;
  if (document.querySelector(NESTED_OVERLAY_SELECTOR)) return true;

  const target = event.target instanceof HTMLElement ? event.target : null;
  if (!target) return false;
  if (target.closest('[data-openbitfun-component="search-field"]')) return true;
  if (target instanceof HTMLInputElement && target.type === 'search') return true;
  if (target.getAttribute('role') === 'combobox' && target.getAttribute('aria-expanded') === 'true') {
    return true;
  }
  return false;
}

const SettingsModalOverlay: React.FC<SettingsModalOverlayProps> = ({ isOpen, onClose }) => {
  const { t } = useTranslation('settings');
  const { t: tCommon } = useI18n('common');
  const surfaceRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    void preloadSettingsShell().catch(() => undefined);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isEscapeConsumedByInnerControl(event)) return;
      event.preventDefault();
      onClose();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const handleBackdropMouseDown = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (getSettingsDraftSnapshot().pendingNavigation !== null) return;
    if (document.querySelector(NESTED_OVERLAY_SELECTOR)) return;
    onClose();
  }, [onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="openbitfun-settings-modal"
      role="presentation"
      data-testid="settings-modal-overlay"
      data-openbitfun-scene="settings"
      data-openbitfun-part="modalOverlay"
      onMouseDown={handleBackdropMouseDown}
    >
      <div
        ref={surfaceRef}
        className="openbitfun-settings-modal__surface"
        role="dialog"
        aria-modal="true"
        aria-label={t('shared:features.settings')}
        data-testid="settings-modal-dialog"
        data-openbitfun-scene="settings"
        data-openbitfun-part="modalSurface"
      >
        <div
          className="openbitfun-settings-modal__sidebar"
          data-testid="settings-modal-sidebar"
          data-openbitfun-scene="settings"
          data-openbitfun-part="modalSidebar"
        >
          <SettingsNav />
        </div>
        <div
          className="openbitfun-settings-modal__body"
          data-testid="settings-modal-body"
          data-openbitfun-scene="settings"
          data-openbitfun-part="modalBody"
        >
          <button
            type="button"
            className="openbitfun-settings-modal__close"
            data-testid="settings-modal-close"
            data-openbitfun-scene="settings"
            data-openbitfun-part="modalClose"
            aria-label={tCommon('actions.close')}
            onClick={onClose}
          >
            <kbd className="openbitfun-settings-modal__close-hint" aria-hidden="true">Esc</kbd>
            <span className="openbitfun-settings-modal__close-icon" aria-hidden="true">
              <X size={14} strokeWidth={1.85} />
            </span>
          </button>
          <SettingsScene isActive={isOpen} />
        </div>
      </div>
    </div>
  );
};

export default SettingsModalOverlay;
