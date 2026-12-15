import { CopyCodeButton } from './CopyCodeButton';
import { useEffect, useId, useMemo, useState } from 'react';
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
  /** Display only: a streamed closing marker can arrive one character at a time. */
  pendingCloser?: string;
}

const STREAM_HIGHLIGHT_DEBOUNCE_MS = 120;
const PREVIEW_LINES = 16;

export function CodeBlock({
  code,
  language,
  streaming = false,
  fenceClosed = true,
  className, pendingCloser,
}: CodeBlockProps) {
  const [tokens, setTokens] = useState<{ code: string; lang: string; lines: HighlightedLine[] } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const codeId = useId();
  const visibleCode = streaming && pendingCloser ? code.slice(0, -pendingCloser.length) : code;
  const { lineCount, preview } = useMemo(() => {
    let lines = 1, end = visibleCode.length;
    for (let i = visibleCode.indexOf('\n'); i >= 0; i = visibleCode.indexOf('\n', i + 1)) {
      if (lines++ === PREVIEW_LINES) end = i;
    }
    return { lineCount: lines, preview: visibleCode.slice(0, end) };
  }, [visibleCode]);
  const displayed = expanded ? visibleCode : preview;

  const normalizedLang = normalizeShikiLanguage(language);
  const allowHighlight = Boolean(
    normalizedLang && shouldRunShikiHighlight({ streaming, fenceClosed }),
  );

  const lines = allowHighlight && tokens?.code === displayed && tokens.lang === normalizedLang ? tokens.lines : null;

  useEffect(() => {
    if (!allowHighlight || !normalizedLang) {
      setTokens(null);
      return;
    }

    let cancelled = false;
    const delay = streaming ? STREAM_HIGHLIGHT_DEBOUNCE_MS : 0;

    const run = () => {
      void highlightCodeToTokens(displayed, normalizedLang)
        .then(result => {
          if (!cancelled) {
            setTokens(result ? { code: displayed, lang: normalizedLang, lines: result } : null);
          }
        })
        .catch(() => {
          if (!cancelled) setTokens(null);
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
  }, [allowHighlight, displayed, normalizedLang, streaming]);

  return (
    <div
      data-shiki-state={lines ? 'highlighted' : allowHighlight ? 'pending' : 'deferred'}
      className={cn(
        'my-2.5 overflow-hidden rounded-xl border-[length:var(--flint-hairline)] border-code-border bg-code-bg',
        className,
      )}
    >
      <div className="flex items-center justify-between border-b-[length:var(--flint-hairline)] border-code-border bg-surface/80 px-3.5 py-1.5 text-meta text-text-muted">
        <span title={language || 'text'} className="min-w-0 truncate font-mono uppercase tracking-wide">{language || 'text'}</span>
        <div className="flex shrink-0 items-center gap-1">
          {lineCount > PREVIEW_LINES && <Button variant="ghost" size="sm" className="h-6 text-meta"
            aria-controls={codeId} aria-expanded={expanded} onClick={() => setExpanded(on => !on)}>
            {expanded ? '收起代码' : '展开 ' + lineCount + ' 行'}
          </Button>}
          <CopyCodeButton source={code} />
        </div>
      </div>
      <pre id={codeId} tabIndex={0} aria-label={(language || 'text') + ' 代码'} className="markdown-x-scroll flint-focus-inset m-0 overflow-x-auto px-3.5 py-3 font-mono text-[12.5px] leading-[1.65] text-text">
        {lines ? (
          <code>
            {lines.map((line, lineIdx) => (
              <span key={lineIdx}>
                {lineIdx > 0 && '\n'}
                {line.map((tok, tokIdx) => (
                  <span key={tokIdx} style={{
                    color: tok.color,
                    fontStyle: tok.fontStyle && (tok.fontStyle & 1) !== 0 ? 'italic' : undefined,
                    fontWeight: tok.fontStyle && (tok.fontStyle & 2) !== 0 ? 600 : undefined,
                  }}>{tok.content}</span>
                ))}
              </span>
            ))}
          </code>
        ) : (
          <code>{displayed}</code>
        )}
      </pre>
    </div>
  );
}
