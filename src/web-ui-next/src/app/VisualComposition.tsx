import { Fragment, type ReactNode } from 'react';
import { VisualAnswerView, GenerativeWidgetView, type GenerativeWidgetViewProps } from '@/scenes/visual-tools';
import { missingReplyFigures } from '@/domains/visual-tools/visual/replyFigures';
import { visualReplyParts } from '@/domains/visual-tools/visual/reference';
import type { MessageScope } from '@/domains/contracts/sceneSlots';
import type { NormalizedChatItem } from '@/domains/contracts/chat';
import type { ContentRef } from '@/domains/contracts/layout';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { Button } from '@/ui';
type VisualRef = Extract<ContentRef,{kind:'visual'}>;
type Expanded = NonNullable<GenerativeWidgetViewProps['onExpand']>;
const replays = new WeakMap<NormalizedChatItem, Parameters<Expanded>[0]['replay']>();

function open(ref: VisualRef, place: 'right'|'main') {
  if (useWorkspaceStore.getState().activeWorkspaceId !== ref.workspaceId ||
      useSessionCatalogStore.getState().activeSessionId !== ref.sessionId) return;
  const layout = useWorkbenchLayoutStore.getState();
  if (place === 'right') layout.openInSecondaryPane(ref);
  else layout.bindPane('primary', ref);
}

export function Reply({item, sessionId, workspaceId, markdown}: MessageScope & {markdown:(s:string)=>ReactNode}) {
  const history = useChatStreamStore(s => s.turnsById[item.turnId]?.visualHistory);
  const scope = {ownerId:'controller-local',sessionId,workspaceId,turnId:item.turnId};
  const parts = visualReplyParts(item.text);
  const implicit = history && item.status === 'completed' ? missingReplyFigures(scope,item.itemId,history) : [];
  const card = (uri:string,title:string,receiptId?:string) => {
    const ref: VisualRef = {kind:'visual',...scope,itemId:item.itemId,uri,title,receiptId};
    return <div><VisualAnswerView reference={{...scope,uri,replyId:item.itemId,receiptId}} history={history} title={title} />
      <Button size="sm" variant="ghost" onClick={() => open(ref,'right')}>侧栏预览</Button>
      <Button size="sm" variant="ghost" onClick={() => open(ref,'main')}>主面板展开</Button></div>;
  };
  return <>{parts.map((p,i) => <Fragment key={i}>{typeof p === 'string' ? markdown(p) : card(p.path,p.title)}</Fragment>)}
    {implicit.map(r => <Fragment key={r.uri}>{card(r.uri,'回合图表',r.receiptId)}</Fragment>)}</>;
}

const record = (v:unknown):Record<string,unknown> => v && typeof v==='object' && !Array.isArray(v) ? v as Record<string,unknown> : {};
export function Widget({item,sessionId,workspaceId,placement='inline'}: MessageScope & {placement?:'right'|'main'|'inline'}) {
  const input = item.toolInput;
  const direct = item.toolName?.replace(/^functions\./,'') === 'GenerativeUI';
  if (!direct && !(item.toolName?.endsWith('CallDeferredTool') && (input?.tool_name ?? input?.name) === 'GenerativeUI')) return null;
  const args = direct ? input : record(input?.args ?? input?.arguments), output = record(item.toolOutput);
  const origin = {ownerId:'controller-local',workspaceId,sessionId,turnId:item.turnId,itemId:item.itemId,revision:item.toolCallId || item.itemId};
  return <GenerativeWidgetView app={output.app ?? args?.app} origin={origin} placement={placement}
    isStreaming={item.status === 'streaming'} replay={replays.get(item)} lifecycle={{isFailed:item.status === 'failed' || item.status === 'cancelled'}}
    onExpand={request => { replays.set(item,request.replay); open({kind:'visual',...origin},request.placement); }} />;
}

export function VisualPane({target,placement}: {target:VisualRef;placement:'main'|'right'}) {
  const {workspaceId,sessionId,turnId,itemId,uri,receiptId,title} = target;
  const currentWs = useWorkspaceStore(s=>s.activeWorkspaceId), currentSession = useSessionCatalogStore(s=>s.activeSessionId);
  const turn = useChatStreamStore(s=>s.turnsById[turnId]), item = useChatStreamStore(s=>s.itemsById[itemId]);
  const close = () => {const l=useWorkbenchLayoutStore.getState(); if(placement==='right') l.closeSecondaryPane();
    else l.focusSessionInPrimary(currentSession || sessionId,currentWs);};
  return <section data-slot="visual-panel" className="h-full overflow-auto bg-surface p-3">
    <Button size="sm" onClick={close}>{placement==='main'?'返回会话':'关闭预览'}</Button>
    {currentWs !== workspaceId || currentSession !== sessionId || turn?.sessionId !== sessionId || item?.turnId !== turnId
      ? <p role="status">来源会话已变更</p> : uri ? <VisualAnswerView reference={{ownerId:'controller-local',workspaceId,sessionId,turnId,replyId:itemId,uri,receiptId}}
          history={turn.visualHistory} placement={placement} title={title} /> :
        <Widget item={item} workspaceId={workspaceId} sessionId={sessionId} placement={placement} />}
  </section>;
}
