import { diffLines } from 'diff';

export interface DiffLine {
  type: 'unchanged' | 'added' | 'removed' | 'context-separator';
  content: string;
  originalLineNumber?: number;
  modifiedLineNumber?: number;
}

function splitLinesKeepNewline(content: string): string[] {
  if (!content) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) {
      lines.push(content.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < content.length) {
    lines.push(content.slice(start));
  }
  return lines;
}

function stripTrailingLineBreak(line: string): string {
  return line.endsWith('\n') ? line.slice(0, -1) : line;
}

export function computeLineDiff(originalContent: string, modifiedContent: string): DiffLine[] {
  if (!originalContent && !modifiedContent) return [];

  // Fast-path: strip identical leading/trailing lines in O(N) so large full-file
  // edits (e.g. 2000+ lines from ACP) only run Myers diff on the changed span.
  const origRaw = splitLinesKeepNewline(originalContent);
  const modRaw = splitLinesKeepNewline(modifiedContent);

  let prefix = 0;
  const minLen = Math.min(origRaw.length, modRaw.length);
  while (prefix < minLen && origRaw[prefix] === modRaw[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix
    && origRaw[origRaw.length - 1 - suffix] === modRaw[modRaw.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const result: DiffLine[] = [];
  let originalLineNumber = 1;
  let modifiedLineNumber = 1;

  for (let i = 0; i < prefix; i += 1) {
    result.push({
      type: 'unchanged',
      content: stripTrailingLineBreak(origRaw[i]),
      originalLineNumber: originalLineNumber++,
      modifiedLineNumber: modifiedLineNumber++,
    });
  }

  const origMid = origRaw.slice(prefix, origRaw.length - suffix).join('');
  const modMid = modRaw.slice(prefix, modRaw.length - suffix).join('');

  if (origMid || modMid) {
    for (const change of diffLines(origMid, modMid)) {
      const lines = change.value.split('\n');
      if (lines[lines.length - 1] === '') lines.pop();

      for (const line of lines) {
        if (change.added) {
          result.push({ type: 'added', content: line, modifiedLineNumber: modifiedLineNumber++ });
        } else if (change.removed) {
          result.push({ type: 'removed', content: line, originalLineNumber: originalLineNumber++ });
        } else {
          result.push({
            type: 'unchanged',
            content: line,
            originalLineNumber: originalLineNumber++,
            modifiedLineNumber: modifiedLineNumber++,
          });
        }
      }
    }
  }

  for (let i = origRaw.length - suffix; i < origRaw.length; i += 1) {
    result.push({
      type: 'unchanged',
      content: stripTrailingLineBreak(origRaw[i]),
      originalLineNumber: originalLineNumber++,
      modifiedLineNumber: modifiedLineNumber++,
    });
  }

  return result;
}
