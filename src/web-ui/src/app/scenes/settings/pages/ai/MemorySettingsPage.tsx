import { useCallback, useEffect, useState } from 'react';
import { Button, Disclosure, Input, Select, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { useSuperAgentStore, type VectorModelConfig, type VectorProviderKind } from '@/core/super-agent';
import {
  ConfigPageRow,
  ConfigPageSection,
  ConfigPageSectionStack,
} from '@/infrastructure/config/components/common';
import { useNotification } from '@/shared/notification-system';
import type { SettingsPageProps } from '../../settingsTypes';
import { useSettingsDraft } from '@/infrastructure/config/settingsDraftRegistry';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { settingsCopy } from '../shared/settingsCopy';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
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

type VectorForm = Pick<VectorModelConfig, 'enabled' | 'providerKind' | 'endpoint' | 'model'> & {
  dimensions: string;
  apiKey: string;
};

function UnifiedChiefVectorSection({ sectionId, navigationRequestId }: SettingsPageProps) {
  const { t, i18n } = useTranslation('settings');
  const [open, setOpen] = useState(sectionId === 'vector');
  const anchor = useSettingsSectionAnchor('vector', open);
  useEffect(() => {
    if (sectionId === 'vector') setOpen(true);
  }, [navigationRequestId, sectionId]);
  const notification = useNotification();
  const vector = useSuperAgentStore((s) => s.overview?.vectorConfig);
  const ensureSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const updateVectorConfig = useSuperAgentStore((s) => s.updateVectorConfig);

  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const saved: VectorForm = {
    enabled: vector?.enabled ?? false,
    providerKind: vector?.providerKind ?? 'cloud_open_ai',
    endpoint: vector?.endpoint ?? '',
    model: vector?.model ?? '',
    dimensions: vector?.dimensions != null ? String(vector.dimensions) : '',
    apiKey: '',
  };
  const [draft, setDraft] = useState<{ base: VectorForm; values: VectorForm } | null>(null);
  const [saving, setSaving] = useState(false);
  const { enabled, providerKind, endpoint, model, dimensions, apiKey } = draft?.values ?? saved;
  const locked = saving || !vector;
  const dimension = dimensions.trim();
  const invalid = !!dimension && (!/^\d+$/.test(dimension) || !Number.isSafeInteger(Number(dimension)) || Number(dimension) < 1);
  const dimensionError = settingsCopy(i18n?.language, 'Enter a positive integer or leave blank.', '请输入正整数或留空。', '請輸入正整數或留空。');

  function edit(patch: Partial<VectorForm>) {
    // Pin the whole form on first edit, not each field to a different overview revision.
    setDraft(current => {
      const base = current?.base ?? saved;
      const values = { ...(current?.values ?? base), ...patch };
      const changed = (Object.keys(base) as (keyof VectorForm)[]).some(key => base[key] !== values[key]);
      return changed ? { base, values } : null;
    });
  }

  const handleSave = useCallback(async () => {
    if (locked || invalid) return false;
    if (!draft) return true;
    const scope = getActiveSurfaceScope();
    setSaving(true);
    try {
      await updateVectorConfig({
        enabled,
        providerKind,
        endpoint: endpoint.trim() || defaultEndpoint(providerKind),
        model: model.trim(),
        dimensions: dimension ? Number(dimension) : null,
        apiKey: providerKind === 'cloud_open_ai' ? apiKey.trim() || null : null,
      });
      if (!scope.isCurrent()) return false;
      setDraft(null);
      notification.success(t('memoryExtra.chiefVectorSaved', { defaultValue: '已保存 Chief 混合语义检索配置' }));
      return true;
    } catch {
      if (scope.isCurrent()) notification.error(t('memoryExtra.chiefVectorSaveFailed'));
      return false;
    } finally {
      if (scope.isCurrent()) setSaving(false);
    }
  }, [apiKey, dimension, draft, enabled, endpoint, invalid, locked, model, notification, providerKind, t, updateVectorConfig]);

  useSettingsDraft({
    id: 'ai.memory.vector', pageId: 'ai.memory', label: t('memoryExtra.chiefVectorTitle'),
    dirty: !!draft, saving, save: handleSave, discard: () => { if (!saving) setDraft(null); },
  });

  return (
    <Disclosure open={open} onOpenChange={setOpen} summary={t('memoryExtra.chiefVectorDisclosure', { defaultValue: 'Super-Agent Chief 向量检索（支持本地 Ollama / OpenAI 兼容）' })}>
      <ConfigPageSection
        id={anchor}
        bodySurface={false}
        title={t('memoryExtra.chiefVectorTitle', { defaultValue: 'Chief 混合检索（FTS5 + Vector RRF）' })}
      >
        <ConfigPageRow label={t('memoryExtra.chiefVectorEnable', { defaultValue: '启用 Chief 向量混合检索' })} align="center">
          <Switch checked={enabled} disabled={locked} onChange={(e) => edit({ enabled: e.target.checked })} />
        </ConfigPageRow>
        <ConfigPageRow label={t('memoryExtra.chiefVectorProvider', { defaultValue: 'Embedding 来源' })} align="center">
          <Select
            size="sm"
            value={providerKind}
            disabled={locked}
            options={[
              { value: 'local_ollama', label: t('memoryExtra.providerLocalOllama', { defaultValue: '本地 Ollama' }) },
              { value: 'local_open_ai_compat', label: t('memoryExtra.providerLocalOpenAI', { defaultValue: '本地 OpenAI 兼容服务' }) },
              { value: 'cloud_open_ai', label: t('memoryExtra.providerCloudOpenAI', { defaultValue: '云端 OpenAI 兼容 API' }) },
            ]}
            onValueChange={(raw) => {
              const next = String(Array.isArray(raw) ? raw[0] : raw) as VectorProviderKind;
              edit({ providerKind: next, ...(!endpoint.trim() ? { endpoint: defaultEndpoint(next) } : {}) });
            }}
          />
        </ConfigPageRow>
        <ConfigPageRow label={t('memoryExtra.chiefVectorEndpoint', { defaultValue: '服务地址（Endpoint）' })} align="center">
          <Input
            size="sm"
            value={endpoint}
            disabled={locked}
            placeholder={defaultEndpoint(providerKind)}
            onChange={(e) => edit({ endpoint: e.target.value })}
          />
        </ConfigPageRow>
        <ConfigPageRow label={t('memoryExtra.chiefVectorModel', { defaultValue: 'Embedding 模型名称' })} align="center">
          <Input
            size="sm"
            value={model}
            disabled={locked}
            placeholder="bge-m3 / text-embedding-3-small"
            onChange={(e) => edit({ model: e.target.value })}
          />
        </ConfigPageRow>
        <ConfigPageRow label={t('memoryExtra.chiefVectorDimensions', { defaultValue: '向量维度（可选）' })} align="center">
          <Input
            size="sm"
            inputMode="numeric"
            aria-invalid={invalid}
            aria-describedby={invalid ? 'vector-dimension-error' : undefined}
            value={dimensions}
            disabled={locked}
            placeholder="1024"
            onChange={(e) => edit({ dimensions: e.target.value })}
          />
          {invalid && <span id="vector-dimension-error" role="alert">{dimensionError}</span>}
        </ConfigPageRow>
        {providerKind === 'cloud_open_ai' && (
          <ConfigPageRow label={t('memoryExtra.chiefVectorApiKey', { defaultValue: 'API Key（留空保持不变）' })} align="center">
            <Input
              size="sm"
              type="password"
              value={apiKey}
              disabled={locked}
              placeholder="sk-..."
              onChange={(e) => edit({ apiKey: e.target.value })}
            />
          </ConfigPageRow>
        )}
        <ConfigPageRow
          label={t('memoryExtra.chiefVectorSaveLabel', { defaultValue: '保存向量检索配置' })}
          align="center"
          data-settings-search-preserve="true"
        >
          {draft && (
            <Button size="sm" variant="outline" disabled={locked} onClick={() => setDraft(null)}>
              {t('changeActions.discard')}
            </Button>
          )}
          <Button size="sm" variant="primary" disabled={locked || invalid || !draft} loading={saving} onClick={() => void handleSave()}>
            {t('memoryExtra.chiefVectorSaveBtn', { defaultValue: '保存配置' })}
          </Button>
        </ConfigPageRow>
      </ConfigPageSection>
    </Disclosure>
  );
}

export default function MemorySettingsPage({ sectionId, navigationRequestId }: SettingsPageProps) {
  return (
    <SettingsPage pageId="ai.memory">
      <ConfigPageSectionStack>
        <MemorySettingsSection initialWorkbenchOpen={sectionId === 'memory-workbench'} />
        <UnifiedChiefVectorSection sectionId={sectionId} navigationRequestId={navigationRequestId} />
      </ConfigPageSectionStack>
    </SettingsPage>
  );
}
