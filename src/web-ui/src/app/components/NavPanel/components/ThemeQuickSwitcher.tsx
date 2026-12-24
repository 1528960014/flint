import React, { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createOverlayPortal, Icon, IconButton, Tooltip } from '@openbitfun/ui';
import { Check, ChevronRight, Moon, Palette, SlidersHorizontal, Sparkles, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  PRISM_ACCENT_TONES,
  PRISM_ACCENT_TONE_SWATCHES,
  getBuiltinAppearanceSwatch,
  isPrismAppearanceId,
  useAppearance,
  usePrismPreferences,
  type AppearanceCatalogEntry,
} from '@/infrastructure/appearance';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { useAnchoredPopoverPosition } from '@/shared/utils/useAnchoredPopoverPosition';
import { activateProductAction } from '@/app/global-search/productActionActivator';
import './ThemeQuickSwitcher.scss';

function swatchStyle(id: string): CSSProperties | undefined {
  const swatch = getBuiltinAppearanceSwatch(id);
  if (!swatch) return undefined;
  return {
    '--swatch-sidebar': swatch.sidebar,
    '--swatch-canvas': swatch.canvas,
    '--swatch-surface': swatch.surface,
    '--swatch-accent': swatch.accent,
    '--swatch-text': swatch.text,
    '--swatch-border': swatch.border,
  } as CSSProperties;
}

const PrismMark: React.FC = () => (
  <svg
    className="openbitfun-theme-quick-switcher__prism-mark"
    width="13"
    height="13"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M12 3 2.5 19.5h19L12 3Z" />
    <path d="M12 3v16.5" opacity="0.5" />
  </svg>
);

export const ThemeQuickSwitcher: React.FC = () => {
  const { t } = useTranslation('settings/appearance');
  const { t: tApplication } = useTranslation('settings/application');
  const { appearances, selectedAppearanceId, select, initialized, status } = useAppearance();
  const {
    ambientAura,
    accentTone,
    setAmbientAura,
    setAccentTone,
  } = usePrismPreferences();
  const prismActive = isPrismAppearanceId(selectedAppearanceId);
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

  const handleBackdropDismiss = useCallback(() => {
    close();
  }, [close]);

  const handleLayerDismiss = useCallback((reason: 'escape-key' | 'pointer-outside' | 'programmatic') => {
    close({ restoreFocus: reason !== 'pointer-outside' });
  }, [close]);

  const toggle = useCallback(() => {
    if (open) {
      close();
    } else {
      setOpen(true);
    }
  }, [close, open]);

  const prismThemes = useMemo(
    () => appearances.filter(item => item.source === 'builtin' && isPrismAppearanceId(item.id)),
    [appearances],
  );

  const labelFor = useCallback((appearance: AppearanceCatalogEntry): string => {
    const presetId = appearance.id.replace(/^builtin\./, '');
    return tApplication(`appearance.presets.${presetId}.name`, { defaultValue: appearance.name });
  }, [tApplication]);

  const activePrismTheme = useMemo(
    () => prismThemes.find(item => item.id === selectedAppearanceId),
    [prismThemes, selectedAppearanceId],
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

    const isThemeCard = target.matches('[data-testid="quick-switch-theme-item"]');
    if (isThemeCard && ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const cards = Array.from(
        host.querySelectorAll<HTMLButtonElement>('[data-testid="quick-switch-theme-item"]:not(:disabled)'),
      );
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

    const isToneDot = target.matches('[data-testid="quick-switch-prism-accent-option"]');
    if (isToneDot && ['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) {
      const dots = Array.from(
        host.querySelectorAll<HTMLButtonElement>('[data-testid="quick-switch-prism-accent-option"]:not(:disabled)'),
      );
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
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={t('theme.quickSwitch')}
            data-testid="nav-theme-quick-switcher-popover"
            data-openbitfun-component="theme-quick-switcher"
            data-openbitfun-part="surface"
            className={`openbitfun-theme-quick-switcher${closing ? ' is-closing' : ''}`}
            onKeyDown={handlePopoverKeyDown}
            style={{
              top: `${layout?.top ?? 0}px`,
              left: `${layout?.left ?? 0}px`,
              visibility: layout ? 'visible' : 'hidden',
            }}
          >
            <div
              className="openbitfun-theme-quick-switcher__header"
              data-openbitfun-component="theme-quick-switcher"
              data-openbitfun-part="header"
            >
              <span className="openbitfun-theme-quick-switcher__title">
                <PrismMark />
                <span>{t('theme.prismGroupTitle')}</span>
              </span>
              {activePrismTheme && (
                <span
                  className="openbitfun-theme-quick-switcher__active-pill"
                  data-testid="quick-switch-active-theme-pill"
                >
                  {labelFor(activePrismTheme)}
                </span>
              )}
            </div>

            <div
              className="openbitfun-theme-quick-switcher__grid"
              data-openbitfun-component="theme-quick-switcher"
              data-openbitfun-part="grid"
              role="group"
              aria-label={t('theme.prismGroupTitle')}
            >
              {prismThemes.map(item => {
                const isSelected = selectedAppearanceId === item.id;
                const isDark = item.mode === 'dark';
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`openbitfun-theme-quick-switcher__card${isSelected ? ' is-selected' : ''}`}
                    style={swatchStyle(item.id)}
                    aria-pressed={isSelected}
                    disabled={busy}
                    data-testid="quick-switch-theme-item"
                    data-appearance-id={item.id}
                    onClick={() => void select(item.id)}
                  >
                    <span className="openbitfun-theme-quick-switcher__preview" aria-hidden="true">
                      <span className="openbitfun-theme-quick-switcher__preview-sidebar">
                        <span className="openbitfun-theme-quick-switcher__preview-nav is-active" />
                        <span className="openbitfun-theme-quick-switcher__preview-nav" />
                        <span className="openbitfun-theme-quick-switcher__preview-nav is-short" />
                      </span>
                      <span className="openbitfun-theme-quick-switcher__preview-main">
                        <span className="openbitfun-theme-quick-switcher__preview-lines">
                          <span className="openbitfun-theme-quick-switcher__preview-line is-wide" />
                          <span className="openbitfun-theme-quick-switcher__preview-line is-narrow" />
                        </span>
                        <span className="openbitfun-theme-quick-switcher__preview-composer">
                          <span className="openbitfun-theme-quick-switcher__preview-send" />
                        </span>
                      </span>
                    </span>
                    <span className="openbitfun-theme-quick-switcher__card-row">
                      <span className="openbitfun-theme-quick-switcher__card-name">{labelFor(item)}</span>
                      <span className="openbitfun-theme-quick-switcher__mode-badge" aria-hidden="true">
                        {isSelected ? (
                          <Icon glyph={Check} size="xs" aria-hidden="true" />
                        ) : (
                          <Icon glyph={isDark ? Moon : Sun} size="xs" aria-hidden="true" />
                        )}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>

            <div
              className={`openbitfun-theme-quick-switcher__optics${prismActive ? '' : ' is-inactive'}`}
              data-openbitfun-component="theme-quick-switcher"
              data-openbitfun-part="optics"
              data-testid="quick-switch-prism-optics"
              data-prism-active={prismActive ? 'true' : 'false'}
            >
              <div className="openbitfun-theme-quick-switcher__optics-row">
                <span className="openbitfun-theme-quick-switcher__optics-label">
                  <Icon
                    glyph={Sparkles}
                    size="xs"
                    className="openbitfun-theme-quick-switcher__optics-icon"
                    aria-hidden="true"
                  />
                  <span>{t('theme.ambientAura')}</span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={ambientAura}
                  aria-label={t('theme.ambientAura')}
                  className={`openbitfun-theme-quick-switcher__switch${ambientAura ? ' is-checked' : ''}`}
                  data-testid="quick-switch-prism-aura-toggle"
                  onClick={() => setAmbientAura(!ambientAura)}
                >
                  <span className="openbitfun-theme-quick-switcher__switch-thumb" aria-hidden="true" />
                </button>
              </div>

              <div className="openbitfun-theme-quick-switcher__optics-divider" />

              <div className="openbitfun-theme-quick-switcher__optics-row">
                <span className="openbitfun-theme-quick-switcher__optics-label">
                  <span>{t('theme.accentTone')}</span>
                </span>
                <div
                  className="openbitfun-theme-quick-switcher__tone-dots"
                  role="group"
                  aria-label={t('theme.accentTone')}
                >
                  {PRISM_ACCENT_TONES.map(tone => {
                    const isSelected = accentTone === tone;
                    const toneLabel = t(`theme.accentTones.${tone}`);
                    return (
                      <button
                        key={tone}
                        type="button"
                        className={`openbitfun-theme-quick-switcher__tone-dot-btn${isSelected ? ' is-selected' : ''}`}
                        style={{ '--tone-swatch': PRISM_ACCENT_TONE_SWATCHES[tone] } as CSSProperties}
                        title={toneLabel}
                        aria-label={toneLabel}
                        aria-pressed={isSelected}
                        data-testid="quick-switch-prism-accent-option"
                        data-accent-tone={tone}
                        onClick={() => setAccentTone(tone)}
                      />
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="openbitfun-theme-quick-switcher__divider" />

            <button
              type="button"
              className="openbitfun-theme-quick-switcher__footer-btn"
              data-openbitfun-component="theme-quick-switcher"
              data-openbitfun-part="footer"
              onClick={handleOpenSettings}
              data-testid="quick-switch-open-settings"
            >
              <span className="openbitfun-theme-quick-switcher__footer-left">
                <Icon glyph={SlidersHorizontal} size="xs" aria-hidden="true" />
                <span>{t('theme.quickSwitchMore')}</span>
              </span>
              <span className="openbitfun-theme-quick-switcher__footer-chevron" aria-hidden="true">
                <Icon glyph={ChevronRight} size="xs" aria-hidden="true" />
              </span>
            </button>
          </div>
        </>,
        getAppearanceOverlayHost(),
        null,
        { open: !closing, ownerRef: triggerRef, surfaceRef: popoverRef, onDismiss: handleLayerDismiss },
      )}
    </div>
  );
};

export default ThemeQuickSwitcher;
