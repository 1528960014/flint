import type { DiffLine } from './inlineDiffModel';

const MAX_LINES = 500;
const MAX_CHARS = 50_000;

/**
 * Safety thresholds for running line diff directly on full files before
 * collapsing to changed hunks. Only truly gigantic or minified inputs need
 * pre-diff head/tail truncation; ordinary multi-thousand-line source files
 * should diff first so middle edits are never discarded.
 */
const MAX_RAW_DIFF_LINES = 25_000;
const MAX_RAW_DIFF_CHARS = 1_500_000;
const MAX_AVG_LINE_CHARS_FOR_FULL_DIFF = 4_000;
const MAX_VISIBLE_DIFF_LINES = 500;

export function shouldPreTruncateForDiff(original: string, modified: string): boolean {
  const totalChars = original.length + modified.length;
  if (totalChars <= MAX_CHARS) return false;
  if (totalChars > MAX_RAW_DIFF_CHARS) return true;

  let lineCount = 2;
  for (let i = 0; i < original.length; i += 1) {
    if (original.charCodeAt(i) === 10) lineCount += 1;
  }
  for (let i = 0; i < modified.length; i += 1) {
    if (modified.charCodeAt(i) === 10) lineCount += 1;
  }
  if (lineCount > MAX_RAW_DIFF_LINES) return true;
  // Detect minified bundles (huge character count packed into very few lines).
  if (totalChars / lineCount > MAX_AVG_LINE_CHARS_FOR_FULL_DIFF) return true;
  return false;
}

/**
 * Cap the rendered diff line list AFTER context collapsing so large rewrites or
 * brand-new giant files stay responsive while preserving actual changed hunks.
 */
export function truncateDiffLines(
  lines: DiffLine[],
  maxLines = MAX_VISIBLE_DIFF_LINES,
  formatOmitted?: (count: number) => string,
): { lines: DiffLine[]; truncated: boolean; omittedLines: number } {
  if (lines.length <= maxLines) {
    return { lines, truncated: false, omittedLines: 0 };
  }
  const headCount = Math.floor(maxLines * 0.65);
  const tailCount = Math.max(1, maxLines - headCount);
  const omittedLines = lines.length - headCount - tailCount;
  const separator: DiffLine = {
    type: 'context-separator',
    content: formatOmitted ? formatOmitted(omittedLines) : `... omitted ${omittedLines} lines ...`,
  };
  return {
    lines: [...lines.slice(0, headCount), separator, ...lines.slice(-tailCount)],
    truncated: true,
    omittedLines,
  };
}

/** Bounded preview only; the owning card retains full source for the editor. */
export function truncateForDiff(original: string, modified: string) {
  const originalLines = original ? original.split('\n') : [];
  const modifiedLines = modified ? modified.split('\n') : [];
  if (originalLines.length + modifiedLines.length <= MAX_LINES && original.length + modified.length <= MAX_CHARS) {
    return { originalContent: original, modifiedContent: modified, truncated: false, omittedLines: 0 as number | null };
  }
  const slice = (lines: string[]) => {
    const halfLines = MAX_LINES / 4;
    const dropped = Math.max(0, lines.length - 2 * halfLines);
    const text = dropped ? [...lines.slice(0, halfLines), '', `... truncated ${dropped} lines ...`, '', ...lines.slice(-halfLines)].join('\n')
      : lines.join('\n');
    if (text.length <= MAX_CHARS / 2) return { text, dropped, partial: false };
    const marker = '\n…\n';
    const halfChars = Math.floor((MAX_CHARS / 2 - marker.length) / 2);
    // Retain both ends even for a single minified line; never silently discard
    // the tail a line-only budget deliberately retained.
    return { text: text.slice(0, halfChars) + marker + text.slice(-halfChars), dropped, partial: true };
  };
  const a = slice(originalLines), b = slice(modifiedLines);
  return { originalContent: a.text, modifiedContent: b.text, truncated: true,
    omittedLines: a.partial || b.partial ? null : a.dropped + b.dropped };
}
