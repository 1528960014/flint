import { useEffect, useMemo, useState } from 'react';
import { PreferenceForm } from './PreferenceForm';
import { RuntimeReadout } from './RuntimeReadout';
import { readClients, readFingerprint, readSlipwing, readVoice, saveSlipwing, VOICE } from './engineSettings';
import type { Preference } from './preferences';
import { Button } from '@/ui';

const MODES = [['background','后台'], ['watch','观察'], ['record','录制'], ['direct','直接控制']] as const;
const BROWSERS = [['clean','干净浏览器'], ['chrome','Chrome'], ['space','空间浏览器']] as const;
function SlipwingPreferences() {
  const [revision, retry] = useState(0);
  const [status, setStatus] = useState<Awaited<ReturnType<typeof readSlipwing>> | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const ctrl = new AbortController();
    setStatus(null); setError('');
    void readSlipwing(ctrl.signal).then(v => { if (!ctrl.signal.aborted) setStatus(v); })
      .catch(err => { if (!ctrl.signal.aborted) setError(String(err)); });
    return () => ctrl.abort();
  }, [revision]);
  const fields = useMemo<Preference[]>(() => {
    if (!status?.supported) return [];
    return (['mode','browser'] as const).flatMap(key => {
      const initial = key === 'mode' ? status.defaultMode : status.defaultBrowser;
      if (!initial) return [];
      // First read shares the status snapshot. Confirm subsequent mutations
      // from the dedicated setter's runtime receipt, never a guessed config key.
      let confirmed = initial;
      return [{ id: key, label: key === 'mode' ? '设备控制模式' : '浏览器偏好',
        options: key === 'mode' ? MODES : BROWSERS, read: async () => confirmed,
        save: async (value: string) => { await saveSlipwing(key, value); confirmed = value; } }];
    });
  }, [status]);
  return <div className="space-y-2">
    <p className="text-xs text-text-muted">Slipwing：{status?.status ?? (error ? '不可用' : '正在读取…')}
      {status?.browserConnection && ' · 浏览器 ' + status.browserConnection.status}</p>
    {(error || status?.error) && <p role="alert" className="text-xs text-danger">{error || status?.error}</p>}
    {fields.length ? <PreferenceForm title="Slipwing设备控制" section="acp:slipwing" fields={fields} /> :
      <><p className="text-xs">{status && '当前宿主未提供可编辑的Slipwing偏好。'}</p>
        <Button size="sm" variant="ghost" onClick={() => retry(i => i+1)}>重新读取Slipwing</Button></>}
  </div>;
}

export function EngineSettingsTab() {
  return <div className="space-y-4"><h2 className="text-base font-semibold">引擎与工具</h2>
    <RuntimeReadout title="ACP引擎" read={readClients}>{rows => rows.length ? <ul>{rows.map(r =>
      <li key={r.id} className="flex justify-between gap-3 border-t-[length:var(--flint-hairline)] border-border py-1.5"><span>{r.name || r.id}</span>
        <span>{r.status}{r.sessionCount != null && ' · ' + r.sessionCount + ' 个会话'}</span></li>)}</ul> : '未配置引擎'}</RuntimeReadout>
    <SlipwingPreferences />
    <RuntimeReadout title="指纹浏览器" read={readFingerprint}>{r => <>
      <p>{r.installed ? '内核已安装' : '未安装内核'} {r.kernelVersion} {Array.isArray(r.runningInstances) && ' · 运行实例 ' + r.runningInstances.length}</p>
      {r.error && <p role="alert">{r.error}</p>}</>}</RuntimeReadout>
    <PreferenceForm title="语音输入" section="acp:voice" fields={VOICE} />
    <RuntimeReadout title="本地语音运行时" read={readVoice}>{r => <>
      <p>{!r.supported ? '当前平台不支持本地识别' : r.runtimeReady ? '本地运行时已就绪' : '本地运行时未就绪'}</p>
      {r.models.map(m => <p key={m.id}>{m.name} · {m.preparation?.phase || '状态未知'}</p>)}</>}</RuntimeReadout>
  </div>;
}
