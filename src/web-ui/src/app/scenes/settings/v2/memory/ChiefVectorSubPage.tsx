import { useRef, useState } from 'react';
import { Button, Input, Select, StatusPill, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import { useSuperAgentStore } from '@/core/super-agent';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { parseStrictInteger, useBlurCommitDraft } from '../../hooks/useBlurCommitDraft';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { settingsCopy } from '../../pages/shared/settingsCopy';
import { SettingsPageHeader, SettingsRow, SettingsRowGroup } from '../primitives';

type VectorProviderKind = 'local_ollama' | 'local_open_ai_compat' | 'cloud_open_ai';

function defaultEndpoint(kind: VectorProviderKind): string {
  if (kind === 'local_ollama') return 'http://127.0.0.1:11434';
  if (kind === 'local_open_ai_compat') return 'http://127.0.0.1:8080/v1';
  return 'https://api.openai.com/v1';
}

function isValidHttpUrl(value: string): boolean {
  try { return ['http:', 'https:'].includes(new URL(value.trim()).protocol); }
  catch { return false; }
}

/** Complete 6-field Chief vector search configuration sub-page (separate from cloud Memory embedding). */
export function ChiefVectorSubPage() {
  const { i18n } = useTranslation('settings');
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const overviewLoading = useSuperAgentStore(state => state.loading);
  const overviewError = useSuperAgentStore(state => state.error);
  const refreshOverview = useSuperAgentStore(state => state.refresh);
  const vector = useSuperAgentStore(state => state.overview?.vectorConfig);
  const updateVectorConfig = useSuperAgentStore(state => state.updateVectorConfig);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [keyState, setKeyState] = useState<{ saving: boolean; saved: boolean; error: string | null }>({
    saving: false, saved: false, error: null,
  });
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const latestVectorRef = useRef(vector);
  latestVectorRef.current = vector;

  const commit = async (patch: Partial<{
    enabled: boolean;
    providerKind: VectorProviderKind;
    endpoint: string;
    model: string;
    dimensions: number | null;
    apiKey: string | null;
  }>) => {
    const task = saveQueueRef.current.then(async () => {
      const current = latestVectorRef.current;
      if (!current) throw new Error(s('Vector config unavailable', '向量配置暂不可用', '向量設定暫不可用'));
      await updateVectorConfig({
        enabled: patch.enabled ?? current.enabled,
        providerKind: patch.providerKind ?? current.providerKind,
        endpoint: patch.endpoint ?? current.endpoint,
        model: patch.model ?? current.model,
        dimensions: patch.dimensions !== undefined ? patch.dimensions : current.dimensions,
        apiKey: patch.apiKey !== undefined ? patch.apiKey : null,
      });
    });
    saveQueueRef.current = task.catch(() => undefined);
    await task;
  };

  const enabledApply = useSettingsApply<boolean>({
    value: Boolean(vector?.enabled),
    onCommit: next => commit({ enabled: next }),
  });

  const providerKind = (vector?.providerKind ?? 'local_ollama') as VectorProviderKind;
  const providerApply = useSettingsApply<VectorProviderKind>({
    value: providerKind,
    onCommit: next => commit({
      providerKind: next,
      ...(!vector?.endpoint?.trim() ? { endpoint: defaultEndpoint(next) } : {}),
    }),
  });

  const endpointDraft = useBlurCommitDraft({
    value: vector?.endpoint ?? '',
    validate: text => {
      const trimmed = text.trim();
      if (!trimmed) return null;
      return isValidHttpUrl(trimmed) ? null : s('URL must start with http:// or https://', '地址需以 http:// 或 https:// 开头', '位址須以 http:// 或 https:// 開頭');
    },
    onCommit: text => commit({ endpoint: text.trim() || defaultEndpoint(providerKind) }),
  });

  const modelDraft = useBlurCommitDraft({
    value: vector?.model ?? '',
    onCommit: text => commit({ model: text.trim() }),
  });

  const dimDraft = useBlurCommitDraft({
    value: vector?.dimensions != null ? String(vector.dimensions) : '',
    validate: text => (!text.trim() || parseStrictInteger(text, 1, 65536) !== null ? null : '1–65536'),
    onCommit: async text => {
      const parsed = text.trim() ? parseStrictInteger(text, 1, 65536) : null;
      if (text.trim() && parsed === null) throw new Error('1–65536');
      await commit({ dimensions: parsed });
    },
  });

  const saveApiKey = async () => {
    if (!apiKeyDraft.trim() || keyState.saving) return;
    setKeyState({ saving: true, saved: false, error: null });
    try {
      await commit({ apiKey: apiKeyDraft.trim() });
      setApiKeyDraft('');
      setKeyState({ saving: false, saved: true, error: null });
    } catch (error) {
      setKeyState({ saving: false, saved: false, error: error instanceof Error ? error.message : s('Save failed', '保存失败', '儲存失敗') });
    }
  };

  return (
    <div className="sv-sheet" data-settings-v2-subpage="chief-vector" data-testid="chief-vector-subpage"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader
        title={s('Chief vector search', 'Chief 向量检索', 'Chief 向量檢索')}
        description={s(
          'Hybrid FTS5 + Vector retrieval for Chief memory (independent from cloud Memory embedding API).',
          '独立管理 Chief 混合语义检索（FTS5 + Vector），不与云端记忆嵌入接口混淆。',
          '獨立管理 Chief 混合語意檢索（FTS5 + Vector），不與雲端記憶嵌入介面混淆。',
        )}
      />
      <SettingsRowGroup title={s('Retrieval service', '向量检索服务', '向量檢索服務')}>
        {!vector && overviewLoading ? (
          <div style={{ padding: '12px 16px' }}><ConfigLoadingState label={s('Loading vector config…', '正在加载向量配置…', '正在載入向量設定…')} rows={3} /></div>
        ) : !vector ? (
          <div style={{ padding: '12px 16px' }}>
            <ConfigRetryState
              message={overviewError || s('Vector config unavailable', '向量配置暂不可用', '向量設定暫不可用')}
              retryLabel={s('Retry', '重试', '重試')}
              onRetry={() => void refreshOverview()}
            />
          </div>
        ) : null}
        <SettingsRow id="memory.vectorEnabled" title={s('Enable Chief vector search', '启用 Chief 向量混合检索', '啟用 Chief 向量混合檢索')}
          width="switch" feedback={enabledApply}>
          <Switch aria-label={s('Enable Chief vector search', '启用 Chief 向量混合检索', '啟用 Chief 向量混合檢索')}
            checked={enabledApply.value} disabled={!vector || enabledApply.pending}
            onChange={e => void enabledApply.apply(e.target.checked)} />
        </SettingsRow>
        <SettingsRow id="memory.vectorProvider" title={s('Embedding source', 'Embedding 来源', 'Embedding 來源')}
          width="choice" feedback={providerApply}>
          <Select size="sm" aria-label={s('Embedding source', 'Embedding 来源', 'Embedding 來源')}
            value={providerApply.value} disabled={!vector || providerApply.pending}
            options={[
              { value: 'local_ollama', label: s('Local Ollama', '本地 Ollama', '本機 Ollama') },
              { value: 'local_open_ai_compat', label: s('Local OpenAI-compatible', '本地 OpenAI 兼容服务', '本機 OpenAI 相容服務') },
              { value: 'cloud_open_ai', label: s('Cloud OpenAI-compatible API', '云端 OpenAI 兼容 API', '雲端 OpenAI 相容 API') },
            ]}
            onValueChange={val => void providerApply.apply(String(val) as VectorProviderKind)} />
        </SettingsRow>
        <SettingsRow id="memory.vectorEndpoint" title={s('Endpoint URL', '服务地址（Endpoint）', '服務位址（Endpoint）')}
          width="input" policy="restart_required"
          feedback={{ saved: endpointDraft.saved, pending: endpointDraft.pending, error: endpointDraft.error, retry: endpointDraft.retry }}>
          <Input {...endpointDraft.inputProps} size="sm" placeholder={defaultEndpoint(providerKind)}
            aria-label={s('Endpoint URL', '服务地址（Endpoint）', '服務位址（Endpoint）')} disabled={!vector || endpointDraft.pending} />
        </SettingsRow>
        <SettingsRow id="memory.vectorModel" title={s('Embedding model', 'Embedding 模型名称', 'Embedding 模型名稱')}
          width="input" policy="restart_required"
          feedback={{ saved: modelDraft.saved, pending: modelDraft.pending, error: modelDraft.error, retry: modelDraft.retry }}>
          <Input {...modelDraft.inputProps} size="sm" placeholder="bge-m3 / text-embedding-3-small"
            aria-label={s('Embedding model', 'Embedding 模型名称', 'Embedding 模型名稱')} disabled={!vector || modelDraft.pending} />
        </SettingsRow>
        <SettingsRow id="memory.dimensions" title={s('Vector dimensions', '向量维度', '向量維度')}
          description={s('Positive integer (leave blank for default, restart to apply)', '正整数（留空使用模型默认维度，重启生效）', '正整數（留空使用模型預設維度，重啟生效）')}
          width="input" policy="restart_required"
          feedback={{ saved: dimDraft.saved, pending: dimDraft.pending, error: dimDraft.error, retry: dimDraft.retry }}>
          <Input {...dimDraft.inputProps} size="sm" inputMode="numeric"
            aria-label={s('Vector dimensions', '向量维度', '向量維度')} disabled={!vector || dimDraft.pending} />
        </SettingsRow>
        {providerKind === 'cloud_open_ai' && (
          <SettingsRow id="memory.vectorApiKey" title="API Key"
            description={keyState.error ?? (keyState.saved ? s('Saved', '已保存', '已儲存') : s('Leave blank to keep existing key.', '留空保持现有密钥不变。', '留空保留既有金鑰不變。'))}
            width="input">
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, width: '100%' }}>
              {vector?.hasApiKey && (
                <StatusPill tone="success">{s('Configured', '已配置', '已設定')}</StatusPill>
              )}
              <Input size="sm" type="password" autoComplete="new-password" placeholder="sk-..."
                value={apiKeyDraft} disabled={!vector || keyState.saving}
                aria-label="Chief vector API Key" onChange={e => setApiKeyDraft(e.target.value)} style={{ flex: 1 }} />
              <Button size="sm" variant="primary" disabled={!vector || !apiKeyDraft.trim() || keyState.saving}
                loading={keyState.saving} onClick={() => void saveApiKey()}>
                {s('Save', '保存', '儲存')}
              </Button>
            </div>
          </SettingsRow>
        )}
      </SettingsRowGroup>
    </div>
  );
}
