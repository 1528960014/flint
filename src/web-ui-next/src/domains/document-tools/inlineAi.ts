import type { EditorAiPort } from '@/daemon-sdk/domains/document-tools/types';
import { Observable } from './observable';
/** May address source offsets or ProseMirror positions. The view verifies focus selection,
 * document identity AND version at Apply time. No chunk is ever a document mutation. */
export interface RewriteTarget {
  selected: string;
  current(): boolean;
  apply(markdown: string): void;
}
interface Preview { status: 'idle'|'streaming'|'ready'|'error'; text: string; error?: string }
export class InlineRewrite extends Observable<Preview> {
  private generation = 0;
  private requestId?: string;
  private off: (()=>void)[] = [];
  private target?: RewriteTarget;
  constructor(private port: EditorAiPort) { super({status:'idle',text:''}); }
  private detach() { for (const off of this.off.splice(0)) off(); }
  async start(target: RewriteTarget, instruction: string) {
    this.cancel();
    if (!target.current() || !instruction.trim() || !target.selected) throw new Error('Select text and enter an instruction');
    const id = crypto.randomUUID(), token = ++this.generation;
    this.target = target; this.requestId = id;
    this.publish({status:'streaming',text:'',error:undefined});
    const finish = (state: Partial<Preview>) => { this.requestId = undefined; this.detach(); this.publish(state); };
    try {
      for (const event of ['text-chunk','completed','error'] as const) {
        this.off.push(this.port.listen(event, payload => {
          const data = payload as Record<string,unknown> | null;
          if (this.generation!==token || this.requestId!==id || data?.requestId!==id) return;
          if (event==='text-chunk' && typeof data.text==='string') this.publish({text:this.state.text+data.text});
          if (event==='error') finish({status:'error',error:String(data.error ?? 'Rewrite failed')});
          if (event==='completed') {
            const text = typeof data.fullText==='string' ? data.fullText : this.state.text;
            finish(text ? {status:'ready',text} : {status:'error',error:'Model returned no text'});
          }
        }));
      }
      await this.port.start(id, instruction+'\nReturn only replacement Markdown for this selection:\n\n'+target.selected);
      // Cancellation can race registration on the execution host. Retire the same
      // UUID again after acceptance; it can never address a newer request.
      if (this.generation!==token) await this.port.cancel(id).catch(() => {});

    } catch(error) {
      if (this.generation===token && this.requestId===id) finish({status:'error',error:String(error)});
    }
  }
  cancel() {
    const id = this.requestId; this.generation++; this.requestId=undefined; this.target=undefined;
    this.detach(); this.publish({status:'idle',text:'',error:undefined});
    if (id) void this.port.cancel(id).catch(() => {});
  }
  apply() {
    if (this.state.status!=='ready' || !this.target?.current()) throw new Error('Selection or document changed; preview was not applied');
    this.target.apply(this.state.text); this.cancel();
  }
}
