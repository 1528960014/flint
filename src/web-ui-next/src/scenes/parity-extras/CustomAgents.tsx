import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { MarkdownDocument } from '@/domains/document-tools/MarkdownDocument';
import type { Operations, Row } from '@/domains/parity-extras/operations';
import { bindLocalOwner } from '@/domains/parity-extras/localOwner';
import { useSceneSlots } from '@/domains/contracts/sceneSlots';
import { Button, Input, NativeSelect } from '@/ui';
import { useAction } from './useAction';

export function CustomAgents({api,workspaceId}:{api:Operations;workspaceId:string}) {
  const [agents,setAgents]=useState<Row[]>([]),[selected,setSelected]=useState(''),[fault,fail]=useState(''),[version,refresh]=useState(0);
  const [record,setRecord]=useState<Row|null>(),[dirty,setDirty]=useState(false);
  useEffect(()=>{let active=true;void api.listAgents().then(v=>{if(active)setAgents(v);}).catch(e=>{if(active)fail(String(e));});return()=>{active=false;};},[api,version]);
  useEffect(()=>{let active=true;setRecord(undefined);if(!selected)setRecord(null);else void api.getAgent(selected)
    .then(v=>{if(active && v.agentId===selected)setRecord(v);}).catch(e=>{if(active)fail(String(e));});return()=>{active=false;};},[api,selected]);
  return <section data-slot="custom-agents" className="grid gap-3"><h2 className="text-lg font-semibold">自定义 Agent</h2>
    <NativeSelect aria-label="选取 Agent" value={selected} disabled={dirty} onChange={e=>setSelected(e.target.value)}>
      <option value="">新建 Agent</option>{agents.map(a=><option key={String(a.agentId)} value={String(a.agentId)}>{String(a.name)} · {String(a.level)}</option>)}</NativeSelect>
    {fault&&<p role="alert">{fault}</p>}{record!==undefined && <AgentForm key={selected} record={record} api={api} workspaceId={workspaceId}
      onDirty={setDirty} onSaved={id=>{refresh(n=>n+1);setSelected(id);}}/>}</section>;
}

function AgentForm({record,api,workspaceId,onDirty,onSaved}:{record:Row|null;api:Operations;workspaceId:string;onDirty:(v:boolean)=>void;onSaved:(id:string)=>void}) {
  const [id,setId]=useState(String(record?.agentId??'')),[name,setName]=useState(String(record?.name??'')),[description,setDescription]=useState(String(record?.description??'')),
    [kind,choose]=useState<'mode'|'subagent'>(record?.kind==='mode'?'mode':'subagent');
  const {promptEditor:PromptEditor}=useSceneSlots();
  const owner=useMemo(()=>{
    const local=bindLocalOwner(workspaceId);
    // An agent prompt is not a workspace file. Its form has no FS, AI, TeX or image capability.
    const denied=async():Promise<never>=>{throw Error('表单不具备文件读取权限');};
    return new MarkdownDocument({origin:{workspaceId,workspacePath:local.workspacePath,surfaceId:'controller-local',kind:'local'},
      assertCurrent:local.assertCurrent,read:denied,readOptional:denied},'agent-prompt.md',String(record?.prompt??''));
  },[workspaceId,record]);
  const state=useSyncExternalStore(owner.subscribe,owner.getSnapshot);
  const {run,busy,feedback}=useAction();
  const changed=state.dirty || id!==String(record?.agentId??'') || name!==String(record?.name??'') || description!==String(record?.description??'');
  useEffect(()=>{onDirty(changed||busy);return()=>onDirty(false);},[changed,busy,onDirty]);
  const save=async()=>{
    const prompt=state.source;
    if(record)await api.updateAgent(record,name,description,prompt);
    else await api.createAgent(id,name,description,prompt,kind);
    const ack=await api.getAgent(id);
    if(ack.agentId!==id || ack.prompt!==prompt || ack.name!==name || ack.description!==description)throw Error('未收到匹配的 Agent 回读');
    owner.markSaved(prompt);onSaved(id);
  };
  return <fieldset disabled={busy} className="grid min-w-0 gap-3">
    <Input aria-label="Agent 标识" placeholder="Agent ID" value={id} disabled={!!record} onChange={e=>setId(e.target.value)}/>
    <NativeSelect aria-label="Agent 类型" value={kind} disabled={!!record} onChange={e=>choose(e.target.value==='mode'?'mode':'subagent')}>
      <option value="subagent">项目子 Agent</option><option value="mode">用户级模式</option></NativeSelect>
    <Input aria-label="Agent 名称" value={name} placeholder="名称" onChange={e=>setName(e.target.value)}/>
    <Input aria-label="Agent 描述" value={description} placeholder="描述" onChange={e=>setDescription(e.target.value)}/>
    {PromptEditor && <PromptEditor document={owner} label="Agent Markdown 提示词" />}
    {feedback}<Button variant="primary" disabled={!id.trim()||!name.trim()||!description.trim()||!state.source.trim()}
      onClick={()=>void run(save,'Agent 配置已回读')}>保存 Agent</Button>
  </fieldset>;
}
