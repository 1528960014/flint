// Boot the *built* production main, preload and daemon. No dev URL or bridge fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolveDaemon, sandboxEnv, seed, shell } from './sandbox.mjs';

if (!process.versions.electron) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'flint-parity-home-'));
  try {
    const binary=createRequire(path.join(shell,'package.json'))('electron');
    const env=sandboxEnv(dir,resolveDaemon()); seed(dir,env);
    const r=spawnSync(binary,[fileURLToPath(import.meta.url),'--ui-next','--user-data-dir='+env.FLINT_ELECTRON_USER_DATA_DIR,
      '--no-first-run','--disable-component-update','--disable-background-networking'],{cwd:dir,env,encoding:'utf8',windowsHide:true,timeout:80000});
    assert.equal(r.status,0,(r.stderr+'\n'+r.stdout).slice(-3000));
    console.log(fs.readFileSync(path.join(dir,'receipt.json'),'utf8'));
  } finally { fs.rmSync(dir,{recursive:true,force:true,maxRetries:12,retryDelay:200}); }
} else {
  // Electron defers app.ready until the ESM entry has finished evaluating.
  let initialized;
  const imported = new Promise(resolve=>{initialized=resolve;});
  const observe = async () => {
  const {app,session}=await import('electron');
  const root=process.env.FLINT_GATE_ROOT;
  assert.ok(root && path.basename(root).startsWith('flint-parity-home-'));
  for (const [key,val] of Object.entries({home:process.env.HOME,appData:process.env.APPDATA,userData:process.env.FLINT_ELECTRON_USER_DATA_DIR,
    sessionData:process.env.FLINT_ELECTRON_USER_DATA_DIR,crashDumps:process.env.TEMP})) {
    assert.ok(val?.startsWith(root+path.sep));app.setPath(key,val);
  }
  const errors=[],scripts=new Set(),logs=[];
  let wc;
  const timeout=setTimeout(()=>{console.error('Home probe timed out',logs.slice(-5));app.exit(1);},50000);
  app.once('ready',()=>session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},
    (_,done)=>done({cancel:true})));
  app.once('browser-window-created',(_e,win)=>{
    wc=win.webContents;
    wc.on('console-message',(_e,l,msg)=>{if(l>=3)logs.push(msg);if(/Uncaught|Unhandled (promise )?rejection/i.test(msg))errors.push(msg);});
    wc.on('render-process-gone',(_e,info)=>errors.push(info.reason));
    wc.debugger.attach();wc.debugger.on('message',(_e,method,p)=>{
      if(method==='Runtime.exceptionThrown')errors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
      if(method==='Debugger.scriptParsed' && p.url.startsWith('flint://app/')) scripts.add(new URL(p.url).pathname);
    });
    void wc.debugger.sendCommand('Runtime.enable');void wc.debugger.sendCommand('Debugger.enable');
  });
  try {
    await import('../../../apps/electron/dist/main.js'); initialized();
    for(let i=0;i<400;i++) {
      if(wc?.getURL().startsWith('flint://app/') && await wc.executeJavaScript('!!document.querySelector(\'[data-flint-shell="ready"] [data-scene="home"]\')').catch(()=>false))break;
      await delay(80);
    }
    await delay(350);
    const status=await wc.executeJavaScript(`({url:location.href,label:window.__FLINT_DESKTOP_HOST__?.window.label,
      home:!!document.querySelector('[data-scene="home"]'),shell:!!document.querySelector('[data-flint-shell="ready"]'),
      css:[...document.styleSheets].map(s=>s.href).filter(x=>x && x.startsWith('flint://app/')).map(x=>new URL(x).pathname)})`);
    assert.equal(status.label,'main');assert.equal(status.home,true);assert.equal(status.shell,true);
    assert.equal(status.url,'flint://app/index.html');assert.deepEqual(errors,[]);
    assert.ok(scripts.size>0);assert.ok(![...scripts].some(n=>/\/(lazy-|shiki-lang-)/.test(n)),JSON.stringify([...scripts]));
    const dist=fileURLToPath(new URL('../../dist/',import.meta.url));
    assert.ok(status.css.length,'No active CSS observed');
    const loaded=[...new Set([...scripts,...status.css])].map(n=>{
      const bytes=fs.readFileSync(path.join(dist,n));return [n,bytes.length,gzipSync(bytes).length];
    });
    const rawBytes=loaded.reduce((n,x)=>n+x[1],0), gzipBytes=loaded.reduce((n,x)=>n+x[2],0);
    assert.ok(rawBytes<=8*1024**2, 'Default Home exceeds the 8 MiB raw budget: '+rawBytes);
    if(rawBytes>=7*1024**2)console.warn('Default Home is within 1 MiB of the raw budget: '+rawBytes);
    fs.writeFileSync(path.join(root,'receipt.json'),JSON.stringify({...status,uncaught:errors.length,loaded,rawBytes,gzipBytes},null,2));
    app.exit(0);
  }catch(e){console.error(e,errors,logs.slice(-5));app.exit(1);}finally{clearTimeout(timeout);}
  };
  await Promise.race([imported,observe()]);
}
