// Inner opaque document only. This is a presentation API, not an IPC transport.
(() => {
  const node=document.getElementById('flint-initial'), initial=JSON.parse(node.textContent);node.remove();
  const {port1:port,port2}=new MessageChannel();
  parent.postMessage('visual-ready','*',[port2]);
  const pending=new Map(), values=new Map(), listeners=new Map(), files=new Map(), revisions=new Map();
  let id=0;
  function send(data){
    const json=JSON.stringify(data);
    if(json.length>32768 || new TextEncoder().encode(json).length>32768)throw Error('Message too large');
    port.postMessage(json);
  }
  function globals(fields){
    Object.assign(api,fields);
    dispatchEvent(new CustomEvent('openai:set_globals',{detail:{globals:fields}}));
  }
  function localState(state){
    // Older figures read fields of privateContent directly. Keep this alias
    // non-enumerable and never include private data in a follow-up intent.
    if(state?.privateContent && typeof state.privateContent==='object' && !Array.isArray(state.privateContent)){
      for(const key of Object.keys(state.privateContent)){
        if(key in state || ['imageIds','prototype'].includes(key))continue;
        Object.defineProperty(state,key,{get:()=>state.privateContent[key],configurable:true});
      }
    }
    return state;
  }
  function data(name,entry){
    if(!Object.hasOwn(initial.declarations,name))return;
    let value=entry?.value;
    const old=files.get(name);
    if(entry?.kind==='file'){
      const bytes=value.base64!==undefined?Uint8Array.from(atob(value.base64),c=>c.charCodeAt(0)):value.text;
      const blob=new Blob([bytes],{type:value.mimeType}),url=URL.createObjectURL(blob);
      value={name:value.name,url,blob};files.set(name,url);
    }else files.delete(name);
    values.set(name,value);
    for(const cb of listeners.get(name)??[]){try{cb(value);}catch(e){globalThis.reportError(e);}}
    if(old)URL.revokeObjectURL(old);
    const revision=(revisions.get(name)??0)+1;revisions.set(name,revision);
    globals({visualizationData:{updates:[{name,revision,state:entry?'ready':'missing',value:entry?{type:entry.kind,value}:undefined}]}});
  }
  const present=event=>send({type:'presentation',event});
  // These legacy names are local presentation commands. No name/arguments pair
  // is forwarded to a host dispatcher. Unrecognized commands always reject.
  async function callTool(name,args={}){
    if(name==='__codex_inline_visualization_ready__')return {};
    if(name==='__codex_dashboard_layout_availability__'){present({op:'layout',available:args.available===true});return {};}
    if(name==='__codex_dashboard_source_tab_labels__'){
      present({op:'labels',labels:(args.labels??[]).slice(0,32).map(t=>t.label)});return {};
    }
    if(name==='__codex_dashboard_source_inspection__'){
      const {selection,blocks,metadata}=args;
      const names=selection?.kind==='source'?[selection.id]:selection?.kind==='block' && Array.isArray(blocks)?
        blocks.find(b=>b.id===selection.id)?.sources:null;
      present({op:'sources',metadata:(metadata??[]).slice(0,32),names:Array.isArray(names)?names.slice(0,32):null});return {};
    }
    if(name!=='__codex_visualization_annotations__')throw Error('Connector unavailable');
    switch(args.type){
      case 'register':case 'update':
        present({op:'group',group:{registrationId:args.registrationId,targets:args.targets,annotationControls:args.annotationControls}});
        return {annotationControls:args.annotationControls};
      case 'dispose':present({op:'dispose',id:args.registrationId});break;
      case 'dashboard-select':if(!args.tracking)present({op:'target',target:args.target});break;
      case 'dashboard-escape':present({op:'target',target:null});break;
      case 'select':case 'escape':present({op:'controls',open:args.type==='select'});break;
      default:throw Error('Unknown presentation action');
    }
    return {};
  }
  const api={
    widgetState:localState(initial.state),
    setWidgetState(value){
      return new Promise((resolve,reject)=>{
        const seq=++id, snapshot=JSON.parse(JSON.stringify(value));send({type:'state',id:seq,value:snapshot});
        pending.set(seq,{resolve,reject,value:snapshot});
      });
    },
    notifyIntrinsicHeight(height){send({type:'height',height});},
    sendFollowUpMessage({prompt}){send({type:'follow-up',prompt});},
    openExternal({href}){send({type:'external-link',href});},
    callTool,
    visualization:{bindings:Object.freeze(initial.declarations),onData(name,cb){
      if(!Object.hasOwn(initial.declarations,name)||typeof cb!=='function')return ()=>{};
      if(!listeners.has(name))listeners.set(name,new Set());
      listeners.get(name).add(cb);cb(values.get(name));return ()=>listeners.get(name)?.delete(cb);
    }},
  };
  window.openai=api;
  function theme(style){
    for(const [key,v] of Object.entries(style))document.documentElement.style.setProperty(key,v);
    document.documentElement.dataset.flintReducedMotion=style['--flint-motion-preference'];
    api.theme=api.visualizationTheme=document.documentElement.dataset.theme=style['color-scheme'];
    api.visualizationStyleVariables=style;dispatchEvent(new Event('openbitfun:figure-appearance'));
  }
  theme(initial.style);
  for(const [name,entry] of Object.entries(initial.values))data(name,entry);
  port.onmessage=({data:msg})=>{
    if(msg.type==='state-result'){
      const entry=pending.get(msg.id);if(!entry)return;pending.delete(msg.id);
      if(!msg.ok){entry.reject(Error('State not saved'));return;}
      globals({widgetState:localState(entry.value)});entry.resolve();
    }else if(msg.type==='resource')data(msg.name,msg.entry);
    else if(msg.type==='resource-reset')data(msg.name,initial.values[msg.name]);
    else if(msg.type==='theme')theme(msg.style);
    else if(msg.type==='presentation')globals(msg.globals);
  };
  const observer=new ResizeObserver(()=>api.notifyIntrinsicHeight(Math.ceil(document.body.getBoundingClientRect().height)));
  observer.observe(document.body);
  addEventListener('pagehide',()=>{
    observer.disconnect();port.close();
    for(const url of files.values())URL.revokeObjectURL(url);
    for(const p of pending.values())p.reject(Error('Document closed'));
    pending.clear();
  },{once:true});
})();
