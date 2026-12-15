import { useCallback, useId, useRef, useState, type FormEvent } from 'react';
import { Send } from 'lucide-react';
import { daemonSdk } from '@/daemon-sdk';
import type { DispatchTarget } from './dispatchTargets';
import type { MissionNodeView, SessionReusePolicy } from '@/domains/stores/orchestrationStore';
import { Checkbox, Textarea, Button, Dialog, DialogContent, DialogDescription, DialogTitle, Input } from '@/ui';
import { Choice, Field } from './SceneFields';
import { listAssistantSessions, type DispatchOrder, type DispatchSeed } from './commandApi';
import { canUseUpstream, statusLabel } from './missionPresentation';
import { messageOf, useSceneRead } from './useSceneRequest';

export interface QuickDispatchDialogProps {
  open: boolean; seed?: DispatchSeed; profiles: readonly DispatchTarget[]; missions: readonly MissionNodeView[];
  workspaceId?: string | null; workspacePath?: string | null;
  onOpenChange: (open: boolean) => void; onSubmit: (input: DispatchOrder) => Promise<void>;
}

const pathLines = (value: string) => value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
const loadModels = (signal: AbortSignal) => daemonSdk.chat.getModelConfigs(signal);
const options = (base: readonly string[], current = '') => (current && !base.includes(current) ? [...base, current] : base).map(v => <option value={v} key={v}>{v}</option>);

export function QuickDispatchDialog(props: QuickDispatchDialogProps) {
  // Seed exactly once per opening, never reset a user's choices on a patrol/profile refresh.
  return props.open ? <DispatchForm {...props} /> : null;
}

function DispatchForm({ seed = {}, profiles, missions, workspaceId, workspacePath, onOpenChange, onSubmit }: QuickDispatchDialogProps) {
  const [chosen, setChosen] = useState(seed.leadAssistantId ?? profiles[0]?.assistantId);
  const assistant = chosen ?? profiles[0]?.assistantId ?? '';
  const [title, setTitle] = useState(seed.title ?? '');
  const [summary, setSummary] = useState(seed.summary ?? '');
  const [doneMeans, setDone] = useState(seed.doneMeans ?? '');
  const [path, setPath] = useState(seed.reviewScope ? seed.workspacePath ?? '' : seed.workspacePath ?? workspacePath ?? '');
  const [kind, setKind] = useState<'solo' | 'squad'>(seed.kind ?? 'solo');
  const [policy, setPolicy] = useState<SessionReusePolicy>(seed.sessionPolicy ?? 'auto');
  const [session, setSession] = useState(seed.targetSessionId ?? '');
  const [sessionFilter, setSessionFilter] = useState('');
  const [sessionQuery, setSessionQuery] = useState('');
  const [model, setModel] = useState(seed.modelId ?? '');
  const [effort, setEffort] = useState(seed.reasoningEffort ?? '');
  const [tier, setTier] = useState(seed.serviceTier ?? '');
  const [fast, setFast] = useState(seed.fastMode);
  const [preset, setPreset] = useState(seed.presetId ?? '');
  const [deps, setDeps] = useState<string[]>(seed.dependsOnMissionIds ?? []);
  const [allowed, setAllowed] = useState((seed.allowedPaths ?? []).join('\n'));
  const [forbidden, setForbidden] = useState((seed.forbiddenPaths ?? []).join('\n'));
  const [readOnly, setReadOnly] = useState(seed.reviewScope === true);
  const [reviewed, setReviewed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const locked = useRef(false);
  const [error, setError] = useState('');
  const [sessionRevision, setSessionRevision] = useState(0);
  const modelList = useId();
  const models = useSceneRead('models', loadModels);
  const loadSessions = useCallback((signal: AbortSignal) => listAssistantSessions(assistant, signal, sessionQuery), [assistant, sessionQuery]);
  const sessions = useSceneRead(policy === 'reuse' && assistant ? JSON.stringify([assistant, sessionQuery]) : null, loadSessions, sessionRevision);
  const validTarget = profiles.some(p => p.assistantId === assistant);
  const validSession = policy !== 'reuse' || (!sessions.loading && sessions.data?.some(s => s.id === session));
  const validDeps = deps.every(id => missions.some(m => m.missionId === id && canUseUpstream(m.status)));
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (locked.current) return;
    if (!validTarget || !validSession || !validDeps || !title.trim() || (seed.reviewScope && !reviewed)) {
      setError('请核对标题、助理、会话、授权和上游任务'); return;
    }
    locked.current = true; setSubmitting(true); setError('');
    try {
      const projectId = path.trim() && path.trim() === seed.workspacePath ? seed.projectWorkspaceId : undefined;
      await onSubmit({
        leadAssistantId: assistant, title: title.trim(), summary: summary.trim() || undefined,
        doneMeans: doneMeans.trim() || undefined, kind: readOnly ? 'solo' : kind,
        workspacePath: path.trim() || undefined,
        // Editing/clearing a path must not silently retain an unrelated project id.
        projectWorkspaceId: projectId || (path.trim() && path.trim() === workspacePath ? workspaceId ?? undefined : undefined),
        sessionPolicy: policy, ...(policy === 'reuse' ? { targetSessionId: session } : {}),
        dependsOnMissionIds: [...deps], ...(model.trim() ? { modelId: model.trim() } : {}),
        ...(effort ? { reasoningEffort: effort } : {}), ...(preset ? { presetId: preset } : {}),
        ...(tier ? { serviceTier: tier } : {}), ...(fast !== undefined ? { fastMode: fast } : {}),
        ...(readOnly ? { templateIds: ['researcher'] } : {}),
        ...(allowed.trim() ? { allowedPaths: pathLines(allowed) } : {}), ...(forbidden.trim() ? { forbiddenPaths: pathLines(forbidden) } : {}),
      });
      onOpenChange(false);
    } catch (e) { setError(messageOf(e)); }
    finally { locked.current = false; setSubmitting(false); }
  };

  return <Dialog open onOpenChange={v => { if (!locked.current) onOpenChange(v); }} canClose={() => !locked.current}>
    <DialogContent className="max-w-2xl overflow-y-auto p-5">
      <form onSubmit={e => void submit(e)} className="space-y-3">
        <header><DialogTitle>{seed.reviewScope ? '重新授权并派单' : '快捷派单'}</DialogTitle>
          <DialogDescription>选择接单助理与执行条件。留空的执行档位沿用助理配置。</DialogDescription></header>
        <fieldset disabled={submitting} className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="目标助理"><Choice aria-label="选择目标助理" value={assistant} onChange={e => { setChosen(e.target.value); setSession(''); setSessionFilter(''); setSessionQuery(''); }}>
            {assistant && !validTarget && <option value={assistant} disabled>已不可用：{assistant}</option>}
            {profiles.map(p => <option key={p.assistantId} value={p.assistantId}>{p.displayName} · {p.status === 'busy' ? '执行中' : p.status === 'idle' ? '空闲' : '暂无遥测'}</option>)}
          </Choice></Field>
          <Field label="任务编排模式"><Choice value={readOnly ? 'solo' : kind} disabled={readOnly} onChange={e => setKind(e.target.value === 'squad' ? 'squad' : 'solo')}>
            <option value="solo">单兵任务</option><option value="squad">小队协同</option></Choice></Field>
          <Field label="任务标题"><Input id="dispatch-title" required value={title} onChange={e => setTitle(e.target.value)} /></Field>
          <Field label="完成标准 (Done Means)"><Input id="dispatch-done-means" value={doneMeans} onChange={e => setDone(e.target.value)} /></Field>
          <div className="sm:col-span-2"><Field label="补充上下文"><Textarea id="dispatch-summary" rows={2} className="min-h-16" value={summary} onChange={e => setSummary(e.target.value)} /></Field></div>
          <div className="sm:col-span-2"><Field label="工作区路径"><Input id="dispatch-path" placeholder="留空使用目标助理工作区" value={path} onChange={e => setPath(e.target.value)} /></Field></div>
          <Field label="模型"><Input list={modelList} value={model} onChange={e => setModel(e.target.value)} placeholder={profiles.find(p => p.assistantId === assistant)?.modelId || '继承或输入模型 ID'} />
            <datalist id={modelList}>{models.data?.filter(m => m.enabled !== false).map(m => <option value={m.id} key={m.id}>{m.name}</option>)}</datalist>
          </Field>
          <Field label="思考强度"><Choice value={effort} onChange={e => setEffort(e.target.value)}><option value="">继承</option>{options(['auto', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], effort)}</Choice></Field>
          <Field label="速度档"><Choice value={tier} onChange={e => {
            const t = e.target.value; setTier(t);
            setFast(t === 'priority' || t === 'ultra_fast' ? true : t === 'default' || t === 'flex' ? false : undefined);
          }}><option value="">继承</option>{options(['auto', 'default', 'priority', 'ultra_fast', 'flex'], tier)}</Choice></Field>
          <Field label="Harness 预设"><Choice value={preset} onChange={e => setPreset(e.target.value)}><option value="">继承</option>{options(['standard', 'code', 'research', 'freehand', 'verify', 'creator'], preset)}</Choice></Field>
          <Field label="Fast Mode（ACP）"><Choice value={fast === undefined ? '' : String(fast)} onChange={e => setFast(e.target.value === '' ? undefined : e.target.value === 'true')}>
            <option value="">继承</option><option value="true">开启</option><option value="false">关闭</option></Choice></Field>
          {models.error && <small className="sm:col-span-2 text-text-muted">模型目录不可用，可输入模型 ID：{models.error}</small>}
          <Field label="会话复用策略"><Choice value={policy} onChange={e => { setPolicy(e.target.value as SessionReusePolicy); setSession(''); }}>
            <option value="auto">自动匹配</option><option value="new">新建会话</option><option value="reuse">复用指定历史会话</option>
          </Choice></Field>
          {policy === 'reuse' && <div className="flex items-end gap-1">
            <Field label="会话关键词"><Input value={sessionFilter} onChange={e => setSessionFilter(e.target.value)} placeholder="标题或 ID" onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); setSession(''); setSessionQuery(sessionFilter.trim()); }
            }} /></Field>
            <Button size="sm" onClick={() => { setSession(''); setSessionQuery(sessionFilter.trim()); }}>查询会话</Button>
          </div>}
          {policy === 'reuse' && <Field label="历史会话"><Choice value={session} disabled={sessions.loading} onChange={e => setSession(e.target.value)}>
            <option value="">{sessions.loading ? '正在查询…' : sessions.data?.length ? '请选择会话' : '暂无可复用会话'}</option>
            {sessions.data?.map(s => <option key={s.id} value={s.id}>{s.title} · {s.model || s.id}</option>)}
          </Choice></Field>}
        </fieldset>
        {!validTarget && <p role="status" className="text-xs text-text">没有可用的所选助理，请检查助理目录。</p>}
        {policy === 'reuse' && sessions.error && <div role="alert" className="text-xs text-text">历史会话读取失败：{sessions.error} <Button size="sm" onClick={() => setSessionRevision(n => n + 1)}>重新读取</Button></div>}
        <fieldset disabled={submitting} className="rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface/60 p-3">
          <legend className="px-1 text-xs font-medium text-text">上游依赖 · {deps.length} 项</legend>
          <div className="max-h-28 space-y-1 overflow-auto">
            {!missions.length && <p className="text-xs text-text-muted">暂无可串联的上游任务</p>}
            {missions.filter(m => canUseUpstream(m.status) || deps.includes(m.missionId)).map(m => <label key={m.missionId} className="flex items-center gap-2 text-xs text-text">
              <Checkbox disabled={submitting} checked={deps.includes(m.missionId)} onCheckedChange={checked => setDeps(checked ? [...deps, m.missionId] : deps.filter(id => id !== m.missionId))} />
              {m.title} · {statusLabel[m.status]}
            </label>)}
            {deps.filter(id => !missions.some(m => m.missionId === id)).map(id => <Button key={id} size="sm" onClick={() => setDeps(deps.filter(d => d !== id))}>移除不可用依赖 {id}</Button>)}
          </div>
          {!validDeps && <p role="alert" className="text-xs text-text">某个上游任务已失效，请先移除该依赖。</p>}
        </fieldset>
        <details open={seed.reviewScope || undefined} className="rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface/60 p-3 text-xs text-text">
          <summary className="cursor-pointer font-medium">路径与只读权限</summary>
          <div className="mt-2 space-y-2">
            <label className="flex items-center gap-2"><Checkbox checked={readOnly} disabled={submitting} onCheckedChange={setReadOnly} />只读研究（单兵）</label>
            <Field label="允许路径（每行一条）"><Textarea rows={2} className="min-h-16" value={allowed} disabled={submitting} onChange={e => setAllowed(e.target.value)} /></Field>
            <Field label="禁止路径（优先，每行一条）"><Textarea rows={2} className="min-h-16" value={forbidden} disabled={submitting} onChange={e => setForbidden(e.target.value)} /></Field>
            {seed.reviewScope && <label className="flex items-start gap-2"><Checkbox checked={reviewed} disabled={submitting} onCheckedChange={setReviewed} />原委派未公开完整授权与验收条件。我已核对以上设置，同意按新任务派发。</label>}
          </div>
        </details>
        {error && <p role="alert" className="rounded border border-danger p-2 text-xs text-text">{error}</p>}
        <footer className="flex justify-end gap-2"><Button size="sm" disabled={submitting} onClick={() => onOpenChange(false)}>取消</Button>
          <Button size="sm" type="submit" variant="primary" disabled={submitting || !validTarget || !validSession || !validDeps || (seed.reviewScope && !reviewed)}><Send size={14} />{submitting ? '派发中…' : '确认派发'}</Button>
        </footer>
      </form>
    </DialogContent>
  </Dialog>;
}
