import { useCallback, useMemo, useState } from 'react';
import { daemonSdk } from '@/daemon-sdk';
import type { SettingsTabId } from '@/domains/contracts/navigation';
import { surfaceSettings } from '@/domains/contracts/extraSettings';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { sessionInSearchScope } from '@/domains/sessionContentSearch';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { bindLocalOwner } from '@/domains/parity-extras/localOwner';
import { settingsTools } from '@/domains/parity-extras/settings';
import { EmptyState } from '@/ui';
import { BackupSettings } from './BackupSettings';
import { PermissionsPage } from './PermissionsPage';
import { PreferenceForm } from './PreferenceForm';
import { ProxySettings } from './ProxySettings';
import { RuntimeReadout } from './RuntimeReadout';
import { SettingsAction } from './SettingsAction';
import { readClients } from './engineSettings';
import { parityFields } from './ParityPreferences';
import { optionalConfig, type Preference } from './preferences';

function BtwModel() {
  const models = useSettingsConfigStore(s => s.modelConfigs);
  const fields = useMemo<Preference[]>(() => [{
    id:'btw', label:'侧问使用的模型',
    options:[['inherit','继承主会话'], ...models.filter(m=>m.enabled!==false).map(m=>['model:'+m.id,m.name] as const)],
    read: async signal => {
      const v = await optionalConfig<Record<string, unknown>>('ai.btw.model_selection', {kind:'inherit'}, signal);
      if (v?.kind === 'inherit') return 'inherit';
      if (v?.kind === 'pool' && typeof v.pool_id === 'string') return 'pool:' + v.pool_id;
      if (v?.kind === 'model' && typeof v.model_ref === 'string') return 'model:' + v.model_ref;
      throw Error('无法识别当前侧问模型设置，不会覆盖');
    },
    save: async v => {
      if (v !== 'inherit' && !models.some(m => m.enabled!==false && 'model:'+m.id===v)) throw Error('模型已不可用');
      await daemonSdk.config.set({path:'ai.btw.model_selection',value:v==='inherit'?{kind:'inherit'}:{kind:'model',model_ref:v.slice(6)}});
    },
  }], [models]);
  return <PreferenceForm title="Btw侧问" section="ai.session:btw" fields={fields}/>;
}

function ArchiveList({workspaceId}: {workspaceId:string}) {
  const [revision,refresh] = useState(0);
  const read = useCallback(async (signal:AbortSignal) => {
    const owner = bindLocalOwner(workspaceId);
    const scope = {workspaceId,workspacePath:owner.workspacePath};
    const rows = await daemonSdk.sessions.listArchived(scope,signal);
    owner.assertCurrent();
    return { owner,scope,rows:rows.filter(r => r.sessionId && sessionInSearchScope(r, scope)) };
  }, [workspaceId]);
  return <RuntimeReadout key={revision} title="已归档会话" read={read}>{({rows,scope,owner})=> rows.length ?
    <ul className="divide-y divide-border">{rows.map(row=><li key={row.sessionId} className="flex justify-between gap-2 py-2">
      <span>{row.title}</span><SettingsAction section={'data.archived:'+row.sessionId} label={'恢复 '+row.title} run={async()=>{
        owner.assertCurrent();
        const archived = await daemonSdk.sessions.listArchived(scope);
        owner.assertCurrent();
        if (!archived.some(r => r.sessionId === row.sessionId && sessionInSearchScope(r, scope)))
          throw Error('此记录已不在当前工作区归档中');
        await daemonSdk.sessions.unarchive(row.sessionId,scope); owner.assertCurrent();
        const restored=await daemonSdk.sessions.loadMetadata(row.sessionId,undefined,scope); owner.assertCurrent();
        if(restored?.sessionId!==row.sessionId || !sessionInSearchScope(restored, scope) || restored.archived || restored.state === 'archived')throw Error('未确认会话已恢复');
        await useSessionCatalogStore.getState().loadSessions(scope); owner.assertCurrent(); refresh(n=>n+1); return '已恢复';
      }}/></li>)}</ul> : '当前工作区没有归档会话'}</RuntimeReadout>;
}

function Usage() {
  return <><RuntimeReadout title="本月用量" read={settingsTools.usage}>{r=>
    Number.isFinite(r.totalRequests) && Number.isFinite(r.totalTokens)
      ? <p>{r.totalRequests.toLocaleString()}次请求 · {r.totalTokens.toLocaleString()} Tokens</p>
      : <p role="alert">用量回执不完整</p>}</RuntimeReadout>
    <RuntimeReadout title="本机订阅配额" read={settingsTools.accounts}>{rows=>Array.isArray(rows) && rows.length
      ? <ul>{rows.map(a=><li key={a.provider} className="flex flex-wrap justify-between gap-2 py-1"><span>{a.provider} · {a.connected?'已连接':'未连接'}</span>
        <SettingsAction disabled={!a.connected} label={'查询 '+a.provider+' 配额'} section={'data.usage:'+a.provider} run={async()=>{
          const q=await settingsTools.quota(a.provider);
          if (q.provider!==a.provider || q.account_id!==a.provider || !Array.isArray(q.windows)) throw Error('配额回执与账号不符');
          return [q.state,q.plan,...q.windows.map(w=>w.id+'：'+(typeof w.used_percent==='number'?w.used_percent+'%':'未知'))].filter(Boolean).join(' · ');
        }}/></li>)}</ul> : '无可查询的订阅账号'}</RuntimeReadout></>;
}

export default function ParitySettings({tab}: {tab:SettingsTabId}) {
  const workspace = useWorkspaceStore(selectActiveWorkspace);
  const fields = parityFields[tab];
  const title = surfaceSettings.find(([id])=>id===tab)?.[1] ?? '设置';
  return <div data-slot="parity-settings" data-settings-page={tab} className="space-y-4">
    <header><h2 className="text-base font-semibold">{title}</h2><p className="text-xs text-text-muted">当前桌面主机{tab==='data.archived' && workspace ? ' · '+workspace.name : ''}</p></header>
    {fields && <PreferenceForm section={tab+':config'} title={title+'偏好'} fields={fields}/>}
    {tab==='application.network' && <ProxySettings/>}
    {tab==='ai.session' && <BtwModel/>}
    {tab==='ai.permissions' && <PermissionsPage/>}
    {tab==='data.backup' && <BackupSettings/>}
    {tab==='data.usage' && <Usage/>}
    {tab==='data.storage' && <RuntimeReadout title="快照占用（近30天）" read={settingsTools.storage}>{r=>
      Number.isFinite(r.totalBytes) && Array.isArray(r.workspaces) ? <>
        <p>合计 {r.totalBytes.toLocaleString()} B</p>
        <ul>{r.workspaces.map((w,i)=><li key={i}>{w.name} · {w.bytes.toLocaleString()} B</li>)}</ul>
      </> : <p role="alert">存储统计回执无效</p>}</RuntimeReadout>}
    {tab==='data.archived' && (workspace && workspace.kind!=='remote' ? <ArchiveList key={workspace.id} workspaceId={workspace.id}/>
      : <EmptyState title="请选择本机工作区" description="不会在本机恢复远端归档。"/>)}
    {tab==='data.diagnostics' && <SettingsAction label="生成本机诊断包" section={tab} run={async()=>{
      const r=await settingsTools.diagnostics(); if(typeof r.bundlePath!=='string' || !r.bundlePath)throw Error('无诊断包路径回执');
      return '诊断包：'+r.bundlePath;
    }}/>}
    {tab==='tools.external-agents' && <RuntimeReadout title="外部Agent客户端" read={readClients}>{rows=>rows.length
      ? <ul>{rows.map(r=><li key={r.id}>{r.name || r.id} · {r.status}</li>)}</ul> : '未配置外部Agent'}</RuntimeReadout>}
    {tab==='tools.mcp' && <RuntimeReadout title="MCP服务目录" read={settingsTools.mcp}>{rows=>Array.isArray(rows) && rows.length
      ? <ul>{rows.map((s,i)=><li key={i}>{String(s.name ?? s.id)} · {String(s.status ?? '状态未知')}</li>)}</ul> : '未配置服务'}</RuntimeReadout>}
  </div>;
}
