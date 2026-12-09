export const NEWLINE_JOIN_OVERLAP_CHARS = 2;

/**
 * Normalizes line endings inside a standalone chunk in O(chunk.length):
 * - Converts `\r\n` and bare `\r` to `\n`
 * - Collapses runs of 3+ consecutive newlines to `\n\n`
 */
export function normalizeStandaloneChunk(chunk: string): string {
  if (!chunk) return '';
  let normalized = chunk.includes('\r') ? chunk.replace(/\r\n?/g, '\n') : chunk;
  if (normalized.includes('\n\n\n')) {
    normalized = normalized.replace(/\n{3,}/g, '\n\n');
  }
  return normalized;
}

export interface BoundaryAppendResult {
  /** Number of trailing chars in `existing` to drop before appending `suffix`. */
  trimTailChars: number;
  /** Normalized suffix to append after trimming `trimTailChars`. */
  suffix: string;
}

/**
 * O(chunk.length) boundary newline join: inspects at most
 * `NEWLINE_JOIN_OVERLAP_CHARS` (2) characters from the end of `existingTail`
 * so streaming never rescans the full accumulated text.
 */
export function computeBoundaryAppend(
  existingTail: string,
  rawIncoming: string,
): BoundaryAppendResult {
  if (!rawIncoming) {
    return { trimTailChars: 0, suffix: '' };
  }

  const tail =
    existingTail.length > NEWLINE_JOIN_OVERLAP_CHARS
      ? existingTail.slice(-NEWLINE_JOIN_OVERLAP_CHARS)
      : existingTail;

  let incoming = rawIncoming;
  let trimTailChars = 0;

  // Handle CRLF split right across a chunk boundary: existing ended with `\r` and incoming starts with `\n`.
  if (tail.endsWith('\r') && incoming.startsWith('\n')) {
    trimTailChars = 1;
    incoming = incoming.slice(1);
    const cleaned = normalizeStandaloneChunk(incoming);
    return collapseJoinNewlines(tail.slice(0, -1), `\n${cleaned}`, trimTailChars);
  }

  // If previous chunk ended with a lone `\r` and next chunk does not start with `\n`, convert that `\r` to `\n`.
  if (tail.endsWith('\r')) {
    trimTailChars = 1;
    const cleaned = normalizeStandaloneChunk(incoming);
    return collapseJoinNewlines(tail.slice(0, -1), `\n${cleaned}`, trimTailChars);
  }

  const cleaned = normalizeStandaloneChunk(incoming);
  return collapseJoinNewlines(tail, cleaned, trimTailChars);
}

function collapseJoinNewlines(
  remainingTail: string,
  cleanedIncoming: string,
  trimTailChars: number,
): BoundaryAppendResult {
  let tailNewlines = 0;
  for (let i = remainingTail.length - 1; i >= 0; i -= 1) {
    if (remainingTail[i] === '\n') {
      tailNewlines += 1;
    } else {
      break;
    }
  }

  if (tailNewlines === 0 || !cleanedIncoming.startsWith('\n')) {
    return { trimTailChars, suffix: cleanedIncoming };
  }

  let leadingNewlines = 0;
  while (leadingNewlines < cleanedIncoming.length && cleanedIncoming[leadingNewlines] === '\n') {
    leadingNewlines += 1;
  }

  const allowedAdditional = Math.max(0, 2 - tailNewlines);
  if (leadingNewlines <= allowedAdditional) {
    return { trimTailChars, suffix: cleanedIncoming };
  }

  const dropFromIncoming = leadingNewlines - allowedAdditional;
  return {
    trimTailChars,
    suffix: cleanedIncoming.slice(dropFromIncoming),
  };
}

/**
 * Convenience string helper preserving O(chunk.length) boundary inspection.
 */
export function appendNormalizedNewlineChunk(existing: string, incoming: string): string {
  if (!incoming) return existing;
  if (!existing) {
    // Keep a single trailing `\r` intact only when it might pair with a future `\n`,
    // otherwise normalize immediately.
    if (incoming.endsWith('\r') && !incoming.endsWith('\r\n')) {
      return `${normalizeStandaloneChunk(incoming.slice(0, -1))}\r`;
    }
    return normalizeStandaloneChunk(incoming);
  }

  const trailingLoneCr = incoming.endsWith('\r') && !incoming.endsWith('\r\n');
  const effectiveIncoming = trailingLoneCr ? incoming.slice(0, -1) : incoming;
  const tail = existing.slice(-NEWLINE_JOIN_OVERLAP_CHARS);
  const { trimTailChars, suffix } = computeBoundaryAppend(tail, effectiveIncoming);
  const base = trimTailChars > 0 ? existing.slice(0, -trimTailChars) : existing;
  return trailingLoneCr ? `${base}${suffix}\r` : `${base}${suffix}`;
}
