import type { LineRange } from '@/shared/editor/LineRange';

export interface InlineCitation {
  /** Filesystem path with the line suffix removed. */
  path: string;
  lineRange: LineRange;
}

const LINE_SUFFIX = /#(?:L(\d+)(?:-L?(\d+))?|(\d+)(?:-(\d+))?)$/i;
const COLON_SUFFIX = /:(\d+)(?:-(\d+))?$/;

/**
 * Parse a shell/git-style inline-code citation: `src/app.ts:42`,
 * `src/app.ts:42-60`, `src/app.ts#L42-L60`, or the Windows-drive equivalents.
 * Anything that is prose, a URL, or a range-less path stays ordinary code.
 */
export function parseInlineCitation(raw: string): InlineCitation | undefined {
  if (!raw || raw !== raw.trim() || /\s|\p{Cc}/u.test(raw)) return undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return undefined;

  let path = raw;
  let start: number | undefined;
  let end: number | undefined;

  const hash = raw.match(LINE_SUFFIX);
  if (hash) {
    const startText = hash[1] ?? hash[3]!;
    const endText = hash[2] ?? hash[4];
    start = parseInt(startText, 10);
    end = endText ? parseInt(endText, 10) : undefined;
    path = raw.slice(0, hash.index);
  } else {
    const colon = raw.match(COLON_SUFFIX);
    if (!colon) return undefined;
    start = parseInt(colon[1], 10);
    end = colon[2] ? parseInt(colon[2], 10) : undefined;
    path = raw.slice(0, colon.index);
  }

  if (!path || path === '.' || path === '..' || path.startsWith('//') || path.includes('?') || path.includes('#')) {
    return undefined;
  }
  const drivePrefixed = /^[A-Za-z]:[\\/]/.test(path);
  const pathWithoutDrive = drivePrefixed ? path.slice(2) : path;
  if (pathWithoutDrive.includes(':')) return undefined;
  if (!drivePrefixed && /^[a-z][a-z0-9+.-]*:/i.test(path)) return undefined;

  const lastSegment = pathWithoutDrive.split(/[\\/]/).pop() ?? '';
  if (!/[\\/]/.test(pathWithoutDrive) && !/\.[A-Za-z0-9_+-]+$/.test(lastSegment)) return undefined;

  if (start === undefined || start < 1 || (end !== undefined && end < start)) return undefined;
  return { path, lineRange: { start, end } };
}
