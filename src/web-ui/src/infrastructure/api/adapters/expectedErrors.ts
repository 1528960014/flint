/** Structured external-source operation errors travel as the serialized
 * `ExternalSourceOperationError` contract ({code, detail, retryable}). */
interface ExternalSourceOperationErrorShape {
  code?: unknown;
  detail?: unknown;
  retryable?: unknown;
}

function parseExternalSourceOperationError(error: unknown): ExternalSourceOperationErrorShape | null {
  const candidates = [error, (error as { details?: unknown } | null)?.details];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const record = candidate as Record<string, unknown>;
    if (typeof record.code === 'string' && typeof record.detail === 'string') {
      return candidate as ExternalSourceOperationErrorShape;
    }
    // A serialized payload inside `message` (Tauri rejects as `Error`) or
    // `error`/`details` wrappers from an older host also counts.
    for (const key of ['message', 'error'] as const) {
      const value = record[key];
      if (typeof value !== 'string') continue;
      try {
        const nested: unknown = JSON.parse(value);
        if (
          nested &&
          typeof nested === 'object' &&
          typeof (nested as Record<string, unknown>).code === 'string' &&
          typeof (nested as Record<string, unknown>).detail === 'string'
        ) {
          return nested as ExternalSourceOperationErrorShape;
        }
      } catch {
        // Plain prose stays classified by the caller below.
      }
    }
  }
  return null;
}

/**
 * A host that by design cannot serve a request is not a product failure.
 * Remote workspaces without the external compatibility service answer
 * `get_external_source_*` with structured `host_unavailable`; callers already
 * degrade quietly, so the transport must not log the poll as an ERROR.
 */
export function isExpectedTauriRequestError(action: string, params: unknown, error: unknown): boolean {
  if (action === 'get_acp_session_options') {
    const request = (params as { request?: { clientId?: unknown; observeOnly?: unknown } } | undefined)?.request;
    return request?.clientId === 'antigravity' && request.observeOnly === false && isAntigravitySignInRequired(error);
  }
  if (action.startsWith('get_external_source_')) {
    const parsed = parseExternalSourceOperationError(error);
    if (parsed?.code === 'host_unavailable') return true;
  }

  if (action === 'get_operation_summary') {
    const errorMessage = error instanceof Error ? error.message : String(error ?? '');
    if (/operation not found/i.test(errorMessage)) {
      return true;
    }
  }

  if (action !== 'get_config' && action !== 'get_configs') return false;
  const request = (params as { request?: Record<string, unknown> } | undefined)?.request;
  if (!request || typeof request !== 'object' || typeof request.skipRetryOnNotFound !== 'boolean') return false;
  const message = error instanceof Error ? error.message : String(error);
  const missing = /Config path not found: '([^']+)'$/i.exec(message)?.[1]
    ?? /Config path '([^']+)' not found$/i.exec(message)?.[1];
  if (!missing) return false;
  // ConfigAPI treats an absent requested path as undefined, even when it first
  // allows retries. Other failures still log normally and reach the caller.
  return action === 'get_config' ? request.path === missing
    : Array.isArray(request.paths) && request.paths.includes(missing);
}

/** The ACP host reports this prerequisite by code, including through the IPC error wrapper. */
export function isAntigravitySignInRequired(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /(?:^|\s|:)antigravity\.not_signed_in(?=:|\s|$)/i.test(message);
}
