// Presentation-only subset of the historical Tweak API. Authored callbacks
// and object references stay inside this opaque document.
(() => {
  let next=0;
  const groups=new Set();
  const observer=new MutationObserver(()=>{for(const group of groups)group.publish();});
  addEventListener('pagehide',()=>observer.disconnect(),{once:true});
  addEventListener('openai:set_globals',e=>{
    const annotation=e.detail?.globals?.visualizationAnnotation;
    if(!annotation)return;
    for(const g of groups){
      const edits=annotation.changes.find(c=>c.registrationId===g.id)?.annotationControlChanges??[];
      let changed=false;
      for(const entry of g.entries){
        const value=edits.find(e=>e.callback===entry.control.callback)?.value??entry.control.currentValue;
        if(entry.object[entry.property]!==value){entry.object[entry.property]=value;changed=true;}
      }
      if(changed)g.onChange?.();
    }
  });
  window.Tweak=class {
    constructor({container,onChange}={}){
      this.container=(typeof container==='string'?document.querySelector(container):container)??document.body;
      this.id='figure-controls-'+(++next);this.entries=[];this.onChange=onChange;
      if(groups.size>=16)throw Error('Too many control groups');
      if(!groups.size)observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['hidden','class','style']});
      groups.add(this);
    }
    add(object,property,options){
      if(this.entries.length>=12)throw Error('Too many controls');
      const control={label:property,...options,callback:this.id+'-'+this.entries.length,currentValue:object[property]};
      this.entries.push({control,object,property});this.publish();return this;
    }
    addSlider(object,property,{min=0,max=100,step=1,...rest}={}){return this.add(object,property,{...rest,type:'range',min,max,step});}
    addToggle(object,property,options){return this.add(object,property,{...options,type:'toggle'});}
    addColorPicker(object,property,options){return this.add(object,property,{...options,type:'color'});}
    addSelect(object,property,{options,...rest}){return this.add(object,property,{...rest,type:'select',options:options.map(o=>typeof o==='string'?{label:o,value:o}:o)});}
    publish(){
      const el=this.container, args={type:'register',registrationId:this.id,
        targets:[{id:this.id,label:el.getAttribute('aria-label')||el.id||document.title,visible:el.getClientRects().length>0}],
        annotationControls:{controls:this.entries.map(e=>e.control)}};
      const signature=JSON.stringify(args);if(this.last===signature)return;this.last=signature;
      window.openai.callTool('__codex_visualization_annotations__',args).catch(()=>{});
    }
    dispose(){
      groups.delete(this);if(!groups.size)observer.disconnect();
      window.openai.callTool('__codex_visualization_annotations__',{type:'dispose',registrationId:this.id}).catch(()=>{});
    }
  };
})();
