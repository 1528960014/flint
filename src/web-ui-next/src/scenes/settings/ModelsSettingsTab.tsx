import { Cpu, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { Button, EmptyState, ErrorCard, Input, Select, Switch } from '@/ui';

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
    setSectionDirty,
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
      setSectionDirty: s.setSectionDirty,
    })),
  );

  const [selectedProvider, setSelectedProvider] = useState<string>('openai');
  const existingProvider = providersById[selectedProvider];
  const [baseUrl, setBaseUrl] = useState<string>(existingProvider?.baseUrl ?? '');
  const [apiKey, setApiKey] = useState<string>(existingProvider?.apiKey ?? '');
  const [providerEnabled, setProviderEnabled] = useState<boolean>(
    existingProvider?.enabled ?? true,
  );
  const [savedFeedback, setSavedFeedback] = useState<string | null>(null);

  const modelSelectOptions = modelConfigs.map(model => ({
    value: model.id,
    label: `${model.name} (${model.provider})`,
    disabled: model.enabled === false,
  }));

  const handleProviderChange = (nextProvider: string) => {
    setSelectedProvider(nextProvider);
    const stored = providersById[nextProvider];
    setBaseUrl(stored?.baseUrl ?? '');
    setApiKey(stored?.apiKey ?? '');
    setProviderEnabled(stored?.enabled ?? true);
    setSavedFeedback(null);
    setSectionDirty('models', false);
  };

  const handleSaveProvider = async () => {
    setSavedFeedback(null);
    try {
      await saveProviderConfig({
        provider: selectedProvider,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim(),
        enabled: providerEnabled,
      });
      setSavedFeedback(`已保存 ${selectedProvider} 供应商配置`);
    } catch {
      // Error surfaced via store.
    }
  };

  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h2 className="text-base font-semibold text-text">模型与供应商</h2>
        <p className="text-xs text-text-muted">
          管理默认对话模型、已配置模型开关与 AI 供应商连接参数（通过 flint-daemon config 域持久化）。
        </p>
      </header>

      <section className="space-y-3 rounded-xl border border-border bg-surface p-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium text-text">默认对话模型</div>
            <div className="text-xs text-text-muted">新建会话时默认采用的推理模型</div>
          </div>
          {modelSelectOptions.length > 0 ? (
            <Select
              ariaLabel="默认对话模型"
              value={defaultModelId ?? undefined}
              options={modelSelectOptions}
              placeholder="选择默认模型"
              onValueChange={val => {
                void setDefaultModel(val);
              }}
            />
          ) : (
            <span className="text-xs text-text-muted">暂无已同步模型</span>
          )}
        </div>

        {modelConfigs.length > 0 ? (
          <div className="divide-y divide-border rounded-lg border border-border bg-canvas/50">
            {modelConfigs.map(model => (
              <div key={model.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-text">{model.name}</span>
                    <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-text-muted">
                      {model.provider}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-[11px] text-text-muted">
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
                  checked={model.enabled !== false}
                  onCheckedChange={checked => {
                    void toggleModelEnabled(model.id, checked);
                  }}
                />
              </div>
            ))}
          </div>
        ) : (
          <EmptyState
            icon={<Cpu className="h-5 w-5" />}
            title="未检测到模型列表"
            description="连接 flint-daemon 后会自动加载已配置的模型目录，也可以在下方配置供应商端点。"
            className="py-6"
          />
        )}
      </section>

      <section className="space-y-3 rounded-xl border border-border bg-surface p-4">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-medium text-text">供应商接入配置</h3>
            <p className="text-xs text-text-muted">
              编辑未保存时会触发 Kettu 设置浮层的脏草稿离开守卫。
            </p>
          </div>
          <Select
            ariaLabel="AI 供应商"
            value={selectedProvider}
            options={PROVIDER_OPTIONS}
            onValueChange={handleProviderChange}
          />
        </div>

        <div className="space-y-3">
          <div className="space-y-1">
            <label className="text-xs text-text-muted" htmlFor="flint-provider-base-url">
              API Base URL
            </label>
            <Input
              id="flint-provider-base-url"
              value={baseUrl}
              placeholder="https://api.openai.com/v1"
              onChange={e => {
                setBaseUrl(e.target.value);
                setSectionDirty('models', true);
              }}
            />
          </div>

          <div className="space-y-1">
            <label className="text-xs text-text-muted" htmlFor="flint-provider-api-key">
              API Key
            </label>
            <Input
              id="flint-provider-api-key"
              type="password"
              value={apiKey}
              placeholder="sk-..."
              onChange={e => {
                setApiKey(e.target.value);
                setSectionDirty('models', true);
              }}
            />
          </div>

          <div className="flex items-center justify-between pt-1">
            <span className="text-xs text-text-muted">启用该供应商</span>
            <Switch
              ariaLabel="启用该供应商"
              checked={providerEnabled}
              onCheckedChange={checked => {
                setProviderEnabled(checked);
                setSectionDirty('models', true);
              }}
            />
          </div>
        </div>

        {error ? <ErrorCard title="配置保存失败" detail={error} /> : null}
        {savedFeedback ? <p className="text-xs text-success">{savedFeedback}</p> : null}

        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => handleProviderChange(selectedProvider)}
          >
            重置更改
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={saving}
            onClick={() => {
              void handleSaveProvider();
            }}
          >
            {saving ? '保存中…' : '保存供应商配置'}
          </Button>
        </div>
      </section>

      <section className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface px-4 py-3">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 text-info" />
          <div>
            <div className="text-sm font-medium text-text">ACP / Antigravity 账号状态</div>
            <div className="text-xs text-text-muted">
              {acpAuthStatus?.authenticated
                ? `已登录（${acpAuthStatus.accounts.length} 个账号）`
                : '未连接或未登录 ACP 账号'}
            </div>
          </div>
        </div>
        <span className="rounded-md border border-border bg-canvas px-2 py-0.5 text-[11px] font-mono text-text-muted">
          {acpAuthStatus?.authenticated ? 'ACTIVE' : 'OFFLINE'}
        </span>
      </section>
    </div>
  );
}
