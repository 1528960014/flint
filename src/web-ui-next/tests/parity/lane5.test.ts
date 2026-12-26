import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonRpcClient } from '@/daemon-sdk/rpcClient';
import type { DaemonEventStream } from '@/daemon-sdk/eventStream';
import { createPreviews, localPreviewPath } from '@/daemon-sdk/domains/parity-extras/previews';
import { createSettingsTools } from '@/daemon-sdk/domains/parity-extras/settings';
import { sessionInspector } from '@/daemon-sdk/domains/parity-extras/inspector';
import { destinationFor } from '@/domains/contracts/extraSettings';
import { fileExecution } from '@/domains/contracts/fileExecution';
import { buildPaletteCatalog, filterPaletteItems } from '@/scenes/search/commandCatalog';
import { imageRows } from '@/scenes/chat/transcriptImage';
import { decodePlugin, enablePlugin, installPlugin, pluginCatalog, pluginValues, savePlugin } from '@/domains/parity-extras/plugins';
import { editorOptions,terminalOptions } from '@/domains/parity-extras/enginePreferences';

const rpc=(invoke:ReturnType<typeof vi.fn>)=>({invoke} as unknown as DaemonRpcClient);
const owner=()=>({workspaceId:'local-root',workspacePath:'/repo',sessionId:'parent',control:'local' as const,execution:'local' as const,assertCurrent:vi.fn()});
afterEach(()=>{vi.restoreAllMocks();localStorage.clear();});

describe('Settings parity destinations',()=>{
  it('activates a specific Next tab for every shipped legacy page ID',()=>{
    const settings = path.resolve('../web-ui/src/app/scenes/settings');
    const source = fs.readFileSync(path.join(settings, 'settingsRegistry.ts'), 'utf8');
    const pages = Array.from(source.matchAll(/definePage\(\{\s*id:\s*'([^']+)'/g), m => m[1]!);
    // The 25-page registry was consolidated into 13 pages in a7d262fe. Keep
    // testing every original id, including the 12 now reached via migrations.
    const { pages: migrations } = JSON.parse(fs.readFileSync(path.join(settings, 'settingsDestinationMigrations.json'), 'utf8'));
    const merged = [
      'application.network', 'application.remote', 'ai.media', 'ai.permissions',
      'development.editor', 'development.terminal', 'tools.web-search', 'tools.automation',
      'tools.modules', 'data.usage', 'data.backup', 'data.archived',
    ];
    expect(pages).toHaveLength(13);
    for (const id of merged) expect(pages, id).toContain(migrations[id]?.pageId);
    const ids = [...new Set([...pages, ...merged])];
    expect(ids).toHaveLength(25);
    const catalog=buildPaletteCatalog({sessions:[],workspaces:[],activeSessionId:null,activeWorkspaceId:null,secondaryVisible:false,resolvedMode:'dark'});
    for(const id of ids)expect(filterPaletteItems(catalog,id)[0]?.action,id).toEqual({kind:'open-settings',tab:destinationFor(id)});
  });
  it('uses legacy display settings for both live engines; bounds corrupt inputs',()=>{
    expect(editorOptions({font_size:19,insert_spaces:false,tab_size:8,word_wrap:'on'})).toEqual({fontSize:19,insertSpaces:false,tabSize:8,wordWrap:'on'});
    expect(terminalOptions({font_family:'Legacy Mono',font_size:18,scrollback:12345,cursor_blink:false,cursor_style:'bar'}))
      .toEqual({fontFamily:'Legacy Mono',fontSize:18,scrollback:12345,cursorBlink:false,cursorStyle:'bar'});
    expect(terminalOptions({scrollback:-1}).scrollback).toBe(10000);
    expect(terminalOptions().fontFamily).not.toContain('var(');
    expect(terminalOptions({font_family:'var(--flint-font-mono)'},'Consolas, monospace').fontFamily).toBe('Consolas, monospace');
  });
  it('rejects a nominal restore success with mismatching re-export; never replays import',async()=>{
    const invoke=vi.fn(async(c:string)=>c==='import_config'?{success:true,errors:[],importedKeys:['editor']}:{version:'1.0.0',config:{editor:{font_size:12}}});
    const api=createSettingsTools(rpc(invoke));
    await expect(api.verifyRestore({version:'1.0.0',config:{editor:{font_size:18}}})).rejects.toThrow('回读');
    expect(invoke.mock.calls.map(c=>c[0])).toEqual(['import_config','export_config']);
  });
  it('does not send malformed or path-like import keys',async()=>{
    const invoke=vi.fn();await expect(createSettingsTools(rpc(invoke)).verifyRestore({version:'1.0.0',config:{'a.b':1}})).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('bound preview and session leases',()=>{
  it('refuses stale, ambiguous and missing SSH identities',()=>{
    const ws={kind:'remote' as const,id:'r',name:'r',rootPath:'/repo',metadata:{connectionId:'one'}};
    expect(fileExecution(ws)).toEqual({remote:true,connectionId:'one'});
    expect(()=>fileExecution({...ws,remoteConnectionId:'two'} as typeof ws)).toThrow();
    expect(()=>fileExecution({...ws,metadata:{}})).toThrow();
    expect(fileExecution({...ws,kind:'project',metadata:{}})).toBeUndefined();
  });
  it('releases a late HTML capability, never allocating on SSH or peer',async()=>{
    const o=owner(),sid='a'.repeat(32);let current=true;
    o.assertCurrent.mockImplementation(()=>{if(!current)throw Error('stale');});
    const invoke=vi.fn(async(c:string)=>{if(c==='html_preview_create'){current=false;
      return {sessionId:sid,confinedPreview:true,scriptsAllowed:false,url:'flint-preview://'+sid+'/doc.html?previewToken=x'};}});
    const api=createPreviews(rpc(invoke));
    await expect(api.html({...o,execution:'ssh'},'doc.html')).rejects.toThrow();
    await expect(api.html({...o,control:'peer'},'doc.html')).rejects.toThrow();
    expect(invoke).not.toHaveBeenCalled();
    await expect(api.html(o,'doc.html')).rejects.toThrow('stale');
    expect(invoke.mock.calls.map(c=>c[0])).toEqual(['html_preview_create','html_preview_release']);
    for(const name of ['../doc.html','/another/doc.html','C:/other/d.html','/repo2/doc.html'])expect(()=>localPreviewPath('/repo',name)).toThrow();
  });
  it('rejects unsafe browser receipts and recycles only the allocated target',async()=>{
    const invoke=vi.fn(async(c:string)=>c==='fingerprint_browser_open_preview_target'?
      {profileId:'p',targetId:'t',pageWsUrl:'ws://example.test:1000/devtools/page/t',cdpPort:1000}:true);
    await expect(createPreviews(rpc(invoke)).browser(owner(),'https://example.test')).rejects.toThrow('实时视图');
    expect(invoke.mock.calls.at(-1)?.[0]).toBe('fingerprint_browser_close_preview_target');
  });
  it('does not render terminal output after an ID is reused by another session',async()=>{
    const a={execSessionId:3,agentSessionId:'parent',remote:false,startedAt:11,command:'job',status:'running'};
    const invoke=vi.fn(async()=>({metadata:{...a,agentSessionId:'other'},chunks:['foreign'],cursor:4}));
    await expect(sessionInspector(owner(),rpc(invoke)).output(a)).rejects.toThrow('更换');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('checks ownership again before displaying a late usage receipt',async()=>{
    const o=owner();o.assertCurrent.mockImplementationOnce(()=>{}).mockImplementation(()=>{throw Error('switched');});
    const invoke=vi.fn(async()=>({sessionId:'parent'}));
    await expect(sessionInspector(o,rpc(invoke)).usage()).rejects.toThrow('switched');
  });
  it('cancels an admitted Btw request even if its panel left before acknowledgement',async()=>{
    const off=vi.fn(),listen=vi.fn(()=>off);
    let admit!:(v:unknown)=>void;const invoke=vi.fn(async(c:string)=>c==='btw_ask_stream'?new Promise(r=>{admit=r;}):null);
    const req=sessionInspector(owner(),rpc(invoke),{listen} as unknown as DaemonEventStream).btw('turn','question',vi.fn());
    expect(listen).toHaveBeenCalledTimes(4);await req.dispose();expect(off).toHaveBeenCalledTimes(4);
    admit({ok:true});await req.ready;expect(invoke.mock.calls.map(c=>c[0])).toEqual(['btw_ask_stream','btw_cancel']);
  });
});

describe('portable conversation and controller data',()=>{
  it('includes both ends of a non-virtualized snapshot; thinking is opt-in; partial views are not images',()=>{
    const turns=Array.from({length:180},(_,i)=>({id:'t'+i,userMessage:{content:'question '+i},rounds:[{items:[
      {type:'thinking',content:'record '+i},{type:'text',content:'answer '+i}]}]}));
    const view={sessionId:'s',turns,isPartial:false,totalTurnCount:turns.length};
    const normal=imageRows(view,false);expect(normal[0]?.text).toBe('question 0');expect(normal.at(-1)?.text).toBe('answer 179');
    expect(normal).toHaveLength(360);expect(imageRows(view,true)).toHaveLength(540);
    expect(()=>imageRows({...view,isPartial:true},false)).toThrow('不完整');
  });
  it('reopens old enabled checklist and private form; refuses a corrupt catalog without overwriting it',()=>{
    const id='plugin.flint-checklist';localStorage.setItem('flint:modules:v1',JSON.stringify({[id]:true}));
    localStorage.setItem('flint:plugin-private:v1:'+id,JSON.stringify({unrelated:1,form:{note:'old',reviewed:true}}));
    const p=pluginCatalog().find(x=>x.pluginId===id)!;expect(p.enabled).toBe(true);
    expect(pluginValues(p)).toMatchObject({reviewed:true,note:'old'});
    savePlugin(p,{...pluginValues(p),note:'new'});
    expect(JSON.parse(localStorage.getItem('flint:plugin-private:v1:'+id)!)).toMatchObject({unrelated:1,form:{note:'new'}});
    enablePlugin(id,false);expect(pluginCatalog()[0]?.enabled).toBe(false);
    const source=JSON.stringify({pluginId:'plugin.test',panel:{version:1,title:'Hello',blocks:[{type:'status',tone:'neutral',label:'OK'}]}});
    expect(decodePlugin(source).pluginId).toBe('plugin.test');localStorage.setItem('flint:plugin-declarations:v1','broken');
    expect(()=>installPlugin(source)).toThrow();expect(localStorage.getItem('flint:plugin-declarations:v1')).toBe('broken');
  });
});
