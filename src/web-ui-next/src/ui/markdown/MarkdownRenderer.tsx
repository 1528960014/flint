import './shikiTheme.css';
import { memo, useMemo, type ComponentPropsWithoutRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '../primitives/cn';
import { CodeBlock } from './CodeBlock';
import { analyzeCodeFences } from './codeFenceGuard';
import { parseLocalFileLink } from './markdownUtils';

export interface MarkdownRendererProps {
  content: string;
  streaming?: boolean;
  onOpenFileLink?: (filePath: string, line?: number) => void;
  className?: string;
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  streaming = false,
  onOpenFileLink,
  className,
}: MarkdownRendererProps) {
  const fenceAnalysis = useMemo(() => analyzeCodeFences(content), [content]);

  // Track fence index during render to identify whether the trailing block is unclosed.
  let seenFenceCount = 0;

  return (
    <div
      className={cn(
        'text-[13.5px] leading-[1.65] text-text break-words [&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5 [&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-border-strong [&_blockquote]:pl-3 [&_blockquote]:text-text-muted [&_h1]:mt-4 [&_h1]:mb-2 [&_h1]:text-base [&_h1]:font-semibold [&_h2]:mt-3.5 [&_h2]:mb-1.5 [&_h2]:text-[15px] [&_h2]:font-semibold [&_h3]:mt-3 [&_h3]:mb-1 [&_h3]:text-sm [&_h3]:font-semibold [&_table]:my-2.5 [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:border-border [&_th]:bg-surface [&_th]:px-2.5 [&_th]:py-1.5 [&_th]:text-left [&_th]:text-xs [&_td]:border [&_td]:border-border [&_td]:px-2.5 [&_td]:py-1.5 [&_td]:text-xs',
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a({ href, children, ...props }: ComponentPropsWithoutRef<'a'>) {
            const localLink = parseLocalFileLink(href);
            if (localLink && onOpenFileLink) {
              return (
                <button
                  type="button"
                  onClick={() => onOpenFileLink(localLink.path, localLink.line)}
                  className="inline font-mono text-[12.5px] text-accent underline decoration-accent/50 underline-offset-2 hover:decoration-accent cursor-pointer bg-transparent border-0 p-0"
                >
                  {children}
                </button>
              );
            }
            return (
              <a
                href={href}
                target="_blank"
                rel="noreferrer noopener"
                className="text-accent underline decoration-accent/50 underline-offset-2 hover:decoration-accent"
                {...props}
              >
                {children}
              </a>
            );
          },
          pre({ children }) {
            return <>{children}</>;
          },
          code({ className: codeClass, children }) {
            const langMatch = /language-([\w-]+)/.exec(codeClass ?? '');
            const rawText = String(children ?? '');
            const isBlock = Boolean(langMatch) || rawText.includes('\n');
            if (!isBlock) {
              return (
                <code className="rounded bg-code-bg px-1.5 py-0.5 font-mono text-[12px] text-text border-[length:var(--flint-hairline)] border-code-border">
                  {children}
                </code>
              );
            }

            seenFenceCount += 1;
            const isTrailingUnclosed =
              streaming &&
              fenceAnalysis.hasUnclosedFence &&
              seenFenceCount >= fenceAnalysis.totalFences;

            return (
              <CodeBlock
                code={rawText.replace(/\n$/, '')}
                language={langMatch?.[1] ?? null}
                streaming={streaming}
                fenceClosed={!isTrailingUnclosed}
              />
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
