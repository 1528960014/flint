import { useEffect, useState } from 'react';
import { daemonSdk } from '@/daemon-sdk';
import { NativeSelect, Tabs, TabsList, TabsPanel, TabsTrigger } from '@/ui';
import type { RuntimeLine } from './useRuntimeJournal';

const FILES = [['index.html','html'], ['styles.css','css'], ['ui.js','ui_js','uiJs'], ['worker.js','worker_js','workerJs']] as const;
export function SparkInspector({ id, lines }: { id: string; lines: RuntimeLine[] }) {
  const [view, setView] = useState<'source' | 'log'>('source');
  const [source, setSource] = useState<Record<string,string> | null>(null);
  const [file, setFile] = useState('index.html');
  const [error, setError] = useState('');
  useEffect(() => {
    if (view !== 'source') return;
    const ctrl = new AbortController();
    setSource(null); setError('');
    void daemonSdk.sparks.get(id, ctrl.signal).then(raw => {
      const src = (raw as { source?: Record<string, unknown> }).source;
      if (!src || typeof src !== 'object') throw new Error('宿主没有返回源码');
      const files: Record<string,string> = {};
      for (const [name,...aliases] of FILES) {
        const value = aliases.map(key => src[key]).find(v => typeof v === 'string');
        if (typeof value === 'string') files[name] = value;
      }
      if (!ctrl.signal.aborted) { setSource(files); setFile(Object.keys(files)[0] ?? ''); }
    }).catch(err => { if (!ctrl.signal.aborted) setError(String(err)); });
    return () => ctrl.abort();
  }, [id, view]);
  const entries = lines.filter(l => l.id === id);
  return <Tabs value={view} onValueChange={next => setView(next === 'log' ? 'log' : 'source')} className="space-y-2">
    <TabsList aria-label="Spark检视"><TabsTrigger value="source">查看源码</TabsTrigger><TabsTrigger value="log">运行日志</TabsTrigger></TabsList>
    <TabsPanel value="source">{error ? <p role="alert">{error}</p> : source === null ? <p>读取源码中…</p> :
      Object.keys(source).length ? <>
        <NativeSelect aria-label="源码文件" className="text-xs" value={file} onChange={e => setFile(e.target.value)}>
          {Object.keys(source).map(name => <option key={name}>{name}</option>)}</NativeSelect>
        <pre className="max-h-60 overflow-auto rounded-lg border border-code-border bg-code-bg p-3 text-xs">{source[file] || '（空文件）'}</pre>
      </> : <p className="text-xs">此记录没有可查看的源文件。</p>}</TabsPanel>
    <TabsPanel value="log" className="max-h-56 overflow-auto text-xs">
      <p className="text-text-muted">实时运行事件（UTC）；Worker消息从打开详情时开始收集，不含历史控制台输出。</p>
      {entries.length ? entries.map((l,i) => <p key={i}>{l.time} · {l.event} {l.reason}</p>) : <p>尚未收到此Spark的事件。</p>}
    </TabsPanel>
  </Tabs>;
}
