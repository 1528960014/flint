export type AntigravityTranslate = (key: string, options?: Record<string, unknown>) => string;

const ERROR_KEYS: Record<string, string> = {
  'antigravity.desktop_only': 'antigravity.errors.desktopOnly',
  'antigravity.backend_unavailable': 'antigravity.errors.backendUnavailable',
  'antigravity.cli_missing': 'antigravity.errors.cliMissing',
  'antigravity.account_not_found': 'antigravity.errors.accountNotFound',
  'antigravity.account_in_use': 'antigravity.errors.accountInUse',
  'antigravity.switch_unverified': 'antigravity.errors.switchUnverified',
  'antigravity.flow_not_found': 'antigravity.errors.flowNotFound',
  'antigravity.flow_in_progress': 'antigravity.errors.flowInProgress',
  'antigravity.code_rejected': 'antigravity.errors.codeRejected',
  'antigravity.expired': 'antigravity.errors.expired',
  'antigravity.secret_store_unavailable': 'antigravity.errors.secretStoreUnavailable',
  'antigravity.vault_unreadable': 'antigravity.errors.vaultUnreadable',
  'antigravity.invalid_response': 'antigravity.errors.invalidResponse',
};

export function antigravityErrorKey(code: string | null | undefined): string {
  if (!code) return 'antigravity.errors.unknown';
  const normalized = /antigravity\.[a-z0-9_.-]+/i.exec(code)?.[0]?.toLowerCase() ?? code;
  return ERROR_KEYS[normalized] ?? 'antigravity.errors.unknown';
}

export function antigravityErrorText(
  t: AntigravityTranslate,
  code: string | null | undefined,
): string {
  return t(antigravityErrorKey(code));
}
