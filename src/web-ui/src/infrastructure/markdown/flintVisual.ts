import { visit } from 'unist-util-visit';
import type { Code, Root, RootContent } from 'mdast';

/**
 * `flint-visual` is the native inline visual fence: an agent writes HTML or SVG
 * inside a fenced block and the transcript shows a sandboxed, auto-sized card
 * instead of source text.
 *
 * Accepted spellings:
 * - ```flint-visual title="..."``` (the fence itself)
 * - ```html / ```svg / ```xml whose body starts with `<!-- flint-visual -->`
 * - a standalone `::flint-visual{title="..."}` line directly before an html/svg fence
 *
 * The code node keeps its place in the tree; only the language and two
 * transport attributes change, so the sanitize/streaming pipeline is unchanged.
 * Every other html/svg fence stays a normal code block and gets an explicit
 * preview toggle in the renderer instead.
 */
export const FLINT_VISUAL_LANGUAGE = 'flint-visual';
export const FLINT_VISUAL_MARKER = '<!-- flint-visual -->';
export const FLINT_VISUAL_TITLE_ATTRIBUTE = 'data-flint-visual-title';
export const FLINT_VISUAL_SOURCE_ATTRIBUTE = 'data-flint-visual-source';
export const FLINT_VISUAL_TITLE_MAX_LENGTH = 160;

const VISUAL_SOURCE_LANGUAGES = /^(?:html|htm|svg|xml)$/i;
const DIRECTIVE_PATTERN = /^::flint-visual(?:\{([^}]*)\})?$/;
const TITLE_PATTERN = /(?:^|\s)title\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/;

export interface FlintVisualMeta {
  title?: string;
}

export function sanitizeFlintVisualTitle(value: string | undefined): string | undefined {
  const title = value?.replace(/\s+/g, ' ').trim();
  if (!title) return undefined;
  return title.length > FLINT_VISUAL_TITLE_MAX_LENGTH
    ? `${title.slice(0, FLINT_VISUAL_TITLE_MAX_LENGTH - 1)}…`
    : title;
}

export function parseFlintVisualMeta(meta: string | null | undefined): FlintVisualMeta {
  if (!meta) return {};
  const match = TITLE_PATTERN.exec(meta);
  return { title: sanitizeFlintVisualTitle(match?.[1] ?? match?.[2] ?? match?.[3]) };
}

/** Is this fence the inline-visual spelling (rather than a code block)? */
export function isFlintVisualFence(language: string, value: string): boolean {
  if (language.toLowerCase() === FLINT_VISUAL_LANGUAGE) return true;
  return VISUAL_SOURCE_LANGUAGES.test(language) && value.trimStart().startsWith(FLINT_VISUAL_MARKER);
}

/** Is this a standalone HTML/SVG fence that can offer a one-click preview? */
export function canPreviewAsInlineVisual(language: string): boolean {
  return VISUAL_SOURCE_LANGUAGES.test(language);
}

function markAsVisual(node: Code, meta: FlintVisualMeta) {
  const sourceLanguage = (node.lang ?? '').toLowerCase();
  if (sourceLanguage !== FLINT_VISUAL_LANGUAGE) {
    node.data = {
      ...node.data,
      hProperties: {
        ...node.data?.hProperties,
        [FLINT_VISUAL_SOURCE_ATTRIBUTE]: sourceLanguage,
      },
    };
  }
  if (meta.title) {
    node.data = {
      ...node.data,
      hProperties: { ...node.data?.hProperties, [FLINT_VISUAL_TITLE_ATTRIBUTE]: meta.title },
    };
  }
  node.lang = FLINT_VISUAL_LANGUAGE;
  // The marker line is transport, not content.
  const firstLineEnd = node.value.indexOf('\n');
  if (node.value.trimStart().startsWith(FLINT_VISUAL_MARKER)) {
    node.value = firstLineEnd === -1 ? '' : node.value.slice(firstLineEnd + 1);
  }
}

/** True when the mdast child is a `::flint-visual{...}` directive paragraph. */
function readDirective(node: RootContent | undefined): FlintVisualMeta | null {
  if (!node || node.type !== 'paragraph' || node.children.length !== 1) return null;
  const child = node.children[0];
  if (child.type !== 'text') return null;
  const match = DIRECTIVE_PATTERN.exec(child.value.trim());
  return match ? parseFlintVisualMeta(match[1]) : null;
}

export function remarkFlintVisual() {
  return (tree: Root) => {
    visit(tree, 'paragraph', (node, index, parent) => {
      if (index === undefined || !parent || !Array.isArray(parent.children)) return;
      const meta = readDirective(node);
      if (!meta) return;
      const next = parent.children[index + 1];
      if (!next || next.type !== 'code' || !next.lang || !VISUAL_SOURCE_LANGUAGES.test(next.lang)) return;
      markAsVisual(next, meta);
      parent.children.splice(index, 1);
    });

    visit(tree, 'code', node => {
      const language = node.lang ?? '';
      if (!isFlintVisualFence(language, node.value)) return;
      // An explicit fence may carry its own title in the info string.
      markAsVisual(node, parseFlintVisualMeta(node.meta));
    });
  };
}
