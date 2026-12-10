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
        /^ {0,3}\S/.test(line) && trimmed.length >= openMarkerLen &&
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

// The AST already stripped list/quote prefixes and excluded a real closer
// from its code value. A fence-looking last line inside code still counts as
// a code line. No render-order counters to confuse indented and fenced code.
export function renderedFenceClosed(source: string, renderedCode: string): boolean {
  const lines = source.split(/\r\n?|\n/);
  const opener = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0] ?? '')?.[1];
  if (!opener) return true;
  const last = /(`+|~+)[ \t]*$/.exec(lines.at(-1) ?? '')?.[1];
  if (!last || last[0] !== opener[0] || last.length < opener.length) return false;
  const codeLines = renderedCode ? renderedCode.replace(/\n$/, '').split('\n').length : 0;
  return lines.length >= codeLines + 2;
}
