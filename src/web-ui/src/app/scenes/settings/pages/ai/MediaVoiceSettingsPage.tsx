import React, { useCallback, useEffect, useState } from 'react';
import { Input, NumberInput, Select, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import {
  ConfigPageRow,
  ConfigPageSection,
  ConfigPageSectionStack,
} from '@/infrastructure/config/components/common';
import {
  ImageGenerationAcquisitionRow,
  ImageGenerationDefaultSlot,
  ImageGenerationDialogs,
} from '@/infrastructure/config/components/image-generation/ImageGenerationSection';
import { useImageGenerationSettings } from '@/infrastructure/config/components/image-generation/useImageGenerationSettings';
import { aiExperienceConfigService } from '@/infrastructure/config/services/AIExperienceConfigService';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import { SettingsPage } from '../shared/SettingsPage';

interface VoiceInputConfig {
  enabled: boolean;
  provider: string;
  model_id: string;
  default_language: string;
  max_recording_seconds: number;
  microphone_device_id: string;
}

interface VoiceCallConfig {
  enabled: boolean;
  provider: string;
  api_key: string;
  voice: string;
  speed: number;
  loudness: number;
  microphone_device_id: string;
}

const log = createLogger('MediaVoiceSettingsPage');

const DEFAULT_VOICE_INPUT: VoiceInputConfig = {
  enabled: true,
  provider: 'local',
  model_id: 'sensevoice-small-int8',
  default_language: 'auto',
  max_recording_seconds: 60,
  microphone_device_id: '',
};

const DEFAULT_VOICE_CALL: VoiceCallConfig = {
  enabled: false,
  provider: 'volcengine',
  api_key: '',
  voice: 'zh_female_vv_jupiter_bigtts',
  speed: 0,
  loudness: 0,
  microphone_device_id: '',
};

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(min, Math.min(max, Math.round(value)));
}

const MediaVoiceSettingsPage: React.FC = () => {
  const { t } = useTranslation('settings');
  const { t: tMedia } = useTranslation('settings/media');
  const notification = useNotification();
  const imageSettings = useImageGenerationSettings();

  const [voiceInput, setVoiceInput] = useState<VoiceInputConfig>(DEFAULT_VOICE_INPUT);
  const [voiceCall, setVoiceCall] = useState<VoiceCallConfig>(DEFAULT_VOICE_CALL);
  const [savingVoice, setSavingVoice] = useState(false);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [exp, callCfg] = await Promise.all([
          aiExperienceConfigService.getSettingsAsync(),
          configManager.getOptionalConfig<Partial<VoiceCallConfig>>('app.voice_call'),
        ]);
        if (!active) return;
        if (exp?.voice_input) {
          setVoiceInput({ ...DEFAULT_VOICE_INPUT, ...exp.voice_input });
        }
        if (callCfg) {
          setVoiceCall({
            ...DEFAULT_VOICE_CALL,
            ...callCfg,
            speed: clampInt(Number(callCfg.speed ?? 0), -50, 100),
            loudness: clampInt(Number(callCfg.loudness ?? 0), -50, 100),
          });
        }
      } catch (error) {
        log.warn('Failed to load voice settings', error);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const updateVoiceInput = useCallback(async (patch: Partial<VoiceInputConfig>) => {
    const next: VoiceInputConfig = {
      ...voiceInput,
      ...patch,
      max_recording_seconds: clampInt(
        Number(patch.max_recording_seconds ?? voiceInput.max_recording_seconds),
        10,
        300,
      ),
    };
    setVoiceInput(next);
    setSavingVoice(true);
    try {
      await aiExperienceConfigService.saveSettings({ voice_input: next });
      notification.success(t('mediaVoice.voiceInput.saved', { defaultValue: '已保存语音输入设置' }));
    } catch (error) {
      log.error('Failed to save voice_input', error);
      notification.error(t('mediaVoice.voiceInput.saveFailed', { defaultValue: '保存语音输入设置失败' }));
    } finally {
      setSavingVoice(false);
    }
  }, [notification, t, voiceInput]);

  const updateVoiceCall = useCallback(async (patch: Partial<VoiceCallConfig>) => {
    const next: VoiceCallConfig = {
      ...voiceCall,
      ...patch,
      speed: clampInt(Number(patch.speed ?? voiceCall.speed), -50, 100),
      loudness: clampInt(Number(patch.loudness ?? voiceCall.loudness), -50, 100),
    };
    setVoiceCall(next);
    setSavingVoice(true);
    try {
      await configManager.setConfig('app.voice_call', next);
      notification.success(t('mediaVoice.voiceCall.saved', { defaultValue: '已保存实时语音通话设置' }));
    } catch (error) {
      log.error('Failed to save voice_call', error);
      notification.error(t('mediaVoice.voiceCall.saveFailed', { defaultValue: '保存语音通话设置失败' }));
    } finally {
      setSavingVoice(false);
    }
  }, [notification, t, voiceCall]);

  return (
    <SettingsPage pageId="ai.media">
      <ConfigPageSectionStack>
        <ConfigPageSection title={tMedia('title')} description={tMedia('subtitle')}>
          <ImageGenerationAcquisitionRow settings={imageSettings} />
          <ImageGenerationDefaultSlot settings={imageSettings} />
        </ConfigPageSection>

        <ConfigPageSection
          title={t('mediaVoice.voiceInput.title', { defaultValue: '语音输入（STT）' })}
          description={t('mediaVoice.voiceInput.description', { defaultValue: '将语音转为文字输入，支持离线本地模型与云端识别' })}
        >
          <ConfigPageRow label={t('mediaVoice.voiceInput.enable', { defaultValue: '启用语音输入' })} align="center">
            <Switch
              checked={voiceInput.enabled}
              disabled={savingVoice}
              onChange={(event) => void updateVoiceInput({ enabled: event.target.checked })}
            />
          </ConfigPageRow>
          {voiceInput.enabled && (
            <>
              <ConfigPageRow label={t('mediaVoice.voiceInput.provider', { defaultValue: '识别引擎' })} align="center">
                <Select
                  size="sm"
                  value={voiceInput.provider || 'local'}
                  disabled={savingVoice}
                  options={[
                    { value: 'local', label: t('mediaVoice.voiceInput.providerLocal', { defaultValue: '本地离线（SenseVoice）' }) },
                    { value: 'cloud', label: t('mediaVoice.voiceInput.providerCloud', { defaultValue: '云端识别' }) },
                  ]}
                  onValueChange={(val) =>
                    void updateVoiceInput({ provider: String(Array.isArray(val) ? val[0] : val) })
                  }
                />
              </ConfigPageRow>
              <ConfigPageRow label={t('mediaVoice.voiceInput.language', { defaultValue: '默认识别语言' })} align="center">
                <Select
                  size="sm"
                  value={voiceInput.default_language || 'auto'}
                  disabled={savingVoice}
                  options={[
                    { value: 'auto', label: t('mediaVoice.voiceInput.langAuto', { defaultValue: '自动检测' }) },
                    { value: 'zh', label: '中文' },
                    { value: 'en', label: 'English' },
                  ]}
                  onValueChange={(val) =>
                    void updateVoiceInput({ default_language: String(Array.isArray(val) ? val[0] : val) })
                  }
                />
              </ConfigPageRow>
              <ConfigPageRow label={t('mediaVoice.voiceInput.maxSeconds', { defaultValue: '单次最长录音时长' })} align="center">
                <NumberInput
                  size="sm"
                  variant="compact"
                  value={voiceInput.max_recording_seconds}
                  min={10}
                  max={300}
                  step={10}
                  unit="s"
                  disabled={savingVoice}
                  onValueChange={(val) => void updateVoiceInput({ max_recording_seconds: clampInt(val, 10, 300) })}
                />
              </ConfigPageRow>
            </>
          )}
        </ConfigPageSection>

        <ConfigPageSection
          title={t('mediaVoice.voiceCall.title', { defaultValue: '实时语音通话（Voice Call）' })}
          description={t('mediaVoice.voiceCall.description', { defaultValue: '配置本机全双工实时语音对话音色、语速与音量偏移' })}
        >
          <ConfigPageRow label={t('mediaVoice.voiceCall.enable', { defaultValue: '启用实时语音通话' })} align="center">
            <Switch
              checked={voiceCall.enabled}
              disabled={savingVoice}
              onChange={(event) => void updateVoiceCall({ enabled: event.target.checked })}
            />
          </ConfigPageRow>
          {voiceCall.enabled && (
            <>
              <ConfigPageRow
                label={t('mediaVoice.voiceCall.apiKey', { defaultValue: '语音服务 API Key' })}
                description={t('mediaVoice.voiceCall.apiKeyDesc', { defaultValue: '仅保存在本机控制端，不会同步至远端工作区' })}
                align="center"
              >
                <Input
                  size="sm"
                  type="password"
                  value={voiceCall.api_key}
                  disabled={savingVoice}
                  placeholder="Bearer / API Key"
                  onChange={(event) => setVoiceCall((prev) => ({ ...prev, api_key: event.target.value }))}
                  onBlur={(event) => void updateVoiceCall({ api_key: event.target.value.trim() })}
                />
              </ConfigPageRow>
              <ConfigPageRow label={t('mediaVoice.voiceCall.voice', { defaultValue: '默认音色标识' })} align="center">
                <Input
                  size="sm"
                  value={voiceCall.voice}
                  disabled={savingVoice}
                  placeholder="zh_female_vv_jupiter_bigtts"
                  onChange={(event) => setVoiceCall((prev) => ({ ...prev, voice: event.target.value }))}
                  onBlur={(event) => void updateVoiceCall({ voice: event.target.value.trim() })}
                />
              </ConfigPageRow>
              <ConfigPageRow
                label={t('mediaVoice.voiceCall.speed', { defaultValue: '语速调节' })}
                description={t('mediaVoice.voiceCall.speedDesc', { defaultValue: '相对默认语速的整数偏移（-50% ~ +100%，0 为默认）' })}
                align="center"
              >
                <NumberInput
                  size="sm"
                  variant="compact"
                  value={voiceCall.speed}
                  min={-50}
                  max={100}
                  step={5}
                  unit="%"
                  disabled={savingVoice}
                  onValueChange={(val) => void updateVoiceCall({ speed: clampInt(val, -50, 100) })}
                />
              </ConfigPageRow>
              <ConfigPageRow
                label={t('mediaVoice.voiceCall.loudness', { defaultValue: '音量调节' })}
                description={t('mediaVoice.voiceCall.loudnessDesc', { defaultValue: '相对默认音量的整数偏移（-50% ~ +100%，0 为默认）' })}
                align="center"
              >
                <NumberInput
                  size="sm"
                  variant="compact"
                  value={voiceCall.loudness}
                  min={-50}
                  max={100}
                  step={5}
                  unit="%"
                  disabled={savingVoice}
                  onValueChange={(val) => void updateVoiceCall({ loudness: clampInt(val, -50, 100) })}
                />
              </ConfigPageRow>
            </>
          )}
        </ConfigPageSection>
      </ConfigPageSectionStack>

      <ImageGenerationDialogs settings={imageSettings} />
    </SettingsPage>
  );
};

export default MediaVoiceSettingsPage;
