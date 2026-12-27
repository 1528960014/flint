// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from '../../settingsStore';
import MediaPage from './MediaPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getSettingsAsync: vi.fn(),
  saveSettings: vi.fn(),
  getCatalog: vi.fn(),
  prepareModel: vi.fn(),
  cancelDownload: vi.fn(),
  removeModel: vi.fn(),
  testCloudConnection: vi.fn(),
  listVocabulary: vi.fn(),
  addVocabularyEntries: vi.fn(),
  removeVocabularyTerm: vi.fn(),
  scanWorkspaceTerms: vi.fn(),
  listModelsByConfig: vi.fn(),
  getConfig: vi.fn(),
}));

vi.mock('@/infrastructure/api', () => ({
  aiApi: { listModelsByConfig: mocks.listModelsByConfig },
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { getConfig: mocks.getConfig },
}));

vi.mock('@/infrastructure/config/services/AIExperienceConfigService', () => ({
  aiExperienceConfigService: {
    getSettingsAsync: mocks.getSettingsAsync,
    saveSettings: mocks.saveSettings,
  },
}));
vi.mock('@/infrastructure/api/service-api/VoiceInputAPI', () => ({
  voiceInputAPI: {
    getCatalog: mocks.getCatalog,
    prepareModel: mocks.prepareModel,
    cancelDownload: mocks.cancelDownload,
    removeModel: mocks.removeModel,
    testCloudConnection: mocks.testCloudConnection,
    listVocabulary: mocks.listVocabulary,
    addVocabularyEntries: mocks.addVocabularyEntries,
    removeVocabularyTerm: mocks.removeVocabularyTerm,
    scanWorkspaceTerms: mocks.scanWorkspaceTerms,
  },
}));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({ currentWorkspace: { rootPath: '/repo/flint' }, openedWorkspacesList: [] }),
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({
  confirmDanger: vi.fn(async () => true),
}));
vi.mock('@/infrastructure/config/components/image-generation/useImageGenerationSettings', () => ({
  useImageGenerationSettings: () => ({}),
}));
vi.mock('@/infrastructure/config/components/image-generation/ImageGenerationSection', () => ({
  ImageGenerationAcquisitionRow: () => <div data-testid="img-acq" />,
  ImageGenerationDefaultSlot: () => <div data-testid="img-slot" />,
  ImageGenerationDialogs: () => null,
}));
vi.mock('@/infrastructure/config/components/common', () => ({
  ConfigLoadingState: ({ label }: { label: string }) => <div>{label}</div>,
  ConfigRetryState: ({ message, retryLabel, onRetry }: { message: string; retryLabel: string; onRetry: () => void }) => (
    <button type="button" onClick={onRetry}>{message} {retryLabel}</button>
  ),
}));
vi.mock('@/flow_chat/features/voiceInput/shortcutGesture', () => ({
  formatVoiceShortcutLabel: (code: string) => code || '',
  setVoiceShortcutCaptureActive: vi.fn(),
}));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }) };
});
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Button: ({ children, onClick, disabled, 'aria-pressed': pressed, 'data-testid': testId }: React.ComponentProps<'button'> & { 'data-testid'?: string }) => (
      <button type="button" data-testid={testId} disabled={disabled} aria-pressed={pressed} onClick={onClick}>{children}</button>
    ),
    IconButton: ({ onClick, onMouseDown, 'aria-label': label }: React.ComponentProps<'button'>) => (
      <button type="button" aria-label={label} onMouseDown={onMouseDown} onClick={onClick}>x</button>
    ),
    Input: ({ size: _s, hideNativePasswordReveal: _h, ...props }: React.ComponentProps<'input'> & { hideNativePasswordReveal?: boolean }) => <input {...props} />,
    Select: ({ options = [], value, onValueChange, 'aria-label': label, disabled }: {
      options: Array<{ value: string; label: string }>;
      value: string;
      onValueChange?: (val: string) => void;
      'aria-label'?: string;
      disabled?: boolean;
    }) => (
      <select aria-label={label} value={value} disabled={disabled} onChange={e => onValueChange?.(e.target.value)}>
        {options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      </select>
    ),
    Switch: ({ checked, onChange, 'aria-label': label, disabled }: React.ComponentProps<'input'>) => (
      <input type="checkbox" role="switch" aria-label={label} checked={Boolean(checked)} disabled={disabled} onChange={onChange} />
    ),
    StatusPill: ({ children }: PropsWithChildren) => <span data-pill>{children}</span>,
    Tooltip: wrap,
  };
});

async function flush() {
  for (let i = 0; i < 4; i += 1) await act(async () => { await Promise.resolve(); });
}

describe('Settings v2 MediaPage redesign', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.getState().openDestination({ pageId: 'ai.media' }, 'instant', { hub: false });
    mocks.getSettingsAsync.mockResolvedValue({
      voice_input: {
        enabled: true,
        provider: 'local',
        model_id: 'sensevoice-small-int8',
        default_language: 'auto',
        max_recording_seconds: 60,
        microphone_device_id: '',
        download_source: 'auto',
        shortcut_code: 'ControlRight',
        cloud_base_url: 'https://generativelanguage.googleapis.com',
        cloud_api_key: '',
        cloud_model_id: 'gemini-flash-lite-latest',
        correction_enabled: true,
      },
    });
    mocks.saveSettings.mockResolvedValue(undefined);
    mocks.getCatalog.mockResolvedValue({
      supported: true,
      models: [
        {
          id: 'sensevoice-small-int8',
          name: 'SenseVoice Small INT8',
          description: 'Fast CJK/EN offline model',
          recommended: true,
          downloadBytes: 230 * 1024 * 1024,
          ramHint: '450 MB',
          preparation: { phase: 'downloading', completedBytes: 115 * 1024 * 1024, totalBytes: 230 * 1024 * 1024, source: 'hf-mirror', resource: 'model.onnx' },
        },
        {
          id: 'whisper-small',
          name: 'Whisper Small',
          description: 'Multilingual fallback',
          recommended: false,
          downloadBytes: 480 * 1024 * 1024,
          ramHint: '900 MB',
          preparation: { phase: 'ready', completedBytes: 480 * 1024 * 1024, totalBytes: 480 * 1024 * 1024 },
        },
      ],
    });
    mocks.listVocabulary.mockResolvedValue({
      terms: [{ term: 'Tauri', aliases: ['塔瑞'], source: 'manual' }],
    });
    mocks.addVocabularyEntries.mockImplementation(async (entries: Array<{ term: string; aliases: string[]; source: string }>) => ({
      added: 1,
      vocabulary: { terms: [{ term: 'Tauri', aliases: ['塔瑞'], source: 'manual' }, ...entries] },
    }));
    mocks.removeVocabularyTerm.mockResolvedValue({ terms: [] });
    mocks.testCloudConnection.mockResolvedValue({ success: true, message: 'OK', elapsedMs: 128 });
    mocks.listModelsByConfig.mockResolvedValue([
      { id: 'gpt-4o-mini' },
      { id: 'gemini-2.5-flash' },
    ]);
    mocks.getConfig.mockResolvedValue([
      { id: 'm1', name: 'Google - gemini-2.5', provider: 'gemini', base_url: 'https://proxy.example.com', api_key: 'AIza-test-key' },
    ]);
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('renders 3 top-level cards with dynamic local model progress drill row', async () => {
    await act(async () => { root.render(<MediaPage navigationRequestId={1} />); });
    await flush();
    expect(host.querySelectorAll('.sv-group')).toHaveLength(3);
    expect(host.querySelector('[data-setting-row="media.voice"]')).toBeTruthy();
    expect(host.querySelector('[data-setting-row="media.engine"]')).toBeTruthy();
    expect(host.querySelector('[data-drill="media.voiceModels"]')?.textContent).toContain('下载中 50%');
    expect(host.querySelector('[data-drill="media.vocabulary"]')?.textContent).toContain('1');
    expect(host.querySelector('#settings-section-image-generation [data-testid="img-acq"]')).toBeTruthy();
  });

  it('drills into voice-models subpage and pops back on Escape', async () => {
    await act(async () => { root.render(<MediaPage navigationRequestId={1} />); });
    await flush();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-drill="media.voiceModels"]')!.click();
    });
    await flush();
    expect(host.querySelector('[data-testid="voice-models-subpage"]')).toBeTruthy();
    expect(host.querySelector('.sv-card .sv-card')).toBeNull();
    expect(host.querySelector('[data-voice-model="sensevoice-small-int8"]')?.textContent).toContain('50%');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-settings-back]')!.click();
    });
    await flush();
    expect(host.querySelector('[data-testid="media-settings-v2"]')).toBeTruthy();
  });

  it('switches to gemini engine, drills into voice-cloud, and runs connectivity test', async () => {
    await act(async () => { root.render(<MediaPage navigationRequestId={1} />); });
    await flush();
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="识别引擎"]')!;
    await act(async () => {
      select.value = 'gemini';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(mocks.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      voice_input: expect.objectContaining({ provider: 'gemini' }),
    }));
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-drill="media.voiceCloud"]')!.click();
    });
    await flush();
    expect(host.querySelector('[data-testid="voice-cloud-subpage"]')).toBeTruthy();
    const testBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('测试连通'))!;
    await act(async () => { testBtn.click(); });
    await flush();
    expect(mocks.testCloudConnection).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('128 ms');
  });

  it('drills into voice-vocabulary and supports adding & removing terms', async () => {
    await act(async () => { root.render(<MediaPage navigationRequestId={1} />); });
    await flush();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-drill="media.vocabulary"]')!.click();
    });
    await flush();
    expect(host.querySelector('[data-testid="voice-vocabulary-subpage"]')).toBeTruthy();
    const termInput = host.querySelector<HTMLInputElement>('input[aria-label*="术语，如"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(termInput, 'sherpa-onnx');
      termInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const addBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '添加')!;
    await act(async () => { addBtn.click(); });
    await flush();
    expect(mocks.addVocabularyEntries).toHaveBeenCalledWith([{ term: 'sherpa-onnx', aliases: [], source: 'manual' }]);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="移除 Tauri"]')!.click();
    });
    await flush();
    expect(mocks.removeVocabularyTerm).toHaveBeenCalledWith('Tauri');
  });

  it('renders error+retry states when catalog or vocabulary fails instead of empty states', async () => {
    mocks.getCatalog.mockRejectedValueOnce(new Error('catalog down'));
    mocks.listVocabulary.mockRejectedValueOnce(new Error('vocab down'));
    await act(async () => { root.render(<MediaPage navigationRequestId={1} />); });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="media.voiceModels"]')!.click(); });
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('读取本地模型目录失败');

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-settings-back]')!.click(); });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="media.vocabulary"]')!.click(); });
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('读取个人词库失败');
  });

  it('reuses existing provider credentials, fetches & ranks remote models, picks one, and surfaces fetch failures inline', async () => {
    await act(async () => { root.render(<MediaPage navigationRequestId={1} />); });
    await flush();
    expect(host.querySelector('#settings-section-image-generation [data-testid="image-service-add"]')).toBeTruthy();

    const engineSelect = host.querySelector<HTMLSelectElement>('select[aria-label="识别引擎"]')!;
    await act(async () => {
      engineSelect.value = 'gemini';
      engineSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="media.voiceCloud"]')!.click(); });
    await flush();

    const importSelect = host.querySelector<HTMLSelectElement>('select[aria-label="从已有供应商填入凭据"]')!;
    await act(async () => {
      importSelect.value = 'https://proxy.example.com';
      importSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(mocks.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      voice_input: expect.objectContaining({
        gemini_base_url: 'https://proxy.example.com',
        gemini_api_key: 'AIza-test-key',
      }),
    }));
    expect(mocks.saveSettings).not.toHaveBeenCalledWith(expect.objectContaining({
      voice_input: expect.objectContaining({ cloud_api_key: 'AIza-test-key' }),
    }));

    const fetchBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '获取模型')!;
    await act(async () => { fetchBtn.click(); });
    await flush();
    expect(mocks.listModelsByConfig).toHaveBeenCalledWith({
      base_url: 'https://proxy.example.com',
      api_key: 'AIza-test-key',
      provider: 'gemini',
    });
    const chips = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="voice-remote-models"] button'));
    expect(chips.map(b => b.textContent)).toEqual(['gemini-2.5-flash', 'gpt-4o-mini']);
    await act(async () => { chips[0].click(); });
    await flush();
    expect(mocks.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      voice_input: expect.objectContaining({ gemini_model_id: 'gemini-2.5-flash' }),
    }));

    mocks.listModelsByConfig.mockRejectedValueOnce(new Error('network boom'));
    await act(async () => { fetchBtn.click(); });
    await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('network boom');
  });

  it('lists Aliyun Bailian Qwen3-ASR Flash first in cloud presets, applies it, and normalizes /chat/completions when fetching models', async () => {
    mocks.getSettingsAsync.mockResolvedValueOnce({
      voice_input: {
        enabled: true,
        provider: 'cloud',
        model_id: 'sensevoice-small-int8',
        default_language: 'auto',
        max_recording_seconds: 60,
        microphone_device_id: '',
        download_source: 'auto',
        shortcut_code: 'ControlRight',
        cloud_base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        cloud_api_key: 'sk-bailian',
        cloud_model_id: 'qwen3-asr-flash',
        correction_enabled: true,
      },
    });
    mocks.listModelsByConfig.mockResolvedValueOnce([
      { id: 'qwen-plus' },
      { id: 'qwen3-asr-flash' },
    ]);

    await act(async () => { root.render(<MediaPage navigationRequestId={1} />); });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="media.voiceCloud"]')!.click(); });
    await flush();

    const presetButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('.sv-voice-presets button'));
    expect(presetButtons[0]?.textContent).toContain('Bailian');
    expect(presetButtons[0]?.textContent).toContain('Qwen3-ASR Flash');
    expect(host.textContent).toContain('compatible-mode');
    expect(host.textContent).toContain('qwen3-asr-flash');

    await act(async () => { presetButtons[0].click(); });
    await flush();
    expect(mocks.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      voice_input: expect.objectContaining({
        cloud_base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        cloud_model_id: 'qwen3-asr-flash',
      }),
    }));

    const fetchBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '获取模型')!;
    await act(async () => { fetchBtn.click(); });
    await flush();
    expect(mocks.listModelsByConfig).toHaveBeenCalledWith({
      base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      api_key: 'sk-bailian',
      provider: 'openai',
    });
    const chips = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="voice-remote-models"] button'));
    expect(chips.map(b => b.textContent)).toEqual(['qwen3-asr-flash', 'qwen-plus']);
  });

  it('uses freshly typed API key & URL immediately for fetch/test without stale blur races, keeps key across preset click, and supports reveal/clear', async () => {
    mocks.getSettingsAsync.mockResolvedValueOnce({
      voice_input: {
        enabled: true,
        provider: 'cloud',
        model_id: 'sensevoice-small-int8',
        default_language: 'auto',
        max_recording_seconds: 60,
        microphone_device_id: '',
        download_source: 'auto',
        shortcut_code: 'ControlRight',
        cloud_base_url: 'https://api.siliconflow.cn/v1',
        cloud_api_key: 'old-stale-key',
        cloud_model_id: 'gemini-3.5-flash-lite',
        correction_enabled: true,
      },
    });
    mocks.listModelsByConfig.mockResolvedValueOnce([{ id: 'qwen3-asr-flash' }]);

    await act(async () => { root.render(<MediaPage navigationRequestId={1} />); });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-drill="media.voiceCloud"]')!.click(); });
    await flush();

    const setInput = (input: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };

    const keyInput = host.querySelector<HTMLInputElement>('input[aria-label="API Key"]')!;
    const urlInput = host.querySelector<HTMLInputElement>('input[aria-label="API Base URL"]')!;
    const modelInput = host.querySelector<HTMLInputElement>('input[aria-label="云端模型 ID"]')!;

    // Toggle API key visibility
    expect(keyInput.type).toBe('password');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="显示密钥"]')!.click();
    });
    expect(keyInput.type).toBe('text');

    // Type new Bailian key + custom workspace URL, then click Fetch Models immediately without blurring first
    await act(async () => {
      setInput(keyInput, 'sk-ws-fresh-bailian-key');
      setInput(urlInput, 'https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    });
    const fetchBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '获取模型')!;
    await act(async () => { fetchBtn.click(); });
    await flush();

    expect(mocks.listModelsByConfig).toHaveBeenCalledWith({
      base_url: 'https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      api_key: 'sk-ws-fresh-bailian-key',
      provider: 'openai',
    });
    expect(mocks.saveSettings).toHaveBeenCalledWith({
      voice_input: expect.objectContaining({
        cloud_api_key: 'sk-ws-fresh-bailian-key',
        cloud_base_url: 'https://llm-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      }),
    });

    // Clicking Bailian preset updates Base URL & Model ID inputs immediately without wiping API key
    const presetButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('.sv-voice-presets button'));
    await act(async () => { presetButtons[0].click(); });
    await flush();
    expect(urlInput.value).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1');
    expect(modelInput.value).toBe('qwen3-asr-flash');
    expect(keyInput.value).toBe('sk-ws-fresh-bailian-key');

    // Test connection uses live values even before blur
    await act(async () => {
      setInput(urlInput, 'https://llm-live.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    });
    const testBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('测试连通'))!;
    await act(async () => { testBtn.click(); });
    await flush();
    expect(mocks.testCloudConnection).toHaveBeenCalledWith(
      'https://llm-live.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      'sk-ws-fresh-bailian-key',
      { provider: 'cloud', modelId: 'qwen3-asr-flash' },
    );

    // Clear key button empties key immediately
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="清空密钥"]')!.click();
    });
    await flush();
    expect(keyInput.value).toBe('');
    expect(mocks.saveSettings).toHaveBeenCalledWith({
      voice_input: { cloud_api_key: '' },
    });
  });
});
