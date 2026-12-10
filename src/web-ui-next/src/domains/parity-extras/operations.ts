import { useMemo } from 'react';
import { operations } from '@/daemon-sdk/domains/parity-extras/operations';
import { bindLocalOwner } from './localOwner';
import { useSessionCatalogStore } from '../stores/sessionCatalogStore';
export type { Row } from '@/daemon-sdk/domains/parity-extras/operations';
export { object } from '@/daemon-sdk/domains/parity-extras/operations';
export type Operations = ReturnType<typeof operations>;
export function useOperations(workspaceId:string,sessionId:string|null) {
  return useMemo(()=>{
    const owner=bindLocalOwner(workspaceId);
    return operations({...owner,sessionId,assertCurrent(){
      owner.assertCurrent();
      if(sessionId && useSessionCatalogStore.getState().activeSessionId!==sessionId)throw Error('会话已切换');
    }});
  },[workspaceId,sessionId]);
}
