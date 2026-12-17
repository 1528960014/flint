import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { OverlayLayer, type OverlayDismissReason } from '@openbitfun/ui';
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

// The overlay stack owns nested-overlay ordering: a registered inner popup is
// always the top dismissible, so Escape and pointer-outside reach the settings
// surface only when nothing above it is open. Only genuinely consumed Escapes
// (IME, modifiers, unsaved-draft guard, search-field clearing) stay local.
function isEscapeConsumedByInnerControl(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return true;
  if (event.isComposing || event.keyCode === 229) return true;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return true;
  if (getSettingsDraftSnapshot().pendingNavigation !== null) return true;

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

  // Capture-phase guard: consumed Escapes never surface to the overlay stack.
  useEffect(() => {
    if (!isOpen) return;

    const guardConsumedEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (isEscapeConsumedByInnerControl(event)) event.preventDefault();
    };

    window.addEventListener('keydown', guardConsumedEscape, true);
    return () => window.removeEventListener('keydown', guardConsumedEscape, true);
  }, [isOpen]);

  const handleDismiss = (_reason: OverlayDismissReason) => {
    if (getSettingsDraftSnapshot().pendingNavigation !== null) return;
    onClose();
  };

  if (!isOpen) return null;

  // The Dialog paradigm from the design system: the settings surface becomes a
  // real modal layer, so the stack owns Escape/pointer-outside ordering (nested
  // popups always dismiss first), traps and restores focus, and global
  // hasOverlayLayers() routers see it. `OverlayLayer` stays inline so sibling
  // workspace subtrees remain cleanly coordinated with WorkspaceBody's own
  // `inert` lifecycle (WorkspaceBody intentionally does NOT put `inert` on
  // navArea/sceneArea for settings in JSX, so `OverlayLayerStack.reconcileInert`
  // snapshots `previous.inert = false` and restores interactivity cleanly on close).
  return (
    <OverlayLayer
      open
      modal
      surfaceRef={surfaceRef}
      dismissOnEscape
      dismissOnPointerOutside
      onDismiss={handleDismiss}
    >
    <div
      className="openbitfun-settings-modal"
      role="presentation"
      data-testid="settings-modal-overlay"
      data-openbitfun-scene="settings"
      data-openbitfun-part="modalOverlay"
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
    </OverlayLayer>
  );
};

export default SettingsModalOverlay;
