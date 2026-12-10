import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { createBlockId } from '@/domains/document-tools/markdown/blockId';

/** Schema helpers have no eager PM/Tiptap runtime imports. */
export async function markdownExtensions() {
  const [{Extension, Node, mergeAttributes}, {Plugin, PluginKey}, {Decoration, DecorationSet}] = await Promise.all([
    import('@tiptap/core'), import('@tiptap/pm/state'), import('@tiptap/pm/view'),
  ]);

  function parseAlignments(value: string | null): Array<string | null> {
    if (!value) {
      return [];
    }

    return value
      .split(',')
      .map(item => item.trim() || null);
  }

  function serializeAlignments(value: unknown): string | null {
    if (!Array.isArray(value) || value.length === 0) {
      return null;
    }

    return value
      .map(item => (typeof item === 'string' ? item : ''))
      .join(',');
  }

  const MarkdownTable = Node.create({
    name: 'markdownTable',
    group: 'block',
    content: 'markdownTableRow+',
    isolating: true,

    addAttributes() {
      return {
        align: {
          default: [],
          parseHTML: (element: HTMLElement) => parseAlignments(element.getAttribute('data-column-align')),
          renderHTML: (attributes: Record<string, unknown>) => {
            const align = serializeAlignments(attributes.align);
            return align ? { 'data-column-align': align } : {};
          },
        },
      };
    },

    parseHTML() {
      return [{ tag: 'table[data-type="markdown-table"]' }, { tag: 'table' }];
    },

    renderHTML({ HTMLAttributes }) {
      return ['div', { class: 'table-wrapper' },
        ['table', mergeAttributes(HTMLAttributes, { 'data-type': 'markdown-table' }), ['tbody', 0]]];
    },
  });

  const MarkdownTableRow = Node.create({
    name: 'markdownTableRow',
    content: '(markdownTableHeader|markdownTableCell)+',

    parseHTML() {
      return [{ tag: 'tr' }];
    },

    renderHTML({ HTMLAttributes }) {
      return ['tr', mergeAttributes(HTMLAttributes), 0];
    },
  });

  const MarkdownTableHeader = Node.create({
    name: 'markdownTableHeader',
    content: 'inline*',

    parseHTML() {
      return [{ tag: 'th' }];
    },

    renderHTML({ HTMLAttributes }) {
      return ['th', mergeAttributes(HTMLAttributes), 0] as const;
    },
  });

  const MarkdownTableCell = Node.create({
    name: 'markdownTableCell',
    content: 'inline*',

    parseHTML() {
      return [{ tag: 'td' }];
    },

    renderHTML({ HTMLAttributes }) {
      return ['td', mergeAttributes(HTMLAttributes), 0] as const;
    },
  });

  const ALIGNABLE_TYPES = [
    'paragraph',
    'heading',
    'bulletList',
    'orderedList',
    'taskList',
    'blockquote',
    'codeBlock',
    'horizontalRule',
    'details',
    'renderOnlyBlock',
    'rawHtmlBlock',
  ];

  const MarkdownAlignmentExtension = Extension.create({
    name: 'markdownAlignment',

    addGlobalAttributes() {
      return [
        {
          types: ALIGNABLE_TYPES,
          attributes: {
            align: {
              default: null,
              parseHTML: (element: HTMLElement) => (
                element.getAttribute('data-align') ??
                element.style.textAlign ??
                null
              ),
              renderHTML: (attributes: Record<string, unknown>) => {
                const align = typeof attributes.align === 'string' && /^(left|right|center|justify)$/.test(attributes.align)
                  ? attributes.align
                  : null;

                return align
                  ? {
                      'data-align': align,
                      style: `text-align: ${align};`,
                    }
                  : {};
              },
            },
            alignGroup: {
              default: null,
              parseHTML: (element: HTMLElement) => element.getAttribute('data-align-group'),
              renderHTML: (attributes: Record<string, unknown>) => {
                const alignGroup = attributes.alignGroup;
                return alignGroup !== null && alignGroup !== undefined
                  ? { 'data-align-group': String(alignGroup) }
                  : {};
              },
            },
          },
        },
      ];
    },
  });

  const TOP_LEVEL_TYPES = [
    'paragraph',
    'heading',
    'bulletList',
    'orderedList',
    'taskList',
    'blockquote',
    'codeBlock',
    'horizontalRule',
    'markdownTable',
    'details',
    'frontmatter',
    'renderOnlyBlock',
    'rawHtmlBlock',
  ];

  const BlockIdExtension = Extension.create({
    name: 'blockId',

    addGlobalAttributes() {
      return [
        {
          types: TOP_LEVEL_TYPES,
          attributes: {
            blockId: {
              default: null,
              parseHTML: (element: HTMLElement) => element.getAttribute('data-block-id'),
              renderHTML: (attributes: Record<string, unknown>) => (
                attributes.blockId
                  ? { 'data-block-id': attributes.blockId }
                  : {}
              ),
            },
          },
        },
      ];
    },

    addProseMirrorPlugins() {
      return [
        new Plugin({
          appendTransaction: (
            _transactions: readonly Transaction[],
            _oldState: EditorState,
            newState: EditorState,
          ) => {
            let transaction = newState.tr;
            let hasChanges = false;
            const seen = new Set<string>();

            newState.doc.forEach((node: ProseMirrorNode, offset: number) => {
              if (node.attrs.blockId && !seen.has(node.attrs.blockId)) {
                seen.add(node.attrs.blockId);
                return;
              }
              if (!TOP_LEVEL_TYPES.includes(node.type.name)) {
                return;
              }

              transaction = transaction.setNodeMarkup(offset, undefined, {
                ...node.attrs,
                blockId: createBlockId(),
              });
              hasChanges = true;
            });

            return hasChanges ? transaction : null;
          },
        }),
      ];
    },
  });

  // Markdown soft breaks (a single newline inside a paragraph) mean "space", not
  // "line break". We keep the newline in the document so saving preserves the
  // file's original wrapping, and only relax whitespace collapsing on that line
  // ending, so `.ProseMirror { white-space: break-spaces }` stops turning a
  // hard-wrapped source paragraph into a column as wide as the source lines.
  const softBreakPluginKey = new PluginKey('softBreak');

  const SOFT_BREAK_CLASS = 'whitespace-normal';

  // CRLF files keep both characters in the same text node, and CR is a segment
  // break on its own, so the decoration has to cover the whole line ending.
  const SOFT_BREAK_PATTERN = /\r?\n/g;

  function collectSoftBreaks(doc: ProseMirrorNode): import('@tiptap/pm/view').DecorationSet {
    const decorations: import('@tiptap/pm/view').Decoration[] = [];

    doc.descendants((node: ProseMirrorNode, pos: number, parent: ProseMirrorNode | null) => {
      if (!node.isText || parent?.type.spec.code) {
        return;
      }

      const text = node.text ?? '';
      SOFT_BREAK_PATTERN.lastIndex = 0;
      for (let match = SOFT_BREAK_PATTERN.exec(text); match; match = SOFT_BREAK_PATTERN.exec(text)) {
        const from = pos + match.index;
        decorations.push(Decoration.inline(from, from + match[0].length, { class: SOFT_BREAK_CLASS }));
      }
    });

    return DecorationSet.create(doc, decorations);
  }

  const SoftBreakExtension = Extension.create({
    name: 'softBreak',

    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: softBreakPluginKey,
          state: {
            init: (_config: unknown, state: EditorState) => collectSoftBreaks(state.doc),
            apply: (transaction: Transaction, decorations: import('@tiptap/pm/view').DecorationSet) => (
              transaction.docChanged ? collectSoftBreaks(transaction.doc) : decorations
            ),
          },
          props: {
            decorations(state: EditorState) {
              return softBreakPluginKey.getState(state) as import('@tiptap/pm/view').DecorationSet | undefined;
            },
          },
        }),
      ];
    },
  });
  return [MarkdownTable, MarkdownTableRow, MarkdownTableHeader, MarkdownTableCell, MarkdownAlignmentExtension, BlockIdExtension, SoftBreakExtension];
}
