import en from '@/locales/en-US/settingsV2';
import cn from '@/locales/zh-CN/settingsV2';
import tw from '@/locales/zh-TW/settingsV2';

export type Label = keyof typeof en;
export const translations: Record<string, Record<Label, string>> = { 'en-US': en, 'zh-CN': cn, 'zh-TW': tw };
export function labels(language?: string) {
  return translations[language ?? ''] ?? en;
}
