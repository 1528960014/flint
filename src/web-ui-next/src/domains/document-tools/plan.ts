import type * as Yaml from 'yaml';
import type { DocumentOrigin } from '@/daemon-sdk/domains/document-tools/types';
import { splitMarkdownFrontmatter, serializeMarkdownFrontmatter } from './markdown/markdownFrontmatter';
import type { MarkdownDocument } from './MarkdownDocument';
import { Observable } from './observable';
export const loadPlanYaml=()=>import('yaml');
export interface PlanTodo {id?:string; content:string; status?:string}
export type TodoEdit={kind:'set';index:number;field:'content'|'status';value:string}|{kind:'add'}|{kind:'remove';index:number};
export function parsePlan(source:string, yaml:typeof Yaml) {
  const fm=splitMarkdownFrontmatter(source);
  if (!fm || fm.delimiter!=='---') throw new Error('Expected a closed YAML frontmatter block. Edit the original source below.');
  const doc=yaml.parseDocument(fm.yaml,{keepSourceTokens:true});
  if (doc.errors.length || doc.warnings.length) throw new Error((doc.errors[0] ?? doc.warnings[0])!.message);
  if (!yaml.isMap(doc.contents)) throw new Error('Plan frontmatter must be a mapping');
  const fields=doc.toJS({maxAliasCount:50}) as Record<string,unknown>;
  const todos=fields.todos ?? [];
  if (!Array.isArray(todos) || !todos.every(t=>t && typeof t==='object' && typeof t.content==='string' &&
      (t.status===undefined || typeof t.status==='string') && (t.id===undefined || typeof t.id==='string'))) {
    throw new Error('Invalid plan todos. The original YAML is preserved.');
  }
  return {name:typeof fields.name==='string'?fields.name:'', overview:typeof fields.overview==='string'?fields.overview:'',
    todos:todos as PlanTodo[],body:fm.body, update(edit:TodoEdit) {
      // Always start from these exact bytes. Never mutate a retained YAML AST across edits.
      const draft=yaml.parseDocument(fm.yaml);
      let next:string;
      const scalar=edit.kind==='set' && draft.getIn(['todos',edit.index,edit.field],true);
      if (edit.kind==='set' && yaml.isScalar(scalar) && scalar.range && scalar.type !== 'BLOCK_LITERAL' && scalar.type !== 'BLOCK_FOLDED' && !scalar.anchor && !scalar.tag) {
        // Preserve adjacent comments, CRLF, unknown fields, scalar spelling and aliases.
        const [start,end]=scalar.range;
        next=fm.yaml.slice(0,start)+JSON.stringify(edit.value)+fm.yaml.slice(end);
      } else {
        if (edit.kind==='set') draft.setIn(['todos',edit.index,edit.field],edit.value);
        else if (edit.kind==='remove') draft.deleteIn(['todos',edit.index]);
        else {
          if (!draft.has('todos')) draft.set('todos',draft.createNode([]));
          draft.addIn(['todos'],draft.createNode({id:crypto.randomUUID(),content:'New task',status:'pending'}));
        }
        next=draft.toString({lineWidth:0}).replace(/\n$/,'').replace(/\r?\n/g,fm.openingLineEnding);
      }
      const result=serializeMarkdownFrontmatter({...fm,yaml:next})+fm.body;
      // A malformed transformation is never staged in the document.
      const verified=yaml.parseDocument(next);
      if (verified.errors.length) throw verified.errors[0];
      return result;
    }};
}
export interface PlanBuildRequest {sessionId:string;origin:DocumentOrigin;path:string;revision:number;requestId:string;source:string}
export type BuildPlan=(request:PlanBuildRequest)=>Promise<void>;
class PlanBuild extends Observable<{busy:boolean;built?:number;error?:string}> {
  private token?: {revision:number;sessionId:string;id:string};
  constructor(private owner:MarkdownDocument){super({busy:false});}
  async run(sessionId:string,dispatch:BuildPlan) {
    const owner=this.owner, {revision,source}=owner.getSnapshot();
    if (this.state.busy || this.state.built===revision) return;
    this.publish({busy:true,error:undefined});
    try {
      if(!sessionId) throw new Error('Select a plan build session');
      parsePlan(source,await loadPlanYaml());
      owner.host.assertCurrent();
      if(owner.getSnapshot().revision!==revision) throw new Error('Plan changed before save');
      await owner.save();
      const saved=owner.getSnapshot();
      if(saved.revision!==revision || saved.dirty || saved.external) throw new Error('Plan changed before build; review and retry');
      owner.host.assertCurrent();
      if(this.token?.revision!==revision || this.token.sessionId!==sessionId) this.token={revision,sessionId,id:crypto.randomUUID()};
      await dispatch({sessionId,origin:owner.host.origin,path:owner.path,source,revision,requestId:this.token.id});
      owner.host.assertCurrent(); this.publish({built:revision});
    } catch(e) {this.publish({error:String(e)});throw e;}
    finally {this.publish({busy:false});}
  }
}
const builds=new WeakMap<MarkdownDocument,PlanBuild>();
export function planBuildFor(doc:MarkdownDocument) {
  let build=builds.get(doc);
  if(!build) builds.set(doc,build=new PlanBuild(doc)); return build;
}
