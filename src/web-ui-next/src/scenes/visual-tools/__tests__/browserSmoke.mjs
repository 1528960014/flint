// Optional real-renderer smoke (no bundling/packaging, no daemon, no user profile).
// FLINT_CHROME=<browser> [PUPPETEER_ENTRY=<installed puppeteer-core>] node <this file>
import process from 'node:process';
import assert from 'node:assert/strict';
import {createServer as httpServer} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';

const root=fileURLToPath(new URL('../../../../',import.meta.url)), require=createRequire(import.meta.url);
const puppeteer=require(process.env.PUPPETEER_ENTRY||'puppeteer-core');
const tmp=await mkdtemp(path.join(tmpdir(),'flint-visual-smoke-'));
const server=await createServer({root,configFile:false,envFile:false,publicDir:false,
  cacheDir:path.join(tmp,'vite'),logLevel:'error',resolve:{alias:{'@':path.join(root,'src')}},
  server:{middlewareMode:true,hmr:false,ws:false},optimizeDeps:{entries:[],noDiscovery:true,include:['dompurify','zod/v4','postcss']},
  plugins:[{name:'lane-test',configureServer(server){server.middlewares.use('/lane-test',(_req,res)=>{
    res.setHeader('Content-Type','text/html');res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Lane test</title><body></body></html>');
  });}}]});
const http=httpServer(server.middlewares);
let browser;
try{
  await new Promise((ok,no)=>http.once('error',no).listen(0,'127.0.0.1',ok));
  const origin='http://127.0.0.1:'+http.address().port;
  browser=await puppeteer.launch({headless:'new',pipe:true,executablePath:process.env.FLINT_CHROME,
    userDataDir:path.join(tmp,'profile'),args:['--disable-background-networking','--disable-component-update','--no-first-run']});
  const page=await browser.newPage();
  await page.setRequestInterception(true);
  let external=0;
  page.on('request',r=>{const u=r.url();if(/^https?:/.test(u)&&!u.startsWith(origin+'/')){external++;void r.abort();}else void r.continue();});
  if(process.env.FLINT_VISUAL_DEBUG){
    page.on('console',m=>console.log('browser:',m.type(),m.text().slice(0,440)));
    page.on('framenavigated',f=>console.log('frame:',f.url().slice(0,90)));
  }
  page.on('pageerror',e=>console.error('Renderer:',e.message));
  await page.goto(origin+'/lane-test');
  const exported=await page.evaluate(async()=>{
    const {renderDiagram,validateMermaidCode,exportAsPNG}=await import('/src/domains/visual-tools/mermaid/mermaidService.ts');
    const {readVisualPalette}=await import('/src/domains/visual-tools/palette.ts');
    const {projectSkinToDocument}=await import('/src/tokens/skin/skinProjector.ts');
    const {BUILTIN_SKINS}=await import('/src/tokens/skin/builtinSkins.ts');
    const skinFor=id=>{const skin=BUILTIN_SKINS[id];if(!skin)throw Error('Missing skin '+id);return skin;};
    projectSkinToDocument(skinFor('flint-paper'),'light');const p=readVisualPalette();
    const source='flowchart LR\n A[输入] --> B[输出]';
    const svg=await renderDiagram(source,p);
    const doc=new DOMParser().parseFromString(svg,'image/svg+xml');
    const prism=Object.keys(BUILTIN_SKINS).find(id=>id.includes('prism'));
    let rethemed=true;
    for(const id of ['flint-paper','flint-obsidian',prism]){
      for(const mode of ['dark','light']){
        projectSkinToDocument(skinFor(id),mode);
        const palette=readVisualPalette(),next=await renderDiagram(source,palette);
        rethemed&&=palette.dark===(mode==='dark') && next.includes('输入') && (mode==='light'||next!==svg);
      }
    }
    const png=await exportAsPNG(source,1,p), bmp=await createImageBitmap(png);
    const size=[bmp.width,bmp.height];bmp.close();
    return {head:svg.slice(0,480),valid:(await validateMermaidCode(source,p)).valid,bad:(await validateMermaidCode('not a diagram',p)).valid,
      png:png.type,size,labels:doc.documentElement.textContent,rethemed,
      frames:document.querySelectorAll('iframe').length};
  });
  if(process.env.FLINT_VISUAL_DEBUG)console.log(exported.head);
  assert.equal(exported.valid,true);assert.equal(exported.bad,false);assert.equal(exported.png,'image/png');
  assert.ok(exported.size.every(n=>n>1));assert.match(exported.labels,/输出/);assert.ok(exported.rethemed);assert.equal(exported.frames,0);
  console.log('PASS Mermaid: parse/error, labeled SVG across revisions, decoded PNG',exported.size);

  const reduce=()=>page.evaluate(async()=>{
    const {staticDocument}=await import('/src/domains/visual-tools/staticDocument.ts');
    const html=await staticDocument('<label>Read<input value="2"></label>','',undefined,true);
    const doc=new DOMParser().parseFromString(html,'text/html');
    return doc.documentElement.dataset.flintReducedMotion==='reduce' && doc.querySelector('input').disabled;
  });
  await page.emulateMediaFeatures([{name:'prefers-reduced-motion',value:'reduce'}]);assert.equal(await reduce(),true);
  await page.emulateMediaFeatures([{name:'prefers-reduced-motion',value:'no-preference'}]);
  await page.evaluate(()=>document.documentElement.dataset.flintReducedMotion='reduce');assert.equal(await reduce(),true);
  await page.evaluate(()=>delete document.documentElement.dataset.flintReducedMotion);
  console.log('PASS skin: Paper/Obsidian/Prism light+dark labels and both static reduce-motion inputs');

  const figure=await page.evaluate(async()=>{
    const {buildFigureDocument}=await import('/src/domains/visual-tools/figure/frameDocument.ts');
    const {acceptFigurePort,decodeFigureMessage}=await import('/src/domains/visual-tools/figure/protocol.ts');
    const {readVisualPalette}=await import('/src/domains/visual-tools/palette.ts');
    const src='<p>Local chart</p><div id="plot" style="width:300px;height:160px"></div><script>'+
      'const plot=document.querySelector("#plot"), chart=echarts.init(plot,null,{renderer:"svg"});'+
      'chart.setOption({animation:false,xAxis:{type:"category",data:["A","B"]},yAxis:{},series:[{type:"line",data:[1,2]}]});'+
      'const model={zoom:1};new Tweak({container:plot,onChange(){openai.setWidgetState({'+
      'label:openai.widgetState.label,origin:window.origin,bridge:typeof window.__FLINT_DESKTOP_HOST__,paths:plot.querySelectorAll("svg path").length,zoom:model.zoom});}}).addSlider(model,"zoom",{min:1,max:3});</script>';
    const doc=await buildFigureDocument(src,{privateContent:{label:'restored'}},undefined,readVisualPalette());
    const frame=document.createElement('iframe');frame.sandbox='allow-scripts';
    return new Promise((ok,no)=>{
      const timer=setTimeout(()=>no(Error('Figure did not finish its control/state/check cycle')),12000);
      let value,checked=false;
      function done(){if(checked&&value){clearTimeout(timer);frame.remove();removeEventListener('message',handle);ok(value);}}
      function handle(e){
        const inspect=acceptFigurePort(e,frame,doc.nonce,'visual-inspect');
        if(inspect){inspect.onmessage=({data})=>{inspect.close();if(data!==null){no(Error('Figure check: '+data));return;}checked=true;done();};inspect.postMessage({replay:true});return;}
        const port=acceptFigurePort(e,frame,doc.nonce,'visual-ready');if(!port)return;
        port.onmessage=({data})=>{
          const msg=decodeFigureMessage(data);
          if(msg?.type==='presentation' && msg.event.op==='group'){
            const g=msg.event.group;
            port.postMessage({type:'presentation',globals:{visualizationAnnotation:{active:true,changes:[{registrationId:g.registrationId,
              annotationControlChanges:[{callback:g.annotationControls.controls[0].callback,value:2}]}]}}});
          }
          if(msg?.type!=='state')return;
          value=msg.value;port.postMessage({type:'state-result',id:msg.id,ok:true});port.close();done();
        };
      }
      addEventListener('message',handle);frame.srcdoc=doc.srcdoc;document.body.append(frame);
    });
  });
  assert.ok(figure.paths>0);
  assert.deepEqual({...figure,paths:'rendered'},{label:'restored',origin:'null',bridge:'undefined',paths:'rendered',zoom:2});
  console.log('PASS Figure: opaque guest, local chart paths, Tweak round trip, scoped state and private inspection result');

  const atlas=await page.evaluate(async()=>{
    const {openVisualDocument}=await import('/src/domains/visual-tools/visual/openDocument.ts');
    const uri='openbitfun://current-session/artifacts/visualizations/v2/map.html';
    const documentFor=spec=>'<figure data-openbitfun-visualize><script type="application/json" data-visual-atlas="1">'+JSON.stringify(spec)+'</script></figure>';
    const region={detail:'regional',title:'Offline route',places:[{name:'Paris',country:'FR'},{name:'Lyon',coordinates:[4.83,45.76]}]};
    const signal=new AbortController().signal;
    const saved=await openVisualDocument(documentFor(region),uri,signal);
    const t=document.createElement('template');t.innerHTML=saved.html;
    let street;try{await openVisualDocument(documentFor({...region,detail:'street'}),uri,signal);}catch(e){street=e.message;}
    return {kind:saved.kind,stops:t.content.querySelectorAll('[data-map-stop]').length,land:t.content.querySelector('[data-map-layer=land]')?.getAttribute('d')?.length,street};
  });
  assert.equal(atlas.kind,'static');assert.equal(atlas.stops,2);assert.ok(atlas.land>8);assert.match(atlas.street,/不会联网/);
  console.log('PASS atlas: digest-checked local regional layers and named places; street replay refuses missing basemap');

  const chart=await page.evaluate(async()=>{
    const {loadChartEngine}=await import('/src/domains/visual-tools/visual/chartEngine.ts');
    const option={animation:false,xAxis:{type:'category',data:['a','b']},yAxis:{},series:[{type:'line',data:[1,3]}]};
    const core=await loadChartEngine(option);
    const container=document.createElement('div');container.style.cssText='width:400px;height:240px';document.body.append(container);
    const chart=core.init(container,undefined,{renderer:'svg'});chart.setOption(option);
    const paths=container.querySelectorAll('svg path').length;chart.dispose();return {paths,disposed:chart.isDisposed()};
  });
  assert.equal(external,0);assert.ok(chart.paths>0);assert.ok(chart.disposed);console.log('PASS ECharts: core + line + SVG renderer rendered and disposed');
}finally{
  await browser?.close();http.closeAllConnections();await new Promise(ok=>http.close(ok));await server.close();await rm(tmp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
