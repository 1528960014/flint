import en from '@/locales/en-US/settingsV2';
import cn from '@/locales/zh-CN/settingsV2';
import tw from '@/locales/zh-TW/settingsV2';

export type Label = keyof typeof en;
export const translations: Record<string, Record<Label, string>> = { 'en-US': en, 'zh-CN': cn, 'zh-TW': tw };
export function labels(language?: string) {
  const raw = (language ?? '').trim();
  if (raw in translations) return translations[raw];
  const lower = raw.toLowerCase();
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-mo') || lower.startsWith('zh-hant')) {
    return tw;
  }
  if (lower.startsWith('zh')) return cn;
  if (lower.startsWith('en')) return en;
  return en;
}
