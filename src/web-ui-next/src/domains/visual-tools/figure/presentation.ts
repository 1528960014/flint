import type {z as Z} from 'zod/v4';
const {z}=await import('zod/v4');
const label=z.string().max(256), id=z.string().min(1).max(128);
const common={callback:id,label,reference:label.optional()};
const control=z.discriminatedUnion('type',[
  z.object({...common,type:z.literal('toggle'),currentValue:z.boolean()}),
  z.object({...common,type:z.literal('range'),currentValue:z.number().finite(),min:z.number().finite(),max:z.number().finite(),step:z.number().positive().finite()}),
  z.object({...common,type:z.literal('color'),currentValue:z.string().regex(/^#[a-f0-9]{6}$/i)}),
  z.object({...common,type:z.literal('select'),currentValue:label,options:z.array(z.object({label,value:label})).min(1).max(12)}),
]).refine(c=>c.type!=='range' || c.min<c.max && c.min<=c.currentValue && c.currentValue<=c.max);
const group=z.object({
  registrationId:id,targets:z.tuple([z.object({id,label,visible:z.boolean()})]),
  annotationControls:z.object({controls:z.array(control).max(12).refine(rows=>new Set(rows.map(r=>r.callback)).size===rows.length)}),
});
const target=z.object({kind:id,id,label:label.optional(),blockId:id.optional()});
const metadata=z.object({name:id,title:label.optional(),description:z.string().max(512).optional()});
export const presentationEvent=z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('group'),group}),
  z.strictObject({op:z.literal('dispose'),id}),
  z.strictObject({op:z.literal('layout'),available:z.boolean()}),
  z.strictObject({op:z.literal('controls'),open:z.boolean()}),
  z.strictObject({op:z.literal('target'),target:target.nullable()}),
  z.strictObject({op:z.literal('labels'),labels:z.array(label).max(32)}),
  z.strictObject({op:z.literal('sources'),metadata:z.array(metadata).max(32),names:z.array(id).max(32).nullable()}),
]);
export type PresentationEvent=Z.infer<typeof presentationEvent>;
export type FigureControl=Z.infer<typeof control>;
type Group=Z.infer<typeof group>;
type Value=string|number|boolean;
interface Adjustment {id:string; callback:string; value:Value}
interface Presentation {
  groups:Group[]; edits:Adjustment[]; original:boolean; layout:boolean; controls:boolean;
  annotating:boolean; target:Z.infer<typeof target>|null;
  sources:boolean; labels:string[]; metadata:Z.infer<typeof metadata>[]; names:string[]|null;
}
export const initialPresentation:Presentation={groups:[],edits:[],original:false,layout:false,controls:false,
  annotating:false,target:null,sources:false,labels:[],metadata:[],names:null};
export type PresentationAction=PresentationEvent|{op:'inspect';open:boolean}|{op:'annotate';open:boolean}
  |{op:'edit';edit:Adjustment}|{op:'original'}|{op:'reset'};

function accepts(c:FigureControl,v:Value) {
  switch(c.type){
    case 'toggle':return typeof v==='boolean';
    case 'range':return typeof v==='number' && Number.isFinite(v) && v>=c.min && v<=c.max;
    case 'color':return typeof v==='string' && /^#[a-f0-9]{6}$/i.test(v);
    case 'select':return c.options.some(o=>o.value===v);
  }
}
export function reducePresentation(s:Presentation,a:PresentationAction):Presentation {
  switch(a.op){
    case 'group':case 'dispose':{
      const id=a.op==='group'?a.group.registrationId:a.id,groups=s.groups.filter(g=>g.registrationId!==id);
      if(a.op==='group')groups.push(a.group);
      const kept=groups.slice(-16),edits=s.edits.filter(edit=>kept.find(g=>g.registrationId===edit.id)?.annotationControls.controls.some(c=>c.callback===edit.callback && accepts(c,edit.value)));
      return {...s,groups:kept,edits};
    }
    case 'edit':{
      const {id,callback,value}=a.edit, c=s.groups.find(g=>g.registrationId===id)?.annotationControls.controls.find(c=>c.callback===callback);
      if(!c || !accepts(c,value))return s;
      const rest=s.edits.filter(e=>e.id!==id || e.callback!==callback);
      return {...s,original:false,edits:value===c.currentValue?rest:[...rest,a.edit].slice(-32)};
    }
    case 'original':return {...s,original:!s.original};
    case 'reset':return {...s,edits:[],original:false};
    case 'layout':return {...s,layout:a.available};
    case 'controls':return {...s,controls:a.open,annotating:false,target:null};
    case 'annotate':return {...s,annotating:a.open,controls:false,target:null};
    case 'target':return !s.annotating?s:{...s,target:a.target,annotating:a.target!==null};
    case 'sources':return {...s,sources:true,metadata:a.metadata,names:a.names};
    case 'inspect':return {...s,sources:a.open,names:null};
    case 'labels':return {...s,labels:a.labels};
  }
}
/** Only data describing this frame's own presentation, never executable callbacks. */
export function presentationGlobals(s:Presentation,editable:boolean){
  const changes=editable && !s.original?s.groups.flatMap(g=>{
    const edits=s.edits.filter(e=>e.id===g.registrationId);
    return edits.length?[{registrationId:g.registrationId,targetId:g.targets[0].id,annotationControlChanges:edits.map(e=>({callback:e.callback,value:e.value}))}]:[];
  }):[];
  return {visualizationAnnotation:{active:editable&&s.controls,changes},sandboxDocumentState:{
    dashboardVisible:true,dashboardSourcePanel:true,dashboardSourcesOpen:s.sources,dashboardAnnotateMode:editable&&s.annotating,
    dashboardAnnotationTarget:editable?s.target:null,dashboardEditMode:editable&&s.controls,dashboardDirectEditing:editable&&s.controls}};
}
