import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Input, NumberInput, Select, Switch } from '@openbitfun/ui';
import {
  voiceInputAPI,
  type VoiceCatalogResponse,
  type VoiceLocalModelStatus,
  type VoiceVocabularyEntry,
} from '@/infrastructure/api/service-api/VoiceInputAPI';
import {
  ConfigLoadingState,
  ConfigPageRow,
  ConfigPageSection,
  ConfigRetryState,
} from '@/infrastructure/config/components/common';
import { aiExperienceConfigService } from '@/infrastructure/config/services/AIExperienceConfigService';
import type { VoiceInputSettings } from '@/infrastructure/config/types';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import {
  formatVoiceShortcutLabel,
  setVoiceShortcutCaptureActive,
} from '@/flow_chat/features/voiceInput/shortcutGesture';
import './VoiceInputSettingsSection.scss';

const log = createLogger('VoiceInputSettingsSection');

const DEFAULT_VOICE_INPUT: Required<VoiceInputSettings> = {
  enabled: true,
  provider: 'local',
  model_id: 'sensevoice-small-int8',
  default_language: 'auto',
  max_recording_seconds: 60,
  microphone_device_id: '',
  download_source: 'auto',
  shortcut_code: 'ControlRight',
  cloud_base_url: 'https://api.siliconflow.cn/v1',
  cloud_api_key: '',
  cloud_model_id: 'FunAudioLLM/SenseVoiceSmall',
  gemini_base_url: 'https://generativelanguage.googleapis.com',
  gemini_api_key: '',
  gemini_model_id: 'gemini-flash-lite-latest',
  correction_enabled: true,
  correction_model_id: '',
};

const GEMINI_PRESETS = [
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash Lite（极速 <1s）',
    baseUrl: 'https://generativelanguage.googleapis.com',
    modelId: 'gemini-3.5-flash-lite',
  },
  {
    id: 'gemini-flash-lite-latest',
    label: 'Gemini Flash-Lite Latest（推荐）',
    baseUrl: 'https://generativelanguage.googleapis.com',
    modelId: 'gemini-flash-lite-latest',
  },
  {
    id: 'gemini-flash-latest',
    label: 'Gemini Flash Latest（高精）',
    baseUrl: 'https://generativelanguage.googleapis.com',
    modelId: 'gemini-flash-latest',
  },
];

const CLOUD_PRESETS = [
  {
    id: 'aliyun-bailian',
    label: '阿里云百炼 · Qwen3-ASR Flash',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelId: 'qwen3-asr-flash',
  },
  {
    id: 'siliconflow',
    label: '硅基流动 · SenseVoice',
    baseUrl: 'https://api.siliconflow.cn/v1',
    modelId: 'FunAudioLLM/SenseVoiceSmall',
  },
  {
    id: 'groq',
    label: 'Groq · Whisper v3 Turbo',
    baseUrl: 'https://api.groq.com/openai/v1',
    modelId: 'whisper-large-v3-turbo',
  },
  {
    id: 'openai',
    label: 'OpenAI · gpt-4o-mini-transcribe',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-4o-mini-transcribe',
  },
];

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function normalizeShortcutEvent(event: KeyboardEvent): string | null {
  if (event.code === 'Escape') return null;
  if (
    event.code === 'ControlRight'
    || event.code === 'ControlLeft'
    || event.code === 'AltRight'
    || event.code === 'AltLeft'
    || event.code === 'MetaRight'
    || event.code === 'MetaLeft'
  ) {
    return event.code;
  }
  const mods: string[] = [];
  if (event.ctrlKey) mods.push('Ctrl');
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  if (event.metaKey) mods.push('Meta');
  if (event.code === 'ShiftLeft' || event.code === 'ShiftRight') return null;
  return mods.length > 0 ? `${mods.join('+')}+${event.code}` : event.code;
}

export const VoiceInputSettingsSection: React.FC = () => {
  const notification = useNotification();
  const { t: tCommon } = useI18n('common');
  const { t: tErrors } = useI18n('errors');
  const { currentWorkspace, openedWorkspacesList } = useWorkspaceContext();

  const [config, setConfig] = useState<Required<VoiceInputSettings>>(DEFAULT_VOICE_INPUT);
  const [readState, setReadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const readId = useRef(0);
  const saveInFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [catalog, setCatalog] = useState<VoiceCatalogResponse | null>(null);
  const [devices, setDevices] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [testingCloud, setTestingCloud] = useState(false);
  const [capturingShortcut, setCapturingShortcut] = useState(false);

  const [vocabTerms, setVocabTerms] = useState<VoiceVocabularyEntry[]>([]);
  const [newTerm, setNewTerm] = useState('');
  const [newAliases, setNewAliases] = useState('');
  const [scanningWorkspace, setScanningWorkspace] = useState(false);

  const refreshCatalog = useCallback(async () => {
    try {
      const next = await voiceInputAPI.getCatalog();
      setCatalog(next);
    } catch (error) {
      log.warn('Failed to fetch voice catalog', error);
    }
  }, []);

  const refreshVocabulary = useCallback(async () => {
    try {
      const snap = await voiceInputAPI.listVocabulary();
      setVocabTerms(snap.terms);
    } catch (error) {
      log.warn('Failed to load voice vocabulary', error);
    }
  }, []);

  const readConfig = useCallback(async (forceRefresh: boolean) => {
    const id = ++readId.current;
    const scope = getActiveSurfaceScope();
    try {
      const exp = await aiExperienceConfigService.getSettingsAsync({ forceRefresh, requireLoaded: true });
      if (id !== readId.current || !scope.isCurrent()) return;
      setConfig({ ...DEFAULT_VOICE_INPUT, ...exp.voice_input });
      setReadState('ready');
    } catch (error) {
      if (id !== readId.current || !scope.isCurrent()) return;
      log.warn('Failed to load voice input config', error);
      setReadState('error');
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      await readConfig(false);
      if (active) {
        await Promise.all([refreshCatalog(), refreshVocabulary()]);
      }
      if (active && typeof navigator !== 'undefined' && navigator.mediaDevices?.enumerateDevices) {
        try {
          const all = await navigator.mediaDevices.enumerateDevices();
          const mics = all
            .filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')
            .map((d, idx) => ({
              deviceId: d.deviceId,
              label: d.label || `麦克风 ${idx + 1}`,
            }));
          if (active) setDevices(mics);
        } catch {
          // Ignore device enumeration errors prior to mic permission.
        }
      }
    })();
    return () => {
      active = false;
      readId.current += 1;
    };
  }, [readConfig, refreshCatalog, refreshVocabulary]);

  const hasActiveDownload = useMemo(() => {
    return Boolean(
      catalog?.models.some(
        m => m.preparation.phase === 'downloading' || m.preparation.phase === 'verifying',
      ),
    );
  }, [catalog]);

  useEffect(() => {
    if (!hasActiveDownload) return;
    const timer = setInterval(() => {
      void refreshCatalog();
    }, 500);
    return () => clearInterval(timer);
  }, [hasActiveDownload, refreshCatalog]);

  const updateConfig = useCallback(async (patch: Partial<VoiceInputSettings>, silent = false) => {
    if (saveInFlight.current || readState !== 'ready') return;
    const id = readId.current;
    const scope = getActiveSurfaceScope();
    saveInFlight.current = true;
    const next: Required<VoiceInputSettings> = {
      ...config,
      ...patch,
      max_recording_seconds: clampInt(
        Number(patch.max_recording_seconds ?? config.max_recording_seconds),
        10,
        300,
      ),
    };
    setConfig(next);
    setSaving(true);
    try {
      await aiExperienceConfigService.saveSettings({ voice_input: patch });
      if (!silent && id === readId.current && scope.isCurrent()) {
        notification.success('已保存语音输入设置');
      }
    } catch (error) {
      if (id !== readId.current || !scope.isCurrent()) return;
      log.error('Failed to save voice_input config', error);
      notification.error('保存语音输入设置失败');
      // A preset writes several fields; a failed save can still have persisted some of them.
      await readConfig(true);
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }, [config, notification, readConfig, readState]);

  useEffect(() => {
    if (!capturingShortcut) return;
    setVoiceShortcutCaptureActive(true);
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const captured = normalizeShortcutEvent(event);
      setCapturingShortcut(false);
      if (captured) {
        void updateConfig({ shortcut_code: captured });
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      setVoiceShortcutCaptureActive(false);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [capturingShortcut, updateConfig]);

  const handlePrepareModel = useCallback(async (model: VoiceLocalModelStatus) => {
    try {
      await voiceInputAPI.prepareModel(model.id, config.download_source);
      await refreshCatalog();
      notification.info(`开始准备本地模型 ${model.name}`);
    } catch (error) {
      log.error('Failed to start voice model preparation', error);
      notification.error(`启动模型下载失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }, [config.download_source, notification, refreshCatalog]);

  const handleCancelDownload = useCallback(async (modelId: string) => {
    try {
      await voiceInputAPI.cancelDownload(modelId);
      await refreshCatalog();
      notification.info('已暂停下载（已保留断点）');
    } catch (error) {
      log.warn('Failed to cancel voice model download', error);
    }
  }, [notification, refreshCatalog]);

  const handleRemoveModel = useCallback(async (model: VoiceLocalModelStatus) => {
    try {
      await voiceInputAPI.removeModel(model.id);
      await refreshCatalog();
      notification.success(`已删除本地模型 ${model.name}`);
    } catch (error) {
      log.error('Failed to remove voice model', error);
      notification.error('删除模型失败');
    }
  }, [notification, refreshCatalog]);

  const handleTestCloud = useCallback(async () => {
    setTestingCloud(true);
    try {
      const res = await voiceInputAPI.testCloudConnection(
        config.cloud_base_url,
        config.cloud_api_key,
        { provider: config.provider, modelId: config.cloud_model_id },
      );
      if (res.success) {
        notification.success(`${res.message}（${res.elapsedMs}ms）`);
      } else {
        notification.error(res.message);
      }
    } catch (error) {
      notification.error(`接口测试失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setTestingCloud(false);
    }
  }, [config.cloud_api_key, config.cloud_base_url, config.cloud_model_id, config.provider, notification]);

  const handleAddVocab = useCallback(async () => {
    const term = newTerm.trim();
    if (!term) return;
    const aliases = newAliases
      .split(/[,，、/]/)
      .map(s => s.trim())
      .filter(Boolean);
    try {
      const res = await voiceInputAPI.addVocabularyEntries([{ term, aliases, source: 'manual' }]);
      setVocabTerms(res.vocabulary.terms);
      setNewTerm('');
      setNewAliases('');
      notification.success(res.added > 0 ? `已添加术语「${term}」` : `已合并到已有术语「${term}」`);
    } catch (error) {
      log.error('Failed to add vocabulary entry', error);
      notification.error('添加术语失败');
    }
  }, [newAliases, newTerm, notification]);

  const handleRemoveVocab = useCallback(async (term: string) => {
    try {
      const snap = await voiceInputAPI.removeVocabularyTerm(term);
      setVocabTerms(snap.terms);
    } catch (error) {
      log.warn('Failed to remove vocabulary term', error);
    }
  }, []);

  const handleScanWorkspace = useCallback(async () => {
    const wsPath = currentWorkspace?.rootPath || openedWorkspacesList[0]?.rootPath;
    if (!wsPath) {
      notification.warning('当前没有打开的本地工作区');
      return;
    }
    setScanningWorkspace(true);
    try {
      const candidates = await voiceInputAPI.scanWorkspaceTerms(wsPath, 20);
      if (candidates.length === 0) {
        notification.info('未在当前工作区发现新的项目术语');
        return;
      }
      const res = await voiceInputAPI.addVocabularyEntries(
        candidates.map(term => ({ term, aliases: [], source: 'workspace' })),
      );
      setVocabTerms(res.vocabulary.terms);
      notification.success(
        res.added > 0
          ? `已从当前工作区导入 ${res.added} 个项目术语`
          : '工作区高频术语均已在词库中',
      );
    } catch (error) {
      log.error('Workspace vocabulary scan failed', error);
      notification.error('提取工作区术语失败');
    } finally {
      setScanningWorkspace(false);
    }
  }, [currentWorkspace?.rootPath, notification, openedWorkspacesList]);

  const activeProvider = config.provider === 'gemini'
    ? 'gemini'
    : config.provider === 'cloud'
      ? 'cloud'
      : 'local';

  const handleProviderChange = useCallback((next: string) => {
    if (next === 'gemini') {
      const isDefaultOpenAi = !config.cloud_base_url
        || config.cloud_base_url.includes('siliconflow')
        || config.cloud_base_url.includes('groq.com')
        || config.cloud_base_url.includes('api.openai.com')
        || config.cloud_base_url.includes('dashscope')
        || config.cloud_base_url.includes('maas.aliyuncs.com');
      const isNonGeminiModel = !config.cloud_model_id || !config.cloud_model_id.includes('gemini');
      void updateConfig({
        provider: 'gemini',
        ...(isDefaultOpenAi ? { cloud_base_url: 'https://generativelanguage.googleapis.com' } : {}),
        ...(isNonGeminiModel ? { cloud_model_id: 'gemini-flash-lite-latest' } : {}),
      });
      return;
    }
    if (next === 'cloud') {
      const isGeminiUrl = config.cloud_base_url.includes('generativelanguage.googleapis.com');
      const isGeminiModel = config.cloud_model_id.includes('gemini');
      void updateConfig({
        provider: 'cloud',
        ...(isGeminiUrl ? { cloud_base_url: 'https://api.siliconflow.cn/v1' } : {}),
        ...(isGeminiModel ? { cloud_model_id: 'FunAudioLLM/SenseVoiceSmall' } : {}),
      });
      return;
    }
    void updateConfig({ provider: 'local' });
  }, [config.cloud_base_url, config.cloud_model_id, updateConfig]);

  const title = '语音输入（STT）';
  if (readState !== 'ready') {
    return (
      <div
        data-openbitfun-component="voice-input-settings"
        data-openbitfun-part="root"
      >
        <ConfigPageSection title={title}>
          {readState === 'loading' ? <ConfigLoadingState label={tCommon('status.loading')} /> : (
            <ConfigRetryState
              message={tErrors('config.loadError')}
              retryLabel={tCommon('actions.retry')}
              onRetry={() => {
                setReadState('loading');
                void readConfig(true);
              }}
            />
          )}
        </ConfigPageSection>
      </div>
    );
  }

  return (
    <div
      data-openbitfun-component="voice-input-settings"
      data-openbitfun-part="root"
    >
      <ConfigPageSection
        title={title}
        description="支持本地离线 sherpa-onnx、Google Gemini 多模态直传（一步识别+纠错）与 OpenAI 兼容云端识别"
      >
      <ConfigPageRow label="启用语音输入" description="在输入框右下角显示麦克风按钮并启用快捷键听写" align="center">
        <Switch
          checked={config.enabled}
          disabled={saving}
          onChange={event => void updateConfig({ enabled: event.target.checked })}
        />
      </ConfigPageRow>

      {config.enabled ? (
        <>
          <ConfigPageRow label="识别引擎" align="center">
            <Select
              size="sm"
              value={activeProvider}
              disabled={saving}
              options={[
                { value: 'local', label: '本地离线（sherpa-onnx）' },
                { value: 'gemini', label: 'Google Gemini（AI Studio / 反代 · 一步识别+纠错）' },
                { value: 'cloud', label: '云端 STT（OpenAI 兼容 API）' },
              ]}
              onValueChange={(val) => {
                const next = String(Array.isArray(val) ? val[0] : val);
                handleProviderChange(next);
              }}
            />
          </ConfigPageRow>

          {activeProvider === 'local' ? (
            <>
              <ConfigPageRow
                label="模型下载源"
                description="自动模式会优先国内镜像并自动回退官方源，支持断点续传与 SHA-256 校验"
                align="center"
              >
                <Select
                  size="sm"
                  value={config.download_source || 'auto'}
                  disabled={saving}
                  options={[
                    { value: 'auto', label: '自动回退（hf-mirror / 官方）' },
                    { value: 'mirror', label: '国内镜像（hf-mirror.com）' },
                    { value: 'official', label: 'Hugging Face 官方' },
                  ]}
                  onValueChange={(val) =>
                    void updateConfig({ download_source: String(Array.isArray(val) ? val[0] : val) })
                  }
                />
              </ConfigPageRow>

              <div className="flint-voice-settings__models" data-openbitfun-component="voice-input-settings" data-openbitfun-part="models">
                {(catalog?.models ?? []).map((model) => {
                  const isSelected = config.model_id === model.id;
                  const prep = model.preparation;
                  const pct = prep.totalBytes > 0
                    ? Math.min(100, Math.round((prep.completedBytes / prep.totalBytes) * 100))
                    : 0;
                  const isBusy = prep.phase === 'downloading' || prep.phase === 'verifying';

                  return (
                    <div
                      key={model.id}
                      className={`flint-voice-model-card ${isSelected ? 'flint-voice-model-card--selected' : ''}`}
                    >
                      <div className="flint-voice-model-card__top" data-openbitfun-component="voice-input-settings" data-openbitfun-part="modelCard">
                        <div className="flint-voice-model-card__info">
                          <div className="flint-voice-model-card__title">
                            <span>{model.name}</span>
                            {model.recommended ? (
                              <span className="flint-voice-badge flint-voice-badge--accent">推荐默认</span>
                            ) : null}
                            <span className="flint-voice-badge">
                              {formatMegabytes(model.downloadBytes)} · 内存 {model.ramHint}
                            </span>
                          </div>
                          <div className="flint-voice-model-card__desc">{model.description}</div>
                        </div>

                        <div className="flint-voice-model-card__actions">
                          {prep.phase === 'ready' ? (
                            <>
                              {isSelected ? (
                                <span className="flint-voice-badge flint-voice-badge--ok">当前使用</span>
                              ) : (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="primary"
                                  disabled={saving}
                                  onClick={() => void updateConfig({ model_id: model.id })}
                                >
                                  设为默认
                                </Button>
                              )}
                              <Button
                                type="button"
                                size="sm"
                                variant="quiet"
                                onClick={() => void handleRemoveModel(model)}
                              >
                                删除
                              </Button>
                            </>
                          ) : isBusy ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => void handleCancelDownload(model.id)}
                            >
                              取消
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="primary"
                              disabled={!catalog?.supported}
                              onClick={() => void handlePrepareModel(model)}
                            >
                              {prep.completedBytes > 0 ? `继续下载 (${pct}%)` : '下载模型'}
                            </Button>
                          )}
                        </div>
                      </div>

                      {isBusy ? (
                        <div className="flint-voice-model-card__progress">
                          <div className="flint-voice-progress-track">
                            <div
                              className="flint-voice-progress-fill"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <div className="flint-voice-progress-meta">
                            <span>
                              {prep.phase === 'verifying'
                                ? `正在校验 / 解压 ${prep.resource ?? ''}…`
                                : `下载中${prep.source ? ` · ${prep.source}` : ''}${prep.resource ? ` · ${prep.resource}` : ''}`}
                            </span>
                            <span>
                              {formatMegabytes(prep.completedBytes)} / {formatMegabytes(prep.totalBytes)} ({pct}%)
                            </span>
                          </div>
                        </div>
                      ) : null}

                      {prep.phase === 'failed' && prep.error ? (
                        <div className="flint-voice-model-card__error">{prep.error}</div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </>
          ) : activeProvider === 'gemini' ? (
            <div className="flint-voice-settings__cloud" data-openbitfun-component="voice-input-settings" data-openbitfun-part="cloud">
              <div className="flint-voice-presets">
                {GEMINI_PRESETS.map(preset => (
                  <Button
                    key={preset.id}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={saving}
                    onClick={() =>
                      void updateConfig({
                        cloud_base_url: preset.baseUrl,
                        cloud_model_id: preset.modelId,
                      })
                    }
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>
              <ConfigPageRow
                label="Google AI Studio API Key"
                description="支持 AQ.... / AIza... 密钥；仅保存在本机控制端，自动复用全局网络代理"
                align="center"
              >
                <Input
                  size="sm"
                  type="password"
                  disabled={saving}
                  value={config.cloud_api_key}
                  placeholder="AQ.... 或 AIzaSy..."
                  onChange={e => setConfig(prev => ({ ...prev, cloud_api_key: e.target.value }))}
                  onBlur={e => void updateConfig({ cloud_api_key: e.target.value.trim() })}
                />
              </ConfigPageRow>
              <ConfigPageRow
                label="API Base URL（可选反代）"
                description="默认走官方 generativelanguage.googleapis.com，也可填你的 Cloudflare Worker 或 Gemini 中转地址"
                align="center"
              >
                <Input
                  size="sm"
                  disabled={saving}
                  value={config.cloud_base_url}
                  placeholder="https://generativelanguage.googleapis.com"
                  onChange={e => setConfig(prev => ({ ...prev, cloud_base_url: e.target.value }))}
                  onBlur={e => void updateConfig({ cloud_base_url: e.target.value.trim() })}
                />
              </ConfigPageRow>
              <ConfigPageRow
                label="Gemini 模型"
                description="一步直传 audio/wav 并携带下方个人词库转写纠错，自动关闭 thinking 保持秒级响应"
                align="center"
              >
                <div className="flint-voice-inline-group">
                  <Input
                    size="sm"
                    disabled={saving}
                    value={config.cloud_model_id}
                    placeholder="gemini-flash-lite-latest"
                    onChange={e => setConfig(prev => ({ ...prev, cloud_model_id: e.target.value }))}
                    onBlur={e => void updateConfig({ cloud_model_id: e.target.value.trim() })}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={saving || testingCloud}
                    onClick={() => void handleTestCloud()}
                  >
                    {testingCloud ? '测试中…' : '测试连通'}
                  </Button>
                </div>
              </ConfigPageRow>
            </div>
          ) : (
            <div className="flint-voice-settings__cloud">
              <div className="flint-voice-presets">
                {CLOUD_PRESETS.map(preset => (
                  <Button
                    key={preset.id}
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={saving}
                    onClick={() =>
                      void updateConfig({
                        cloud_base_url: preset.baseUrl,
                        cloud_model_id: preset.modelId,
                      })
                    }
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>
              <ConfigPageRow
                label="API Base URL"
                description="同时支持 OpenAI /v1/audio/transcriptions 与阿里云百炼 compatible-mode（qwen3-asr-flash，独立业务空间可填 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1）"
                align="center"
              >
                <Input
                  size="sm"
                  disabled={saving}
                  value={config.cloud_base_url}
                  placeholder="https://api.siliconflow.cn/v1"
                  onChange={e => setConfig(prev => ({ ...prev, cloud_base_url: e.target.value }))}
                  onBlur={e => void updateConfig({ cloud_base_url: e.target.value.trim() })}
                />
              </ConfigPageRow>
              <ConfigPageRow label="API Key" description="仅保存在本机控制端" align="center">
                <Input
                  size="sm"
                  type="password"
                  disabled={saving}
                  value={config.cloud_api_key}
                  placeholder="sk-..."
                  onChange={e => setConfig(prev => ({ ...prev, cloud_api_key: e.target.value }))}
                  onBlur={e => void updateConfig({ cloud_api_key: e.target.value.trim() })}
                />
              </ConfigPageRow>
              <ConfigPageRow label="云端模型 ID" align="center">
                <div className="flint-voice-inline-group">
                  <Input
                    size="sm"
                    disabled={saving}
                    value={config.cloud_model_id}
                    placeholder="FunAudioLLM/SenseVoiceSmall"
                    onChange={e => setConfig(prev => ({ ...prev, cloud_model_id: e.target.value }))}
                    onBlur={e => void updateConfig({ cloud_model_id: e.target.value.trim() })}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={saving || testingCloud}
                    onClick={() => void handleTestCloud()}
                  >
                    {testingCloud ? '测试中…' : '测试连通'}
                  </Button>
                </div>
              </ConfigPageRow>
            </div>
          )}

          <ConfigPageRow label="麦克风设备" description="记住的外接麦拔掉时自动降级到系统默认" align="center">
            <Select
              size="sm"
              value={config.microphone_device_id || ''}
              disabled={saving}
              options={[
                { value: '', label: '系统默认麦克风' },
                ...devices.map(d => ({ value: d.deviceId, label: d.label })),
              ]}
              onValueChange={(val) =>
                void updateConfig({ microphone_device_id: String(Array.isArray(val) ? val[0] : val) })
              }
            />
          </ConfigPageRow>

          <ConfigPageRow label="默认识别语言" align="center">
            <Select
              size="sm"
              value={config.default_language || 'auto'}
              disabled={saving}
              options={[
                { value: 'auto', label: '自动检测（中英混排推荐）' },
                { value: 'zh', label: '中文' },
                { value: 'en', label: 'English' },
                { value: 'ja', label: '日本語' },
                { value: 'ko', label: '한국어' },
                { value: 'yue', label: '粤语' },
              ]}
              onValueChange={(val) =>
                void updateConfig({ default_language: String(Array.isArray(val) ? val[0] : val) })
              }
            />
          </ConfigPageRow>

          <ConfigPageRow
            label="听写快捷键"
            description="按一下自定义按键立即开始录音，再按一下结束并转写（支持任意单键如 F2、单修饰键如右 Ctrl 或组合键）"
            align="center"
          >
            <div className="flint-voice-inline-group">
              <Button
                type="button"
                size="sm"
                variant={capturingShortcut ? 'primary' : 'outline'}
                disabled={saving}
                onClick={() => setCapturingShortcut(v => !v)}
              >
                {capturingShortcut
                  ? '请按下目标按键（Esc 取消）…'
                  : (formatVoiceShortcutLabel(config.shortcut_code) || '未设置')}
              </Button>
              {config.shortcut_code ? (
                <Button
                  type="button"
                  size="sm"
                  variant="quiet"
                  disabled={saving}
                  onClick={() => void updateConfig({ shortcut_code: '' })}
                >
                  禁用
                </Button>
              ) : null}
            </div>
          </ConfigPageRow>

          <ConfigPageRow label="单次最长录音时长" align="center">
            <NumberInput
              size="sm"
              variant="compact"
              value={config.max_recording_seconds}
              min={10}
              max={300}
              step={10}
              unit="s"
              disabled={saving}
              onValueChange={(val) =>
                void updateConfig({ max_recording_seconds: clampInt(val, 10, 300) })
              }
            />
          </ConfigPageRow>

          <ConfigPageRow
            label="AI 术语后处理纠错"
            description="仅修正听错的技术术语与大小写，不润色语气；超过 3 秒自动先填入原文"
            align="center"
          >
            <Switch
              checked={config.correction_enabled !== false}
              disabled={saving}
              onChange={event => void updateConfig({ correction_enabled: event.target.checked })}
            />
          </ConfigPageRow>

          <div className="flint-voice-vocab">
            <div className="flint-voice-vocab__head">
              <div>
                <div className="flint-voice-vocab__title">个人术语词库（{vocabTerms.length}）</div>
                <div className="flint-voice-vocab__sub">
                  纠错模型会按读音优先还原以下项目名、框架名与常见误听别名
                </div>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={scanningWorkspace}
                onClick={() => void handleScanWorkspace()}
              >
                {scanningWorkspace ? '扫描中…' : '从当前工作区提取热词'}
              </Button>
            </div>

            {vocabTerms.length > 0 ? (
              <div className="flint-voice-vocab__chips">
                {vocabTerms.map(entry => (
                  <span key={entry.term} className="flint-voice-vocab__chip">
                    <code>{entry.term}</code>
                    {entry.aliases.length > 0 ? (
                      <small>← {entry.aliases.join(' / ')}</small>
                    ) : null}
                    <button
                      type="button"
                      aria-label={`移除 ${entry.term}`}
                      onClick={() => void handleRemoveVocab(entry.term)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : null}

            <div className="flint-voice-vocab__add">
              <Input
                size="sm"
                value={newTerm}
                placeholder="新增术语，如 Tauri / sherpa-onnx"
                onChange={e => setNewTerm(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleAddVocab();
                  }
                }}
              />
              <Input
                size="sm"
                value={newAliases}
                placeholder="常听成（可选，逗号分隔）"
                onChange={e => setNewAliases(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleAddVocab();
                  }
                }}
              />
              <Button type="button" size="sm" variant="outline" onClick={() => void handleAddVocab()}>
                添加
              </Button>
            </div>
          </div>
        </>
      ) : null}
      </ConfigPageSection>
    </div>
  );
};
