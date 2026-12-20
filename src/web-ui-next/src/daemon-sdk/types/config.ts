export interface ConfigChangedEventPayload {
  path?: string | null;
  value?: unknown;
  reset?: boolean;
}

export interface I18nConfigSnapshot {
  currentLanguage: string;
  fallbackLanguage: string;
  autoDetect: boolean;
}

export interface GetConfigRequest {
  path: string;
  skipRetryOnNotFound?: boolean;
}

export interface SetConfigRequest {
  path: string;
  value: unknown;
  expectedModels?: unknown[];
}
