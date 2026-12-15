import { useCallback, useEffect, useRef, useState } from 'react';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogCancel, AlertDialogAction, Card, NativeSelect, Button, Input } from '@/ui';
import { changeProvider, loadModelSettings, mutateModel, saveFastModel, type ModelDraft, type ModelSettings } from './catalogMutations';
import { useSectionDirty } from './useSectionDirty';

const protocols = ['openai', 'openai-responses', 'anthropic', 'google', 'deepseek'];
type Editor = { kind: 'model'; isNew: boolean; original: ModelDraft; draft: ModelDraft } |
  { kind: 'provider'; id: string; protocol: string } | { kind: 'delete'; target: 'model' | 'provider'; id: string };

export function CatalogWorkbench() {
  const providers = useSettingsConfigStore(s => s.providersById);
  const summaries = useSettingsConfigStore(s => s.modelConfigs);
  const providerDirty = useSettingsConfigStore(s => !!s.dirtySections.models || s.saving);
  const [catalog, setCatalog] = useState<ModelSettings | null>(null);
  const [modelId, setModelId] = useState('');
  const [providerId, setProviderId] = useState('');
  const [fast, setFast] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef<AbortController | null>(null);
  const update = useCallback(async () => {
    pending.current?.abort();
    const ctrl = new AbortController();
    pending.current = ctrl;
    setLoading(true); setError('');
    try {
      const next = await loadModelSettings(ctrl.signal);
      if (!ctrl.signal.aborted) setCatalog(next);
    } catch (err) { if (!ctrl.signal.aborted) { setCatalog(null); setError(String(err)); } }
    finally { if (!ctrl.signal.aborted) setLoading(false); }
  }, []);
  useEffect(() => { void update(); return () => pending.current?.abort(); }, [update]);
  const submit = async (action: () => Promise<void>) => {
    if (saving) return;
    setSaving(true); setError(''); setNotice('');
    try {
      await action();
      setEditor(null); setFast(null); setNotice('更改已保存');
      await update();
    } catch (err) { setError(String(err)); } finally { setSaving(false); }
  };
  const current = catalog?.models.find(m => m.id === modelId);
  const providerIds = [...new Set([...protocols, ...Object.keys(providers), ...(current ? [current.provider] : [])])];
  const blocked = saving || loading || providerDirty;
  const formDirty = editor?.kind === 'model' ? JSON.stringify(editor.original) !== JSON.stringify(editor.draft) :
    editor?.kind === 'provider' ? !!editor.id : false;
  useSectionDirty('models:catalog', formDirty || fast !== null);
  useSectionDirty('models:catalog:saving', saving);
  const editModel = (add: boolean) => {
    const original = !add && current ? { id: current.id, name: current.name, deployment: current.deployment,
      provider: current.provider, effort: current.effort, tier: current.tier } : { id:'', name:'', deployment:'', provider:'openai' };
    setError(''); setNotice(''); setEditor({ kind:'model', isNew:add, original, draft: { ...original } });
  };
  const patch = (p: Partial<ModelDraft>) => setEditor(e => e?.kind === 'model' ? { ...e, draft:{ ...e.draft,...p } } : e);
  return <Card render={<section />} variant="outlined" className="space-y-3 p-4">
    <div className="flex justify-between"><h3 className="text-sm font-semibold">模型与供应商目录维护</h3>
      <Button size="sm" variant="ghost" disabled={blocked || !!editor || fast !== null} onClick={() => void update()}>刷新目录</Button></div>
    {loading && <p role="status" className="text-xs">正在核对daemon目录…</p>}
    {notice && <p role="status" className="text-xs text-success">{notice}</p>}
    {error && editor?.kind !== 'delete' && <p role="alert" className="text-xs text-danger">{error}</p>}
    {catalog && <fieldset disabled={blocked} className="space-y-3">
      {!editor && <>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t-[length:var(--flint-hairline)] border-border pt-3">
          <span className="text-xs font-medium text-text">快速档模型</span>
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect aria-label="快速档模型" className="w-48 text-xs" value={fast ?? catalog.fast}
              onChange={e => setFast(e.target.value === catalog.fast ? null : e.target.value)}>
              <option value="">未指定</option>
              {catalog.models.map(m => <option key={m.id} value={m.id} disabled={summaries.find(r => r.id === m.id)?.enabled === false}>{m.name}</option>)}
            </NativeSelect>
            {fast !== null && <><Button size="sm" variant="primary" onClick={() => void submit(() => saveFastModel(fast))}>保存快速档</Button>
              <Button size="sm" variant="ghost" onClick={() => setFast(null)}>放弃</Button></>}
          </div>
        </div>
        <fieldset disabled={fast !== null} className="space-y-3 border-t-[length:var(--flint-hairline)] border-border pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect aria-label="维护模型" className="min-w-44 flex-1 text-xs" value={modelId} onChange={e => setModelId(e.target.value)}>
              <option value="">选择模型</option>{catalog.models.map(m => <option key={m.id} value={m.id}>{m.name} · {m.id}</option>)}</NativeSelect>
            <Button size="sm" onClick={() => editModel(true)}>新增模型</Button>
            <Button size="sm" disabled={!current} onClick={() => editModel(false)}>编辑模型与推理档</Button>
            <Button size="sm" variant="danger" disabled={!current} onClick={() => setEditor({kind:'delete',target:'model',id:modelId})}>删除模型</Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect aria-label="维护供应商" className="min-w-44 flex-1 text-xs" value={providerId} onChange={e => setProviderId(e.target.value)}>
              <option value="">选择已配置供应商</option>{Object.keys(providers).map(id => <option key={id}>{id}</option>)}</NativeSelect>
            <Button size="sm" onClick={() => setEditor({kind:'provider',id:'',protocol:'openai'})}>新增供应商</Button>
            <Button size="sm" variant="danger" disabled={!providers[providerId]} onClick={() => setEditor({kind:'delete',target:'provider',id:providerId})}>删除供应商</Button>
          </div>
        </fieldset>
      </>}
      {editor?.kind === 'model' && <div className="grid grid-cols-1 gap-3 border-t-[length:var(--flint-hairline)] border-border pt-3 text-xs sm:grid-cols-2">
        <label className="grid gap-1 text-text-muted">模型ID<Input value={editor.draft.id} disabled={!editor.isNew} onChange={e => patch({id:e.target.value})} /></label>
        <label className="grid gap-1 text-text-muted">显示名称<Input value={editor.draft.name} onChange={e => patch({name:e.target.value})} /></label>
        <label className="grid gap-1 text-text-muted">请求模型名<Input value={editor.draft.deployment} onChange={e => patch({deployment:e.target.value})} /></label>
        <label className="grid gap-1 text-text-muted">供应商<NativeSelect className="w-full text-xs" value={editor.draft.provider} disabled={!editor.isNew} onChange={e => patch({provider:e.target.value})}>
          {providerIds.map(id => <option key={id}>{id}</option>)}</NativeSelect></label>
        {!editor.isNew && (current?.presets.length ? <label className="grid gap-1 text-text-muted">默认思考强度<NativeSelect className="w-full text-xs" value={editor.draft.effort || ''}
          onChange={e => patch({effort:e.target.value})}>
          {!current.presets.some(([id]) => id === editor.draft.effort) && <option>{editor.draft.effort || ''}</option>}
          {current.presets.map(([id,name]) => <option key={id} value={id}>{name}</option>)}</NativeSelect></label> :
          <p className="self-center text-text-muted sm:col-span-2">模型目录未声明可选思考强度。</p>)}
        {editor.draft.tier !== undefined && <label className="grid gap-1 text-text-muted sm:col-span-2">默认服务速度档<NativeSelect className="w-full text-xs sm:w-52" value={editor.draft.tier}
          onChange={e => patch({tier:e.target.value})}>
          <option value="">供应商默认</option>{[...new Set(['auto','default','priority','flex', ...(editor.draft.tier ? [editor.draft.tier] : [])])].map(t => <option key={t}>{t}</option>)}</NativeSelect>
          <small className="block text-text-muted">用于读取自定义请求体的OpenAI接口；原生Kernel的service_tier由会话选择。</small></label>}
        <div className="flex justify-end gap-2 sm:col-span-2">
          <Button size="sm" variant="primary" disabled={!formDirty} onClick={() => void submit(() => mutateModel(editor.isNew ? 'add':'edit',editor.draft,editor.isNew ? undefined : editor.original))}>保存模型</Button>
        </div>
      </div>}
      {editor?.kind === 'provider' && <div className="grid grid-cols-1 gap-3 border-t-[length:var(--flint-hairline)] border-border pt-3 text-xs sm:grid-cols-2">
        <label className="grid gap-1 text-text-muted">新供应商ID<Input value={editor.id} onChange={e => setEditor({...editor,id:e.target.value})} /></label>
        <label className="grid gap-1 text-text-muted">协议<NativeSelect className="w-full text-xs" value={editor.protocol} onChange={e => setEditor({...editor,protocol:e.target.value})}>
          {protocols.map(p => <option key={p}>{p}</option>)}</NativeSelect></label>
        <div className="flex justify-end gap-2 sm:col-span-2">
          <Button size="sm" variant="primary" disabled={!editor.id.trim()} onClick={() => void submit(() => changeProvider('add',editor.id.trim().toLowerCase(),editor.protocol))}>保存新供应商</Button>
        </div>
      </div>}
      {editor?.kind === 'delete' && <AlertDialog open busy={saving} onOpenChange={open => {
        if (!open) { setEditor(null); setError(''); }
      }}>
        <AlertDialogContent className="max-w-md space-y-3 p-5">
          <AlertDialogTitle>删除{editor.target === 'provider' ? '供应商' : '模型'}配置？</AlertDialogTitle>
          <AlertDialogDescription>永久删除配置「{editor.id}」？正在被引用的条目不可删除。</AlertDialogDescription>
          {error && <p role="alert" className="text-xs text-danger">{error}</p>}
          <div className="flex justify-end gap-2"><AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction size="sm" disabled={blocked} closeOnSuccess={false} onConfirm={() => submit(async () => {
              if (editor.target === 'provider') await changeProvider('remove',editor.id);
              else if (current && current.id === editor.id) await mutateModel('remove',current,current);
              else throw new Error('目标模型已变化');
              setModelId(''); setProviderId('');
            })}>确认删除</AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialog>}
      {editor && editor.kind !== 'delete' && <Button size="sm" variant="ghost" onClick={() => { setEditor(null); setError(''); }}>取消</Button>}
    </fieldset>}
  </Card>;
}
