import { CopyCodeButton } from './CopyCodeButton';
import './shikiTheme.css';
import { GitCompareArrows } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { cn } from '../primitives/cn';
import {
  highlightCodeToTokens,
  inferLanguageFromFilePath,
  type HighlightedLine,
} from './adapters/shikiLazy';
import { parseUnifiedDiff } from './diffParser';

export interface UnifiedDiffViewerProps {
  filePath?: string;
  diffText: string;
  className?: string;
}

/**
 * Zero-Monaco readonly Unified Diff viewer with dual line numbers,
 * semantic +/- tinting, and lazy `shiki/core` line syntax highlighting.
 */
export function UnifiedDiffViewer({
  filePath,
  diffText,
  className,
}: UnifiedDiffViewerProps) {
  const [highlight, setHighlight] = useState<{ source: string; lang: string; rows: Map<number, HighlightedLine> } | null>(null);

  const parsed = useMemo(() => parseUnifiedDiff(diffText), [diffText]);
  const inferredLang = useMemo(() => inferLanguageFromFilePath(filePath), [filePath]);

  const codeTokensByRow = highlight?.source === diffText && highlight.lang === inferredLang ? highlight.rows : null;

  useEffect(() => {
    if (!inferredLang || parsed.rows.length === 0) {
      setHighlight(null);
      return;
    }
    const codeIndices: number[] = [];
    const codeLines: string[] = [];
    parsed.rows.forEach((row, idx) => {
      if (row.kind === 'add' || row.kind === 'del' || row.kind === 'context') {
        codeIndices.push(idx);
        codeLines.push(row.content);
      }
    });
    if (codeLines.length === 0) {
      setHighlight(null);
      return;
    }

    let cancelled = false;
    void highlightCodeToTokens(codeLines.join('\n'), inferredLang)
      .then(result => {
        if (cancelled || !result) return;
        const map = new Map<number, HighlightedLine>();
        codeIndices.forEach((rowIdx, i) => {
          const lineTokens = result[i];
          if (lineTokens) map.set(rowIdx, lineTokens);
        });
        setHighlight({ source: diffText, lang: inferredLang, rows: map });
      })
      .catch(() => {
        if (!cancelled) setHighlight(null);
      });
    return () => {
      cancelled = true;
    };
  }, [diffText, inferredLang, parsed.rows]);

  return (
    <div data-slot="unified-diff" className={cn('flex h-full min-h-0 min-w-0 flex-col bg-code-bg text-text', className)}>
      <div className="flex items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border bg-surface px-3 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <GitCompareArrows className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate font-mono text-text" title={filePath ?? 'Unified Diff'}>
            {filePath ?? 'Unified Diff'}
          </span>
          <span className="shrink-0 font-mono text-[11px] text-[color:var(--diff-plus)]">+{parsed.additions}</span>
          <span className="shrink-0 font-mono text-[11px] text-[color:var(--diff-minus)]">-{parsed.deletions}</span>
        </div>
        <CopyCodeButton source={diffText} label="复制 Diff" />
      </div>

      <div tabIndex={0} role="region" aria-label="差异行" className="markdown-x-scroll flint-focus-inset min-h-0 flex-1 overflow-auto font-mono text-[12px] leading-[1.6]">
        <table className="w-full border-collapse">
          <tbody>
            {parsed.rows.map((row, idx) => {
              const tokens = codeTokensByRow?.get(idx);
              return (
                <tr
                  key={idx}
                  data-diff-kind={row.kind}
                  className={cn(
                    row.kind === 'add' && 'bg-success/10',
                    row.kind === 'del' && 'bg-danger/10',
                    row.kind === 'hunk' && 'bg-info/5 text-info',
                    row.kind === 'meta' && 'bg-surface/60 text-text-muted',
                  )}
                >
                  <td className="w-10 select-none border-r-[length:var(--flint-hairline)] border-code-border px-1.5 text-right text-[11px] text-text-muted">
                    {row.oldLine ?? ''}
                  </td>
                  <td className="w-10 select-none border-r-[length:var(--flint-hairline)] border-code-border px-1.5 text-right text-[11px] text-text-muted">
                    {row.newLine ?? ''}
                  </td>
                  <td
                    className={cn(
                      'w-5 select-none text-center font-semibold',
                      row.kind === 'add' && 'text-[color:var(--diff-plus)]',
                      row.kind === 'del' && 'text-[color:var(--diff-minus)]',
                    )}
                  >
                    {row.prefix}
                  </td>
                  <td className="whitespace-pre pr-3">
                    {tokens
                      ? tokens.map((tok, tokIdx) => (
                          <span key={tokIdx} style={{ color: tok.color ? `color-mix(in srgb, var(--flint-text) 76%, ${tok.color})` : undefined }}>
                            {tok.content}
                          </span>
                        ))
                      : row.content || ' '}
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
