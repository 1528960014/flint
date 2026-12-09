import './shikiTheme.css';
import { Check, Copy, GitCompareArrows } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button } from '../primitives/Button';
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
  const [copied, setCopied] = useState(false);
  const [codeTokensByRow, setCodeTokensByRow] = useState<Map<number, HighlightedLine> | null>(null);

  const parsed = useMemo(() => parseUnifiedDiff(diffText), [diffText]);
  const inferredLang = useMemo(() => inferLanguageFromFilePath(filePath), [filePath]);

  useEffect(() => {
    if (!inferredLang || parsed.rows.length === 0) {
      setCodeTokensByRow(null);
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
      setCodeTokensByRow(null);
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
        setCodeTokensByRow(map);
      })
      .catch(() => {
        if (!cancelled) setCodeTokensByRow(null);
      });
    return () => {
      cancelled = true;
    };
  }, [inferredLang, parsed.rows]);

  const handleCopy = (): void => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(diffText).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-code-bg text-text', className)}>
      <div className="flex items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border bg-surface px-3 py-2 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <GitCompareArrows className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="truncate font-mono text-text" title={filePath ?? 'Unified Diff'}>
            {filePath ?? 'Unified Diff'}
          </span>
          <span className="shrink-0 font-mono text-[11px] text-success">+{parsed.additions}</span>
          <span className="shrink-0 font-mono text-[11px] text-danger">-{parsed.deletions}</span>
        </div>
        <Button variant="ghost" size="sm" onClick={handleCopy} className="h-6 shrink-0 px-2 text-[11px]">
          {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制 Diff'}</span>
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto font-mono text-[12px] leading-[1.6]">
        <table className="w-full border-collapse">
          <tbody>
            {parsed.rows.map((row, idx) => {
              const tokens = codeTokensByRow?.get(idx);
              return (
                <tr
                  key={idx}
                  data-diff-kind={row.kind}
                  className={cn(
                    row.kind === 'add' && 'bg-success/12',
                    row.kind === 'del' && 'bg-danger/12',
                    row.kind === 'hunk' && 'bg-info/10 text-info',
                    row.kind === 'meta' && 'bg-surface/60 text-text-muted',
                  )}
                >
                  <td className="w-10 select-none border-r-[length:var(--flint-hairline)] border-code-border px-1.5 text-right text-[11px] text-text-muted/65">
                    {row.oldLine ?? ''}
                  </td>
                  <td className="w-10 select-none border-r-[length:var(--flint-hairline)] border-code-border px-1.5 text-right text-[11px] text-text-muted/65">
                    {row.newLine ?? ''}
                  </td>
                  <td
                    className={cn(
                      'w-5 select-none text-center font-semibold',
                      row.kind === 'add' && 'text-success',
                      row.kind === 'del' && 'text-danger',
                    )}
                  >
                    {row.prefix}
                  </td>
                  <td className="whitespace-pre pr-3">
                    {tokens
                      ? tokens.map((tok, tokIdx) => (
                          <span key={tokIdx} style={{ color: tok.color }}>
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
