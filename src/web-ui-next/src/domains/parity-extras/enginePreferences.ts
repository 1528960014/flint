import { daemonSdk, hasDesktopHostBridge } from '@/daemon-sdk';

type Shape = Record<string, unknown>;
const integer = (v:unknown,min:number,max:number,fallback:number) =>
  typeof v==='number' && Number.isSafeInteger(v) && v>=min && v<=max ? v : fallback;
const choice = (v:unknown,values:string[],fallback:string) => typeof v==='string' && values.includes(v) ? v : fallback;
const mono = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

export function editorOptions(c: Shape = {}) {
  return {fontSize:integer(c.font_size,8,48,14), tabSize:integer(c.tab_size,1,16,4),
    insertSpaces:typeof c.insert_spaces==='boolean'?c.insert_spaces:true,
    wordWrap:choice(c.word_wrap,['off','on','wordWrapColumn','bounded'],'off')};
}
export function terminalOptions(c: Shape = {}, defaultFamily = mono) {
  return {fontSize:integer(c.font_size,8,48,14),scrollback:integer(c.scrollback,100,100000,10000),
    cursorBlink:typeof c.cursor_blink==='boolean'?c.cursor_blink:true,
    cursorStyle:choice(c.cursor_style,['block','underline','bar'],'block'),
    fontFamily:typeof c.font_family==='string' && c.font_family.trim() ? c.font_family.replaceAll('var(--flint-font-mono)',defaultFamily) : defaultFamily};
}

/** Read just the display leaves (never environment variables). Install the
 * listener before reading; an old read cannot win over a newer invalidation. */
export function watchEngineOptions(section:'editor'|'terminal', apply:(options:Shape)=>void, onError:(err:unknown)=>void, defaultFamily?:string) {
  if (!hasDesktopHostBridge()) return () => {};
  const fields = section==='editor' ? ['font_size','tab_size','word_wrap','insert_spaces']
    : ['font_family','font_size','scrollback','cursor_blink','cursor_style'];
  let current:AbortController;
  function refresh() {
    current?.abort(); const ctrl = current = new AbortController();
    void Promise.all(fields.map(async key=>{
      const path = section+'.'+key;
      try { return [key,await daemonSdk.config.get({path,skipRetryOnNotFound:true},ctrl.signal)] as const; }
      catch(e){ if(e instanceof Error && e.message.includes("Config path not found: '"+path+"'"))return [key,undefined] as const; throw e; }
    })).then(entries=>{
      if (!ctrl.signal.aborted) {
        const config = Object.fromEntries(entries);
        apply(section === 'editor' ? editorOptions(config) : terminalOptions(config,defaultFamily));
      }
    }).catch(err=>{ if(!ctrl.signal.aborted)onError(err); });
  }
  const stop=daemonSdk.events.listen<{path:unknown}>('config://changed',e=>{
    if(e && (e.path===null || e.path==='' || e.path===section || fields.some(k=>e.path===section+'.'+k))) refresh();
  });
  const ready=daemonSdk.events.onStateChange(state=>{if(state==='ready')refresh();});
  refresh(); return ()=>{stop();ready();current.abort();};
}
