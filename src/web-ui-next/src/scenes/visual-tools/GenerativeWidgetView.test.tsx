import {expect,it,describe,vi} from 'vitest';
import {mount,input,click} from '@/ui/primitives/__tests__/harness';
import {until,button} from './__tests__/waitFor';
import {GenerativeWidgetView,type GenerativeWidgetViewProps} from './GenerativeWidgetView';
import {genUIContentKey} from '@/domains/visual-tools/genui/genUIState';
const origin={ownerId:'alpha',workspaceId:'ws',sessionId:'s',turnId:'t',itemId:'call',revision:'1'};
const app={schemaVersion:2,id:'hello',title:'Hello',template:'openui.app',libraryId:'openui.v1',libraryRevision:1,
  designSpec:{id:'openui.desktop.v1',revision:1},state:{name:{type:'string',default:'Anon'}},
  source:{kind:'openui-lang',content:'root = Col([Input($name,"名字"),Text($name),Button("Go",@ToAssistant("Confirm"))])'}};
const receipt={origin,verification:{appId:app.id,definitionKey:genUIContentKey(app),checks:'passed',preflight:'passed',render:'passed',persistence:'saved',reopen:'restored',
  state:{},interaction:'observed',issues:[],diagnostics:[]}} as const;
describe('scoped declarative cards',()=>{
  it('never describes partial, future or missing-library documents as delivered',async()=>{
    for(const bad of [{...app,source:{kind:'openui-lang',content:'root = Col([Title("Oops")'}},
      {...app,schemaVersion:999},{...app,libraryId:'missing'},{...app,libraryRevision:44}]){
      const v=await mount(<GenerativeWidgetView origin={origin} app={bad} lifecycle={{requiresDelivery:true,toolStatus:'completed'}}/>);
      await until(()=>v.host.querySelector('[data-slot=genui-diagnostic]'));expect(v.host.textContent).not.toContain('送达');
      await click(button('查看原始文本',v.host)!);await until(()=>v.host.querySelector('pre'));expect(v.host.textContent).toContain('schemaVersion');await v.unmount();
    }
  });
  it('keeps panel and inline fields on the same replay, right panel read-only, rejects cross-owner replays',async()=>{
    const expand=vi.fn<NonNullable<GenerativeWidgetViewProps['onExpand']>>(),action=vi.fn();
    const v=await mount(<GenerativeWidgetView app={app} origin={origin} onExpand={expand} onAction={action} persistedState={{origin,definitionKey:genUIContentKey(app),values:{name:'Recorded'}}}/>);
    const name=await until(()=>v.host.querySelector('input'));expect(name.value).toBe('Recorded');await input(name,'雨');
    await click(button('Go',v.host)!);expect(action).toHaveBeenCalledWith(origin,{type:'follow-up',prompt:'Confirm'},expect.objectContaining({name:'雨'}));
    await click(button('侧栏预览',v.host)!);const request=expand.mock.calls[0]![0];expect(request.origin).toEqual(origin);
    const side=await mount(<GenerativeWidgetView {...request}/>);const field=await until(()=>side.host.querySelector('input'));expect(field.value).toBe('雨');expect(field.readOnly).toBe(true);
    await side.render(<GenerativeWidgetView {...request} placement="main"/>);await input(field,'Next');expect(name.value).toBe('Next');
    await v.render(<GenerativeWidgetView app={{...app}} origin={{...origin}}/>);expect(v.host.querySelector('input')?.value).toBe('Next');
    await side.render(<GenerativeWidgetView {...request} origin={{...origin,ownerId:'other'}}/>);await until(()=>side.host.textContent?.includes('不匹配'));
  });
  it('will not restore an otherwise valid field from another originating receipt',async()=>{
    const v=await mount(<GenerativeWidgetView app={app} origin={origin} persistedState={{origin:{...origin,itemId:'wrong'},definitionKey:genUIContentKey(app),values:{name:'Private'}}}/>);
    await until(()=>v.host.querySelector('[data-slot=genui-diagnostic]'));expect(v.host.textContent).toContain('不匹配');
    expect(v.host.textContent).not.toContain('Private');
  });
  it('requires matching origin and definition for a successful delivery label; script-free HTML stays isolated',async()=>{
    const htmlApp={...app,source:{kind:'html-document',html:'<p>Safe</p><script>bad()</script>'}};
    const base={origin,app:htmlApp,lifecycle:{requiresDelivery:true,toolStatus:'completed'}};
    const evidence={...receipt.verification,definitionKey:genUIContentKey(htmlApp),issues:[],diagnostics:[]};
    const v=await mount(<GenerativeWidgetView {...base} receipt={{origin:{...origin,turnId:'wrong'},verification:evidence}}/>);
    const frame=await until(()=>v.host.querySelector('iframe'));expect(frame.getAttribute('sandbox')).toBe('');expect(frame.srcdoc).not.toContain('bad()');
    expect(v.host.textContent).not.toContain('已验证送达');await v.render(<GenerativeWidgetView {...base} receipt={{origin,verification:evidence}}/>);expect(v.host.textContent).toContain('已验证送达');
  });
});
