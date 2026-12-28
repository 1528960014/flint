import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createOverlayPortal, Icon, IconButton, Tooltip } from '@openbitfun/ui';
import { Palette } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  SYSTEM_APPEARANCE_ID,
  isPrismAppearanceId,
  useAppearance,
  usePrismPreferences,
  type AppearanceCatalogEntry,
} from '@/infrastructure/appearance';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useAnchoredPopoverPosition } from '@/shared/utils/useAnchoredPopoverPosition';
import { activateProductAction } from '@/app/global-search/productActionActivator';
import { ThemeQuickSwitcherPopover } from './ThemeQuickSwitcherPopover';
import './ThemeQuickSwitcher.scss';

export const ThemeQuickSwitcher: React.FC = () => {
  const { t } = useTranslation('settings/appearance');
  const { t: tApplication } = useTranslation('settings/application');
  const {
    appearances,
    selectedAppearanceId,
    resolvedAppearanceId,
    select,
    initialized,
    status,
  } = useAppearance();
  const {
    ambientAura,
    accentTone,
    preferredTemperature,
    setAmbientAura,
    setAccentTone,
    setPreferredTemperature,
  } = usePrismPreferences();
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const layout = useAnchoredPopoverPosition({
    open,
    anchorRef: triggerRef,
    popoverRef,
    preferredPlacement: 'top',
    alignment: 'end',
    gap: 6,
  });

  const close = useCallback((options?: { restoreFocus?: boolean }) => {
    if (options?.restoreFocus) {
      triggerRef.current?.focus();
    }
    setClosing(true);
  }, []);

  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => {
      setOpen(false);
      setClosing(false);
    }, 110);
    return () => window.clearTimeout(timer);
  }, [closing]);

  const handleBackdropDismiss = useCallback(() => close(), [close]);
  const handleLayerDismiss = useCallback((reason: 'escape-key' | 'pointer-outside' | 'programmatic') => {
    close({ restoreFocus: reason !== 'pointer-outside' });
  }, [close]);

  const toggle = useCallback(() => {
    if (open) close();
    else setOpen(true);
  }, [close, open]);

  const prismThemes = useMemo(
    () => appearances.filter(item => item.source === 'builtin' && isPrismAppearanceId(item.id)),
    [appearances],
  );

  const labelFor = useCallback((appearance: AppearanceCatalogEntry): string => {
    const presetId = appearance.id.replace(/^builtin\./, '');
    return tApplication(`appearance.presets.${presetId}.name`, { defaultValue: appearance.name });
  }, [tApplication]);

  const effectiveId = selectedAppearanceId === SYSTEM_APPEARANCE_ID
    ? resolvedAppearanceId
    : selectedAppearanceId;
  const activeTheme = useMemo(
    () => prismThemes.find(item => item.id === effectiveId),
    [effectiveId, prismThemes],
  );

  const busy = !initialized || status === 'applying';

  useEffect(() => {
    if (!open || closing) return;
    const rafId = window.requestAnimationFrame(() => {
      const host = popoverRef.current;
      if (!host) return;
      const preferred =
        host.querySelector<HTMLButtonElement>('[data-testid="quick-switch-theme-item"].is-selected:not(:disabled)')
        ?? host.querySelector<HTMLButtonElement>('[data-testid="quick-switch-theme-item"]:not(:disabled)');
      preferred?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [closing, open]);

  const handlePopoverKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close({ restoreFocus: true });
      return;
    }

    const host = popoverRef.current;
    if (!host) return;

    if (event.key === 'Tab') {
      const focusables = Array.from(
        host.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(el => {
        if (el.getAttribute('aria-hidden') === 'true' || el.hidden) return false;
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
      });
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (event.shiftKey) {
        if (!active || active === first || !host.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !host.contains(active)) {
        event.preventDefault();
        first.focus();
      }
      return;
    }

    const target = event.target instanceof HTMLElement ? event.target : null;
    if (!target) return;

    if (target.matches('[data-testid="quick-switch-theme-item"]')
      && ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const cards = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="quick-switch-theme-item"]:not(:disabled)'));
      const index = cards.indexOf(target as HTMLButtonElement);
      if (index !== -1 && cards.length > 0) {
        event.preventDefault();
        let nextIndex = index;
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % cards.length;
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + cards.length) % cards.length;
        else if (event.key === 'ArrowDown') nextIndex = (index + 2) % cards.length;
        else if (event.key === 'ArrowUp') nextIndex = (index - 2 + cards.length) % cards.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = cards.length - 1;
        cards[nextIndex]?.focus();
      }
      return;
    }

    if (target.matches('[data-testid="quick-switch-prism-accent-option"]')
      && ['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) {
      const dots = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="quick-switch-prism-accent-option"]:not(:disabled)'));
      const index = dots.indexOf(target as HTMLButtonElement);
      if (index !== -1 && dots.length > 0) {
        event.preventDefault();
        let nextIndex = index;
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % dots.length;
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + dots.length) % dots.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = dots.length - 1;
        dots[nextIndex]?.focus();
      }
    }
  }, [close]);

  const handleOpenSettings = useCallback(() => {
    close();
    void import('@/app/scenes/settings/settingsStore').then(({ useSettingsStore }) => {
      useSettingsStore.getState().openPage('application.appearance');
    });
    void activateProductAction('settings.open');
  }, [close]);

  return (
    <div className="openbitfun-nav-panel__footer-menu-wrap">
      <Tooltip content={t('theme.quickSwitch')} placement="top" followCursor disabled={open}>
        <IconButton
          ref={triggerRef}
          className={`openbitfun-nav-panel__footer-btn openbitfun-nav-panel__footer-btn--icon${open ? ' is-active' : ''}`}
          aria-label={t('theme.quickSwitch')}
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={toggle}
          data-testid="nav-footer-theme-switcher"
          data-openbitfun-component="nav-panel"
          data-openbitfun-part="themeSwitcher"
          data-openbitfun-state={open ? 'open' : undefined}
          icon={<Icon glyph={Palette} size="sm" aria-hidden="true" />}
          size="sm"
          variant="quiet"
        />
      </Tooltip>

      {open && createOverlayPortal(
        <>
          <div
            className="openbitfun-nav-panel__footer-backdrop"
            onClick={handleBackdropDismiss}
          />
          <ThemeQuickSwitcherPopover
            popoverRef={popoverRef}
            closing={closing}
            top={layout?.top ?? 0}
            left={layout?.left ?? 0}
            visible={Boolean(layout)}
            busy={busy}
            selectedAppearanceId={selectedAppearanceId}
            resolvedAppearanceId={resolvedAppearanceId}
            prismThemes={prismThemes}
            activeTheme={activeTheme}
            ambientAura={ambientAura}
            accentTone={accentTone}
            preferredTemperature={preferredTemperature}
            labelFor={labelFor}
            onKeyDown={handlePopoverKeyDown}
            onSelectTheme={id => void select(id)}
            onToggleAmbientAura={setAmbientAura}
            onSelectAccentTone={setAccentTone}
            onSelectTemperature={setPreferredTemperature}
            onOpenSettings={handleOpenSettings}
          />
        </>,
        getAppearanceOverlayHost(),
        null,
        { open: !closing, ownerRef: triggerRef, surfaceRef: popoverRef, onDismiss: handleLayerDismiss },
      )}
    </div>
  );
};

export default ThemeQuickSwitcher;
