import './shikiTheme.css';
import { Check, Copy, FileCode2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '../primitives/Button';
import { cn } from '../primitives/cn';
import {
  highlightCodeToTokens,
  inferLanguageFromFilePath,
  normalizeShikiLanguage,
  type HighlightedLine,
} from './adapters/shikiLazy';

export interface ReadonlyCodeViewerProps {
  filePath: string;
  content: string;
  language?: string | null;
  highlightLine?: number;
  className?: string;
}

/**
 * Zero-Monaco readonly file preview renderer backed by lazy `shiki/core` (JS engine).
 */
export function ReadonlyCodeViewer({
  filePath,
  content,
  language,
  highlightLine,
  className,
}: ReadonlyCodeViewerProps) {
  const [highlightedLines, setHighlightedLines] = useState<HighlightedLine[] | null>(null);
  const [copied, setCopied] = useState(false);

  const resolvedLang = useMemo(
    () => normalizeShikiLanguage(language) ?? inferLanguageFromFilePath(filePath),
    [filePath, language],
  );
  const rawLines = useMemo(() => content.split(/\r?\n/), [content]);

  useEffect(() => {
    if (!resolvedLang || !content) {
      setHighlightedLines(null);
      return;
    }
    let cancelled = false;
    void highlightCodeToTokens(content, resolvedLang)
      .then(result => {
        if (!cancelled) setHighlightedLines(result);
      })
      .catch(() => {
        if (!cancelled) setHighlightedLines(null);
      });
    return () => {
      cancelled = true;
    };
  }, [content, resolvedLang]);

  const handleCopy = (): void => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(content).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-code-bg text-text', className)}>
      <div className="flex items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border bg-surface px-3 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate font-mono text-text" title={filePath}>
            {filePath}
          </span>
          {resolvedLang ? (
            <span className="shrink-0 rounded bg-surface-elevated px-1.5 py-0.5 font-mono text-[10px] uppercase text-text-muted">
              {resolvedLang}
            </span>
          ) : null}
        </div>
        <Button variant="ghost" size="sm" onClick={handleCopy} className="h-6 shrink-0 px-2 text-[11px]">
          {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto font-mono text-[12px] leading-[1.6]">
        <table className="w-full border-collapse">
          <tbody>
            {rawLines.map((plain, idx) => {
              const lineNo = idx + 1;
              const isHighlighted = highlightLine === lineNo;
              const tokens = highlightedLines?.[idx];
              return (
                <tr
                  key={lineNo}
                  data-line={lineNo}
                  className={cn(isHighlighted && 'bg-selection/80')}
                >
                  <td className="w-12 select-none border-r-[length:var(--flint-hairline)] border-code-border pr-2.5 text-right align-top text-[11px] text-text-muted/70">
                    {lineNo}
                  </td>
                  <td className="whitespace-pre px-3 align-top">
                    {tokens
                      ? tokens.map((tok, tokIdx) => (
                          <span key={tokIdx} style={{ color: tok.color }}>
                            {tok.content}
                          </span>
                        ))
                      : plain || ' '}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
