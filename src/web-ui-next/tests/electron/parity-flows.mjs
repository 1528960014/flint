// Two disposable product homes; production renderer, main, preload and daemon.
// Only the save chooser's path selection is automated, not the filesystem,
// config, IPC, card window, or any business result.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveDaemon,sandboxEnv,seed,shell } from './sandbox.mjs';

const here=fileURLToPath(import.meta.url);
if(!process.versions.electron){
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'flint-lane5-flows-'));
  try{
    const binary=createRequire(path.join(shell,'package.json'))('electron');
    const failures=[];
    for(const phase of (process.argv.includes('--chat-only') ? ['chat'] : process.argv.includes('--engines-only') ? ['engines'] : ['export','restore','chat','engines'])){
      const root=path.join(parent,phase);fs.mkdirSync(root);
      const env=sandboxEnv(root,resolveDaemon());seed(root,env);
      const config=JSON.parse(fs.readFileSync(env.FLINT_CONFIG_PATH));
      config.editor.font_size=phase==='export'?16:31;
      if(phase==='engines' && process.argv.includes('--concrete-font-control'))config.terminal.font_family='monospace';
      config.tool_permissions={policy:{preset:'ask',rules:[]},interaction:{auto_approve_ask:false}};
      fs.writeFileSync(env.FLINT_CONFIG_PATH,JSON.stringify(config));
      const cards=['qa-first','qa-second'].map(id=>({id,title:id,template:{kind:'checklist',items:[{id:'item',text:id+' item',done:false}]},
        visible:false,alwaysOnTop:false,createdAtMs:1,updatedAtMs:1}));
      fs.writeFileSync(path.join(env.FLINT_DATA_DIR,'desktop_cards.json'),JSON.stringify({enabled:true,cards}));
      fs.writeFileSync(path.join(root,'workspace','review.md'),'Original Markdown');
      fs.writeFileSync(path.join(root,'workspace','relative.html'),'<link rel="stylesheet" href="paper.css"><p>confined HTML</p>');
      fs.writeFileSync(path.join(root,'workspace','paper.css'),'p{font-weight:700}');
      if(phase==='restore')fs.copyFileSync(path.join(parent,'export','transfer.json'),path.join(root,'transfer.json'));
      const r=spawnSync(binary,[here,'--ui-next','--user-data-dir='+env.FLINT_ELECTRON_USER_DATA_DIR,'--no-first-run','--disable-background-networking'],
        {cwd:root,env,encoding:'utf8',windowsHide:true,timeout:150000});
      console.log(r.stdout.split('\n').filter(s=>s.startsWith('PARITY ')).join('\n'));
      if(r.status!==0)failures.push((r.stderr+'\n'+r.stdout).slice(-2000));
    }
    assert.deepEqual(failures,[]);
  }finally{fs.rmSync(parent,{recursive:true,force:true,maxRetries:12,retryDelay:180});}
}else{
  let release;const imported=new Promise(r=>{release=r;});
  const observe=async()=>{
    const {app,session,dialog,BrowserWindow}=await import('electron');
    const env=process.env,root=env.FLINT_GATE_ROOT,phase=path.basename(root);
    assert.ok(path.basename(path.dirname(root)).startsWith('flint-lane5-flows-'));
    for(const [k,v] of Object.entries({home:env.HOME,userData:env.FLINT_ELECTRON_USER_DATA_DIR,sessionData:env.FLINT_ELECTRON_USER_DATA_DIR,appData:env.APPDATA,crashDumps:env.TEMP})){
      assert.ok(v.startsWith(root+path.sep));app.setPath(k,v);
    }
    const transfer=path.join(root,'transfer.json');
    dialog.showSaveDialog=async()=>({canceled:false,filePath:phase==='chat'?path.join(root,'conversation.png'):transfer});
    app.once('ready',()=>session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*','ws://*/*','wss://*/*']},(_,done)=>done({cancel:true})));
    let wc;app.once('browser-window-created',(_,win)=>{wc=win.webContents;});
    let stage='start';const log=label=>console.log('PARITY '+phase+' '+label);
    async function wait(label,predicate){
      stage=label;const end=Date.now()+12000;
      while(Date.now()<end){if(await predicate())return;await sleep(60);}
      const hint = label.includes('preview') || label==='relative CSS' ? await ev(()=>({panel:document.querySelector('[data-pane-id=secondary]')?.textContent.slice(-400),frame:!!document.querySelector('iframe[sandbox]'),selected:document.querySelector('[data-scene=editor] footer')?.textContent})) : null;
      throw Error('timeout: '+label+(hint?' '+JSON.stringify(hint).replace(/previewToken=[a-z0-9]+/gi,'previewToken=REDACTED'):''));
    }
    const ev=(fn,arg=null)=>wc.executeJavaScript('('+fn+')('+JSON.stringify(arg)+')',true);
    const has=s=>ev(s=>!!document.querySelector(s),s);
    const click=(label,css='button')=>wait(label,()=>ev(([css,label])=>{
      const el=[...document.querySelectorAll(css)].find(b=>!b.closest('[hidden],[inert]') && b.checkVisibility() &&
        !b.matches(':disabled,[aria-disabled="true"]') && (!label || b.textContent.trim()===label));
      if(!el)return false;el.scrollIntoView({block:'nearest'});el.click();return true;
    },[css,label]));
    const fill=(s,v)=>ev(([s,v])=>{const el=[...document.querySelectorAll(s)].find(n=>n.checkVisibility());
      if(!el)throw Error('Missing input: '+s);
      const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:el instanceof HTMLSelectElement?HTMLSelectElement.prototype:HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto,'value').set.call(el,v);el.dispatchEvent(new Event(proto===HTMLSelectElement.prototype?'change':'input',{bubbles:true}));
    },[s,v]);
    const invoke=(command,args)=>ev(([c,a])=>window.__FLINT_DESKTOP_HOST__.transport.invoke(c,a),[command,args]);
    const config=key=>invoke('get_config',{request:{path:key}});
    const subtab=name=>click(name,'[role=tab]');
    async function backup(){await click('', '[aria-label="打开设置"]');await subtab('备份与恢复');await wait('backup page',()=>has('[data-slot=backup-settings]'));}
    try{
      await import('../../../apps/electron/dist/main.js');release();
      await wait('Home',async()=>wc?.getURL().startsWith('flint://app/') && await has('[data-scene=home]'));
      // Wait for IPC startup through real transport, independent of the Home marker.
      await wait('daemon',async()=>{try{return typeof(await config('editor.font_size'))==='number';}catch{return false;}});
      if(phase==='export' || phase==='restore')await backup();
      if(phase==='engines'){
        const {exerciseEngines}=await import('./parity-engines.mjs');
        await exerciseEngines({wc,root,ev,invoke,wait,click,fill,log});
      }else if(phase==='chat'){
        const {exerciseChat}=await import('./parity-chat.mjs');
        await exerciseChat({wc,root,ev,invoke,wait,click,fill,log});
      }else if(phase==='restore'){
        assert.equal(await config('editor.font_size'),31);
        wc.debugger.attach();const {root:doc}=await wc.debugger.sendCommand('DOM.getDocument');
        const {nodeId}=await wc.debugger.sendCommand('DOM.querySelector',{nodeId:doc.nodeId,selector:'[data-slot=backup-settings] input[type=file]'});
        await wc.debugger.sendCommand('DOM.setFileInputFiles',{nodeId,files:[transfer]});
        await click('恢复所选备份…');await click('取消','[role=alertdialog] button');
        assert.equal(await config('editor.font_size'),31);
        await click('恢复所选备份…');await click('确认恢复','[role=alertdialog] button');
        await wait('restore readback',()=>ev(()=>[...document.querySelectorAll('[data-slot=backup-settings] [role=status]')].some(p=>p.textContent.includes('已恢复并回读'))));
        assert.equal(await config('editor.font_size'),16);log('restore across isolated homes; cancel preserved 31; confirmed 16');
      }else{
        await click('导出备份…');await wait('backup file',()=>fs.existsSync(transfer) && fs.statSync(transfer).size>0);
        assert.equal(JSON.parse(fs.readFileSync(transfer)).config.editor.font_size,16);log('export wrote real backup through preload fs');
        await click('校验当前配置');await wait('validation receipt',()=>ev(()=>document.querySelector('[data-slot=backup-settings] [role=status]')?.textContent.includes('校验')));
        await subtab('权限策略');await wait('read permission',()=>has('select[aria-label="工具权限模式"]:enabled'));
        await fill('[aria-label="工具权限模式"]','auto');await click('应用权限更改…');await click('取消','[role=alertdialog] button');
        assert.equal((await config('tool_permissions')).interaction.auto_approve_ask,false);
        await click('应用权限更改…');await click('确认','[role=alertdialog] button');
        await wait('verified policy',async()=>(await config('tool_permissions')).approval?.strategy==='model');log('policy cancel and confirmed host readback');
        await subtab('桌面卡片');
        const getCard=id=>invoke('desktop_card_get',{request:{cardId:id}});
        for(const id of ['qa-first','qa-second'])await click('','[role=switch][aria-label="在桌面显示「'+id+'」"]');
        const cardWin=id=>BrowserWindow.getAllWindows().find(w=>new URL(w.webContents.getURL() || 'about:blank').searchParams.get('cardId')===id);
        for(const id of ['qa-first','qa-second'])await wait('card mount '+id,async()=>{
          const w=cardWin(id);if(!w)return false;
          return w.webContents.executeJavaScript("!!document.querySelector('[data-slot=desktop-card-checklist]')").catch(()=>false);
        });
        const card=cardWin('qa-first').webContents;
        const isolation=await card.executeJavaScript("({label:window.__FLINT_DESKTOP_HOST__.window.label,fs:'fs' in window.__FLINT_DESKTOP_HOST__,main:!!document.querySelector('[data-flint-shell]'),emitTo:'emitTo' in window.__FLINT_DESKTOP_HOST__.transport})");
        assert.deepEqual(isolation,{label:'desktop-card-qa-first',fs:false,main:false,emitTo:false});
        await card.executeJavaScript("document.querySelector('[role=checkbox]').click()",true);
        await wait('checklist persisted',async()=>(await getCard('qa-first')).template.items[0].done===true);
        assert.equal((await getCard('qa-second')).template.items[0].done,false);
        await card.executeJavaScript("document.querySelector('[aria-label=隐藏卡片]').click()",true);
        await wait('target hidden',async()=>(await getCard('qa-first')).visible===false);
        assert.equal((await getCard('qa-second')).visible,true);log('two native cards; target-only toggle/hide, no main shell/fs/emitTo');
        await click('','[aria-label="关闭设置"]');
        const folder=path.join(root,'workspace');
        const ws=await invoke('open_workspace',{path:folder});await invoke('set_active_workspace',{workspaceId:ws.id});
        await invoke('create_session',{request:{workspaceId:ws.id,workspacePath:ws.rootPath,sessionName:'Parity session'}});
        const loaded=new Promise(r=>wc.once('did-finish-load',r));wc.reload();await loaded;
        await click('','[data-scene-nav=operations]');await wait('items',()=>has('[data-slot=scheduled-work] input'));
        await fill('[aria-label=名称]','Parity item');await fill('[aria-label=完成标准]','File reviewed');await click('创建');
        const list=()=>invoke('flint_item_list',{request:{workspacePath:ws.rootPath,all:true}});
        await wait('item created',async()=>(await list()).some(i=>i.title==='Parity item'));
        const it=(await list()).find(i=>i.title==='Parity item');
        await wait('item option',()=>ev(id=>!!document.querySelector('option[value="'+id+'"]'),it.id));
        await fill('[aria-label=选择记录]',it.id);await fill('[aria-label=账本备注]','Scope verified');await click('添加备注');
        await wait('ledger readback',async()=>JSON.stringify(await invoke('flint_item_events',{request:{itemId:it.id,newest:true,limit:4}})).includes('Scope verified'));
        log('Items created in workspace; note in daemon ledger');
        await subtab('Cron');await fill('[aria-label=名称]','Parity schedule');await fill('[aria-label=执行提示]','Check local document');await click('创建');
        await wait('cron created',async()=>(await invoke('list_cron_jobs',{request:{workspaceId:ws.id}})).some(j=>j.name==='Parity schedule' && j.enabled===false));
        await subtab('自动化');await fill('[aria-label=名称]','Parity webhook');await fill('[aria-label=执行提示]','Check review status');
        await fill('[data-slot=scheduled-work] label input','/hooks/parity');await fill('[data-slot=scheduled-work] input[type=password]',crypto.randomUUID());await click('创建');
        await wait('automation created',async()=>(await invoke('flint_automations_list',{request:{}})).automations.some(j=>j.name==='Parity webhook' && !j.enabled));
        log('disabled Cron and webhook persisted; no timed execution claimed');
        await click('','[data-scene-nav=editor]');await click('','[data-tree-entry$="review.md"]');await click('Source');
        const source='textarea[aria-label="Markdown source"]';await fill(source,'Review draft');await click('Save','[data-slot=markdown-actions] button');
        const disk=path.join(folder,'review.md');await wait('Markdown written',()=>fs.readFileSync(disk,'utf8')==='Review draft');
        fs.writeFileSync(disk,'Fresh from disk');
        await click('对照磁盘版本');
        await wait('clean Markdown reread',()=>ev(s=>document.querySelector(s)?.value==='Fresh from disk',source));
        await fill(source,'Unsaved second draft');fs.writeFileSync(disk,'Other author');await click('Save','[data-slot=markdown-actions] button');
        await wait('external conflict',()=>ev(()=>document.body.textContent.includes('File changed on its host')));
        await click('对照磁盘版本');await wait('dirty Markdown reread',()=>ev(()=>document.body.textContent.includes('已对照宿主文件')));
        assert.equal(await ev(s=>document.querySelector(s).value,source),'Unsaved second draft');assert.equal(fs.readFileSync(disk,'utf8'),'Other author');
        log('Markdown persisted; explicit clean refresh; dirty refresh preserved conflicting disk and draft');
        await click('','[data-tree-entry$="relative.html"]');await click('','button[title="在右侧预览槽位打开"]');
        await wait('preview allocation',()=>ev(()=>!!document.querySelector('iframe[sandbox]') || document.body.textContent.includes('隔离预览不可用')));
        if(!await has('iframe[sandbox=""][src^="flint-preview:"]')){
          // Report only capability flags; never copy URLs, tokens or card material to a log.
          const r=await invoke('html_preview_create',{request:{workspaceId:ws.id,filePath:path.join(folder,'relative.html'),peerDeviceMode:false,allowScripts:false}});
          const u=new URL(r.url);
          try{log('HTML capability '+JSON.stringify({scheme:u.protocol,hostMatchesSession:u.hostname===r.sessionId,
            hasToken:u.searchParams.has('previewToken'),confined:r.confinedPreview??null,scripts:r.scriptsAllowed??null}));}
          finally{await invoke('html_preview_release',{request:{sessionId:r.sessionId}});}
          throw Error('Production host did not negotiate static confined HTML');
        }
        await wait('relative CSS',async()=>wc.mainFrame.frames.find(f=>f.url.startsWith('flint-preview:'))?.executeJavaScript(
          "getComputedStyle(document.querySelector('p')).fontWeight==='700' && !('__FLINT_DESKTOP_HOST__' in window)").catch(()=>false));
        await click('','[aria-label="关闭右侧预览"]');log('confined static HTML and relative CSS, no child bridge');
      }
      app.exit(0);
    }catch(e){console.error('PARITY failed at '+stage+': '+String(e));app.exit(1);}
  };
  await Promise.race([imported,observe()]);
}
