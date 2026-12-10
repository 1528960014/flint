import { act } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { voiceDomain, type VoiceCatalogResponse, type VoiceDomain, type VoiceInputConfig,
  type VoicePreparationProgress, type VoicePreparationState } from '@/domains/desktop-surfaces/voice/settings';
import { click, find, focus, frames, input, mount, slot } from '@/ui/primitives/__tests__/harness';
import { VoiceSettingsPanel } from './VoiceSettingsPanel';

const initial: VoiceInputConfig = { enabled: false, provider: 'local', model_id: 'first', default_language: 'ja',
  correction_enabled: true, correction_model_id: 'editor', microphone_device_id: 'usb', shortcut_code: 'F3',
  max_recording_seconds: 42, download_source: 'mirror', cloud_base_url: 'https://asr.example.test',
  cloud_model_id: 'remote', hasCloudApiKey: false };

function prep(phase: VoicePreparationState['phase'], completedBytes = 0): VoicePreparationState {
  return { phase, completedBytes, totalBytes: 100 };
}
function directory(state = prep('unprepared')): VoiceCatalogResponse {
  return { supported: true, runtimeReady: true, maxAudioBytes: 1000, maxAudioSeconds: 300,
    models: ['first', 'second'].map((id, i) => ({ id, name: i ? 'Beta' : 'Alpha', description: id,
      downloadBytes: 100, engine: 'ASR', languages: ['zh'], recommended: !i, ramHint: '1 GiB',
      preparation: i ? prep('unprepared') : state })) };
}
function fixture() {
  let stored = { ...initial };
  const configs = new Set<() => void>();
  const events = new Set<(e: VoicePreparationProgress) => void>();
  const sdk = { ...voiceDomain,
    readConfig: vi.fn<VoiceDomain['readConfig']>(async () => ({ ...stored })),
    writePreference: vi.fn<VoiceDomain['writePreference']>(async (key, value) => { stored = { ...stored, [key]: value }; }),
    onConfigChanged: vi.fn<VoiceDomain['onConfigChanged']>(fn => { configs.add(fn); return () => { configs.delete(fn); }; }),
    getCatalog: vi.fn<VoiceDomain['getCatalog']>().mockResolvedValue(directory()),
    onPreparationProgress: vi.fn<VoiceDomain['onPreparationProgress']>(fn => { events.add(fn); return () => { events.delete(fn); }; }),
    cancelDownload: vi.fn<VoiceDomain['cancelDownload']>().mockResolvedValue(undefined),
    prepareModel: vi.fn<VoiceDomain['prepareModel']>().mockResolvedValue(prep('downloading')),
    removeModel: vi.fn<VoiceDomain['removeModel']>().mockResolvedValue(undefined),
    listVocabulary: vi.fn<VoiceDomain['listVocabulary']>().mockResolvedValue({ terms: [], maxTerms: 24 }),
  };
  return { sdk, configs, events, emit: (preparation: VoicePreparationState) =>
    act(async () => { events.forEach(fn => fn({ modelId: 'first', preparation })); }) };
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { resolve, promise };
}
const enumerate = vi.fn(async () => [{ kind: 'audioinput', deviceId: 'usb', label: 'USB mic' }]);
const originalMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
beforeAll(() => {
  // Run the real main-window verifier, including its immutable preload contract.
  Object.defineProperty(window, '__FLINT_DESKTOP_HOST__', { configurable: false, writable: false,
    value: { host: 'electron', protocolVersion: 1, window: { label: 'main', supportsNativeControls: true,
      listOpenWindows: vi.fn() }, transport: { emitTo: vi.fn(), emit: vi.fn(), invoke: vi.fn(), listen: vi.fn() } } });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { enumerateDevices: enumerate } });
});
afterEach(() => { window.history.replaceState({}, '', '/'); enumerate.mockClear(); });
afterAll(() => {
  if (originalMedia) Object.defineProperty(navigator, 'mediaDevices', originalMedia);
  else Reflect.deleteProperty(navigator, 'mediaDevices');
});

const named = (name: string) => find<HTMLButtonElement>('[aria-label="' + name + '"]');
function field<T extends HTMLInputElement | HTMLSelectElement>(label: string) {
  const owner = [...document.querySelectorAll('label')].find(node => node.firstChild?.textContent === label);
  if (!owner) throw new Error('Missing field: ' + label);
  return find<T>('input,select', owner);
}
async function select(label: string, value: string) {
  const node = field<HTMLSelectElement>(label);
  await act(async () => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
}
const modelState = () => slot('voice-model-state').textContent;
const models = () => slot('voice-settings-models');
const preferences = () => slot('voice-settings-preferences');

describe('VoiceSettingsPanel', () => {
  it('rejects a non-main surface before any settings, event or microphone access, even with an injected SDK', async () => {
    window.history.replaceState({}, '', '?openbitfunWindow=desktop-card&cardId=test');
    const { sdk } = fixture();
    await mount(<VoiceSettingsPanel sdk={sdk} />);
    expect(find('[role="alert"]').textContent).toContain('已验证的桌面主窗口');
    expect(sdk.readConfig).not.toHaveBeenCalled();
    expect(sdk.onConfigChanged).not.toHaveBeenCalled();
    expect(sdk.getCatalog).not.toHaveBeenCalled();
    expect(sdk.listVocabulary).not.toHaveBeenCalled();
    expect(enumerate).not.toHaveBeenCalled();
  });

  it('reads actual preferences, writes only the chosen leaf, and validates the recording limit before saving', async () => {
    const { sdk } = fixture();
    await mount(<VoiceSettingsPanel sdk={sdk} workspacePath="/project" />);
    expect(named('启用语音输入').getAttribute('aria-checked')).toBe('false');
    expect(field('默认识别语言').value).toBe('ja');
    expect(field('输入设备').value).toBe('usb');
    expect(field('下载来源').value).toBe('mirror');
    expect(field('本地识别模型').value).toBe('first');
    expect(slot('voice-settings-shortcut').textContent).toContain('F3');
    expect(field('纠错模型 ID').value).toBe('editor');
    expect(sdk.prepareModel).not.toHaveBeenCalled();
    const limit = field<HTMLInputElement>('最长录音时长（秒）');
    expect(limit.value).toBe('42');
    await input(limit, '301');
    const saveLimit = named('保存最长录音时长（秒）');
    expect(limit.getAttribute('aria-invalid')).toBe('true');
    expect(saveLimit.disabled).toBe(true);
    await click(saveLimit);
    expect(sdk.writePreference).not.toHaveBeenCalled();
    await input(limit, '75'); await click(saveLimit);
    await select('默认识别语言', 'en');
    await click(named('启用术语纠错'));
    await select('下载来源', 'official');
    await select('本地识别模型', 'second');
    await select('输入设备', '');
    expect(sdk.writePreference.mock.calls.map(([k, v]) => [k, v])).toEqual([
      ['max_recording_seconds', 75], ['default_language', 'en'], ['correction_enabled', false],
      ['download_source', 'official'], ['model_id', 'second'], ['microphone_device_id', ''],
    ]);
    expect(field('最长录音时长（秒）').value).toBe('75');
    expect(field('纠错模型 ID').disabled).toBe(true);
    expect(sdk.readConfig).toHaveBeenCalledTimes(7);
    expect(preferences().textContent).toContain('已回读确认');
    expect(sdk.prepareModel).not.toHaveBeenCalled();
  });

  it('does not flip on write acknowledgment, rejected writes or mismatched readback; retries a failed read', async () => {
    const { sdk } = fixture();
    const { host } = await mount(<VoiceSettingsPanel sdk={sdk} />);
    const toggle = named('启用语音输入');
    const readback = deferred<VoiceInputConfig>();
    sdk.writePreference.mockResolvedValueOnce(undefined);
    sdk.readConfig.mockReturnValueOnce(readback.promise);
    await click(toggle); await click(toggle);
    expect(sdk.writePreference).toHaveBeenCalledTimes(1);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(preferences().textContent).not.toContain('已回读确认');
    await act(async () => readback.resolve(initial));
    expect(find('[role="alert"]', preferences()).textContent).toContain('更改未获确认');
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    sdk.writePreference.mockRejectedValueOnce(new Error('private host detail'));
    await click(toggle);
    expect(find('[role="alert"]', preferences()).textContent).toContain('更改未获确认');
    expect(host.textContent).not.toContain('private host detail');

    sdk.readConfig.mockRejectedValueOnce(new Error('offline'));
    await click(toggle);
    expect(host.querySelector('[role="switch"]')).toBeNull();
    expect(find('[role="alert"]').textContent).toContain('无法读取当前语音配置');
    const retry = find<HTMLButtonElement>('button', slot('error-card-action'));
    expect(retry.textContent).toBe('重试');
    await click(retry);
    expect(named('启用语音输入').getAttribute('aria-checked')).toBe('true');
  });

  it('recovers a failed catalog and renders live download bytes; cancellation needs a matching catalog receipt', async () => {
    const { sdk, emit } = fixture();
    sdk.getCatalog.mockRejectedValueOnce(new Error('offline'));
    await mount(<VoiceSettingsPanel sdk={sdk} />);
    expect(find('[role="alert"]', models()).textContent).toContain('模型目录回读失败');
    await click(find('button', models()));
    expect(sdk.prepareModel).not.toHaveBeenCalled();
    sdk.getCatalog.mockResolvedValue(directory(prep('downloading', 5)));
    await click(named('下载「Alpha」'));
    expect(sdk.prepareModel).toHaveBeenCalledExactlyOnceWith('first', 'mirror', expect.any(AbortSignal));
    expect(modelState()).toBe('下载中');
    expect(models().textContent).toContain('目录回读：Alpha · 下载中');
    await emit(prep('downloading', 47));
    expect(find('[role="progressbar"]').getAttribute('aria-valuenow')).toBe('47');
    expect(models().textContent).toContain('47 B / 100 B');

    await click(named('取消下载「Alpha」'));
    expect(find('[role="alert"]', models()).textContent).toContain('操作未获确认');
    expect(modelState()).toBe('下载中');
    sdk.getCatalog.mockResolvedValue(directory(prep('cancelled', 47)));
    await click(named('取消下载「Alpha」'));
    expect(modelState()).toBe('已取消');
    expect(models().querySelector('[role="progressbar"]')).toBeNull();
    expect(sdk.cancelDownload).toHaveBeenCalledTimes(2);

    // Even a terminal event is not a claim the runtime and files are ready.
    sdk.getCatalog.mockResolvedValue(directory(prep('verifying', 100)));
    await emit(prep('ready', 100));
    expect(modelState()).toBe('校验中');
  });

  it('never marks a model ready from the start reply, including when the catalog read fails', async () => {
    const { sdk } = fixture();
    sdk.prepareModel.mockResolvedValue(prep('ready', 100));
    await mount(<VoiceSettingsPanel sdk={sdk} />);
    await click(named('下载「Alpha」'));
    expect(modelState()).toBe('未准备');
    expect(find('[role="alert"]', models()).textContent).toContain('操作未获确认');

    sdk.getCatalog.mockRejectedValueOnce(new Error('unavailable'));
    await click(named('下载「Alpha」'));
    expect(find('[role="alert"]', models()).textContent).toContain('上次读取的目录');
    expect(named('下载「Alpha」').disabled).toBe(true);
    expect(named('移除「Alpha」').disabled).toBe(true);
    sdk.getCatalog.mockResolvedValue(directory(prep('ready', 100)));
    await click(find('button', models()));
    expect(modelState()).toBe('已就绪');
    expect(named('移除「Alpha」').disabled).toBe(false);
  });

  it('preserves progress received during listing and cancels an active transfer before a delayed start reply', async () => {
    const { sdk, emit } = fixture();
    const first = deferred<VoiceCatalogResponse>(), start = deferred<VoicePreparationState>();
    sdk.getCatalog.mockReturnValueOnce(first.promise);
    await mount(<VoiceSettingsPanel sdk={sdk} />);
    await emit(prep('downloading', 33));
    await act(async () => first.resolve(directory()));
    expect(find('[role="progressbar"]').getAttribute('aria-valuenow')).toBe('33');

    sdk.getCatalog.mockResolvedValue(directory(prep('cancelled', 33)));
    await click(named('取消下载「Alpha」'));
    sdk.prepareModel.mockReturnValueOnce(start.promise);
    await click(named('下载「Alpha」'));
    await emit(prep('downloading', 42));
    expect(named('取消下载「Alpha」').disabled).toBe(false);
    sdk.getCatalog.mockResolvedValue(directory(prep('cancelled', 42)));
    await click(named('取消下载「Alpha」'));
    await act(async () => start.resolve(prep('ready', 100)));
    expect(modelState()).toBe('已取消');
    expect(models().textContent).toContain('目录回读：Alpha · 已取消');
    expect(sdk.getCatalog).toHaveBeenCalledTimes(3);
  });

  it('requires destructive confirmation; keeps the dialog open on a stale receipt and removes only after rereading', async () => {
    const { sdk } = fixture();
    sdk.getCatalog.mockResolvedValue(directory(prep('ready', 100)));
    await mount(<VoiceSettingsPanel sdk={sdk} />);
    const trigger = named('移除「Alpha」');
    await focus(trigger); await click(trigger); await frames();
    expect(find('[role="alertdialog"]').textContent).toContain('将删除此模型的本地文件');
    expect(document.activeElement).toBe(slot('alert-dialog-cancel'));
    await click(slot('alert-dialog-cancel')); await frames();
    expect(document.activeElement).toBe(trigger);
    expect(sdk.removeModel).not.toHaveBeenCalled();

    await click(trigger); await click(slot('alert-dialog-action'));
    expect(find('[role="alert"]', find('[role="alertdialog"]')).textContent).toContain('操作未获确认');
    expect(modelState()).toBe('已就绪');
    const readback = deferred<VoiceCatalogResponse>();
    sdk.getCatalog.mockReturnValueOnce(readback.promise);
    await click(slot('alert-dialog-action')); await click(slot('alert-dialog-action'));
    expect(find('[role="alertdialog"]').getAttribute('aria-busy')).toBe('true');
    expect(sdk.removeModel).toHaveBeenCalledTimes(2);
    expect(modelState()).toBe('已就绪');
    await act(async () => readback.resolve(directory()));
    await frames();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(modelState()).toBe('未准备');
    expect(named('移除「Alpha」').disabled).toBe(true);
    expect(named('下载「Alpha」').disabled).toBe(false);
  });

  it('discards stale reads and unsubscribes when the SDK changes or the panel unmounts', async () => {
    const old = fixture(), next = fixture();
    const view = await mount(<VoiceSettingsPanel sdk={old.sdk} />);
    const pending = deferred<VoiceInputConfig>();
    old.sdk.readConfig.mockReturnValueOnce(pending.promise);
    await act(async () => { old.configs.forEach(fn => fn()); });
    next.sdk.readConfig.mockResolvedValue({ ...initial, default_language: 'ko' });
    await view.render(<VoiceSettingsPanel sdk={next.sdk} />);
    expect(old.configs.size + old.events.size).toBe(0);
    expect(old.sdk.readConfig.mock.lastCall?.[0]?.aborted).toBe(true);
    await act(async () => pending.resolve(initial));
    expect(field('默认识别语言').value).toBe('ko');
    expect(next.configs.size).toBe(1);
    expect(next.events.size).toBe(1);
    await view.unmount();
    expect(next.configs.size + next.events.size).toBe(0);
  });
});
