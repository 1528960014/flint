import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { FLINT_PAPER_ID } from '@/tokens';
import { SettingsModal } from './SettingsModal';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let el: HTMLDivElement;
beforeEach(() => {
  useAppShellStore.getState().reset(); useSettingsConfigStore.getState().reset();
  el = document.createElement('div'); document.body.appendChild(el); root = createRoot(el);
});
afterEach(async () => { await act(async () => root.unmount()); el.remove(); vi.restoreAllMocks(); });

function click(el?: HTMLElement | null) {
  if (!el) throw new Error('Expected control');
  return act(async () => el.click());
}
function button(label: string, scope: ParentNode = document.body) {
  return [...scope.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
}
function select(label: string, value: string) {
  const node = document.querySelector<HTMLSelectElement>('select[aria-label="'+label+'"]')!;
  return act(async () => { node.value=value; node.dispatchEvent(new Event('change',{bubbles:true})); });
}

describe('daemon-backed settings center', () => {
  it('keeps behavior drafts across tabs, preserves unconfirmed writes after failure and retries only remaining fields', async () => {
    const data: Record<string, unknown> = {'app.auto_update':true,'app.close_button_behavior':'ask'};
    let fail = true;
    const invoke = vi.spyOn(daemonSdk.rpc,'invoke').mockImplementation(async (cmd,args) => {
      const req = args?.request as { path:string; value:unknown } | undefined;
      if (cmd === 'i18n_get_current_language') return 'en-US';
      if (cmd === 'get_config' && req) {
        if (!(req.path in data)) throw new Error("Config path not found: '" + req.path + "'");
        return data[req.path];
      }
      if (cmd === 'set_config' && req) {
        if (req.path === 'app.auto_update' && fail) throw new Error('storage unavailable');
        data[req.path]=req.value; return 'saved';
      }
      throw new Error('Unexpected ' + cmd);
    });
    useAppShellStore.getState().openSettings('general');
    await act(async () => root.render(<SettingsModal />));
    expect(invoke.mock.calls.some(([cmd]) => cmd === 'get_acp_clients')).toBe(false);
    await select('关闭主窗口时','quit'); const toggle = document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="自动检查更新"]')!;
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    await click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(true);
    await click(button('快捷键')); await click(button('常规与行为'));
    await click(document.querySelector<HTMLButtonElement>('[aria-label="关闭设置"]'));
    expect(document.body.textContent).toContain('放弃并关闭'); await click(button('继续编辑'));
    const form = document.querySelector('[aria-label="自动检查更新"]')!.closest('section')!;
    await click(button('保存',form));
    expect(form.textContent).toContain('storage unavailable');
    expect(data['app.close_button_behavior']).toBe('quit');
    expect(data['app.auto_update']).toBe(true);
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(true);
    fail=false; await click(button('保存',form));
    expect(form.textContent).toContain('已保存到flint-daemon');
    expect(data['app.auto_update']).toBe(false);
    expect(invoke.mock.calls.filter(([cmd,args]) => cmd === 'set_config' && (args?.request as {path:string}).path === 'app.close_button_behavior')).toHaveLength(1);
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(false);
  });
  it('previews skin locally, rolls back a discarded preview and keeps a failed daemon save dirty', async () => {
    const get = vi.spyOn(daemonSdk.config,'get').mockResolvedValue({futureSetting:'keep'});
    const set = vi.spyOn(daemonSdk.config,'set').mockRejectedValue(new Error('read only'));
    useAppShellStore.getState().openSettings('appearance');
    await act(async () => root.render(<SettingsModal />));
    const initial = useSettingsConfigStore.getState().skinId;
    await click(document.querySelector<HTMLButtonElement>('button[data-skin-id="'+FLINT_PAPER_ID+'"]'));
    expect(useSettingsConfigStore.getState().skinId).toBe(FLINT_PAPER_ID);
    expect(set).not.toHaveBeenCalled();
    await click(button('保存外观'));
    expect(get).toHaveBeenCalledWith(expect.objectContaining({path:'appearance'}),undefined);
    expect(set.mock.lastCall?.[0]).toMatchObject({path:'appearance',value:{futureSetting:'keep',skinId:FLINT_PAPER_ID,mode:'light'}});
    expect(document.body.textContent).toContain('预览尚未保存');
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(true);
    await click(button('撤销预览'));
    expect(useSettingsConfigStore.getState().skinId).toBe(initial);
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(false);
  });
  it('creates a provider from a guarded draft and reloads the same catalog used by the connection editor', async () => {
    const ai: Record<string, unknown> = { models:[], providers:{}, default_models:{} };
    vi.spyOn(daemonSdk.rpc,'invoke').mockImplementation(async (cmd,args) => {
      const req = args?.request as { path:string; value:unknown } | undefined;
      if (cmd === 'get_config' && req?.path === 'ai') return ai;
      if (cmd === 'get_config') throw new Error("Config path not found: '" + req?.path + "'");
      if (cmd === 'get_ai_model_catalog') return {version:1,default_models:{},models:[]};
      if (cmd === 'get_model_configs') return [];
      if (cmd === 'set_config' && req?.path === 'ai.providers') { ai.providers=req.value; return 'ok'; }
      throw new Error('Unexpected ' + cmd);
    });
    useAppShellStore.getState().openSettings('models');
    await act(async () => root.render(<SettingsModal />));
    await click(button('新增供应商'));
    const input = [...document.querySelectorAll('label')].find(l => l.textContent === '新供应商ID')?.querySelector('input');
    expect(input).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'internal');
      input!.dispatchEvent(new Event('input',{bubbles:true}));
    });
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(true);
    await click(button('保存新供应商'));
    expect(ai.providers).toEqual({internal:{provider:'openai'}});
    expect(useSettingsConfigStore.getState().providersById.internal?.provider).toBe('internal');
    expect(useSettingsConfigStore.getState().hasDirtySections()).toBe(false);
  });
  it('isolates unsupported engine probes and obtains about/version from the serving host', async () => {
    const invoke = vi.spyOn(daemonSdk.rpc,'invoke').mockImplementation(async cmd => {
      if (cmd === 'get_acp_clients') return [{id:'engine',name:'Test ACP',status:'running'}];
      if (cmd === 'fingerprint_browser_get_status') return {installed:true,kernelVersion:'build-A',runningInstances:[]};
      if (cmd === 'computer_use_get_status') return {slipwing:{supported:true,status:'ready',defaultMode:'watch',defaultBrowser:'clean'}};
      if (cmd === 'get_app_version') return '1.2.3-fixture';
      throw new Error('unavailable: '+cmd);
    });
    useAppShellStore.getState().openSettings('acp');
    await act(async () => root.render(<SettingsModal />));
    expect(document.body.textContent).toContain('Test ACP');
    expect(document.body.textContent).toContain('build-A');
    expect(document.body.textContent).toContain('unavailable: flint_voice_get_catalog');
    expect(document.querySelector<HTMLSelectElement>('[aria-label="设备控制模式"]')?.value).toBe('watch');
    expect(invoke.mock.calls.some(([cmd]) => cmd === 'initialize_acp_clients')).toBe(false);
    await click(button('关于与双轨'));
    expect(document.body.textContent).toContain('1.2.3-fixture');
  });
});
