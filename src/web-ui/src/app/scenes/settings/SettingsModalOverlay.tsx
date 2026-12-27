import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, Menu, X } from 'lucide-react';
import { OverlayLayer, type OverlayDismissReason } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { getSettingsDraftSnapshot } from '@/infrastructure/config/settingsDraftRegistry';
import { compose } from './catalog/pagesComposer';
import { settingsCopy } from './pages/shared/settingsCopy';
import SettingsNav from './SettingsNav';
import SettingsScene from './SettingsScene';
import { preloadSettingsShell } from './settingsRegistry';
import { useSettingsStore } from './settingsStore';
import { isSubPageRoute, popSubPage } from './v2/subPageStack';
import './SettingsModalOverlay.scss';

export interface SettingsModalOverlayProps {
  isOpen: boolean;
  onClose: () => void;
}

// The overlay stack owns nested-overlay ordering: a registered inner popup is
// always the top dismissible, so Escape and pointer-outside reach the settings
// surface only when nothing above it is open. Only genuinely consumed Escapes
// (IME, modifiers, and non-empty plain search inputs) stay local.
function isEscapeConsumedByInnerControl(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return true;
  if (event.isComposing || event.keyCode === 229) return true;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return true;

  const target = event.target instanceof HTMLElement ? event.target : null;
  if (!target) return false;
  // Expanded combobox/multiselect search fields let the overlay stack close the popup.
  if (target.getAttribute('role') === 'combobox' && target.getAttribute('aria-expanded') === 'true') {
    return false;
  }
  const searchContainer = target.closest('[data-openbitfun-component="search-field"]');
  const isSearchField = Boolean(searchContainer) || (target instanceof HTMLInputElement && target.type === 'search');
  if (isSearchField) {
    const input = target instanceof HTMLInputElement
      ? target
      : searchContainer?.querySelector<HTMLInputElement>('input');
    return Boolean(input && input.value.length > 0);
  }
  return false;
}

const SettingsModalOverlay: React.FC<SettingsModalOverlayProps> = ({ isOpen, onClose }) => {
  const { t, i18n } = useTranslation('settings');
  const { t: tCommon } = useI18n('common');
  const surfaceRef = useRef<HTMLDivElement>(null);
  const directoryRef = useRef<HTMLButtonElement>(null);
  const [directory, setDirectory] = useState(false);
  const focusSearch = useCallback(() => {
    const search = surfaceRef.current?.querySelector<HTMLInputElement>('.openbitfun-settings-modal__sidebar input');
    search?.focus();
    search?.select();
  }, []);
  const showDirectory = useCallback(() => {
    if (!directory && window.matchMedia?.('(max-width: 760px)').matches) setDirectory(true);
    else focusSearch();
  }, [directory, focusSearch]);
  // Focus after the directory is visible, without queuing a frame that could
  // steal focus back after a quick Escape or a section navigation.
  useLayoutEffect(() => {
    if (isOpen && directory) focusSearch();
  }, [directory, focusSearch, isOpen]);
  const showDetail = useCallback(() => {
    if (!directory) return;
    setDirectory(false);
    directoryRef.current?.focus();
  }, [directory]);
  useEffect(() => {
    if (!isOpen) setDirectory(false);
    const narrow = window.matchMedia?.('(max-width: 760px)');
    const reset = () => setDirectory(false);
    narrow?.addEventListener?.('change', reset);
    return () => narrow?.removeEventListener?.('change', reset);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    void preloadSettingsShell().catch(() => undefined);
  }, [isOpen]);

  // Capture-phase guard: consumed Escapes never surface to the overlay stack.
  useEffect(() => {
    if (!isOpen) return;

    const guardConsumedEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const target = event.target;
      if (directory && target instanceof HTMLInputElement && !target.value && !event.isComposing
        && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
        && target.closest('.openbitfun-settings-modal__sidebar') && !getSettingsDraftSnapshot().pendingNavigation) {
        event.preventDefault();
        event.stopPropagation();
        showDetail();
      } else if (isEscapeConsumedByInnerControl(event)) event.preventDefault();
    };

    window.addEventListener('keydown', guardConsumedEscape, true);
    return () => window.removeEventListener('keydown', guardConsumedEscape, true);
  }, [directory, isOpen, showDetail]);

  const handleDismiss = (reason: OverlayDismissReason) => {
    if (getSettingsDraftSnapshot().pendingNavigation !== null) return;
    if (directory) {
      showDetail();
      return;
    }
    if (reason === 'escape-key') {
      const state = useSettingsStore.getState();
      const route = compose({
        pageId: state.activePageId,
        sectionId: state.activeSectionId ?? undefined,
        viewId: state.activeViewId ?? undefined,
      }, state.location);
      if (isSubPageRoute(route)) {
        popSubPage(route);
        return;
      }
    }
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
        data-directory={directory}
        data-testid="settings-modal-dialog"
        data-openbitfun-scene="settings"
        data-openbitfun-part="modalSurface"
      >
        <div
          className="openbitfun-settings-modal__sidebar"
          id="settings-modal-sidebar"
          data-testid="settings-modal-sidebar"
          data-openbitfun-scene="settings"
          data-openbitfun-part="modalSidebar"
        >
          <SettingsNav revealSearch={showDirectory} onNavigate={showDetail} inlineResults={directory} />
        </div>
        <div
          className="openbitfun-settings-modal__body"
          data-testid="settings-modal-body"
          data-openbitfun-scene="settings"
          data-openbitfun-part="modalBody"
        >
          <button
            type="button"
            ref={directoryRef}
            className="openbitfun-settings-modal__directory"
            aria-expanded={directory}
            aria-controls="settings-modal-sidebar"
            onClick={directory ? showDetail : showDirectory}
          >
            {directory ? <ChevronLeft size={16} /> : <Menu size={16} />}
            {directory ? settingsCopy(i18n?.language, 'Back', '返回', '返回')
              : settingsCopy(i18n?.language, 'All settings', '设置目录', '設定目錄')}
          </button>
          <button
            type="button"
            className="openbitfun-settings-modal__close"
            data-testid="settings-modal-close"
            data-openbitfun-scene="settings"
            data-openbitfun-part="modalClose"
            aria-label={tCommon('actions.close')}
            onClick={() => { if (!getSettingsDraftSnapshot().pendingNavigation) onClose(); }}
          >
            <kbd className="openbitfun-settings-modal__close-hint" aria-hidden="true">Esc</kbd>
            <span className="openbitfun-settings-modal__close-icon" aria-hidden="true">
              <X size={14} strokeWidth={1.85} />
            </span>
          </button>
          <SettingsScene isActive={isOpen} showSearchResults={!directory} />
        </div>
      </div>
    </div>
    </OverlayLayer>
  );
};

export default SettingsModalOverlay;
