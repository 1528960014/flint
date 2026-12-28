import { Switch } from '@openbitfun/ui';
import type { CSSProperties } from 'react';
import {
  PRISM_ACCENT_TONES,
  PRISM_ACCENT_TONE_SWATCHES,
  usePrismPreferences,
} from '@/infrastructure/appearance';
import { useI18n } from '@/infrastructure/i18n';
import { SettingsRow } from '../primitives';

/**
 * 标准 v2 SettingsRow 外观光学微调控件（氛围光晕 / 减弱毛玻璃 / 强调色），
 * 统一持久化并对所有官方内置主题自然生效，不再按主题前缀隐藏。
 */
export function PrismTuningRows() {
  const { t } = useI18n('settings/appearance');
  const {
    ambientAura,
    accentTone,
    reducedBlur,
    setAmbientAura,
    setAccentTone,
    setReducedBlur,
  } = usePrismPreferences();

  return (
    <>
      <SettingsRow
        id="appearance.prism.ambientAura"
        title={t('theme.ambientAura')}
        description={t('theme.ambientAuraHint')}
        width="switch"
      >
        <Switch
          aria-label={t('theme.ambientAura')}
          checked={ambientAura}
          data-testid="prism-ambient-aura-toggle"
          onChange={e => setAmbientAura(e.target.checked)}
        />
      </SettingsRow>

      <SettingsRow
        id="appearance.prism.reducedBlur"
        title={t('theme.reducedBlur')}
        description={t('theme.reducedBlurHint')}
        width="switch"
      >
        <Switch
          aria-label={t('theme.reducedBlur')}
          checked={reducedBlur}
          data-testid="prism-reduced-blur-toggle"
          onChange={e => setReducedBlur(e.target.checked)}
        />
      </SettingsRow>

      <SettingsRow
        id="appearance.prism.accentTone"
        title={t('theme.accentTone')}
        width="block"
      >
        <div className="flint-prism-tones" role="group" aria-label={t('theme.accentTone')}>
          {PRISM_ACCENT_TONES.map(tone => {
            const selected = accentTone === tone;
            return (
              <button
                key={tone}
                type="button"
                className={`flint-prism-tone${selected ? ' is-selected' : ''}`}
                aria-pressed={selected}
                data-testid="prism-accent-tone-option"
                data-accent-tone={tone}
                onClick={() => setAccentTone(tone)}
              >
                <span
                  className="flint-prism-tone__dot"
                  style={{ '--tone-swatch': PRISM_ACCENT_TONE_SWATCHES[tone] } as CSSProperties}
                  aria-hidden="true"
                />
                <span>{t(`theme.accentTones.${tone}`)}</span>
              </button>
            );
          })}
        </div>
      </SettingsRow>
    </>
  );
}
