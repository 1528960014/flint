import { visit } from 'unist-util-visit';
import type { Root, PhrasingContent, Text } from 'mdast';

/**
 * CommonMark decides emphasis by delimiter *flanking*. A closing `**` directly
 * after CJK sentence punctuation (U+3002 IDEOGRAPHIC FULL STOP, U+FF0C
 * FULLWIDTH COMMA, U+FF01/U+FF1F full-width marks, U+FF09 full-width
 * parenthesis) and directly before an ASCII letter would close correctly, but
 * before a CJK letter it is neither left-flanking nor right-flanking, so a run
 * such as `**term\u3002**next` renders as literal asterisks. Chinese and
 * Japanese prose hits this constantly because the sentence-final punctuation
 * sits inside the emphasised run.
 *
 * The delimiters survive parsing as plain text nodes, so a text node that still
 * contains a balanced `**…**` or `*…*` pair is exactly a pair the parser
 * rejected. Convert only those; already-parsed emphasis is untouched, and code
 * spans/blocks never reach a text node. Underscore delimiters are deliberately
 * not handled: intraword `_` (snake_case) would be at risk for a rarer problem.
 */

// CJK text, CJK punctuation and full-width forms that may follow the closing
// delimiter. A run followed by Latin text already parses correctly.
const CJK_BOUNDARY = '[A-Za-z0-9\\u2E80-\\u9FFF\\u3000-\\u303F\\uFF00-\\uFFEF\\u3001-\\u303F\\u2018-\\u201D\\u2026\\u2014\\u00B7\\u2460-\\u24FF]';
// Punctuation that may legitimately end an emphasised run inside CJK prose.
const CLOSING_PUNCTUATION = '[。，、！？；：（）【】《》「」『』〕〉”’…—·!?,.;:)\\]}]';

const BOLD_PATTERN = new RegExp(
  `(?<!\\*)(\\*\\*)(?![*\\s])([^\\n]{0,400}?${CLOSING_PUNCTUATION})\\*\\*(?!\\*)(?=${CJK_BOUNDARY})`,
  'g',
);
const ITALIC_PATTERN = new RegExp(
  `(?<!\\*)(\\*)(?![*\\s])([^\\n]{0,400}?${CLOSING_PUNCTUATION})\\*(?!\\*)(?=${CJK_BOUNDARY})`,
  'g',
);

interface EmphasisMatch {
  start: number;
  end: number;
  content: string;
  strong: boolean;
}

function collectMatches(value: string): EmphasisMatch[] {
  const matches: EmphasisMatch[] = [];
  const claim = (start: number, end: number, content: string, strong: boolean) => {
    if (matches.some(match => start < match.end && end > match.start)) return;
    matches.push({ start, end, content, strong });
  };

  // Longest delimiter first so `**x**` is never read as an italic pair.
  for (const match of value.matchAll(BOLD_PATTERN)) {
    if (match.index === undefined) continue;
    claim(match.index, match.index + match[0].length, match[2], true);
  }
  for (const match of value.matchAll(ITALIC_PATTERN)) {
    if (match.index === undefined) continue;
    claim(match.index, match.index + match[0].length, match[2], false);
  }

  return matches.sort((left, right) => left.start - right.start);
}

function splitTextNode(node: Text, matches: EmphasisMatch[]): PhrasingContent[] {
  const children: PhrasingContent[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      children.push({ type: 'text', value: node.value.slice(cursor, match.start) });
    }
    children.push({
      type: match.strong ? 'strong' : 'emphasis',
      children: [{ type: 'text', value: match.content }],
    });
    cursor = match.end;
  }
  if (cursor < node.value.length) {
    children.push({ type: 'text', value: node.value.slice(cursor) });
  }
  return children;
}

export function remarkCjkEmphasis() {
  return (tree: Root) => {
    visit(tree, 'text', (node: Text, index, parent) => {
      if (index === undefined || !parent || !Array.isArray(parent.children)) return;
      if (!node.value.includes('*')) return;
      // Sanitized raw HTML is carried as `html` nodes, never as text children
      // of a paragraph, so the text-node guard is already sufficient for code.
      const matches = collectMatches(node.value);
      if (!matches.length) return;
      parent.children.splice(index, 1, ...splitTextNode(node, matches));
    });
  };
}
