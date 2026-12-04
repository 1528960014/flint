/** Output longer than this collapses to a tail preview. */
export const TERMINAL_OUTPUT_LONG_LINE_THRESHOLD = 15;
/** Rows shown while a long output stays collapsed. */
export const TERMINAL_OUTPUT_COLLAPSED_ROWS = 6;

export interface TerminalOutputGuard {
  lineCount: number;
  isLong: boolean;
  /** Rows to pass to the terminal renderer; undefined shows every line. */
  maxRows: number | undefined;
}

/** Counts logical output lines; a single trailing newline is not another row. */
export function countTerminalOutputLines(content: string): number {
  if (!content) return 0;
  const normalized = content.replace(/\r\n?/g, '\n');
  const withoutTrailingNewline = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  return withoutTrailingNewline ? withoutTrailingNewline.split('\n').length : 0;
}

export function resolveTerminalOutputGuard(
  content: string,
  expanded: boolean,
): TerminalOutputGuard {
  const lineCount = countTerminalOutputLines(content);
  const isLong = lineCount > TERMINAL_OUTPUT_LONG_LINE_THRESHOLD;
  return {
    lineCount,
    isLong,
    maxRows: expanded ? undefined : isLong ? TERMINAL_OUTPUT_COLLAPSED_ROWS : lineCount,
  };
}
