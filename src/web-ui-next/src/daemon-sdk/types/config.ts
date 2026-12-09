export interface ConfigChangedEventPayload {
  path?: string | null;
  value?: unknown;
  reset?: boolean;
}

export interface I18nConfigSnapshot {
  currentLanguage: string;
  fallbackLanguage: string;
  supportedLanguages?: string[];
}

export interface GetConfigRequest {
  path: string;
  skipRetryOnNotFound?: boolean;
}

export interface SetConfigRequest {
  path: string;
  value: unknown;
}
