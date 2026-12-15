import { useCallback, useState } from 'react';
import { History, Search } from 'lucide-react';
import { Checkbox, Card, Button, EmptyState, ErrorCard, Input } from '@/ui';
import { readCommand, record, rows, str, strings } from './commandApi';
import { useSceneRead } from './useSceneRequest';

export function ChiefSearchPane({ revision }: { revision: number | null }) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [past, setPast] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const load = useCallback(async (signal: AbortSignal) => {
    const request = { includeSuperseded: past, limit: 40 };
    if (!query) {
      const data = rows(await readCommand('flint_super_agent_list_timeline', request, signal), 'Chief 时间线');
      return { items: data.map(entry => ({ entry, match: '', score: undefined as number | undefined })), degraded: '', mode: '' };
    }
    const result = record(await readCommand('flint_super_agent_chief_search', { ...request, query }, signal));
    const items = rows(result.hits, 'Chief 检索结果').map(h => ({
      entry: record(h.entry), match: str(h.matchedBy) ?? '', score: typeof h.score === 'number' ? h.score : undefined,
    }));
    return { items, degraded: str(result.degraded), mode: result.vectorEnabled ? '向量检索已启用' : '关键词检索' };
  }, [query, past]);
  const result = useSceneRead(JSON.stringify([query, past, attempt]), load, query ? null : revision);
  return <Card render={<section />} variant="outlined" className="space-y-3 p-4">
    <header><h2 className="flex items-center gap-2 text-sm font-semibold"><History size={16} />Chief 全局记忆与时间线</h2>
      <p className="mt-1 text-xs text-text-muted">浏览最近决策，或在 Chief 全局记录中检索。</p></header>
    <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); setQuery(input.trim()); setAttempt(n => n + 1); }}>
      <Input className="min-w-36 flex-1" aria-label="Chief 检索关键词" value={input} onChange={e => setInput(e.target.value)} placeholder="输入任务、助理或决策关键词…" />
      <Button size="sm" type="submit"><Search size={14} />检索</Button>
      {query && <Button size="sm" variant="ghost" onClick={() => { setQuery(''); setInput(''); }}>返回时间线</Button>}
      <label className="flex items-center gap-1 text-xs"><Checkbox checked={past} onCheckedChange={setPast} />含已替代记录</label>
    </form>
    {result.error && <ErrorCard title="Chief 记录读取失败" detail={result.error} action={<Button size="sm" onClick={() => setAttempt(n => n + 1)}>重试</Button>} />}
    {result.loading && <p role="status" className="text-xs text-text-muted">正在读取 Chief 记录…</p>}
    {result.data && <>
      <p className="text-xs text-text-muted">{query ? '“' + query + '” · ' + result.data.mode : '最近时间线'} · {result.data.items.length} 条</p>
      {result.data.degraded && <p role="status" className="rounded-lg border-[length:var(--flint-hairline)] border-warning/45 bg-warning/5 p-2.5 text-xs">检索降级：{result.data.degraded}</p>}
      {!result.data.items.length && <EmptyState title={query ? '未找到匹配记录' : '时间线暂无记录'} />}
      <ol className="space-y-2 border-l-[length:var(--flint-hairline)] border-border-strong pl-3">
        {result.data.items.map(({ entry, match, score }, i) => <Card render={<li />} variant="outlined" className="space-y-1 bg-canvas p-3" key={str(entry.id) || i}>
          <h3 className="text-sm font-medium">{str(entry.title) || str(entry.id)}</h3>
          <p className="text-xs text-text-muted"><time dateTime={str(entry.createdAt)}>{str(entry.createdAt)}</time>{' · '}
            {[entry.assistantId, entry.track, entry.category, entry.status, match, score?.toFixed(3)].filter(Boolean).join(' · ')}</p>
          <p className="whitespace-pre-wrap break-words text-xs">{str(entry.summary)}</p>
          {!!strings(entry.tags).length && <p className="text-meta text-text-muted">{strings(entry.tags).join(' / ')}</p>}
        </Card>)}
      </ol>
    </>}
  </Card>;
}
