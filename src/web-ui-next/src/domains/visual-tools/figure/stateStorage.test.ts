import {it,expect} from 'vitest';
import {restoreFigureState,saveFigureState} from './stateStorage';
import {type VisualOrigin} from '../scope';
const origin:VisualOrigin={ownerId:'A',workspaceId:'w',sessionId:'s',turnId:'t',itemId:'item',revision:'r'};
it('restores only the exact scope, producer and revision; handles unavailable or corrupt snapshots',()=>{
  const signal=new AbortController().signal;
  saveFigureState(origin,{page:7},signal);expect(restoreFigureState({...origin})).toEqual({page:7});
  for(const k of ['ownerId','workspaceId','sessionId','turnId','itemId','revision','subagentSessionId'] as const){
    expect(restoreFigureState({...origin,[k]:'different'},{origin,value:'wrong'})).toBeNull();
  }
  expect(restoreFigureState(origin,{origin,value:'雨'.repeat(11000)})).toBeNull();
  expect(()=>saveFigureState(origin,'雨'.repeat(11000),signal)).toThrow();
  expect(()=>saveFigureState(origin,{},AbortSignal.abort())).toThrow();
  expect(restoreFigureState(origin)).toEqual({page:7});
});
