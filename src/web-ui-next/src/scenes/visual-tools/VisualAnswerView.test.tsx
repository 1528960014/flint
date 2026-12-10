import {act} from 'react';
import {describe,it,expect,vi} from 'vitest';
import {mount,click} from '@/ui/primitives/__tests__/harness';
import {until,button} from './__tests__/waitFor';
import {VisualAnswerView} from './VisualAnswerView';
import type {VisualHistory} from '@/domains/visual-tools/visual/writeSnapshot';
const engine=vi.hoisted(()=>({load:vi.fn(),init:vi.fn(),on:vi.fn(),resize:vi.fn(),dispatchAction:vi.fn(),dispose:vi.fn(),setOption:vi.fn()}));
vi.mock('@/domains/visual-tools/visual/chartEngine',()=>({loadChartEngine:engine.load}));
const ref={ownerId:'o',workspaceId:'ws',sessionId:'s',turnId:'t',replyId:'reply',uri:'openbitfun://current-session/artifacts/visualizations/data.html'};
const html=(spec:unknown)=>'<figure data-openbitfun-visualize><figcaption>Evidence</figcaption><script type="application/json">'+JSON.stringify(spec)+'</script></figure>';
const history=(source:string,uri=ref.uri):VisualHistory=>({...ref,turn:{id:'t',status:'completed',modelRounds:[{items:[{type:'text',id:'reply'}]}],
  publishedFigures:{[uri]:{source,contentBytes:new TextEncoder().encode(source).length}}}});
describe('VisualAnswer load and selection boundaries',()=>{
  it.each([
    [html({version:1,kind:'table',columns:['N'],rows:[[0]]}),'table'],
    [html({version:1,kind:'calendar',columns:['start','end','name'],rows:[['2025-10-10T10:00','2025-10-10T11:00','Meet']]}),'[data-slot=visual-calendar]'],
    [html({version:1,kind:'stack-trace',columns:['fn','file','line'],rows:[['main','src/lib.rs',1]]}),'[data-slot=visual-stack]'],
    ['<svg xmlns="http://www.w3.org/2000/svg"><text x="10" y="10">Snapshot</text></svg>','iframe[sandbox=""]'],
    [html({version:2,kind:'layers',layers:[{name:'Host',summary:'Scoped'},{name:'Guest',summary:'Sandbox'}]}),'[data-slot=visual-layers]'],
  ])('does not initialize the chart runtime for a non-chart document',async(source,selector)=>{
    engine.load.mockClear();
    const v=await mount(<VisualAnswerView reference={ref} history={history(source)}/>);await until(()=>v.host.querySelector(selector));
    expect(engine.load).not.toHaveBeenCalled();
  });
  it.each([
    ['<script type="application/json">{"a":1}</script><p>Saved</p>','iframe[sandbox=""]'],
    [html({version:1,kind:'table',columns:['Key'],rows:[['only']]})+'<script>ignored()</script>','table'],
    [html({version:999})+'<script>ignored()</script>','[role=status]'],
  ])('does not upgrade v2 data or invalid declarations into executable guests',async(source,selector)=>{
    const uri=ref.uri.replace('/data.html','/v2/data.html');
    const v=await mount(<VisualAnswerView reference={{...ref,uri}} history={history(source,uri)}/>);
    if(source.includes('999'))await until(()=>v.host.textContent?.includes('损坏'));else await until(()=>v.host.querySelector(selector));
    expect(v.host.querySelector('iframe[sandbox="allow-scripts"]')).toBeNull();
  });
  it('reuses one SVG chart on palette changes, links pointer selection and table actions; releases observers and instance',async()=>{
    let measure:()=>void=()=>{};const stop=vi.fn(),prev=globalThis.ResizeObserver;
    vi.stubGlobal('ResizeObserver',class {constructor(cb:()=>void){measure=cb;}observe(){} disconnect=stop;});
    engine.init.mockReturnValue(engine);engine.load.mockResolvedValue(engine);
    try{
      const source=html({version:1,kind:'line',columns:['label','requests'],rows:[['Mon',0],['Tue',5]]});
      const v=await mount(<VisualAnswerView reference={ref} history={history(source)}/>);
      await until(()=>engine.setOption.mock.calls.length>0);
      expect(engine.init.mock.calls[0]?.[2]).toEqual({renderer:'svg'});
      measure();expect(engine.resize).toHaveBeenCalled();
      const emit=engine.on.mock.calls.find(c=>c[0]==='click')![1];
      await act(async()=>emit({componentType:'series',dataIndex:0,data:{rowIndex:1}}));
      expect(v.host.querySelector('[data-slot=visual-selection]')?.textContent).toContain('Tue');
      await click((await until(()=>button('查看数据表',v.host))));await click((await until(()=>button('Mon',v.host))));
      expect(v.host.querySelector('[data-slot=visual-selection]')?.textContent).toContain('Mon');
      const n=engine.setOption.mock.calls.length;
      await act(async()=>document.documentElement.style.setProperty('--flint-accent','navy'));
      await until(()=>engine.setOption.mock.calls.length>n);expect(engine.init).toHaveBeenCalledOnce();
      expect(engine.setOption.mock.lastCall?.[0].color[0]).toBe('navy');
      await v.unmount();expect(stop).toHaveBeenCalled();expect(engine.dispose).toHaveBeenCalledOnce();
    }finally{vi.stubGlobal('ResizeObserver',prev);}
  });
  it('restores the chosen row only for this immutable origin; the right view cannot propose a follow-up',async()=>{
    const uri=ref.uri.replace('data.html','scoped.html'),reference={...ref,uri};
    const source=html({version:1,kind:'table',columns:['Key','V'],rows:[['one',1],['two',2]],followUp:'解释选区'});
    const props={reference,history:history(source,uri),onFollowUp:vi.fn()};
    const v=await mount(<VisualAnswerView {...props}/>);await click(await until(()=>button('two',v.host)));
    await click(button('按当前选区追问',v.host)!);expect(props.onFollowUp).toHaveBeenCalledWith(expect.objectContaining({ownerId:'o',itemId:uri}),expect.stringContaining('Key = two'));
    await v.unmount();const side=await mount(<VisualAnswerView {...props} placement="right"/>);
    expect((await until(()=>button('two',side.host))).getAttribute('aria-pressed')).toBe('true');
    expect(button('按当前选区追问',side.host)).toBeUndefined();
  });
  it('missing and expired do not attempt local file recovery',async()=>{
    const hist=history('new');hist.turn.publishedFigures![ref.uri]!.contentBytes=1;
    const v=await mount(<VisualAnswerView reference={ref} history={hist}/>);expect(v.host.textContent).toContain('过期');
    await v.render(<VisualAnswerView reference={{...ref,sessionId:'other'}} history={hist}/>);expect(v.host.textContent).toContain('未找到');
  });
});
