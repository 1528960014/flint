/** Local labels for settings controls not yet in the shared locale bundles. */
export function settingsCopy(language: string | undefined, en: string, cn: string, tw: string): string {
  if (!language?.startsWith('zh')) return en;
  return /(?:TW|HK|Hant)/i.test(language) ? tw : cn;
}
