import { Cpu, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { CatalogWorkbench } from './CatalogWorkbench';
import { validateUrl } from './catalogMutations';
import { useSectionDirty } from './useSectionDirty';
import { AcpModelCatalog } from './AcpModelCatalog';
import { useShallow } from 'zustand/react/shallow';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { Card, Badge, Button, EmptyState, ErrorCard, Input, Select, Switch } from '@/ui';

const PROVIDER_OPTIONS = [
  { value: 'openai', label: 'OpenAI / 兼容接口' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'google', label: 'Google Gemini' },
  { value: 'deepseek', label: 'DeepSeek' },
] as const;

export function ModelsSettingsTab() {
  const {
    defaultModelId,
    modelConfigs,
    providersById,
    acpAuthStatus,
    saving,
    error,
    setDefaultModel,
    toggleModelEnabled,
    saveProviderConfig,
  } = useSettingsConfigStore(
    useShallow(s => ({
      defaultModelId: s.defaultModelId,
      modelConfigs: s.modelConfigs,
      providersById: s.providersById,
      acpAuthStatus: s.acpAuthStatus,
      saving: s.saving,
      error: s.error,
      setDefaultModel: s.setDefaultModel,
      toggleModelEnabled: s.toggleModelEnabled,
      saveProviderConfig: s.saveProviderConfig,
    })),
  );

  const catalogSaving = useSettingsConfigStore(s => !!s.dirtySections['models:catalog:saving']);
  const [updating, setUpdating] = useState(false);
  const busy = saving || catalogSaving || updating;
  useSectionDirty('models:provider:saving', saving || updating);
  const [selectedProvider, setSelectedProvider] = useState<string>('openai');
  const existingProvider = providersById[selectedProvider];
  const [baseUrlDraft, setBaseUrl] = useState<string | null>(null);
  const baseUrl = baseUrlDraft ?? existingProvider?.baseUrl ?? '';
  const [apiKey, setApiKey] = useState<string>('');

  const providerDirty = baseUrl !== (existingProvider?.baseUrl ?? '') || apiKey !== '';
  useSectionDirty('models', providerDirty);
  const [savedFeedback, setSavedFeedback] = useState<string | null>(null);

  const modelSelectOptions = modelConfigs.map(model => ({
    value: model.id,
    label: `${model.name} (${model.provider})`,
    disabled: model.enabled === false,
  }));

  const providerOptions = [...PROVIDER_OPTIONS, ...Object.keys(providersById)
    .filter(id => !PROVIDER_OPTIONS.some(p => p.value === id)).map(id => ({ value:id, label:id }))];
  const apply = async (fn: () => Promise<void>, label: string) => {
    setUpdating(true); setSavedFeedback(null);
    try {
      await fn();
      if (!useSettingsConfigStore.getState().error) setSavedFeedback(label);
    } finally { setUpdating(false); }
  };
  const handleProviderChange = (nextProvider: string) => {
    setSelectedProvider(nextProvider);
    setBaseUrl(null);
    setApiKey('');

    setSavedFeedback(null);
  };

  const handleSaveProvider = async () => {
    setSavedFeedback(null);
    try {
      validateUrl(baseUrl.trim());
      await saveProviderConfig({
        provider: selectedProvider,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim(),
      });
      setBaseUrl(null);
      setApiKey('');
      setSavedFeedback(`已保存 ${selectedProvider} 供应商配置`);
    } catch (err) {
      useSettingsConfigStore.setState({error: String(err)});
    }
  };

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h2 className="text-base font-semibold text-text">模型与供应商</h2>
        <p className="text-xs text-text-muted">
          管理默认对话模型、已配置模型开关与AI供应商连接参数（通过flint-daemon config域持久化）。
        </p>
      </header>

      <Card render={<section />} variant="outlined" className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium text-text">默认对话模型</div>
            <div className="text-xs text-text-muted">新建会话时默认采用的推理模型</div>
          </div>
          {modelSelectOptions.length > 0 ? (
            <Select
              ariaLabel="默认对话模型"
              disabled={busy}
              value={defaultModelId ?? undefined}
              options={modelSelectOptions}
              placeholder="选择默认模型"
              onValueChange={val => {
                void apply(() => setDefaultModel(val), '已保存默认模型');
              }}
            />
          ) : (
            <span className="text-xs text-text-muted">暂无已同步模型</span>
          )}
        </div>

        {modelConfigs.length > 0 ? (
          <Card variant="outlined" className="divide-y divide-border bg-canvas/50">
            {modelConfigs.map(model => (
              <div key={model.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-text">{model.name}</span>
                    <Badge className="font-mono">
                      {model.provider}
                    </Badge>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-meta text-text-muted">
                    <span className="font-mono">{model.modelName}</span>
                    {model.supportsReasoning ? <span>· 深度思考</span> : null}
                    {model.supportsVision ? <span>· 视觉</span> : null}
                    {model.contextWindow ? (
                      <span>· {Math.round(model.contextWindow / 1000)}K</span>
                    ) : null}
                  </div>
                </div>
                <Switch
                  ariaLabel={`启用模型 ${model.name}`}
                  disabled={busy || (defaultModelId === model.id && model.enabled !== false)}
                  checked={model.enabled !== false}
                  onCheckedChange={checked => {
                    void apply(() => toggleModelEnabled(model.id, checked), '已保存模型状态');
                  }}
                />
              </div>
            ))}
          </Card>
        ) : (
          <EmptyState
            icon={<Cpu className="h-5 w-5" />}
            title="未检测到模型列表"
            description="连接flint-daemon后会自动加载已配置的模型目录，也可以在下方配置供应商端点。"
            className="py-6"
          />
        )}
      </Card>

      <CatalogWorkbench />
      <Card render={<section />} variant="outlined" className="space-y-3 p-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-medium text-text">供应商接入配置</h3>
            <p className="text-xs text-text-muted">
              编辑未保存时会触发Kettu设置浮层的脏草稿离开守卫。
            </p>
          </div>
          <Select
            ariaLabel="AI供应商"
            value={selectedProvider}
            options={providerOptions}
            disabled={busy || providerDirty}
            onValueChange={handleProviderChange}
          />
        </div>

        <div className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs text-text-muted" htmlFor="flint-provider-base-url">
              API Base URL
            </label>
            <Input
              disabled={busy}
              id="flint-provider-base-url"
              value={baseUrl}
              placeholder="https://api.openai.com/v1"
              onChange={e => {
                setBaseUrl(e.target.value);
                setSavedFeedback(null);
              }}
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs text-text-muted" htmlFor="flint-provider-api-key">
              API Key
            </label>
            <Input
              disabled={busy}
              id="flint-provider-api-key"
              type="password"
              value={apiKey}
              placeholder="留空以保留已保存的密钥"
              onChange={e => {
                setApiKey(e.target.value);
                setSavedFeedback(null);
              }}
            />
          </div>

          <p className="text-xs text-text-muted">供应商连接按模型启用；请使用上方的模型开关。</p>
        </div>

        {error ? <ErrorCard title="配置保存失败" detail={error} /> : null}
        {savedFeedback ? <p className="text-xs text-success">{savedFeedback}</p> : null}

        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => handleProviderChange(selectedProvider)}
          >
            重置更改
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !providerDirty}
            onClick={() => {
              void handleSaveProvider();
            }}
          >
            {saving ? '保存中…' : '保存供应商配置'}
          </Button>
        </div>
      </Card>

      {/* Proxy configuration has its own searchable page. */}
      <AcpModelCatalog />

      <Card render={<section />} variant="outlined" className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 text-info" />
          <div>
            <div className="text-sm font-medium text-text">ACP / Antigravity账号状态</div>
            <div className="text-xs text-text-muted">
              {acpAuthStatus?.authenticated
                ? `已登录（${acpAuthStatus.accounts.length}个账号）`
                : '未连接或未登录ACP账号'}
            </div>
          </div>
        </div>
        <Badge className="font-mono">
          {!acpAuthStatus ? 'UNKNOWN' : acpAuthStatus.authenticated ? 'ACTIVE' : 'SIGNED OUT'}
        </Badge>
      </Card>
    </div>
  );
}
