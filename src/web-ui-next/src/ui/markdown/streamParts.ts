/** Partition only at proven top-level block boundaries. Lists, HTML,
 * indented code and other container syntax stay in the real GFM parser.
 * Definitions have document scope (including footnotes inside containers). */
export interface SimpleFence { code: string; language: string | null; fenceClosed: boolean }
export interface MarkdownPart { start: number; source: string; fence?: SimpleFence }
export interface MarkdownParts { content: string; parts: MarkdownPart[] }

function independent(block: string) {
  if (/^ {0,3}#{1,6}(?:[ \t]+[^\r\n]*|)$/.test(block)) return true;
  // An ordinary paragraph may contain inline markup, but may not open a
  // multiline inline code span / raw HTML construct across a candidate cut.
  if (/^ {0,3}(`{3,}|~{3,})/.test(block)) {
    const lines = block.split(/\r?\n/);
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0]!)![1]!;
    const closed = (line: string) => {
      const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1];
      return !!match && match[0] === marker[0] && match.length >= marker.length;
    };
    // With another block after the closer, don't guess its grammar.
    return lines.length > 1 && closed(lines.at(-1)!) && !lines.slice(1, -1).some(closed);
  }
  return !/^[\t >*+\-~`_#[=]|^\d+[.)](?:\s|$)|[<`]/m.test(block);
}

export function partitionMarkdown(content: string, previous?: MarkdownParts): MarkdownParts {
  if (/\]:/.test(content)) return { content, parts: [{ start: 0, source: content }] };
  // Always revisit the unfinished tail, including its trailing separator.
  const parts = previous && content.startsWith(previous.content) ? previous.parts.slice(0, -1) : [];
  let start = parts.length ? previous!.parts[parts.length]!.start : 0;
  const blanks = /\r?\n[\t ]*\r?\n/g;
  while (start < content.length) {
    // The common top-level, unindented fence need not run a Markdown parser
    // over thousands of unfinished code lines every frame. Other info strings,
    // container prefixes and escaped languages are left to CommonMark.
    const tail = content.slice(start);
    const open = /^(`{3,}|~{3,})[ \t]*([\w.+#-]*)[ \t]*(?:\r?\n|$)/.exec(tail);
    if (open && !tail.includes('\0') && !/\r(?!\n)/.test(tail)) {
      const marker = open[1]!;
      const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*(?=\r?$)/gm;
      closer.lastIndex = open[0].length;
      let end;
      while ((end = closer.exec(tail))) if (end[1]![0] === marker[0] && end[1]!.length >= marker.length) break;
      const boundary = end ? end.index + end[0].length : tail.length;
      const fence = { code: tail.slice(open[0].length, end?.index ?? tail.length).replace(/\r\n/g, '\n').replace(/\n$/, ''),
        language: open[2] || null, fenceClosed: !!end };
      parts.push({ start, source: tail.slice(0, boundary), fence });
      if (!end || boundary === tail.length) return { content, parts };
      start += boundary;
      if (content[start] === '\r') start++;
      if (content[start] === '\n') start++;
      continue;
    }
    blanks.lastIndex = start;
    const cut = blanks.exec(content);
    if (!cut) break;
    const source = content.slice(start, cut.index);
    // A blank inside a complex construct is not proof of a safe split.
    if (!independent(source)) break;
    parts.push({ start, source });
    start = blanks.lastIndex;
  }
  parts.push({ start, source: content.slice(start) });
  return { content, parts };
}

// Only a display projection of a top-level table header and its unfinished
// separator. Source, links, code and clipboard bytes remain authoritative.
// Keep the same table/thead DOM as soon as the separator arrives for real.
export function stableTablePreview(source: string) {
  const lines = source.split(/\r?\n/, 3);
  const header = lines[0]!;
  if (lines.length > 2 || !header.includes('|') || /^(?:\s|>|-|#)/.test(header) ||
      /[\\`]/.test(header) || (lines.length === 1 && !header.startsWith('|')) ||
      (lines[1] !== undefined && /[^\s:|-]/.test(lines[1]))) return source;
  const cells = header.trim().replace(/^\||\|$/g, '').split('|');
  if (cells.length < 2 || !cells.some(c => c.trim())) return source;
  const fields = lines[1]?.trim().replace(/^\||\|$/g, '').split('|') ?? [];
  if (fields.length === cells.length && fields.every(f => /^:?-+:?$/.test(f.trim()))) return source;
  return header + '\n|' + cells.map(() => '---').join('|') + '|';
}

// A conservative fast path for plain prose. Anything that might invoke GFM
// (autolinks, escapes, entities, inline markup, leading block syntax) falls
// through to react-markdown. No HTML injection or second Markdown dialect.
export function isPlainProse(s: string) {
  return /^[\p{L}\p{N}][\p{L}\p{N} ，。、？！：；（）《》‘’“”…]*$/u.test(s) && !s.endsWith(' ');
}
