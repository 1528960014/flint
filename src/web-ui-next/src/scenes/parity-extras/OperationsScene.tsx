import { lazy, Suspense, useState } from 'react';
import type { PrimarySceneProps } from '@/domains/contracts/navigation';
import { useOperations } from '@/domains/parity-extras/operations';
import { EmptyState, Tabs,TabsList,TabsPanel,TabsTrigger } from '@/ui';
const Scheduled = lazy(()=>import('./ScheduledWork').then(m=>({default:m.ScheduledWork})));
const Browser = lazy(()=>import('./BrowserPreviewPanel').then(m=>({default:m.BrowserPreviewPanel})));
const Review = lazy(()=>import('./SnapshotReview').then(m=>({default:m.SnapshotReview})));
const Agents = lazy(()=>import('./CustomAgents').then(m=>({default:m.CustomAgents})));
const tabs = {items:'Items',cron:'Cron',automations:'自动化',review:'快照审阅',agents:'自定义 Agent',browser:'浏览器'} as const;
export function OperationsScene(props:PrimarySceneProps) {
  return <main data-scene="operations" className="h-full overflow-auto bg-canvas p-4 text-text">
    {!props.workspaceId || props.workspaceKind==='remote'?<EmptyState title="需要本机工作区" description="不会把远端任务或路径交给本机工具。" />:
    <Workbench key={JSON.stringify([props.workspaceId,props.sessionId])} workspaceId={props.workspaceId} sessionId={props.sessionId}/>}</main>;
}
function Workbench({workspaceId,sessionId}:{workspaceId:string;sessionId:string|null}) {
  const api=useOperations(workspaceId,sessionId);
  const [tab,setTab]=useState<keyof typeof tabs>('items');
  return <div className="mx-auto max-w-4xl space-y-4"><h1 className="text-xl font-semibold">工作区工具</h1>
    <Tabs value={tab} onValueChange={v=>{if(typeof v==='string' && Object.hasOwn(tabs,v))setTab(v as keyof typeof tabs);}}>
      <TabsList aria-label="工作区工具" className="flex flex-wrap">{Object.entries(tabs).map(([id,label])=>
        <TabsTrigger key={id} value={id}>{label}</TabsTrigger>)}</TabsList>
      <TabsPanel key={tab} value={tab} className="mt-4"><Suspense fallback={<p role="status">正在打开工具…</p>}>
        {tab==='browser'?<Browser workspaceId={workspaceId}/>:tab==='review'?(sessionId?<Review api={api}/>:<EmptyState title="请先选择会话"/>):
          tab==='agents'?<Agents api={api} workspaceId={workspaceId}/>:<Scheduled api={api} mode={tab}/>}</Suspense></TabsPanel>
    </Tabs></div>;
}
export default OperationsScene;
