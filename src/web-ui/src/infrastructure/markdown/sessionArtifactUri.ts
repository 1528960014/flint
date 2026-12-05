const ARTIFACT_SCHEME_REGEX = /^(?:openbitfun|flint):\/\//i;
const RUNTIME_URI_PREFIX = 'openbitfun://runtime/';
const COLON_LINE_SUFFIX_REGEX = /^(.+?)(:\d+(?::\d+)?(?:-\d+(?::\d+)?)?)$/;

export interface SessionArtifactScope {
  workspaceId?: string | null;
  sessionId?: string | null;
}

export function isSessionArtifactUriScheme(value: string): boolean {
  return typeof value === 'string' && ARTIFACT_SCHEME_REGEX.test(value.trim());
}

export function isCurrentSessionArtifactUri(value: string): boolean {
  return typeof value === 'string' && /^(?:openbitfun|flint):\/\/current-session\//i.test(value.trim());
}

export function isSupportedRuntimeOrSessionArtifactUri(value: string): boolean {
  return typeof value === 'string' && /^(?:openbitfun|flint):\/\/(?:runtime|current-session)\//i.test(value.trim());
}

function splitArtifactSuffix(raw: string): { base: string; suffix: string } {
  const hashIndex = raw.indexOf('#');
  if (hashIndex !== -1) {
    return {
      base: raw.slice(0, hashIndex),
      suffix: raw.slice(hashIndex),
    };
  }
  const colonMatch = raw.match(COLON_LINE_SUFFIX_REGEX);
  if (colonMatch) {
    return {
      base: colonMatch[1],
      suffix: colonMatch[2],
    };
  }
  return { base: raw, suffix: '' };
}

function safeDecodeURIComponent(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function isUnsafeSegmentText(value: string): boolean {
  return (
    value === '..'
    || value.includes('\\')
    || value.includes('/')
    || value.includes('\0')
    || /[\x00-\x1f\x7f]/.test(value)
  );
}

function normalizeSafeSingleSegment(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.' || isUnsafeSegmentText(trimmed)) {
    return null;
  }
  const decoded = safeDecodeURIComponent(trimmed);
  if (decoded === null || decoded === '.' || isUnsafeSegmentText(decoded)) {
    return null;
  }
  return trimmed;
}

function normalizeArtifactRelativePath(rawRelative: string): string | null {
  if (!rawRelative || rawRelative.includes('\\') || rawRelative.includes('\0') || /[\x00-\x1f\x7f]/.test(rawRelative)) {
    return null;
  }

  const normalizedSegments: string[] = [];
  for (const rawSegment of rawRelative.split('/')) {
    if (!rawSegment || rawSegment === '.') {
      continue;
    }
    if (isUnsafeSegmentText(rawSegment)) {
      return null;
    }
    const decodedOnce = safeDecodeURIComponent(rawSegment);
    if (decodedOnce === null || isUnsafeSegmentText(decodedOnce)) {
      return null;
    }
    if (decodedOnce === '.') {
      continue;
    }
    const decodedTwice = safeDecodeURIComponent(decodedOnce);
    if (decodedTwice !== null && isUnsafeSegmentText(decodedTwice)) {
      return null;
    }
    normalizedSegments.push(rawSegment);
  }

  if (normalizedSegments.length === 0) {
    return null;
  }
  return normalizedSegments.join('/');
}

/**
 * Rewrites `openbitfun://current-session/<rel>` and `flint://current-session/<rel>`
 * into `openbitfun://runtime/<workspaceId>/sessions/<sessionId>/<rel>`, preserving
 * `#L...` / `:line` suffixes, while rejecting `..` traversal and unknown scopes.
 *
 * Non-artifact paths/URIs (anything not starting with `openbitfun://` or `flint://`)
 * are returned unchanged.
 *
 * Returns `null` when an `openbitfun://` or `flint://` URI is malformed, traverses
 * above its root, uses an unknown scope, or lacks `(workspaceId, sessionId)`.
 */
export function resolveSessionArtifactUri(
  rawUri: string,
  scope?: SessionArtifactScope,
): string | null {
  if (typeof rawUri !== 'string') {
    return null;
  }
  const trimmed = rawUri.trim();
  if (!isSessionArtifactUriScheme(trimmed)) {
    return rawUri;
  }

  const { base, suffix } = splitArtifactSuffix(trimmed);
  const withoutScheme = base.replace(ARTIFACT_SCHEME_REGEX, '');
  const slashIndex = withoutScheme.indexOf('/');
  if (slashIndex <= 0) {
    return null;
  }

  const scopeSegment = withoutScheme.slice(0, slashIndex).toLowerCase();
  const remainder = withoutScheme.slice(slashIndex + 1);

  if (scopeSegment === 'current-session') {
    const workspaceId = normalizeSafeSingleSegment(scope?.workspaceId);
    const sessionId = normalizeSafeSingleSegment(scope?.sessionId);
    if (!workspaceId || !sessionId) {
      return null;
    }
    const relativePath = normalizeArtifactRelativePath(remainder);
    if (!relativePath) {
      return null;
    }
    return `${RUNTIME_URI_PREFIX}${workspaceId}/sessions/${sessionId}/${relativePath}${suffix}`;
  }

  if (scopeSegment === 'runtime') {
    const wsSlashIndex = remainder.indexOf('/');
    if (wsSlashIndex <= 0) {
      return null;
    }
    const workspaceScope = normalizeSafeSingleSegment(remainder.slice(0, wsSlashIndex));
    const relativePath = normalizeArtifactRelativePath(remainder.slice(wsSlashIndex + 1));
    if (!workspaceScope || !relativePath) {
      return null;
    }
    return `${RUNTIME_URI_PREFIX}${workspaceScope}/${relativePath}${suffix}`;
  }

  return null;
}
