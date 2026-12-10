import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { MarkdownDocument } from '@/domains/document-tools/MarkdownDocument';
import { loadPlanYaml, parsePlan, planBuildFor, type BuildPlan, type TodoEdit } from '@/domains/document-tools/plan';
import { Button, Input, NativeSelect } from '@/ui/primitives';
import { MEditor } from './markdown/MEditor';
import { ConfirmAction } from './ConfirmAction';

export interface PlanViewerProps {document:MarkdownDocument;sessionId?:string;onBuild?:BuildPlan}
export function PlanViewer({document:owner,sessionId,onBuild}:PlanViewerProps) {
  const s=useSyncExternalStore(owner.subscribe,owner.getSnapshot);
  const build=planBuildFor(owner), b=useSyncExternalStore(build.subscribe,build.getSnapshot);
  const [yaml,setYaml]=useState<Awaited<ReturnType<typeof loadPlanYaml>>>();
  const [problem,setProblem]=useState('');
  useEffect(()=>{let active=true;void loadPlanYaml().then(m=>{if(active)setYaml(m);}).catch(e=>{if(active)setProblem(String(e));});
    return ()=>{active=false;};},[]);
  const {plan,error}=useMemo(()=>{
    if(!yaml)return {};
    try{return {plan:parsePlan(s.source,yaml)};}catch(e){return {error:String(e)};}
  },[s.source,yaml]);
  function edit(change:TodoEdit) {
    if(!plan)return;
    try{owner.edit(plan.update(change),s.revision);setProblem('');}catch(e){setProblem(String(e));}
  }
  return <section data-slot="plan-viewer" className="h-full space-y-3 overflow-auto bg-canvas p-4 text-text">
    <header className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="text-lg font-semibold">{plan?.name || 'Plan'}</h2>
      <p className="whitespace-pre-wrap text-sm text-text-muted">{plan?.overview}</p></div>
      <Button variant="primary" disabled={!onBuild || !sessionId || !plan || b.busy || b.built===s.revision || !!s.external || (s.dirty && !owner.writable)}
        onClick={()=>{if(sessionId && onBuild)void build.run(sessionId,onBuild).catch(()=>{});}}>
        {b.busy?'Building…':b.built===s.revision?'Built':'Build plan'}</Button></header>
    {(!sessionId || !onBuild) && <p className="text-sm text-text-muted">Connect a workspace session to build this plan.</p>}
    {(problem || error || b.error) && <p role="alert" className="text-warning">{problem || error || b.error}</p>}
    {plan && <section aria-label="Plan tasks" className="space-y-2"><h3 className="font-medium">Tasks · {plan.todos.filter(t=>t.status!=='completed').length} remaining</h3>
      {plan.todos.map((t,i)=><div key={t.id ?? i} className="flex flex-wrap items-center gap-2">
        <Input className="min-w-32 flex-1" aria-label={'Task '+(i+1)} value={t.content} onChange={e=>edit({kind:'set',index:i,field:'content',value:e.target.value})}/>
        <NativeSelect aria-label={'Task '+(i+1)+' status'} value={t.status ?? 'pending'} onChange={e=>edit({kind:'set',index:i,field:'status',value:e.target.value})}>
          {[...new Set(['pending','in_progress','completed','cancelled',...(t.status?[t.status]:[])])].map(status=><option key={status}>{status}</option>)}
        </NativeSelect><ConfirmAction title="Remove task" detail="Remove this todo from the plan metadata." action={()=>edit({kind:'remove',index:i})}/>
      </div>)}<Button size="sm" onClick={()=>edit({kind:'add'})}>Add task</Button></section>}
    {/* One Markdown owner, including the frontmatter — never two body/YAML writers. */}
    <MEditor document={owner} sourceOnly={!!error || !yaml} initialMode={error?'edit':'ir'} label="Plan Markdown and YAML" />
  </section>;
}
