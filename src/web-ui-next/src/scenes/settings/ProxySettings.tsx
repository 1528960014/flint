import { useEffect, useState } from 'react';
import { Checkbox, Card, Button, Input } from '@/ui';
import { readProxySettings, saveProxySettings, type ProxySummary } from './proxyConfig';
import { useSectionDirty } from './useSectionDirty';

export function ProxySettings() {
  const [revision, retry] = useState(0);
  const [base, setBase] = useState<ProxySummary | null>(null);
  const [draft, setDraft] = useState<ProxySummary | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const dirty = !!password || (draft !== null && base !== null &&
    (base.enabled !== draft.enabled || base.url !== draft.url || base.username !== draft.username));
  useSectionDirty('application.network:proxy', dirty);
  useSectionDirty('application.network:proxy:saving', busy);
  useEffect(() => {
    const ctrl = new AbortController();
    setError(''); setBase(null); setDraft(null); setPassword(''); setNotice('');
    void readProxySettings(ctrl.signal).then(v => {
      if (!ctrl.signal.aborted) { setBase(v); setDraft(v); }
    }).catch(err => { if (!ctrl.signal.aborted) setError(String(err)); });
    return () => ctrl.abort();
  }, [revision]);
  const patch = (fields: Partial<ProxySummary>) => {
    setDraft(old => old && ({ ...old, ...fields })); setNotice(''); setError('');
  };
  const save = async () => {
    if (!base || !draft) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const next = await saveProxySettings(base,draft,password);
      setBase(next); setDraft(next); setPassword(''); setNotice('代理配置已保存');
    } catch (err) { setError(String(err)); } finally { setBusy(false); }
  };
  return <Card render={<section />} variant="outlined" className="space-y-3 p-4">
    <h3 className="text-sm font-semibold">模型网络代理</h3>
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    {!draft ? error ? <Button size="sm" onClick={() => retry(i => i+1)}>重新读取</Button> : <p>读取中…</p> :
      <fieldset disabled={busy} className="grid gap-2 text-xs">
        <label><Checkbox disabled={busy} aria-label="使用代理" checked={draft.enabled} onCheckedChange={enabled => patch({enabled})} /> 使用代理</label>
        <label>HTTP / SOCKS5代理地址<Input value={draft.url} onChange={e => patch({url:e.target.value})} /></label>
        <label>用户名（可选）<Input value={draft.username} onChange={e => patch({username:e.target.value})} /></label>
        <label>替换密码<Input type="password" autoComplete="new-password" value={password} placeholder="留空保留原密码"
          onChange={e => {setPassword(e.target.value); setError(''); setNotice('');}} /></label>
        <div className="flex items-center gap-2">
          {dirty && <span className="mr-auto text-warning">有未保存更改</span>}
          <Button size="sm" variant="ghost" onClick={() => retry(i => i+1)}>{dirty ? '放弃并重读' : '重新读取'}</Button>
          <Button size="sm" disabled={!dirty} onClick={() => void save()}>{busy ? '保存中…' : '保存代理'}</Button>
        </div>
      </fieldset>}
    {notice && <p role="status" className="text-xs text-success">{notice}</p>}
  </Card>;
}
