import type { DocumentPort } from '@/daemon-sdk/domains/document-tools/types';
import { Observable, observe, type DocumentSaveParticipant } from './observable';

/** Per bound document host. Lane ⑤ can feed this aggregate into its existing
 * draft guard (no second global editor binding or beforeunload listener).
 * Closing a pane does NOT release ownership; retire it only after a guarded close. */
class SaveParticipants extends Observable<{dirty:boolean;saving:boolean;revision:number}> {
  private stops=new Map<DocumentSaveParticipant,()=>void>();
  constructor(){ super({dirty:false,saving:false,revision:0}); }
  private refresh=()=>{
    const states=[...this.stops.keys()].map(p=>p.getSnapshot());
    this.publish({dirty:states.some(s=>s.dirty),saving:states.some(s=>s.saving),revision:this.state.revision+1});
  };
  add(participant:DocumentSaveParticipant) {
    if(this.stops.has(participant))return;
    this.stops.set(participant,observe(participant,s=>[s.dirty,s.saving,s.revision].join(':'),this.refresh));
    this.refresh();
  }
  release(participant:DocumentSaveParticipant) {
    const {dirty,saving}=participant.getSnapshot();
    if(dirty || saving)throw new Error('Document still has an at-risk draft');
    this.stops.get(participant)?.();this.stops.delete(participant);this.refresh();
  }
  async save() {
    await Promise.all([...this.stops.keys()].filter(p=>{
      const s=p.getSnapshot();return s.dirty || s.saving;
    }).map(p=>p.save()));
    if(this.state.dirty || this.state.saving)throw new Error('Document changed during Save All');
  }
  /** No in-flight write or later edit inherits a discard confirmation. */
  discard(expectedRevision:number) {
    if(this.state.saving || this.state.revision!==expectedRevision)throw new Error('Draft changed; confirm again');
    for(const participant of this.stops.keys())if(participant.getSnapshot().dirty)participant.discard();
  }
  canClose(){return !this.state.dirty && !this.state.saving;}
}
const owners=new WeakMap<DocumentPort,SaveParticipants>();
export function documentSaveParticipants(host:DocumentPort) {
  let port=owners.get(host);
  if(!port)owners.set(host,port=new SaveParticipants());
  return port;
}
