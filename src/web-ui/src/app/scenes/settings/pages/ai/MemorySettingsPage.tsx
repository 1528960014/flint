import { useCallback, useEffect, useState } from 'react';
import { Button, Disclosure, Input, Select, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { useSuperAgentStore, type VectorProviderKind } from '@/core/super-agent';
import {
  ConfigPageRow,
  ConfigPageSection,
  ConfigPageSectionStack,
} from '@/infrastructure/config/components/common';
import { useNotification } from '@/shared/notification-system';
import type { SettingsPageProps } from '../../settingsTypes';
import { SettingsPage } from '../shared/SettingsPage';
import MemorySettingsSection from './MemorySettingsSection';

function defaultEndpoint(kind: VectorProviderKind): string {
  switch (kind) {
    case 'local_ollama':
      return 'http://127.0.0.1:11434/v1';
    case 'local_open_ai_compat':
      return 'http://127.0.0.1:8080/v1';
    case 'cloud_open_ai':
    default:
      return 'https://api.openai.com/v1';
  }
}

function UnifiedChiefVectorSection() {
  const { t } = useTranslation('settings');
  const notification = useNotification();
  const overview = useSuperAgentStore((s) => s.overview);
  const ensureSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const updateVectorConfig = useSuperAgentStore((s) => s.updateVectorConfig);

  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const vector = overview?.vectorConfig;
  const [enabled, setEnabled] = useState(vector?.enabled ?? false);
  const [providerKind, setProviderKind] = useState<VectorProviderKind>(vector?.providerKind ?? 'cloud_open_ai');
  const [endpoint, setEndpoint] = useState(vector?.endpoint ?? '');
  const [model, setModel] = useState(vector?.model ?? '');
  const [dimensions, setDimensions] = useState(vector?.dimensions ? String(vector.dimensions) : '');
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!vector) return;
    setEnabled(vector.enabled);
    setProviderKind(vector.providerKind);
    setEndpoint(vector.endpoint);
    setModel(vector.model);
    setDimensions(vector.dimensions ? String(vector.dimensions) : '');
  }, [vector]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      await updateVectorConfig({
        enabled,
        providerKind,
        endpoint: endpoint.trim() || defaultEndpoint(providerKind),
        model: model.trim(),
        dimensions: dimensions.trim() ? Number.parseInt(dimensions, 10) || null : null,
        apiKey: apiKey.trim() || null,
      });
      setApiKey('');
      notification.success(t('memoryExtra.chiefVectorSaved', { defaultValue: '已保存 Chief 混合语义检索配置' }));
    } catch {
      notification.error(t('memoryExtra.chiefVectorSaveFailed', { defaultValue: '保存混合语义检索配置失败' }));
    } finally {
      setSaving(false);
    }
  }, [apiKey, dimensions, enabled, endpoint, model, notification, providerKind, t, updateVectorConfig]);

  return (
    <Disclosure summary={t('memoryExtra.chiefVectorDisclosure', { defaultValue: 'Super-Agent Chief 向量检索（支持本地 Ollama / OpenAI 兼容）' })}>
      <ConfigPageSection
        title={t('memoryExtra.chiefVectorTitle', { defaultValue: 'Chief 混合检索（FTS5 + Vector RRF）' })}
        description={t('memoryExtra.chiefVectorDesc', { defaultValue: '统一管理 Chief 语义向量检索服务与索引维度' })}
      >
        <ConfigPageRow label={t('memoryExtra.chiefVectorEnable', { defaultValue: '启用 Chief 向量混合检索' })} align="center">
          <Switch checked={enabled} disabled={saving} onChange={(e) => setEnabled(e.target.checked)} />
        </ConfigPageRow>
        <ConfigPageRow label={t('memoryExtra.chiefVectorProvider', { defaultValue: 'Embedding 来源' })} align="center">
          <Select
            size="sm"
            value={providerKind}
            disabled={saving}
            options={[
              { value: 'local_ollama', label: t('memoryExtra.providerLocalOllama', { defaultValue: '本地 Ollama' }) },
              { value: 'local_open_ai_compat', label: t('memoryExtra.providerLocalOpenAI', { defaultValue: '本地 OpenAI 兼容服务' }) },
              { value: 'cloud_open_ai', label: t('memoryExtra.providerCloudOpenAI', { defaultValue: '云端 OpenAI 兼容 API' }) },
            ]}
            onValueChange={(raw) => {
              const next = String(Array.isArray(raw) ? raw[0] : raw) as VectorProviderKind;
              setProviderKind(next);
              if (!endpoint.trim()) setEndpoint(defaultEndpoint(next));
            }}
          />
        </ConfigPageRow>
        <ConfigPageRow label={t('memoryExtra.chiefVectorEndpoint', { defaultValue: '服务地址（Endpoint）' })} align="center">
          <Input
            size="sm"
            value={endpoint}
            disabled={saving}
            placeholder={defaultEndpoint(providerKind)}
            onChange={(e) => setEndpoint(e.target.value)}
          />
        </ConfigPageRow>
        <ConfigPageRow label={t('memoryExtra.chiefVectorModel', { defaultValue: 'Embedding 模型名称' })} align="center">
          <Input
            size="sm"
            value={model}
            disabled={saving}
            placeholder="bge-m3 / text-embedding-3-small"
            onChange={(e) => setModel(e.target.value)}
          />
        </ConfigPageRow>
        <ConfigPageRow label={t('memoryExtra.chiefVectorDimensions', { defaultValue: '向量维度（可选）' })} align="center">
          <Input
            size="sm"
            value={dimensions}
            disabled={saving}
            placeholder="1024"
            onChange={(e) => setDimensions(e.target.value)}
          />
        </ConfigPageRow>
        {providerKind === 'cloud_open_ai' && (
          <ConfigPageRow label={t('memoryExtra.chiefVectorApiKey', { defaultValue: 'API Key（留空保持不变）' })} align="center">
            <Input
              size="sm"
              type="password"
              value={apiKey}
              disabled={saving}
              placeholder="sk-..."
              onChange={(e) => setApiKey(e.target.value)}
            />
          </ConfigPageRow>
        )}
        <ConfigPageRow label={t('memoryExtra.chiefVectorSaveLabel', { defaultValue: '保存向量检索配置' })} align="center">
          <Button size="sm" variant="primary" loading={saving} onClick={() => void handleSave()}>
            {t('memoryExtra.chiefVectorSaveBtn', { defaultValue: '保存配置' })}
          </Button>
        </ConfigPageRow>
      </ConfigPageSection>
    </Disclosure>
  );
}

export default function MemorySettingsPage({ sectionId }: SettingsPageProps) {
  return (
    <SettingsPage pageId="ai.memory">
      <ConfigPageSectionStack>
        <MemorySettingsSection initialWorkbenchOpen={sectionId === 'memory-workbench'} />
        <UnifiedChiefVectorSection />
      </ConfigPageSectionStack>
    </SettingsPage>
  );
}
