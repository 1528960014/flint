import React, { type CSSProperties } from 'react';
import { Icon } from '@openbitfun/ui';
import { Check, ChevronRight, Monitor, Moon, SlidersHorizontal, Sparkles, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  PRISM_ACCENT_TONES,
  PRISM_ACCENT_TONE_SWATCHES,
  SYSTEM_APPEARANCE_ID,
  getBuiltinAppearanceSwatch,
  type AppearanceCatalogEntry,
  type PrismAccentTone,
  type PrismTemperature,
} from '@/infrastructure/appearance';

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

export interface ThemeQuickSwitcherPopoverProps {
  popoverRef: React.RefObject<HTMLDivElement>;
  closing: boolean;
  top: number;
  left: number;
  visible: boolean;
  busy: boolean;
  selectedAppearanceId: string;
  resolvedAppearanceId: string | null;
  prismThemes: readonly AppearanceCatalogEntry[];
  activeTheme?: AppearanceCatalogEntry;
  ambientAura: boolean;
  accentTone: PrismAccentTone;
  preferredTemperature: PrismTemperature;
  labelFor: (entry: AppearanceCatalogEntry) => string;
  onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  onSelectTheme: (id: string) => void;
  onToggleAmbientAura: (enabled: boolean) => void;
  onSelectAccentTone: (tone: PrismAccentTone) => void;
  onSelectTemperature: (temperature: PrismTemperature) => void;
  onOpenSettings: () => void;
}

export const ThemeQuickSwitcherPopover: React.FC<ThemeQuickSwitcherPopoverProps> = ({
  popoverRef,
  closing,
  top,
  left,
  visible,
  busy,
  selectedAppearanceId,
  resolvedAppearanceId,
  prismThemes,
  activeTheme,
  ambientAura,
  accentTone,
  preferredTemperature,
  labelFor,
  onKeyDown,
  onSelectTheme,
  onToggleAmbientAura,
  onSelectAccentTone,
  onSelectTemperature,
  onOpenSettings,
}) => {
  const { t } = useTranslation('settings/appearance');
  const { t: tApplication } = useTranslation('settings/application');
  const followingSystem = selectedAppearanceId === SYSTEM_APPEARANCE_ID;

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={t('theme.quickSwitch')}
      data-testid="nav-theme-quick-switcher-popover"
      data-openbitfun-component="theme-quick-switcher"
      data-openbitfun-part="surface"
      className={`openbitfun-theme-quick-switcher${closing ? ' is-closing' : ''}`}
      onKeyDown={onKeyDown}
      style={{
        top: `${top}px`,
        left: `${left}px`,
        visibility: visible ? 'visible' : 'hidden',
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
        {activeTheme && (
          <span
            className="openbitfun-theme-quick-switcher__active-pill"
            data-testid="quick-switch-active-theme-pill"
          >
            {labelFor(activeTheme)}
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
          const isSelected = followingSystem
            ? resolvedAppearanceId === item.id
            : selectedAppearanceId === item.id;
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
              onClick={() => onSelectTheme(item.id)}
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
        className="openbitfun-theme-quick-switcher__optics"
        data-openbitfun-component="theme-quick-switcher"
        data-openbitfun-part="optics"
        data-testid="quick-switch-prism-optics"
        data-prism-active="true"
      >
        <div className="openbitfun-theme-quick-switcher__optics-row">
          <span className="openbitfun-theme-quick-switcher__optics-label">
            <Icon glyph={Monitor} size="xs" className="openbitfun-theme-quick-switcher__optics-icon" aria-hidden="true" />
            <span>{tApplication('appearance.systemAppearance')}</span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={followingSystem}
            aria-label={tApplication('appearance.systemAppearance')}
            className={`openbitfun-theme-quick-switcher__switch${followingSystem ? ' is-checked' : ''}`}
            data-testid="quick-switch-system-toggle"
            disabled={busy}
            onClick={() => onSelectTheme(
              followingSystem ? (resolvedAppearanceId ?? prismThemes[0]?.id ?? SYSTEM_APPEARANCE_ID) : SYSTEM_APPEARANCE_ID,
            )}
          >
            <span className="openbitfun-theme-quick-switcher__switch-thumb" aria-hidden="true" />
          </button>
        </div>

        {followingSystem && (
          <div
            className="openbitfun-theme-quick-switcher__optics-row openbitfun-theme-quick-switcher__temp-row"
            role="group"
            aria-label={t('theme.systemPairLabel')}
            data-testid="quick-switch-temperature-group"
          >
            {(['cool', 'warm'] as const).map(temp => {
              const selected = preferredTemperature === temp;
              return (
                <button
                  key={temp}
                  type="button"
                  className={`openbitfun-theme-quick-switcher__temp-btn${selected ? ' is-selected' : ''}`}
                  aria-pressed={selected}
                  data-testid="quick-switch-temperature-option"
                  data-temperature={temp}
                  onClick={() => onSelectTemperature(temp)}
                >
                  {t(`theme.systemPairsShort.${temp}`)}
                </button>
              );
            })}
          </div>
        )}

        <div className="openbitfun-theme-quick-switcher__optics-divider" />

        <div className="openbitfun-theme-quick-switcher__optics-row">
          <span className="openbitfun-theme-quick-switcher__optics-label">
            <Icon glyph={Sparkles} size="xs" className="openbitfun-theme-quick-switcher__optics-icon" aria-hidden="true" />
            <span>{t('theme.ambientAura')}</span>
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={ambientAura}
            aria-label={t('theme.ambientAura')}
            className={`openbitfun-theme-quick-switcher__switch${ambientAura ? ' is-checked' : ''}`}
            data-testid="quick-switch-prism-aura-toggle"
            onClick={() => onToggleAmbientAura(!ambientAura)}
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
                  onClick={() => onSelectAccentTone(tone)}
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
        onClick={onOpenSettings}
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
  );
};
