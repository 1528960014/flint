import { afterEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { changeProvider, mutateModel, saveFastModel, type ModelDraft } from './catalogMutations';
import { readProxySettings, saveProxySettings } from './proxyConfig';
import { saveSlipwing } from './engineSettings';
import { optionalConfig } from './preferences';

afterEach(() => vi.restoreAllMocks());
const model: ModelDraft = { id:'writer', provider:'openai',deployment:'deployment-1',name:'Writer' };

describe('model catalog writes are read/modify/write against the actual daemon schema', () => {
  it('adds to an empty catalog, does not overwrite a duplicate ID', async () => {
    const get = vi.spyOn(daemonSdk.config,'get').mockResolvedValue({});
    const set = vi.spyOn(daemonSdk.config,'set').mockResolvedValue(undefined);
    await mutateModel('add', model);
    expect(set).toHaveBeenCalledWith({path:'ai.models',expectedModels:[],value:[{
      id:'writer',name:'Writer',enabled:true,provider:'openai',model_name:'deployment-1'}]});
    get.mockResolvedValue({models:[{id:'writer'}]});
    await expect(mutateModel('add',model)).rejects.toThrow(/已存在/);
    expect(set).toHaveBeenCalledTimes(1);
  });
  it('requires refresh rather than overwriting a concurrent first addition', async () => {
    vi.spyOn(daemonSdk.config,'get').mockRejectedValue(new Error("Config path not found: 'ai'"));
    const set = vi.spyOn(daemonSdk.config,'set').mockRejectedValue(new Error('SUBSCRIPTION_ACCOUNT_POOL_CONFLICT'));
    await expect(mutateModel('add', model)).rejects.toThrow(/刷新/);
    expect(set).toHaveBeenCalledOnce();
    expect(set.mock.calls[0]?.[0].expectedModels).toEqual([]);
  });
  it('preserves credentials, extensions, reasoning presets, request parameters and sibling rows', async () => {
    const existing = {id:model.id, name:model.name, provider:model.provider, model_name:model.deployment,
      api_key:'fixture', extra_feature:{enabled:true}, reasoning:{catalog:{mode:'inherit'}, default_preset:'low'},
      custom_request_body:'{"temperature":0.1,"service_tier":"default"}'};
    const sibling = {id:'sibling',future_schema:1};
    vi.spyOn(daemonSdk.config,'get').mockResolvedValue({models:[existing,sibling]});
    const set = vi.spyOn(daemonSdk.config,'set').mockResolvedValue(undefined);
    await mutateModel('edit',{...model,name:'Writer 2',effort:'high',tier:'priority'},model);
    expect(set).toHaveBeenCalledWith({path:'ai.models',expectedModels:[existing,sibling],value:[{...existing,name:'Writer 2',
      reasoning:{catalog:{mode:'inherit'},default_preset:'high'},custom_request_body:'{"temperature":0.1,"service_tier":"priority"}'},sibling]});
  });
  it('protects default models and routed channels, and rejects malformed legacy data rather than resetting it', async () => {
    const get = vi.spyOn(daemonSdk.config,'get').mockResolvedValue({models:[{id:'writer'}],default_models:{fast:'writer'}});
    const set = vi.spyOn(daemonSdk.config,'set').mockResolvedValue(undefined);
    await expect(mutateModel('remove',model)).rejects.toThrow(/默认档位/);
    get.mockResolvedValue({models:[{id:'writer'},{id:'other',channel_routing:{fallback_model_ids:['writer']}}]});
    await expect(mutateModel('remove',model)).rejects.toThrow(/通道/);
    get.mockResolvedValue({models:{writer:{}}});
    await expect(mutateModel('edit',model)).rejects.toThrow(/格式未知/);
    expect(set).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({models:[{id:'writer'},{id:'other'}]}).mockResolvedValueOnce({});
    await mutateModel('remove',model);
    expect(set).toHaveBeenCalledWith({path:'ai.models',expectedModels:[{id:'writer'},{id:'other'}],value:[{id:'other'}]});
  });
  it.each(['object','array'])('manages providers without converting the original %s shape', async shape => {
    const existing = {id:'Existing',provider:'openai',key_env:'TEST_KEY'};
    const providers = shape === 'array' ? [existing] : {Existing:existing};
    const get = vi.spyOn(daemonSdk.config,'get').mockResolvedValue({providers,models:[]});
    const set = vi.spyOn(daemonSdk.config,'set').mockResolvedValue(undefined);
    await changeProvider('add','local','openai-responses');
    expect(set).toHaveBeenCalledWith({path:'ai.providers',value:shape === 'array' ?
      [existing,{id:'local',provider:'openai-responses'}] : { Existing:existing,local:{provider:'openai-responses'} }});
    await changeProvider('remove','existing');
    expect(set.mock.lastCall?.[0].value).toEqual(shape === 'array' ? [] : {});
    get.mockResolvedValue({providers,models:[{provider:'Existing'}]});
    await expect(changeProvider('remove','existing')).rejects.toThrow(/引用/);
  });
  it('only binds the fast slot to a currently enabled model', async () => {
    const catalog = vi.spyOn(daemonSdk.chat,'getModelCatalog').mockResolvedValue({
      version:1,default_models:{fast:null},models:[{id:'writer',name:'Writer',provider:'openai', model_name:'Writer',capabilities:[],enabled:false}]});
    const set = vi.spyOn(daemonSdk.config,'set').mockResolvedValue(undefined);
    await expect(saveFastModel('writer')).rejects.toThrow();
    expect(set).not.toHaveBeenCalled();
    catalog.mockResolvedValue({version:1,default_models:{},models:[]});
    await saveFastModel('');
    expect(set).toHaveBeenCalledWith({path:'ai.default_models.fast',value:null});
  });
});

describe('read errors and runtime acknowledgements are not settings values', () => {
  it('never returns saved proxy passwords to the form and preserves untouched credentials on save', async () => {
    vi.spyOn(daemonSdk.config,'get').mockResolvedValue({url:'http://localhost:9000',enabled:false,password:'fixture',futureField:42});
    const set = vi.spyOn(daemonSdk.config,'set').mockResolvedValue(undefined);
    const base = await readProxySettings();
    expect(base).toEqual({url:'http://localhost:9000',enabled:false,username:''});
    await expect(saveProxySettings(base,{...base,url:'',enabled:true},'')).rejects.toThrow(/填写地址/);
    expect(set).not.toHaveBeenCalled();
    await saveProxySettings(base,{...base,enabled:true},'');
    expect(set).toHaveBeenCalledWith({path:'ai.proxy',value:{url:'http://localhost:9000',enabled:true,password:'fixture',futureField:42}});
  });
  it('uses the schema default for an absent key, never for a disconnected daemon', async () => {
    const get = vi.spyOn(daemonSdk.config,'get').mockRejectedValue(new Error('disconnected'));
    await expect(optionalConfig('app.auto_update',true)).rejects.toThrow('disconnected');
    get.mockRejectedValue(new Error("Config path not found: 'app.auto_update'"));
    expect(await optionalConfig('app.auto_update',true)).toBe(true);
  });
  it('does not report an applied Slipwing mode/browser from a plain config acknowledgement', async () => {
    const rpc = vi.spyOn(daemonSdk.rpc,'invoke').mockResolvedValue({defaultBrowser:'chrome',configSaved:true,runtimeApplied:false});
    await expect(saveSlipwing('browser','chrome')).rejects.toThrow(/未确认/);
    expect(rpc.mock.lastCall?.slice(0,2)).toEqual(['slipwing_set_default_browser',{request:{browser:'chrome'}}]);
    rpc.mockResolvedValue({defaultMode:'watch',configSaved:true,runtimeApplied:true});
    await saveSlipwing('mode','watch');
    expect(rpc.mock.lastCall?.slice(0,2)).toEqual(['slipwing_set_default_mode',{request:{mode:'watch'}}]);
  });
});
