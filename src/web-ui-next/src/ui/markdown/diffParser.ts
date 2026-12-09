export type DiffRowKind = 'meta' | 'hunk' | 'add' | 'del' | 'context';

export interface ParsedDiffRow {
  kind: DiffRowKind;
  oldLine: number | null;
  newLine: number | null;
  prefix: string;
  content: string;
}

export interface ParsedUnifiedDiff {
  rows: ParsedDiffRow[];
  additions: number;
  deletions: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export function parseUnifiedDiff(diffText: string): ParsedUnifiedDiff {
  const lines = diffText.split(/\r?\n/);
  const rows: ParsedDiffRow[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let additions = 0;
  let deletions = 0;

  for (const line of lines) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      rows.push({ kind: 'meta', oldLine: null, newLine: null, prefix: '', content: line });
      continue;
    }

    const hunk = HUNK_HEADER_RE.exec(line);
    if (hunk) {
      oldCursor = Number.parseInt(hunk[1] ?? '0', 10);
      newCursor = Number.parseInt(hunk[2] ?? '0', 10);
      rows.push({ kind: 'hunk', oldLine: null, newLine: null, prefix: '', content: line });
      continue;
    }

    if (line.startsWith('+')) {
      additions += 1;
      rows.push({
        kind: 'add',
        oldLine: null,
        newLine: newCursor,
        prefix: '+',
        content: line.slice(1),
      });
      newCursor += 1;
      continue;
    }

    if (line.startsWith('-')) {
      deletions += 1;
      rows.push({
        kind: 'del',
        oldLine: oldCursor,
        newLine: null,
        prefix: '-',
        content: line.slice(1),
      });
      oldCursor += 1;
      continue;
    }

    if (line.startsWith(' ')) {
      rows.push({
        kind: 'context',
        oldLine: oldCursor,
        newLine: newCursor,
        prefix: ' ',
        content: line.slice(1),
      });
      oldCursor += 1;
      newCursor += 1;
      continue;
    }

    if (line.length > 0) {
      rows.push({ kind: 'meta', oldLine: null, newLine: null, prefix: '', content: line });
    }
  }

  return { rows, additions, deletions };
}
