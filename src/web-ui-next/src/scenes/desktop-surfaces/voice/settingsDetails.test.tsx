import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { voiceDomain, type VoiceDomain, type VoiceInputConfig, type VoiceVocabularySnapshot } from '@/domains/desktop-surfaces/voice/settings';
import { SettingsCloud } from './SettingsCloud';
import { SettingsVocabulary } from './SettingsVocabulary';

const config: VoiceInputConfig = {
  provider: 'cloud', cloud_base_url: 'https://original.example/v1', cloud_model_id: 'original-model', hasCloudApiKey: true,
  enabled: true, model_id: 'local-model', default_language: 'auto', max_recording_seconds: 60,
  microphone_device_id: '', download_source: 'auto', shortcut_code: '', correction_enabled: false, correction_model_id: '',
};
const empty: VoiceVocabularySnapshot = { terms: [], maxTerms: 200 };
const entry = (term: string, aliases: string[] = []) => ({ term, aliases, addedAt: '', source: 'manual' });
const services = () => ({
  ...voiceDomain,
  testCloud: vi.fn<VoiceDomain['testCloud']>(), saveCloudProfile: vi.fn<VoiceDomain['saveCloudProfile']>(),
  useLocalProvider: vi.fn<VoiceDomain['useLocalProvider']>(), readConfig: vi.fn<VoiceDomain['readConfig']>(),
  listVocabulary: vi.fn<VoiceDomain['listVocabulary']>().mockResolvedValue(empty),
  addVocabulary: vi.fn<VoiceDomain['addVocabulary']>(), removeVocabulary: vi.fn<VoiceDomain['removeVocabulary']>(),
  scanWorkspace: vi.fn<VoiceDomain['scanWorkspace']>(),
});
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const show = (node: ReactNode) => act(async () => root.render(node));
function button(name: string) {
  const b = [...document.querySelectorAll('button')].find(el => (el.getAttribute('aria-label') ?? el.textContent) === name);
  if (!b) throw new Error('Missing button: ' + name);
  return b;
}
const click = (name: string) => act(async () => button(name).click());
function field(label: string) {
  const input = [...host.querySelectorAll('label')].find(el => el.textContent === label)?.control;
  if (!(input instanceof HTMLInputElement)) throw new Error('Missing field: ' + label);
  return input;
}
async function edit(name: string, value: string) {
  const input = field(name);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function choose(value: string) {
  await act(async () => {
    const select = host.querySelector('select')!;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const urlLabel = '服务地址（Base URL）', modelLabel = '云端模型 ID', keyLabel = 'API Key';
const save = '应用识别设置', probe = '测试连接';
const alertText = () => document.querySelector('[role="alert"]')?.textContent;
const status = () => host.querySelector('[role="status"]')?.textContent;

describe('SettingsCloud', () => {
  it('binds credentials to the endpoint; applies only after readback and keeps the confirmed form on a panel refresh', async () => {
    const sdk = services(), onSaved = vi.fn();
    const initial = { ...config, cloud_api_key: 'not-for-the-form' };
    await show(<SettingsCloud sdk={sdk} config={initial} onSaved={onSaved} />);
    expect([...host.querySelectorAll('option')].map(o => o.value)).toEqual(['local', 'cloud', 'gemini']);
    expect(host.querySelector('select')?.value).toBe('cloud');
    expect(field(keyLabel).type).toBe('password');
    expect(field(keyLabel).value).toBe('');
    expect(host.innerHTML).not.toContain(initial.cloud_api_key);

    await edit(keyLabel, 'old-draft');
    await edit(urlLabel, 'https://new.example/asr/');
    expect(field(keyLabel).value).toBe('');
    await click(probe); await click(save);
    expect(alertText()).toContain('为此端点输入 API Key');
    expect(field(keyLabel).getAttribute('aria-invalid')).toBe('true');
    expect(sdk.testCloud).not.toHaveBeenCalled();
    expect(sdk.saveCloudProfile).not.toHaveBeenCalled();

    await edit(keyLabel, 'replacement');
    await edit(modelLabel, '  new-model  ');
    const profile = { provider: 'cloud', baseUrl: 'https://new.example/asr', modelId: 'new-model', apiKey: 'replacement' };
    sdk.testCloud.mockResolvedValue({ success: true, reachableOnly: true, elapsedMs: 7 });
    await click(probe);
    expect(sdk.testCloud).toHaveBeenCalledExactlyOnceWith(profile, expect.any(AbortSignal));
    expect(status()).toContain('端点可达；尚未验证密钥');
    expect(onSaved).not.toHaveBeenCalled();
    expect(sdk.saveCloudProfile).not.toHaveBeenCalled();

    const result = pending<VoiceInputConfig>();
    sdk.saveCloudProfile.mockReturnValue(result.promise);
    await click(save);
    expect(button('正在保存…').disabled).toBe(true);
    expect(sdk.saveCloudProfile).toHaveBeenCalledExactlyOnceWith(profile, expect.any(AbortSignal));
    expect(onSaved).not.toHaveBeenCalled();
    const actual = { ...config, cloud_base_url: profile.baseUrl, cloud_model_id: profile.modelId };
    // config://changed can reach the parent before saveCloudProfile has verified the key.
    await show(<SettingsCloud sdk={sdk} config={actual} onSaved={onSaved} />);
    expect(onSaved).not.toHaveBeenCalled();
    await act(async () => result.resolve(actual));
    expect(onSaved).toHaveBeenCalledOnce();
    await show(<SettingsCloud sdk={sdk} config={{ ...actual }} onSaved={onSaved} />);
    expect(status()).toContain('已保存并读回确认');
    expect(field(urlLabel).value).toBe(profile.baseUrl);
    expect(field(modelLabel).value).toBe(profile.modelId);
    expect(field(keyLabel).value).toBe('');
    expect(host.innerHTML).not.toContain(profile.apiKey);
    await click(probe);
    expect(sdk.testCloud.mock.lastCall?.[0]).not.toHaveProperty('apiKey');
  });

  it('lets users choose Gemini or local without writing on selection, and verifies the local switch', async () => {
    const sdk = services(), onSaved = vi.fn();
    await show(<SettingsCloud sdk={sdk} config={config} onSaved={onSaved} />);
    await edit(keyLabel, 'for-original-only');
    await choose('gemini');
    expect(field(keyLabel).value).toBe('');
    expect(field(urlLabel).value).toBe('https://generativelanguage.googleapis.com');
    const gemini = { ...config, provider: 'gemini' as const, cloud_base_url: field(urlLabel).value, cloud_model_id: field(modelLabel).value };
    await edit(keyLabel, 'for-gemini');
    sdk.saveCloudProfile.mockResolvedValue(gemini);
    await click(save);
    expect(sdk.saveCloudProfile.mock.lastCall?.[0]).toEqual({
      provider: 'gemini', baseUrl: gemini.cloud_base_url, modelId: gemini.cloud_model_id, apiKey: 'for-gemini',
    });
    await show(<SettingsCloud sdk={sdk} config={gemini} onSaved={onSaved} />);
    expect(status()).toContain('Google Gemini');
    await choose('local');
    expect(host.querySelector('input[type=password]')).toBeNull();
    expect(sdk.useLocalProvider).not.toHaveBeenCalled();
    const local = pending<VoiceInputConfig>();
    sdk.readConfig.mockReturnValue(local.promise);
    await click(save);
    expect(sdk.useLocalProvider).toHaveBeenCalledOnce();
    expect(sdk.readConfig).toHaveBeenCalledOnce();
    expect(onSaved).toHaveBeenCalledTimes(1);
    await act(async () => local.resolve({ ...gemini, provider: 'local' }));
    expect(onSaved).toHaveBeenCalledTimes(2);
    expect(status()).toContain('已保存并读回确认：本地识别');
  });

  it('rejects unsafe URLs and empty model IDs; distinguishes failed and successful probes without exposing host errors', async () => {
    const sdk = services(), onSaved = vi.fn();
    const logs = (['log', 'warn', 'error', 'info'] as const).map(method => vi.spyOn(console, method));
    await show(<SettingsCloud sdk={sdk} config={config} onSaved={onSaved} />);
    await edit(urlLabel, 'http://original.example/v1');
    await click(probe);
    expect(field(urlLabel).getAttribute('aria-invalid')).toBe('true');
    expect(sdk.testCloud).not.toHaveBeenCalled();
    await edit(urlLabel, config.cloud_base_url);
    await edit(modelLabel, ' ');
    await click(save);
    expect(field(modelLabel).getAttribute('aria-invalid')).toBe('true');
    expect(sdk.saveCloudProfile).not.toHaveBeenCalled();
    await edit(modelLabel, config.cloud_model_id);
    sdk.testCloud.mockResolvedValueOnce({ success: false, reachableOnly: false, elapsedMs: 1 })
      .mockResolvedValueOnce({ success: true, reachableOnly: false, elapsedMs: 1 })
      .mockRejectedValueOnce(new Error('sensitive-host-diagnostic'));
    await click(probe);
    expect(alertText()).toContain('连接测试未通过');
    await click(probe);
    expect(status()).toContain('连接测试通过');
    await click(probe);
    expect(alertText()).toContain('未能测试连接');
    sdk.saveCloudProfile.mockRejectedValue(new Error('sensitive-host-diagnostic'));
    await click(save);
    expect(alertText()).toContain('未能确认设置已保存');
    expect(host.innerHTML).not.toContain('sensitive-host-diagnostic');
    expect(logs.every(spy => !spy.mock.calls.length)).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('rejects a mismatched readback, and ignores a late save from a replaced SDK', async () => {
    const sdk = services(), next = services(), onSaved = vi.fn();
    await show(<SettingsCloud sdk={sdk} config={config} onSaved={onSaved} />);
    sdk.saveCloudProfile.mockResolvedValueOnce({ ...config, cloud_model_id: 'read-back-model', hasCloudApiKey: false });
    await click(save);
    expect(alertText()).toContain('未确认保存');
    expect(field(modelLabel).value).toBe('read-back-model');
    expect(field(keyLabel).value).toBe('');
    expect(onSaved).not.toHaveBeenCalled();
    const result = pending<VoiceInputConfig>();
    sdk.saveCloudProfile.mockReturnValue(result.promise);
    await edit(keyLabel, 'discard-this-input');
    await click(save);
    await show(<SettingsCloud sdk={next} config={config} onSaved={onSaved} />);
    expect(field(keyLabel).value).toBe('');
    await act(async () => result.resolve(config));
    expect(sdk.saveCloudProfile.mock.lastCall?.[1]?.aborted).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();
    expect(status()).toBeUndefined();
  });
});

const scan = '扫描工作区候选', manual = '添加术语', aliasLabel = '别名（可选，以逗号或顿号分隔）';
describe('SettingsVocabulary', () => {
  it('uses the list/add/delete receipts for aliases, allows retry, and confirms destructive removal', async () => {
    const sdk = services();
    sdk.listVocabulary.mockRejectedValueOnce(new Error('private-list-error'));
    await show(<SettingsVocabulary sdk={sdk} />);
    expect(alertText()).toContain('无法读取个人词库');
    expect(host.textContent).not.toContain('private-list-error');
    await click('重试读取词库');
    expect(host.textContent).toContain('词库暂无术语');
    expect(button(scan).disabled).toBe(true);
    expect(button(manual).disabled).toBe(true);
    await edit('术语', '  Flint  '); await edit(aliasLabel, '甲， 乙、甲, ');
    sdk.addVocabulary.mockRejectedValueOnce(new Error('private-add-error')).mockResolvedValueOnce({
      vocabulary: { ...empty, terms: [entry('Flint', ['甲', '乙'])] }, added: 1, merged: 0,
    });
    await click(manual);
    expect(alertText()).toContain('未能确认添加');
    expect(field('术语').value.trim()).toBe('Flint');
    await click(manual);
    expect(sdk.addVocabulary.mock.lastCall?.[0]).toEqual([{ term: 'Flint', aliases: ['甲', '乙'], source: 'manual' }]);
    expect(host.textContent).toContain('别名：甲、乙');
    expect(field('术语').value).toBe('');
    await click('删除 Flint'); await click('取消');
    expect(sdk.removeVocabulary).not.toHaveBeenCalled();
    await click('删除 Flint');
    sdk.removeVocabulary.mockRejectedValueOnce(new Error('private-remove-error')).mockResolvedValueOnce(empty);
    await click('确认删除');
    expect(alertText()).toContain('未能确认删除');
    expect(document.body.textContent).not.toContain('private-remove-error');
    await click('确认删除');
    expect(sdk.removeVocabulary.mock.lastCall?.[0]).toBe('Flint');
    expect(host.textContent).toContain('词库暂无术语');
    expect(status()).toContain('已删除');
  });

  it('previews unique new candidates; only explicit confirmation adds the checked terms', async () => {
    const sdk = services();
    sdk.listVocabulary.mockResolvedValue({ ...empty, terms: [entry('Existing')] });
    sdk.scanWorkspace.mockResolvedValue([' Existing ', 'One', 'One', 'Two', '']);
    await show(<SettingsVocabulary sdk={sdk} workspacePath="/work/A" />);
    await click(scan);
    expect(sdk.scanWorkspace.mock.calls[0]?.[0]).toBe('/work/A');
    const checks = [...host.querySelectorAll<HTMLElement>('[role=checkbox]')];
    expect(checks.map(el => el.getAttribute('aria-label'))).toEqual(['One', 'Two']);
    expect(button('确认添加所选候选（0）').disabled).toBe(true);
    await act(async () => checks[1]!.click());
    expect(sdk.addVocabulary).not.toHaveBeenCalled();
    sdk.addVocabulary.mockResolvedValue({ vocabulary: { ...empty, terms: [entry('Existing'), entry('Two')] }, added: 1, merged: 0 });
    await click('确认添加所选候选（1）');
    expect(sdk.addVocabulary).toHaveBeenCalledExactlyOnceWith([{ term: 'Two', source: 'workspace' }], expect.any(AbortSignal));
    expect(host.querySelector('ul')?.textContent).toContain('Two');
    expect(host.querySelector('ul')?.textContent).not.toContain('One');
    await click('放弃候选');
    expect(host.querySelector('[role=checkbox]')).toBeNull();
    expect(sdk.addVocabulary).toHaveBeenCalledOnce();
  });

  it('drops old scans even after an A → B → A workspace switch', async () => {
    const sdk = services(), a = pending<string[]>(), b = pending<string[]>();
    sdk.scanWorkspace.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise).mockResolvedValueOnce(['current']);
    const workspace = (path: string) => show(<SettingsVocabulary sdk={sdk} workspacePath={path} />);
    await workspace('/A'); await click(scan);
    await workspace('/B'); await click(scan);
    await workspace('/A'); await click(scan);
    await act(async () => { b.resolve(['stale-B']); a.resolve(['stale-A']); });
    expect(host.textContent).not.toContain('stale-');
    expect(host.querySelector('[role=checkbox]')?.getAttribute('aria-label')).toBe('current');
    expect(sdk.scanWorkspace.mock.calls.slice(0, 2).every(call => call[2]?.aborted)).toBe(true);
    expect(sdk.addVocabulary).not.toHaveBeenCalled();
  });

  it('does not project a previous SDK’s late mutation into the current vocabulary or clear its draft', async () => {
    const a = services(), b = services(), add = pending<Awaited<ReturnType<VoiceDomain['addVocabulary']>>>();
    a.addVocabulary.mockReturnValue(add.promise);
    await show(<SettingsVocabulary sdk={a} workspacePath="/active" />);
    await edit('术语', 'previous'); await click(manual);
    b.listVocabulary.mockResolvedValue({ ...empty, terms: [entry('current-list')] });
    await show(<SettingsVocabulary sdk={b} workspacePath="/active" />);
    await edit('术语', 'current draft');
    await act(async () => add.resolve({ vocabulary: { ...empty, terms: [entry('stale-list')] }, added: 1, merged: 0 }));
    expect(a.addVocabulary.mock.lastCall?.[1]?.aborted).toBe(true);
    expect(host.textContent).toContain('current-list');
    expect(host.textContent).not.toContain('stale-list');
    expect(field('术语').value).toBe('current draft');
    expect(status()).toBeUndefined();
  });
});
