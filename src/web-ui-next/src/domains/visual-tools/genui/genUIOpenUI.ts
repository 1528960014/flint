import type {ASTNode,ActionPlan,ElementNode,EvaluationContext,LibraryJSONSchema,ParseResult} from '@openuidev/lang-core';
import {type GenUILibraryContract, safeKey, validateGenUISchema, type JsonSchema} from './genUIContract';
import type {GenUIAppState} from './genUITypes';
import {withinBytes,KiB} from '../scope';

const {createParser,evaluate}=await import('@openuidev/lang-core');
type Data=Record<string,unknown>;
const object=(v:unknown):v is Data=>v!==null && typeof v==='object' && !Array.isArray(v);
const ast=(v:unknown):v is ASTNode=>object(v) && typeof v.k==='string';
export const element=(v:unknown):v is ElementNode=>object(v) && v.type==='element' && typeof v.typeName==='string' && object(v.props);
export interface OpenNode {component:string;props:Data;bindings:Record<string,string>;action?:ActionPlan}
const args=(properties:Data)=>({type:'object',properties});
async function language(lib:GenUILibraryContract,extensions:boolean) {
  const defs:NonNullable<LibraryJSONSchema['$defs']>={};
  for(const [name,c] of Object.entries(lib.components)){
    const properties=(c.props.properties??{}) as Data, required=(c.props.required??[]) as string[];
    const slots=Object.keys(c.slots);
    defs[name]={...args(Object.fromEntries([
      ...slots.map(k=>[k,{type:'array'}]),...required.map(k=>[k,properties[k]]),
      ...(c.action?[['action',{}]]:[]),...Object.entries(properties).filter(([k])=>!required.includes(k)),
    ])),required:[...slots.filter(k=>c.slotRequired?.[k]),...required]};
  }
  const funcs:NonNullable<EvaluationContext['functions']>=Object.create(null);
  // Most cards use only built-ins. Extension functions have their own lazy boundary.
  if(extensions) {
    const {functions}=await import('./functions');
    for(const f of functions){
      const contract=lib.functions[f.name];if(!contract)continue;
      const keys=Object.keys(f.params.shape);
      funcs[f.name]={params:{...args(Object.fromEntries(keys.map((k,i)=>[k,contract.params[i]??{}]))),
        required:keys.filter((_,i)=>!contract.optionalParams?.includes(i))},returns:contract.returns,
        fn:values=>f.fn(f.params.parse(values) as never)};
    }
  }
  const actions={CopyToClipboard:{params:{...args({text:{type:'string'}}),required:['text']}}};
  const parser=createParser({$defs:defs,properties:defs,functions:funcs,actions},lib.metadata?.rootComponent??'Col');
  return {parser,funcs,actions};
}
export async function compileOpenUI(source:string,lib:GenUILibraryContract) {
  if(!withinBytes(source,64*KiB))throw Error('OpenUI 源码超过上限');
  const extensions=[...source.matchAll(/@(\w+)\s*\(/g)].some(m=>Object.hasOwn(lib.functions,m[1]!));
  const {parser,funcs,actions}=await language(lib,extensions);
  const result=parser.parse(source), {meta}=result;
  if(meta.incomplete)throw Error('OpenUI 源码被截断：括号、数组或字符串尚未闭合');
  if(meta.errors.length || meta.unresolved.length)throw Error(meta.errors.map(e=>e.message).concat(meta.unresolved.map(s=>'未定义：'+s)).join('\n'));
  if((!result.root && !result.rootExpression) || result.queryStatements.length || result.mutationStatements.length)
    throw Error('缺少根组件，或请求了此宿主不提供的数据操作');
  return {result,funcs,actions,lib};
}
export type OpenProgram=Awaited<ReturnType<typeof compileOpenUI>>;
const stateKey=(s:string)=>s.replace(/^\$/,'');
export function openDefaults(result:ParseResult){
  return Object.fromEntries(Object.entries(result.stateDeclarations).map(([k,v])=>[stateKey(k),v]));
}
export function openContext(program:OpenProgram,values:GenUIAppState):EvaluationContext {
  return {getState:n=>Object.hasOwn(values,stateKey(n))?values[stateKey(n)]:null,resolveRef:()=>null,
    functions:program.funcs,actions:program.actions,reportError:m=>{throw Error(m);}};
}
/** Materialize a closed tree of values and known component names, NOT React source. */
export function renderOpenUI(program:OpenProgram,values:GenUIAppState):OpenNode{
  const ctx=openContext(program,{...openDefaults(program.result),...values});
  let budget=16000;
  function visit(raw:unknown,depth:number):unknown {
    if(--budget<0 || depth>64)throw Error('组件树超过上限');
    if(ast(raw))return visit(evaluate(raw,ctx),depth+1);
    if(Array.isArray(raw))return raw.map(x=>visit(x,depth+1));
    if(!object(raw))return raw;
    if(!element(raw)){
      if(Object.keys(raw).some(k=>!safeKey(k)))throw Error('无效字段');
      return Object.fromEntries(Object.entries(raw).map(([k,v])=>[k,visit(v,depth+1)]));
    }
    if(!Object.hasOwn(program.lib.components,raw.typeName) || raw.partial)throw Error('未知或不完整的组件：'+raw.typeName);
    const c=program.lib.components[raw.typeName]!, props:Data=Object.create(null), bindings:Record<string,string>={};
    const node:OpenNode={component:raw.typeName,props,bindings};
    for(const [k,v] of Object.entries(raw.props)){
      if(!safeKey(k))throw Error('无效属性');
      if(k==='action' && c.action){ if(ast(v))node.action=evaluate(v,ctx) as ActionPlan; continue; }
      if(ast(v) && c.bindings?.includes(k) && (v.k==='StateRef'||v.k==='Assign')){
        const field=stateKey(v.k==='StateRef'?v.n:v.target);
        if(!safeKey(field))throw Error('无效状态绑定');bindings[k]=field;
        props[k]=v.k==='Assign'?ctx.getState(v.target):ctx.getState(v.n);
      }else props[k]=visit(v,depth+1);
      const schema=(c.props.properties as Record<string,JsonSchema>|undefined)?.[k];
      if(schema && props[k]!=null && !Object.hasOwn(c.slots,k)){
        const issue=validateGenUISchema(props[k],schema,raw.typeName+'.'+k)[0];if(issue)throw Error(issue.path+': '+issue.message);
      }
    }
    return node;
  }
  const root=visit(program.result.root??program.result.rootExpression,0);
  if(!object(root)||typeof root.component!=='string')throw Error('无可显示的根组件');
  return root as unknown as OpenNode;
}
export type GenUIAction={type:'follow-up';prompt:string}|{type:'open-link';url:string}|{type:'copy';text:string};
export function safeLink(input:unknown){
  if(typeof input!=='string'||!withinBytes(input,4096))return;
  try{const u=new URL(input);if(u.protocol==='https:'&&!u.username&&!u.password)return u.href;}catch{/* inert */}
}
/** Validate the entire plan before committing local state or dispatching any intent. */
export function planAction(plan:ActionPlan,program:OpenProgram,current:GenUIAppState,defaults:GenUIAppState){
  let values={...openDefaults(program.result),...current};
  const actions:GenUIAction[]=[];
  if(!Array.isArray(plan.steps)||!plan.steps.length||plan.steps.length>32)throw Error('不支持此动作');
  for(const s of plan.steps){
    if(s.type==='set'){
      const key=stateKey(s.target);
      if(!safeKey(key) || !Object.hasOwn(values,key))throw Error('未声明的状态字段');
      values={...values,[key]:evaluate(s.valueAST,openContext(program,values))};
    }else if(s.type==='reset'){
      const base={...openDefaults(program.result),...defaults};
      for(const k of (s.targets.length?s.targets:Object.keys(base)).map(stateKey)){
        if(!safeKey(k) || !Object.hasOwn(base,k))throw Error('未声明的状态字段');values[k]=base[k];
      }
    }else if(s.type==='continue_conversation' && typeof s.message==='string' && withinBytes(s.message,4096)){
      actions.push({type:'follow-up',prompt:s.message});
    }else if(s.type==='open_url' && safeLink(s.url)){actions.push({type:'open-link',url:safeLink(s.url)!});}
    else if(s.type==='custom_action' && s.name==='CopyToClipboard' && typeof s.params.text==='string' && withinBytes(s.params.text,8192)){
      actions.push({type:'copy',text:s.params.text});
    }else throw Error('此卡片不能调用该宿主操作');
  }
  return {values,actions};
}
