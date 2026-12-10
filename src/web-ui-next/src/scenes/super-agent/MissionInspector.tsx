import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, Pause, RotateCcw, Square, X } from 'lucide-react';
import type { MissionNodeView, WorkerNodeView } from '@/domains/stores/orchestrationStore';
import { Badge, Card, Button, ErrorCard } from '@/ui';
import { ArtifactList, type PreviewScope } from './ArtifactShelf';
import { cacheHit, canInterrupt, interrupt, readMissionDetail, resumeWorker, type Delegation, type DispatchOrder, type DispatchSeed } from './commandApi';
import { canCancel, canRetry, statusTone, statusLabel } from './missionPresentation';
import { useSceneAction, useSceneRead } from './useSceneRequest';

function Progress({ d }: { d: Delegation }) {
  const metrics = [
    ['轮次', d.round], ['输入 Token', d.input], ['缓存 Token', d.cached], ['缓存命中', cacheHit(d)],
    ['上下文 Token', d.context], ['最近工具', d.tool], ['阶段', d.phase],
  ] as const;
  return <>
    <dl className="grid grid-cols-[repeat(auto-fit,minmax(5.5rem,1fr))] gap-2">
      {metrics.map(([label, n]) => <Card variant="outlined" key={label} className="bg-canvas p-2">
        <dt className="text-[11px] text-text-muted">{label}</dt><dd className="mt-0.5 break-all text-xs font-semibold tabular-nums">{n ?? '未上报'}</dd>
      </Card>)}
    </dl>
    <div className="text-xs"><strong>最新报告</strong><p className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words select-text">{d.report || '尚无报告'}</p></div>
  </>;
}

export function MissionInspector({ modal = false, mission, workers, revision, receipt, onDispatch, onReview, onCancel, onRefresh, onClose, ...scope }: PreviewScope & {
  modal?: boolean; mission: MissionNodeView; workers: readonly WorkerNodeView[]; revision: number | null;
  receipt?: DispatchOrder; onDispatch: (order: DispatchOrder) => Promise<void>; onReview: (seed: DispatchSeed) => void;
  onCancel: (id: string) => Promise<void>; onRefresh: () => Promise<void>; onClose: () => void;
}) {
  const id = mission.missionId;
  const [retry, setRetry] = useState(0);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, [id]);
  const load = useCallback((signal: AbortSignal) => readMissionDetail(id, signal), [id]);
  const detail = useSceneRead(id, load, (revision ?? 0) + retry);
  const action = useSceneAction();
  const m = detail.data?.mission ?? mission;
  const ds = detail.data?.delegations ?? [];
  const resumable = detail.data?.workers.filter(w => w.resumable) ?? [];
  const archivedRetry = () => {
    const d = ds[0];
    onReview({ reviewScope: true, leadAssistantId: m.leadAssistantId, title: m.title, summary: m.summary, kind: m.kind,
      workspacePath: m.workspacePath, projectWorkspaceId: d?.workspaceId, dependsOnMissionIds: m.dependsOnMissionIds,
      reasoningEffort: d?.reasoningEffort, serviceTier: d?.serviceTier, fastMode: d?.fastMode, presetId: d?.presetId });
  };
  return <aside ref={panel} tabIndex={-1} onKeyDown={e => { if (!modal && !e.nativeEvent.isComposing && e.key === 'Escape') { e.stopPropagation(); onClose(); } }}
    data-testid="mission-inspector" aria-label="任务详情" className="space-y-3 p-4 text-text">
    <header className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0"><h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold"><Activity size={15} />{m.title}
        <Badge tone={statusTone[m.status]} className="shrink-0">{statusLabel[m.status]}</Badge></h3>
        <p className="mt-1 break-all text-xs text-text-muted">{m.missionId} · {m.leadAssistantId}{m.workspacePath && ' · ' + m.workspacePath}</p>
      </div>
      <div className="flex flex-wrap gap-1">
        {canCancel(mission.status) && canCancel(m.status) && <Button size="sm" variant="danger" className="text-text" disabled={action.busy}
          title="取消本任务及仍在排队的下游任务" onClick={() => void action.run(() => onCancel(id))}><Square size={12} />取消任务</Button>}
        {canRetry(m.status) && canRetry(mission.status) && detail.data && !resumable.length && <Button size="sm" disabled={action.busy} onClick={() =>
          receipt ? void action.run(() => onDispatch(receipt)) : archivedRetry()} title={receipt ? '按原始派单参数创建新任务' : '原始授权不可见，需核对后重新派发'}>
          <RotateCcw size={13} />{receipt ? '重试派单' : '核对后重派'}</Button>}
        <Button size="sm" variant="ghost" onClick={onClose}><X size={13} />关闭详情</Button>
      </div>
    </header>
    {m.summary && <p className="max-h-44 overflow-auto whitespace-pre-wrap break-words text-xs">{m.summary}</p>}
    {detail.loading && !detail.data && <p role="status" className="text-xs text-text-muted">正在读取完整委派记录…</p>}
    {detail.error && <ErrorCard title="无法读取完整委派进度" detail={detail.error} action={<Button size="sm" onClick={() => setRetry(n => n + 1)}>重读详情</Button>} />}
    {action.error && <ErrorCard title="操作未完成" detail={action.error} />}
    {ds.map(d => <Card render={<section />} variant="outlined" key={d.id} className="space-y-2.5 bg-surface-elevated p-3">
      <header className="flex flex-wrap items-center justify-between gap-1">
        <strong className="break-all text-xs">委派 {d.id} · {d.status}</strong>
        {canInterrupt(d) && <Button size="sm" disabled={action.busy} title="中断当前回合，不取消整条任务链；并非可原地续跑的挂起"
          onClick={() => void action.run(async () => { await interrupt(d); await onRefresh(); })}><Pause size={12} />暂停当前回合</Button>}
      </header>
      <p className="break-all text-[11px] text-text-muted">{[d.engine, d.reasoningEffort, d.serviceTier, d.presetId, d.sessionId, d.turnId].filter(Boolean).join(' · ')}</p>
      <Progress d={d} />
    </Card>)}
    {detail.data && !ds.length && <p className="text-xs text-text-muted">此任务没有 L1 委派记录。</p>}
    {(detail.data?.workers ?? workers.filter(w => w.missionId === id)).map(w => {
      const attempt = resumable.find(r => r.workerId === w.workerId);
      return <Card variant="outlined" key={w.workerId} className="p-2 text-xs">
        <span className="font-medium">L0 · {w.title}</span> · {w.status}{attempt && <Button size="sm" disabled={action.busy} className="ml-2" onClick={() =>
          void action.run(async () => { await resumeWorker(attempt); await onRefresh(); })}><RotateCcw size={12} />重试子任务</Button>}
        {'report' in w && typeof w.report === 'string' && <p className="mt-1 whitespace-pre-wrap break-words">{w.report}</p>}
      </Card>;
    })}
    {!!m.artifacts.length && <div className="space-y-1"><h4 className="text-xs font-semibold">交付产物</h4><ArtifactList mission={m} boundWorkspaceId={ds[0]?.workspaceId ?? (!m.workspacePath ? ds[0]?.targetWorkspaceId : undefined)} {...scope} /></div>}
  </aside>;
}
