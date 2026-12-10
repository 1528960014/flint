import {describe,expect,it,vi} from 'vitest';
import {sanitizeSvg} from './safeSvg';
import {exportAsSVG,validateMermaidCode,getDefaultTemplate} from './mermaidService';
import {readVisualPalette} from '../palette';
import {runMermaid} from './mermaidGuest';
vi.mock('./mermaidGuest',()=>({runMermaid:vi.fn()}));
const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><foreignObject width="80" height="24"><div xmlns="http://www.w3.org/1999/xhtml">标签<script>bad()</script></div></foreignObject></svg>';
describe('Mermaid SVG boundary',()=>{
  it('preserves label text, coordinates, and removes executable/reference-bearing nodes and external paints',async()=>{
    const raw=svg.replace('</svg>','<style>@import "https://invalid.test"</style><a href="javascript:invalid()"><text onclick="bad()">链接</text></a><use href="#bad"/><set attributeName="href"/><image href="https://invalid.test"/><path fill="url(https://invalid.test)" style="stroke:url(bad)"/><script>bad()</script></svg>');
    const result=await sanitizeSvg(raw,'navy'),doc=new DOMParser().parseFromString(result,'image/svg+xml');
    expect(doc.querySelector('text')?.textContent).toBe('标签');
    expect(doc.querySelector('text')?.getAttribute('x')).toBe('40');
    expect(result).not.toMatch(/(?:foreignObject|bad\(\)|onclick|javascript:|https:\/\/invalid|<style|<set|<image|<use)/);
    expect(doc.querySelector('parsererror')).toBeNull();
  });
  it('rejects invalid roots and DTDs',async()=>{
    await expect(sanitizeSvg('<html/>')).rejects.toThrow();await expect(sanitizeSvg('<!DOCTYPE svg>'+svg)).rejects.toThrow();
  });
  it('renders once per revision, does not cache failures, bounds entries and locks security config',async()=>{
    const runtime=vi.mocked(runMermaid);runtime.mockReset().mockResolvedValue(svg);
    const p=readVisualPalette(),code=getDefaultTemplate();
    const scope={ownerId:'device',workspaceId:'w',sessionId:'s',turnId:'t'};
    const render=(source:string,palette=p)=>exportAsSVG(source,palette,undefined,scope);
    const a=await render(code);expect(a).toContain('标签');await render(code);
    expect(runtime).toHaveBeenCalledTimes(1);
    const p2={...p,revision:'light'};await render(code,p2);
    expect(runtime.mock.calls[1]?.[1]).toMatchObject({securityLevel:'strict',htmlLabels:false,startOnLoad:false});
    runtime.mockRejectedValueOnce(Error('parse error'));await expect(render('broken')).rejects.toThrow('parse error');await expect(render('broken')).resolves.toContain('标签');
    for(let i=0;i<48;i++)await render('flowchart TB\n A-->B'+i);
    const count=runtime.mock.calls.length;await render(code);expect(runtime).toHaveBeenCalledTimes(count+1);
    await exportAsSVG(code,p,undefined,{...scope,ownerId:'peer'});expect(runtime).toHaveBeenCalledTimes(count+2);
  });
  it('refuses inline init overrides and empty source before allocating a frame',async()=>{
    vi.mocked(runMermaid).mockClear();
    expect((await validateMermaidCode('%%{init: {}}%%\nflowchart TB')).valid).toBe(false);
    expect((await validateMermaidCode('')).valid).toBe(false);expect(runMermaid).not.toHaveBeenCalled();
  });
});
