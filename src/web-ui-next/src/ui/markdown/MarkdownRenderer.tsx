import './shikiTheme.css';
import './markdownMotion.css';
import { isPlainProse, partitionMarkdown, stableTablePreview, type MarkdownParts, type SimpleFence } from './streamParts';
import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '../primitives/Table';
import { cn } from '../primitives/cn';
import { CodeBlock } from './CodeBlock';
import { renderedFenceClosed } from './codeFenceGuard';
import { parseLocalFileLink } from './markdownUtils';

export interface MarkdownRendererProps {
  /** Return null/undefined to retain the standard code block. */
  renderFence?: (input: { code: string; language: string | null; streaming: boolean; fenceClosed: boolean }) => ReactNode;
  content: string;
  streaming?: boolean;
  onOpenFileLink?: (filePath: string, line?: number) => void;
  className?: string;
}
const RenderContext = createContext<MarkdownRendererProps & { enter?: boolean }>({ content: '' });

// Hoist component identities: adding a token must not remount an earlier
// highlighted block, reset its copy feedback or replace its scroll element.
const components: Components = {
  p: function Paragraph({ children }) {
    const { enter } = useContext(RenderContext);
    return <p className={enter ? 'markdown-paragraph-in' : undefined}>{children}</p>;
  },
  a: function MarkdownLink({ href, children }) {
    const { onOpenFileLink } = useContext(RenderContext);
    const local = parseLocalFileLink(href);
    if (local && onOpenFileLink) return <button type="button" onClick={() => onOpenFileLink(local.path, local.line)}
      className="cursor-pointer bg-transparent p-0 font-mono text-accent underline underline-offset-2">{children}</button>;
    return <a href={href} target="_blank" rel="noreferrer noopener" className="text-accent underline underline-offset-2">{children}</a>;
  },
  table: ({ children, node }) => {
    const head = node?.children.find(n => n.type === 'element' && n.tagName === 'thead');
    const tr = head?.type === 'element' ? head.children.find(n => n.type === 'element') : null;
    const count = tr?.type === 'element' ? tr.children.filter(n => n.type === 'element').length : 1;
    return <Table aria-label="Markdown 表格" className="w-full table-fixed text-xs" style={{ minWidth: count * 10 + 'ch' }}
    viewportClassName="flint-focus-inset my-2.5 overflow-x-auto rounded-lg border-[length:var(--flint-hairline)] border-border"
    viewportProps={{ tabIndex: 0, role: 'region', 'aria-label': 'Markdown 表格' }}>{children}</Table>;
  },
  thead: ({ children }) => <TableHeader>{children}</TableHeader>,
  tbody: ({ children }) => <TableBody>{children}</TableBody>,
  tr: ({ children }) => <TableRow>{children}</TableRow>,
  th: ({ children, style }) => <TableHead style={style}>{children}</TableHead>,
  td: ({ children, style }) => <TableCell className="min-w-20" style={style}>{children}</TableCell>,
  code: ({ children }) => <code className="rounded-md border-[length:var(--flint-hairline)] border-code-border bg-code-bg px-1.5 py-0.5 font-mono text-[0.875em]">{children}</code>,
  pre: function MarkdownPre({ node, children }) {
    const ctx = useContext(RenderContext);
    const code = node?.children[0];
    if (code?.type !== 'element' || code.tagName !== 'code') return <pre>{children}</pre>;
    const raw = code.children.map(child => child.type === 'text' ? child.value : '').join('');
    const classes = code.properties.className;
    const lang = Array.isArray(classes) ? classes.find(c => typeof c === 'string' && c.startsWith('language-')) : null;
    const start = node?.position?.start.offset, end = node?.position?.end.offset;
    const fence = { code: raw.replace(/\n$/, ''), language: typeof lang === 'string' ? lang.slice(9) : null,
      streaming: !!ctx.streaming, fenceClosed: start !== undefined && end !== undefined &&
        renderedFenceClosed(ctx.content.slice(start, end), raw) };
    return ctx.renderFence?.(fence) ?? <CodeBlock {...fence} fenceClosed={!ctx.streaming || fence.fenceClosed} />;
  },
};
const plugins = [remarkGfm];

const Piece = memo(function Piece(props: MarkdownRendererProps & { enter: boolean; fence?: SimpleFence; tail: boolean }) {
  if (props.fence) {
    const fence = { ...props.fence, streaming: !!props.streaming };
    const partial = !fence.fenceClosed && !props.content.endsWith('\n') && /(?:^|\n) {0,3}(`+|~+)[ \t]*$/.exec(fence.code);
    const marker = partial && /^(`+|~+)/.exec(props.content)?.[1];
    const pendingCloser = marker && partial && partial[1]![0] === marker[0] && partial[1]!.length < marker.length
      ? partial[0] : undefined;
    return props.renderFence?.(fence) ?? <CodeBlock {...fence} pendingCloser={pendingCloser} fenceClosed={!props.streaming || fence.fenceClosed} />;
  }
  const source = props.streaming && props.tail ? stableTablePreview(props.content) : props.content;
  if (!source) return null;
  if (isPlainProse(source)) return <p className={props.enter ? 'markdown-paragraph-in' : undefined}>{source}</p>;
  return <RenderContext.Provider value={props}>
    <ReactMarkdown components={components} remarkPlugins={plugins}>{source}</ReactMarkdown>
  </RenderContext.Provider>;
});

export const MarkdownRenderer = memo(function MarkdownRenderer(props: MarkdownRendererProps) {
  const previous = useRef<MarkdownParts | undefined>(undefined);
  const [firstLength] = useState(props.content.length); // initial mount, including recycled history
  const view = useMemo(() => partitionMarkdown(props.content, previous.current), [props.content]);
  useLayoutEffect(() => { previous.current = view; }, [view]);
  return <div className={cn('min-w-0 text-body text-text break-words [&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5 [&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-border-strong [&_blockquote]:pl-3 [&_blockquote]:text-text-muted [&_h1]:mt-4 [&_h1]:mb-2 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:mt-3.5 [&_h2]:mb-1.5 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mt-3 [&_h3]:mb-1 [&_h3]:text-body [&_h3]:font-semibold', props.className)}>
      {view.parts.map((part, index) => <Piece key={part.start} content={part.source} fence={part.fence} tail={index === view.parts.length - 1} streaming={props.streaming}
        enter={!!props.streaming && part.start > 0 && part.start >= firstLength}
        onOpenFileLink={props.onOpenFileLink} renderFence={props.renderFence} />)}
    </div>;
});
