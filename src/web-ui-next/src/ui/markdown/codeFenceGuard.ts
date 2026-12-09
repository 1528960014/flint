export interface CodeFenceAnalysis {
  /** True when the markdown text currently ends inside an unclosed fenced code block. */
  hasUnclosedFence: boolean;
  /** Total number of fenced code blocks (closed + unclosed) seen in the text. */
  totalFences: number;
  /** Language tag of the trailing unclosed fence if any. */
  unclosedLang: string | null;
}

const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;

/**
 * Linear O(n) fence scanner used to detect whether the last code block in a
 * streaming markdown message is still unclosed.
 */
export function analyzeCodeFences(markdown: string): CodeFenceAnalysis {
  if (!markdown || (!markdown.includes('```') && !markdown.includes('~~~'))) {
    return { hasUnclosedFence: false, totalFences: 0, unclosedLang: null };
  }

  const lines = markdown.split(/\r?\n/);
  let openMarkerChar: '`' | '~' | null = null;
  let openMarkerLen = 0;
  let unclosedLang: string | null = null;
  let totalFences = 0;

  for (const line of lines) {
    if (openMarkerChar === null) {
      const match = FENCE_OPEN_RE.exec(line);
      if (match) {
        const marker = match[1] ?? '';
        const info = (match[2] ?? '').trim();
        // CommonMark: backtick fence info string cannot contain backticks.
        if (marker.startsWith('`') && info.includes('`')) continue;
        openMarkerChar = marker[0] as '`' | '~';
        openMarkerLen = marker.length;
        unclosedLang = info.split(/\s+/)[0] || null;
        totalFences += 1;
      }
    } else {
      const trimmed = line.trim();
      if (
        trimmed.length >= openMarkerLen &&
        [...trimmed].every(ch => ch === openMarkerChar)
      ) {
        openMarkerChar = null;
        openMarkerLen = 0;
        unclosedLang = null;
      }
    }
  }

  return {
    hasUnclosedFence: openMarkerChar !== null,
    totalFences,
    unclosedLang,
  };
}

/**
 * Streaming highlight throttle contract:
 * Never run Shiki token-by-token on an unclosed code block while streaming.
 */
export function shouldRunShikiHighlight(options: {
  streaming: boolean;
  fenceClosed: boolean;
}): boolean {
  if (!options.streaming) return true;
  return options.fenceClosed;
}
