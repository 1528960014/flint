import {describe,expect,it} from 'vitest';
import {decodeFigureMessage,acceptFigurePort,MAX_MESSAGE} from './protocol';
import {buildFigureDocument,figureCsp} from './frameDocument';
import {readVisualPalette} from '../palette';
import {staticDocument} from '../staticDocument';

describe('opaque guest protocol',()=>{
  it.each([null,{},new ArrayBuffer(8),'{',JSON.stringify({type:'invoke',command:'read'}),JSON.stringify({type:'state',id:1,value:{x:1},owner:'other'}),
    JSON.stringify({type:'height',height:-10}),JSON.stringify({type:'height',height:1e10}),
    '{"type":"state","id":1,"value":{"__proto__":{"x":1}}}',JSON.stringify({type:'state',id:1,value:'雨'.repeat(MAX_MESSAGE/2)})])('drops an invalid or oversize payload',raw=>{
    expect(decodeFigureMessage(raw)).toBeNull();
  });
  it('only accepts ready from this opaque frame, for this document, with exactly one port',()=>{
    const frame=document.createElement('iframe');document.body.append(frame);
    const data='visual-ready:n',ports=[new MessageChannel().port1];
    const valid={data,source:frame.contentWindow,origin:'null',ports};
    for(const patch of [{source:window},{origin:location.origin},{data:'visual-ready:old'},{ports:[]},{ports:[...ports,...ports]}])
      expect(acceptFigurePort({...valid,...patch} as unknown as MessageEvent,frame,'n','visual-ready')).toBeNull();
    expect(acceptFigurePort(valid as unknown as MessageEvent,frame,'n','visual-ready')).toBe(ports[0]);
    ports[0]!.close();frame.remove();
  });
  it('keeps authored script confined under two policies without network, host bridge or same-origin permission',async()=>{
    const {srcdoc}=await buildFigureDocument('<p>Demo</p><script>document.title="Inside"</script>',{label:'</script><p>state</p>'},undefined,readVisualPalette());
    expect(srcdoc).toContain("frame.sandbox='allow-scripts'");
    expect(srcdoc).not.toMatch(/allow-same-origin|hostBridge|unsafe-eval|__FLINT_DESKTOP_HOST__/);
    expect(figureCsp).toContain("connect-src 'none'");expect(figureCsp).toContain("frame-src 'none'");
    expect(srcdoc).not.toContain('<script>document.title');
    expect(decodeFigureMessage('{"type":"state","id":1,"value":{"n":0}}')).toEqual({type:'state',id:1,value:{n:0}});
  });
  it('rejects damaged binding headers or arbitrary tool/resource mix-ins',async()=>{
    for(const header of ['{"rows":{"type":"tool","tool":"x","arguments":{},"refreshIntervalSeconds":1}}','{"rows":{"type":"file","path":"../secret"}}','{"a":{"type":"json","value":2},"a":{"type":"json","value":1}}']){
      await expect(buildFigureDocument('<!-- vis-bindings\n'+header+'\n-->\n<p>A</p>',null,{},readVisualPalette())).rejects.toThrow();
    }
  });
  it('static HTML is sanitized and remains under a scriptless no-network document policy',async()=>{
    const doc=await staticDocument('<h2>数据</h2><a href="javascript:bad()">x</a><script>bad()</script><svg onload="bad()"><use href="#x"/></svg><iframe></iframe><input autofocus>');
    expect(doc).toContain('数据');expect(doc).not.toMatch(/<script|javascript:|bad\(\)|<iframe|autofocus|<use/);expect(doc).toContain("default-src 'none'");
  });
});
