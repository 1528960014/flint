import { useEffect, useState } from 'react';
import { daemonSdk } from '@/daemon-sdk';
import { Button } from '@/ui';

interface Tool { name: string; description?: string; serverId?: string; inputSchema?: unknown }

export function McpTools({ id, connected }: { id: string; connected: boolean }) {
  const [rows, setRows] = useState<Tool[] | null>(null);
  const [error, setError] = useState('');
  const [revision, retry] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    setRows(null); setError('');
    void daemonSdk.rpc.invoke<Tool[]>('list_mcp_tools', { request: { serverId: id, refresh: connected } },
      { idempotent: true, timeoutTier: 'heavy', signal: ctrl.signal }).then(tools => {
      if (!Array.isArray(tools) || !tools.every(t => typeof t?.name === 'string' && (!t.serverId || t.serverId === id))) {
        throw new Error('服务未返回有效的工具目录');
      }
      if (!ctrl.signal.aborted) setRows(tools);
    }).catch(err => { if (!ctrl.signal.aborted) setError(String(err)); });
    return () => ctrl.abort();
  }, [id, connected, revision]);
  return <section className="space-y-1">
    <div className="flex items-center justify-between">
      <h3 className="text-sm font-semibold">{connected ? '在线工具目录' : '工具目录（离线缓存）'}</h3>
      <Button size="sm" variant="ghost" onClick={() => retry(v => v + 1)}>刷新目录</Button>
    </div>
    {error ? <p role="alert" className="text-xs text-danger">{error}</p> : rows === null ? <p role="status">读取中…</p> :
      rows.length ? <ul className="max-h-56 space-y-2 overflow-auto">{rows.map(t => <li key={t.name} className="text-xs">
        <code>{t.name}</code> {t.description}
        {t.inputSchema != null && <details><summary>参数结构</summary><pre className="overflow-auto">{JSON.stringify(t.inputSchema, null, 2)}</pre></details>}
      </li>)}</ul> : <p className="text-xs text-text-muted">没有返回工具。</p>}
  </section>;
}
