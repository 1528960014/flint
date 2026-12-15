import { useEffect, useRef, useState } from 'react';
import type { WorkspaceScopeInput } from '@/domains/stores/orchestrationStore';
import { Progress, Card, NativeSelect, Button, Input } from '@/ui';
import { installSkill, qualifiedId, searchMarket, type InstallLevel, type Inventory, type MarketItem, type MarketResults } from './skillMarket';

interface Props {
  scope: WorkspaceScopeInput; inventory: Inventory | null; onChanged: () => Promise<void>;
}
export function SkillMarketPanel({ scope, inventory, onChanged }: Props) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<MarketResults | null>(null);
  const [searching, setSearching] = useState(false);
  const [level, setLevel] = useState<InstallLevel>('user');
  const [installing, setInstalling] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState('');
  const request = useRef<AbortController | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; request.current?.abort(); };
  }, []);
  const search = async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSearching(true); setError(''); setResults(null);
    try {
      const rows = await searchMarket(query, controller.signal);
      if (!controller.signal.aborted) setResults(rows);
    } catch (err) { if (!controller.signal.aborted) setError(String(err)); }
    finally { if (!controller.signal.aborted) setSearching(false); }
  };
  const install = async (item: MarketItem) => {
    setInstalling(item.installId); setError(''); setNotice('');
    let acknowledged = false;
    try {
      await installSkill(item, level, scope);
      if (!alive.current) return;
      acknowledged = true;
      setNotice('安装回执已收到：' + item.name);
      await onChanged();
    } catch (err) {
      if (!alive.current) return;
      if (acknowledged) setError('安装已被确认，但清单刷新失败：' + String(err));
      else if (/time.?out|timed out|超时/i.test(String(err))) {
        setUncertain(item.installId);
        setError('等待安装回执超时，后台可能仍在处理。请先刷新安装清单，不要重复提交。');
      } else setError(String(err));
    } finally { if (alive.current) setInstalling(''); }
  };
  return <Card render={<section />} variant="outlined" className="space-y-3 p-4">
    <h2 className="text-sm font-semibold">技能市场</h2>
    <form className="flex flex-wrap items-center gap-2" onSubmit={e => { e.preventDefault(); void search(); }}>
      <Input className="min-w-44 flex-1" aria-label="市场关键词" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索技能或浏览推荐" />
      <NativeSelect className="text-xs" aria-label="安装位置" value={level} disabled={!!installing}
        onChange={e => setLevel(e.target.value as InstallLevel)}>
        <option value="user">用户目录</option><option value="project" disabled={!scope.workspaceId && !scope.workspacePath}>当前项目</option>
      </NativeSelect>
      <Button type="submit" size="sm" disabled={!!installing}>{searching ? '正在搜索…' : '搜索市场'}</Button>
    </form>
    {results?.sourceErrors.map((err,i) => <p key={i} className="text-xs text-warning">{err}</p>)}
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    {uncertain && <Button size="sm" onClick={() => void onChanged().then(() => { setUncertain(''); setError(''); }).catch(err => setError(String(err)))}>核实安装清单</Button>}
    {installing && <div role="status" className="space-y-2 text-xs"><Progress value={null} aria-label="安装中" /> <span>正在下载安装，等待daemon回执…</span></div>}
    {notice && <p role="status" className="text-xs text-success">{notice}</p>}
    {results?.skills.length === 0 && <p className="text-xs text-text-muted">没有返回匹配的技能。</p>}
    {results?.skills.map(item => {
      const installed = inventory?.skills.some(s => s.level === level && s.installationId === item.installId);
      return <div key={item.installId} className="flex items-center justify-between gap-2 border-t-[length:var(--flint-hairline)] border-border pt-2.5">
        <div className="min-w-0"><strong className="text-sm">{item.name}</strong>
          <p className="text-xs text-text-muted">{item.description}</p>
          <p className="break-all text-xs text-text-muted">来源：{item.marketName || item.source} · {item.installId}</p></div>
        <Button size="sm" disabled={!inventory || installed || !!installing || uncertain === item.installId || !qualifiedId(item.installId)}
          onClick={() => void install(item)}>{installed ? '已安装' : !inventory ? '未核实安装状态' : '安装'}</Button>
      </div>;
    })}
  </Card>;
}
