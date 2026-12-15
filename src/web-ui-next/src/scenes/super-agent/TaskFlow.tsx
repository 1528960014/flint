import { useMemo } from 'react';
import { Activity, Pause, Square, TerminalSquare } from 'lucide-react';
import type { BackgroundJobSummary } from '@/daemon-sdk';
import type { MissionNodeView } from '@/domains/stores/orchestrationStore';
import { Badge, Card, Button, EmptyState, ErrorCard } from '@/ui';
import { cacheHit, canInterrupt, interrupt, type Delegation } from './commandApi';
import { statusTone, statusLabel } from './missionPresentation';
import { useSceneAction } from './useSceneRequest';

export function TaskFlow({ missions, delegations, bgJobs, onInspect }: {
  missions: readonly MissionNodeView[]; delegations: Delegation[]; bgJobs: BackgroundJobSummary[];
  onInspect: (id: string) => void;
}) {
  const byMission = useMemo(() => {
    const map = new Map<string, Delegation[]>();
    for (const d of delegations) {
      const list = map.get(d.missionId);
      if (list) list.push(d); else map.set(d.missionId, [d]);
    }
    return map;
  }, [delegations]);
  const sorted = useMemo(() => {
    const time = (s?: number | string) => typeof s === 'number' ? s : Date.parse(s ?? '') || 0;
    return [...missions].sort((a, b) => time(b.updatedAt ?? b.createdAt) - time(a.updatedAt ?? a.createdAt));
  }, [missions]);
  return <Card render={<section />} variant="outlined" className="space-y-3 p-4">
    <header><h2 className="flex items-center gap-2 text-sm font-semibold"><Activity size={16} />实时任务流</h2><p className="text-xs text-text-muted">按宿主更新时间排列 · 点击查看完整报告</p></header>
    {!sorted.length && <EmptyState title="暂无任务动态" />}
    <ol className="space-y-2">{sorted.map(m => <li key={m.missionId}>
      <Card render={<button type="button" />} variant="outlined" className="flint-focus-inset w-full space-y-1.5 bg-canvas p-3 text-start hover:border-accent" onClick={() => onInspect(m.missionId)}>
        <span className="flex flex-wrap items-center gap-2 text-sm font-semibold">{m.title}
          <Badge tone={statusTone[m.status]} className="shrink-0">{statusLabel[m.status]}</Badge></span>
        <span className="block break-all text-xs text-text-muted">{m.leadAssistantId} · {m.missionId}{m.dependsOnMissionIds.length ? ' · 等待/依赖 ' + m.dependsOnMissionIds.join(', ') : ''}</span>
        {byMission.get(m.missionId)?.map(d => <span key={d.id} className="block text-xs">
          {[d.status, d.round !== undefined ? '第 ' + d.round + ' 轮' : null, d.input !== undefined ? d.input + ' 输入 Token' : null,
            cacheHit(d) && '缓存命中 ' + cacheHit(d), d.tool ?? d.phase].filter(Boolean).join(' · ')}
          {d.report && <span className="mt-1 block truncate text-text-muted">{d.report}</span>}
        </span>)}
      </Card>
    </li>)}</ol>
    {!!bgJobs.length && <aside className="space-y-2 border-t-[length:var(--flint-hairline)] border-border pt-3">
      <h3 className="flex items-center gap-1.5 text-xs font-semibold"><TerminalSquare size={14} />后台任务队列 ({bgJobs.length})</h3>
      {bgJobs.map(j => <div className="flex justify-between gap-2 text-xs" key={j.jobId}><span className="truncate">{j.title}</span><span>{j.status}</span></div>)}
    </aside>}
  </Card>;
}

export function RunControls({ missions, delegations, onInspect, onCancel, onRefresh }: {
  missions: readonly MissionNodeView[]; delegations?: Delegation[]; onInspect: (id: string) => void;
  onCancel: (id: string) => Promise<void>; onRefresh: () => Promise<void>;
}) {
  const action = useSceneAction();
  const running = delegations?.filter(canInterrupt) ?? [];
  const interrupted = missions.filter(m => m.status === 'interrupted');
  const titles = new Map(missions.map(m => [m.missionId, m.title]));
  return <Card render={<section />} variant="outlined" className="space-y-2 p-4 text-text">
    <h2 className="text-sm font-semibold">运行干预</h2>
    <p className="text-xs text-text-muted">暂停只中断已绑定的当前回合，不是进程挂起；取消任务会连同仍在排队的下游一起归档。</p>
    {delegations && !running.length && !interrupted.length && <p className="text-xs">没有需要干预的回合或中断任务。</p>}
    {action.error && <ErrorCard title="干预未完成" detail={action.error} />}
    {running.map(d => <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border-[length:var(--flint-hairline)] border-border bg-field p-2.5 text-xs">
      <button className="truncate text-left hover:underline" onClick={() => onInspect(d.missionId)}>{titles.get(d.missionId) ?? d.missionId} · {d.turnId}</button>
      <Button size="sm" disabled={action.busy} onClick={() => void action.run(async () => { await interrupt(d); await onRefresh(); })}><Pause size={12} />暂停当前回合</Button>
    </div>)}
    {interrupted.map(m => <div key={m.missionId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border-[length:var(--flint-hairline)] border-warning/45 bg-warning/5 p-2.5 text-xs">
      <button className="truncate text-left hover:underline" onClick={() => onInspect(m.missionId)}>{m.title} · 已中断</button>
      <Button size="sm" variant="danger" className="text-text" disabled={action.busy} onClick={() => void action.run(() => onCancel(m.missionId))}><Square size={12} />取消中断任务</Button>
    </div>)}
  </Card>;
}
