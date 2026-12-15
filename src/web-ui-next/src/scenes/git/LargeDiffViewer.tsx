import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, EmptyState, ErrorCard, cn } from '@/ui';
import { useCopyFeedback } from '@/ui/markdown/useCopyFeedback';
import { diffWindow, type DiffIndex } from './diffIndex';

const LINE = 20, OVERSCAN = 8;
// Chromium clamps very tall CSS boxes. Compress only the scrollbar, never
// the line height, so even a multi-million-line patch can reach its last row.
const MAX_EXTENT = 8_000_000;
function DiffRows({ text, index }: { text: string; index: DiffIndex }) {
  const host = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(480);
  const [scroll, setScroll] = useState(0);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const measure = () => setHeight(el.clientHeight || 480);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => observer?.disconnect();
  }, []);
  const full = index.rows * LINE, extent = Math.min(full, MAX_EXTENT);
  const logical = full === extent ? scroll : scroll * (full - height) / Math.max(1, extent - height);
  const first = Math.max(0, Math.floor(logical / LINE) - OVERSCAN);
  const count = Math.ceil(height / LINE) + OVERSCAN * 2 + 1;
  const rows = useMemo(() => diffWindow(text, index, first, count), [text, index, first, count]);
  return <div data-slot="large-diff-scroll" tabIndex={0} role="region" aria-label="差异行"
    ref={host} onScroll={e => setScroll(e.currentTarget.scrollTop)}
    className="flint-focus-inset relative min-h-0 flex-1 overflow-auto [overflow-anchor:none] font-mono text-xs">
    <div role="table" aria-rowcount={index.rows} aria-label="统一差异" className="relative min-w-full" style={{ height: extent }}>
      <div role="rowgroup" className="absolute inset-0">
        {rows.map((r, i) => <div role="row" aria-rowindex={first + i + 1} data-diff-kind={r.kind} key={first + i}
          style={{ transform: `translateY(${scroll + (first + i) * LINE - logical}px)` }}
          className={cn('absolute left-0 top-0 grid w-max min-w-full grid-cols-[6ch_6ch_3ch_1fr] whitespace-pre leading-5',
            r.kind === 'add' && 'bg-success/5', r.kind === 'del' && 'bg-danger/5',
            r.kind === 'meta' && 'text-text-muted', r.kind === 'hunk' && 'bg-info/5 text-info')}>
          <span role="cell" className="select-none border-e-[length:var(--flint-hairline)] border-code-border pe-1 text-end text-text-muted">{r.oldLine}</span>
          <span role="cell" className="select-none border-e-[length:var(--flint-hairline)] border-code-border pe-1 text-end text-text-muted">{r.newLine}</span>
          <span role="cell" className="select-none text-center">{r.prefix}</span>
          <span role="cell">{r.content || ' '}</span>
        </div>)}
      </div>
    </div>
  </div>;
}

export function LargeDiffViewer({ filePath, diffText }: { filePath: string; diffText: string }) {
  const [attempt, retry] = useState(0);
  const [result, setResult] = useState<{ source: string; index?: DiffIndex; error?: string } | null>(null);
  const { copy, status } = useCopyFeedback(diffText);
  useEffect(() => {
    let worker: Worker | undefined, live = true;
    const failed = (message: string) => { if (live) setResult({ source: diffText, error: message }); worker?.terminate(); };
    try {
      worker = new Worker(new URL('./diffIndex.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e: MessageEvent<DiffIndex>) => {
        if (live) setResult({ source: diffText, index: e.data });
        worker?.terminate();
      };
      worker.onerror = e => failed(e.message || '索引线程不可用');
      worker.onmessageerror = () => failed('无法读取索引');
      worker.postMessage(diffText);
    } catch (err) { failed(String(err)); }
    return () => { live = false; worker?.terminate(); };
  }, [diffText, attempt]);
  const current = result?.source === diffText ? result : null;
  return <section data-slot="large-diff" className="flex min-h-0 min-w-0 flex-1 flex-col bg-code-bg text-text">
    <header className="flex h-9 shrink-0 items-center gap-2 border-b-[length:var(--flint-hairline)] border-border bg-surface px-3 text-xs">
      <span className="min-w-0 flex-1 truncate font-mono" title={filePath}>{filePath}</span>
      {current?.index && <><span className="text-success">+{current.index.additions}</span>
        <span className="text-danger">-{current.index.deletions}</span></>}
      <Button variant="ghost" size="sm" onClick={copy}>{status === 'ready' ? '复制 Diff' : status === 'copied' ? '已复制' : '复制失败'}</Button>
    </header>
    {current?.error ? <ErrorCard title="Diff 索引失败" detail={current.error} action={<Button onClick={() => { setResult(null); retry(n => n + 1); }}>重试</Button>} />
      : !current?.index ? <p role="status" className="p-4 text-sm text-text-muted">正在索引差异…</p>
      : current.index.rows ? <DiffRows text={diffText} index={current.index} />
      : <EmptyState title="暂无可展示的文本差异" />}
  </section>;
}
