import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '../primitives/Button';
import { cn } from '../primitives/cn';
import {
  highlightCodeToTokens,
  normalizeShikiLanguage,
  type HighlightedLine,
} from './adapters/shikiLazy';
import { shouldRunShikiHighlight } from './codeFenceGuard';

export interface CodeBlockProps {
  code: string;
  language?: string | null;
  streaming?: boolean;
  fenceClosed?: boolean;
  className?: string;
}

const STREAM_HIGHLIGHT_DEBOUNCE_MS = 120;

export function CodeBlock({
  code,
  language,
  streaming = false,
  fenceClosed = true,
  className,
}: CodeBlockProps) {
  const [lines, setLines] = useState<HighlightedLine[] | null>(null);
  const [copied, setCopied] = useState(false);

  const normalizedLang = normalizeShikiLanguage(language);
  const allowHighlight = Boolean(
    normalizedLang && shouldRunShikiHighlight({ streaming, fenceClosed }),
  );

  useEffect(() => {
    if (!allowHighlight || !normalizedLang) {
      setLines(null);
      return;
    }

    let cancelled = false;
    const delay = streaming ? STREAM_HIGHLIGHT_DEBOUNCE_MS : 0;

    const run = () => {
      void highlightCodeToTokens(code, normalizedLang)
        .then(result => {
          if (!cancelled) {
            setLines(result);
          }
        })
        .catch(() => {
          if (!cancelled) setLines(null);
        });
    };

    if (delay > 0) {
      const timer = setTimeout(run, delay);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }

    run();
    return () => {
      cancelled = true;
    };
  }, [allowHighlight, code, normalizedLang, streaming]);

  const handleCopy = (): void => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(code).catch(() => {});
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div
      data-shiki-state={lines ? 'highlighted' : allowHighlight ? 'pending' : 'deferred'}
      className={cn(
        'my-2.5 overflow-hidden rounded-xl border-[length:var(--flint-hairline)] border-code-border bg-code-bg',
        className,
      )}
    >
      <div className="flex items-center justify-between border-b-[length:var(--flint-hairline)] border-code-border bg-surface/60 px-3 py-1.5 text-[11px] text-text-muted">
        <span className="font-mono uppercase tracking-wide">{language || 'text'}</span>
        <Button variant="ghost" size="sm" onClick={handleCopy} className="h-6 px-2 text-[11px]">
          {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </Button>
      </div>
      <pre className="m-0 overflow-x-auto p-3 font-mono text-[12.5px] leading-[1.6] text-text">
        {lines ? (
          <code>
            {lines.map((line, lineIdx) => (
              <span key={lineIdx} className="block min-h-[1.6em]">
                {line.length === 0 ? (
                  '\n'
                ) : (
                  line.map((tok, tokIdx) => (
                    <span
                      key={tokIdx}
                      style={{
                        color: tok.color,
                        fontStyle: tok.fontStyle && (tok.fontStyle & 1) !== 0 ? 'italic' : undefined,
                        fontWeight: tok.fontStyle && (tok.fontStyle & 2) !== 0 ? 600 : undefined,
                      }}
                    >
                      {tok.content}
                    </span>
                  ))
                )}
              </span>
            ))}
          </code>
        ) : (
          <code>{code}</code>
        )}
      </pre>
    </div>
  );
}
