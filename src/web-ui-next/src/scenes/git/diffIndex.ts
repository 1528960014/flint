import type { ParsedDiffRow } from '@/ui/markdown/diffParser';

// A block bounds BOTH the lines to replay and the characters to scan on the
// UI thread. A giant physical line owns one block and is read by direct slice.
const BLOCK_ROWS = 128, BLOCK_CHARS = 64 * 1024, FRAGMENT = 2048, STRIDE = 5;
const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
export interface DiffIndex {
  blocks: Float64Array; // [display row, first char, exclusive end, old cursor, new cursor]
  rows: number; additions: number; deletions: number;
}

export function isLargeDiff(text: string) {
  if (text.length > BLOCK_CHARS) return true;
  // A short file of tiny lines can still create thousands of table cells.
  let offset = -1;
  for (let i = 0; i < 512; i++) if ((offset = text.indexOf('\n', offset + 1)) < 0) return false;
  return true;
}

function decode(text: string, start: number, end: number, cursor: { old: number; next: number }) {
  const prefix = text[start];
  if (text.startsWith('--- ', start) || text.startsWith('+++ ', start)) return { kind: 'meta' } as const;
  if (prefix === '@') {
    const h = HUNK.exec(text.slice(start, Math.min(start + 128, end)));
    if (h) {
      cursor.old = Number(h[1]); cursor.next = Number(h[2]);
      return { kind: 'hunk' } as const;
    }
  }
  if (prefix === '+') return { kind: 'add', newLine: cursor.next++, prefix } as const;
  if (prefix === '-') return { kind: 'del', oldLine: cursor.old++, prefix } as const;
  if (prefix === ' ') return { kind: 'context', oldLine: cursor.old++, newLine: cursor.next++, prefix } as const;
  return { kind: 'meta' } as const;
}

// Keep each Unicode scalar in one DOM row, even when jumping straight into
// the middle of a multi-megabyte physical line. Offsets remain O(1).
function fragmentOffset(text: string, content: number, end: number, fragment: number) {
  const at = Math.min(end, content + fragment * FRAGMENT);
  if (at === content || at === end) return at;
  const lo = text.charCodeAt(at), hi = text.charCodeAt(at - 1);
  return lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff ? at - 1 : at;
}

export function buildDiffIndex(text: string): DiffIndex {
  const blocks: number[] = [];
  const cursor = { old: 0, next: 0 };
  let rows = 0, additions = 0, deletions = 0, block = -1;
  for (let start = 0; start < text.length;) {
    const lf = text.indexOf('\n', start), after = lf < 0 ? text.length : lf + 1;
    let end = lf < 0 ? text.length : lf;
    if (lf >= 0 && text[end - 1] === '\r') end--;
    if (end > start) {
      if (block < 0 || rows - blocks[block]! >= BLOCK_ROWS || end - blocks[block + 1]! > BLOCK_CHARS ||
          end - start > FRAGMENT) {
        block = blocks.length;
        blocks.push(rows, start, end, cursor.old, cursor.next);
      }
      const row = decode(text, start, end, cursor);
      if (row.kind === 'add') additions++;
      if (row.kind === 'del') deletions++;
      rows += Math.max(1, Math.ceil((end - start - Number(!!row.prefix)) / FRAGMENT));
      blocks[block + 2] = end;
      // Never scan an unbounded long line just to find the following line.
      if (end - start > FRAGMENT) block = -1;
    }
    start = after;
  }
  return { rows, additions, deletions, blocks: Float64Array.from(blocks) };
}

/** Materialize only the visible rows; fragmentation is lossless, including
 * sign-only rows, blank context, and a file without a trailing newline. */
export function diffWindow(text: string, index: DiffIndex, first: number, count: number): ParsedDiffRow[] {
  const b = index.blocks, result: ParsedDiffRow[] = [];
  if (!b.length || first >= index.rows || count <= 0) return result;
  let lo = 0, hi = b.length / STRIDE;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (b[mid * STRIDE]! <= first) lo = mid; else hi = mid;
  }
  for (let i = lo * STRIDE; i < b.length && result.length < count; i += STRIDE) {
    let row = b[i]!;
    const stop = b[i + 2]!, cursor = { old: b[i + 3]!, next: b[i + 4]! };
    for (let start = b[i + 1]!; start < stop && result.length < count;) {
      // Long lines have a private block; do not scan them on scroll.
      const lf = stop - start > BLOCK_CHARS ? -1 : text.indexOf('\n', start);
      const last = lf < 0 || lf >= stop;
      let end = last ? stop : lf;
      if (!last && text[end - 1] === '\r') end--;
      if (end > start) {
        const info = decode(text, start, end, cursor);
        const content = start + Number(!!info.prefix);
        const fragments = Math.max(1, Math.ceil((end - content) / FRAGMENT));
        for (let j = Math.max(0, first - row); j < fragments && result.length < count; j++) {
          result.push({ kind: info.kind, oldLine: j ? null : info.oldLine ?? null,
            newLine: j ? null : info.newLine ?? null, prefix: j ? '↳' : info.prefix ?? '',
            content: text.slice(fragmentOffset(text, content, end, j), fragmentOffset(text, content, end, j + 1)) });
        }
        row += fragments;
      }
      start = last ? stop : lf + 1;
    }
  }
  return result;
}
