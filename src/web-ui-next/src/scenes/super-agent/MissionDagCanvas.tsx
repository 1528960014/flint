import { useEffect, useMemo, useRef, useState } from 'react';
import { GitFork, Play, Plus, Trash2, Workflow } from 'lucide-react';
import type { DispatchTarget } from './dispatchTargets';
import type { MissionNodeView, WorkflowDraftView } from '@/domains/stores/orchestrationStore';
import { Card, Button } from '@/ui';
import { addDependency, readDraft, removeDependency, saveDraft, type DraftPayload, type DraftStep } from './blueprintApi';
import { BlueprintStepDialog } from './BlueprintStepDialog';
import { computeDraftDagLayout, computeMissionDagLayout } from './dagLayout';
import { InfiniteDagViewport } from './InfiniteDagViewport';
import { useSceneAction } from './useSceneRequest';
import type { Point } from './canvasGeometry';
import type { MissionFilter } from './types';

export interface MissionDagCanvasProps {
  missions: readonly MissionNodeView[]; drafts: readonly WorkflowDraftView[]; profiles: readonly DispatchTarget[];
  workspaceId?: string | null; workspacePath?: string | null; selectedId: string | null;
  onInspect: (id: string | null) => void; onChain: (upstream: string) => void;
  onLaunchDraft: (draftId: string) => Promise<void>; onDiscardDraft: (draftId: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}

const NO_POSITIONS: ReadonlyMap<string, Point> = new Map();
export function MissionDagCanvas({ missions, drafts, profiles, workspaceId, workspacePath, selectedId,
  onInspect, onChain, onLaunchDraft, onDiscardDraft, onRefresh }: MissionDagCanvasProps) {
  const [filter, setFilter] = useState<MissionFilter>('all');
  const [draftId, setDraftId] = useState<string | null>(null);
  const [stepId, selectStep] = useState<string | null>(null);
  const [add, setAdd] = useState<{ draft?: WorkflowDraftView; at?: Point } | null>(null);
  const [places, setPlaces] = useState(new Map<string, ReadonlyMap<string, Point>>());
  const action = useSceneAction();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const openDrafts = drafts.filter(d => d.status === 'draft');
  const draft = openDrafts.find(d => d.draftId === draftId);
  const selectedStep = draft?.steps.find(s => s.id === stepId);
  const scope = draft ? 'draft:' + draft.draftId : 'missions';
  const layout = useMemo(() => draft ? computeDraftDagLayout(draft) : computeMissionDagLayout(missions.filter(m =>
    filter === 'all' || (filter === 'completed') === ['completed', 'failed', 'cancelled'].includes(m.status)
  )), [draft, missions, filter]);
  const place = (key: string, id: string, xy: Point) => setPlaces(prev =>
    new Map(prev).set(key, new Map(prev.get(key)).set(id, xy)));
  const editable = async (id: string) => {
    const full = await readDraft(id);
    if (!alive.current) throw new Error('已离开蓝图，未写入更改');
    return full;
  };
  const saveStep = async (title: string, step: DraftStep) => {
    const current = add?.draft;
    const payload: DraftPayload = current ? await editable(current.draftId) : {
      title, source: 'user', steps: [], workspacePath: workspacePath || undefined, projectWorkspaceId: workspaceId || undefined,
    };
    const id = await saveDraft({ ...payload, steps: [...payload.steps, step] });
    if (add?.at) place('draft:' + id, step.id, add.at);
    await onRefresh();
    setDraftId(id); selectStep(step.id); onInspect(null);
  };
  const chooseDraft = (id: string | null) => { setDraftId(id); selectStep(null); onInspect(null); };
  const changeLink = (from: string, to: string, remove = false) => {
    if (draft) void action.run(async () => {
      const full = await editable(draft.draftId);
      const steps = (remove ? removeDependency : addDependency)(full.steps, from, to);
      await saveDraft({ ...full, steps });
      await onRefresh();
    });
  };

  return <Card render={<section />} variant="outlined" data-testid="mission-dag-canvas" className="min-w-0 space-y-3 p-3.5">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2"><GitFork size={17} className="text-accent" />
        <h2 className="text-sm font-semibold text-text">{draft ? '蓝图：' + draft.title : 'Mission DAG 作战画布'}</h2>
        <span className="text-xs text-text-muted">{layout.nodes.length} 节点 · {layout.edges.length} 依赖边</span>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        {draft ? <>
          <Button size="sm" onClick={() => setAdd({ draft })} disabled={action.busy || !profiles.length}><Plus size={13} />添加步骤</Button>
          <Button size="sm" variant="ghost" onClick={() => chooseDraft(null)}>返回任务拓扑</Button>
        </> : (['all', 'active', 'completed'] as const).map(f => <Button key={f} size="sm" aria-pressed={filter === f}
          variant={filter === f ? 'secondary' : 'ghost'} onClick={() => { setFilter(f); onInspect(null); }}>{f === 'all' ? '全部' : f === 'active' ? '进行中' : '已结束'}</Button>)}
        <Button size="sm" disabled={action.busy || !profiles.length} title={profiles.length ? undefined : '暂无可分派的助理'} onClick={() => setAdd({})}><Workflow size={14} />新建蓝图</Button>
      </div>
    </header>
    {openDrafts.length > 0 && <Card variant="outlined" data-testid="workflow-drafts-bar" className="flex flex-wrap items-center gap-2 border-info/40 bg-info/5 p-2 text-xs">
      <span className="font-medium text-text">待启动蓝图 ({openDrafts.length})</span>
      {openDrafts.map(d => <Card variant="outlined" key={d.draftId} className="flex items-center gap-1 px-2 py-1">
        <button type="button" aria-pressed={draftId === d.draftId} className="max-w-48 truncate font-medium text-text hover:underline" onClick={() => chooseDraft(d.draftId)}>{d.title} ({d.steps.length} 步)</button>
        <Button size="sm" disabled={action.busy} onClick={() => void action.run(async () => { await onLaunchDraft(d.draftId); if (draftId === d.draftId) chooseDraft(null); })}><Play size={12} />启动</Button>
        <Button size="sm" variant="ghost" aria-label={'丢弃草稿 ' + d.title} disabled={action.busy}
          onClick={() => void action.run(() => onDiscardDraft(d.draftId))}><Trash2 size={13} /></Button>
      </Card>)}
    </Card>}
    {action.error && <p role="alert" className="rounded border border-danger px-2 py-1 text-xs text-text">{action.error}</p>}
    <InfiniteDagViewport key={scope} layout={layout} scope={scope} positions={places.get(scope) ?? NO_POSITIONS}
      selectedId={draft ? stepId : selectedId} draft={!!draft} busy={action.busy}
      onPlace={(id, p) => place(scope, id, p)} onInspect={draft ? selectStep : onInspect} onChain={onChain} onAdd={at => { if (draft && profiles.length) setAdd({ draft, at }); }}
      onLink={changeLink} />
    {draft && selectedStep && <Card render={<aside />} variant="outlined" data-testid="blueprint-step" className="space-y-2 border-info/60 bg-canvas p-3 text-xs">
      <header className="flex items-center justify-between gap-2"><h3 className="font-semibold">{selectedStep.title} · {selectedStep.leadAssistantId}</h3>
        <Button size="sm" variant="ghost" onClick={() => selectStep(null)}>关闭步骤</Button></header>
      {selectedStep.summary && <p className="whitespace-pre-wrap break-words">{selectedStep.summary}</p>}
      {selectedStep.doneMeans && <p>验收：{selectedStep.doneMeans}</p>}
      <div className="flex flex-wrap items-center gap-2"><span>上游依赖 · {selectedStep.dependsOnStepIds.length}</span>
        {selectedStep.dependsOnStepIds.map(dep => <Button size="sm" key={dep} disabled={action.busy}
          aria-label={'移除依赖 ' + dep + ' → ' + selectedStep.id} title="移除这条依赖，不删除步骤"
          onClick={() => changeLink(dep, selectedStep.id, true)}><Trash2 size={12} />{draft.steps.find(s => s.id === dep)?.title ?? dep}</Button>)}
      </div>
      <p className="text-text-muted">尚未派发。启动蓝图后，可在任务详情查看真实委派进度。</p>
    </Card>}
    {add && <BlueprintStepDialog draftTitle={add.draft?.title} profiles={profiles} onClose={() => setAdd(null)} onSave={saveStep} />}
  </Card>;
}
