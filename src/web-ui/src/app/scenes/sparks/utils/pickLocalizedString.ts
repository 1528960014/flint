/**
 * Pick the best-matching localized string for a Spark meta field.
 *
 * Resolution order:
 *   0. `meta.display_name` (user rename override, `name` only)
 *   1. `meta.i18n.locales[currentLanguage].<field>` (exact match)
 *   2. Chinese variants fall back to `zh-CN`
 *   3. `meta.i18n.locales['en-US'].<field>`         (universal fallback)
 *   4. The top-level `meta.<field>` value           (author default / legacy apps)
 *
 * Apps without an `i18n` block (legacy or user-authored) keep working transparently.
 */

import type { SparkMeta, SparkLocaleStrings } from '@/infrastructure/api/service-api/SparkAPI';
import { getLocaleFallbackChain } from '@/infrastructure/i18n/presets';

function getFallbackChain(currentLanguage: string): string[] {
  return getLocaleFallbackChain(currentLanguage);
}

type LocalizableStringField = 'name' | 'description';

export function pickLocalizedString(
  meta: Pick<SparkMeta, LocalizableStringField | 'i18n'> & Partial<Pick<SparkMeta, 'display_name'>>,
  currentLanguage: string,
  field: LocalizableStringField,
): string {
  if (field === 'name') {
    const override = meta.display_name?.trim();
    if (override) return override;
  }
  const fromCurrent = meta.i18n?.locales?.[currentLanguage]?.[field];
  if (fromCurrent) return fromCurrent;

  for (const fallbackLang of getFallbackChain(currentLanguage)) {
    if (fallbackLang === currentLanguage) continue;
    const v = meta.i18n?.locales?.[fallbackLang]?.[field];
    if (v) return v;
  }

  return meta[field] ?? '';
}

/** The author / localized name, ignoring any user rename override. */
export function pickDefaultMiniAppName(
  meta: Pick<SparkMeta, 'name' | 'description' | 'i18n'>,
  currentLanguage: string,
): string {
  return pickLocalizedString({ ...meta, display_name: undefined }, currentLanguage, 'name');
}

export function pickLocalizedTags(
  meta: Pick<SparkMeta, 'tags' | 'i18n'>,
  currentLanguage: string,
): string[] {
  const fromCurrent = meta.i18n?.locales?.[currentLanguage]?.tags;
  if (fromCurrent && fromCurrent.length) return fromCurrent;

  for (const fallbackLang of getFallbackChain(currentLanguage)) {
    if (fallbackLang === currentLanguage) continue;
    const v = meta.i18n?.locales?.[fallbackLang]?.tags;
    if (v && v.length) return v;
  }

  return meta.tags ?? [];
}

/** Convenience: project all localizable fields at once. */
export function pickLocalizedMeta(
  meta: SparkMeta,
  currentLanguage: string,
): SparkLocaleStrings & { name: string; description: string; tags: string[] } {
  return {
    name: pickLocalizedString(meta, currentLanguage, 'name'),
    description: pickLocalizedString(meta, currentLanguage, 'description'),
    tags: pickLocalizedTags(meta, currentLanguage),
  };
}
