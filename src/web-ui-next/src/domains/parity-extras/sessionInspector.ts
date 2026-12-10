import { sessionInspector } from '@/daemon-sdk/domains/parity-extras/inspector';
import { sessionInSearchScope } from '../sessionContentSearch';
import { bindLocalOwner } from './localOwner';
import { useSessionCatalogStore } from '../stores/sessionCatalogStore';
export function bindInspector(workspaceId:string,sessionId:string,active:()=>boolean) {
  const owner=bindLocalOwner(workspaceId,active);
  const check=()=>{
    owner.assertCurrent();
    const catalog=useSessionCatalogStore.getState(),session=catalog.sessionsById[sessionId];
    if(catalog.activeSessionId!==sessionId || !session || session.archived ||
      !sessionInSearchScope(session,{workspaceId,workspacePath:owner.workspacePath}))
      throw Error('会话不属于当前工作区');
  };
  check();return sessionInspector({...owner,sessionId,assertCurrent:check});
}
export type Inspector = ReturnType<typeof bindInspector>;
