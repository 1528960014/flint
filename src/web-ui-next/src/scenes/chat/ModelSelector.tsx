import { useMemo } from 'react';
import { selectSessionModel } from '@/domains/chat-engine';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { Select, type SelectOption } from '@/ui';

export interface ModelSelectorProps {
  sessionId: string;
  disabled?: boolean;
}

const MODE_OPTIONS: readonly SelectOption[] = [
  { value: 'agent', label: 'Agent' },
  { value: 'plan', label: 'Plan' },
  { value: 'ask', label: 'Ask' },
];

export function ModelSelector({ sessionId, disabled = false }: ModelSelectorProps) {
  const models = useChatInteractionStore(state => state.availableModels);
  const modelsLoading = useChatInteractionStore(state => state.modelsLoading);
  const selectedModelId = useChatInteractionStore(
    state => state.draftsBySession[sessionId]?.modelId,
  );
  const selectedMode = useChatInteractionStore(
    state => state.draftsBySession[sessionId]?.mode ?? 'agent',
  );
  const defaultModelId = useSettingsConfigStore(state => state.defaultModelId);
  const setSessionModeOverride = useChatInteractionStore(state => state.setSessionModeOverride);

  const modelOptions = useMemo<SelectOption[]>(() => {
    if (models.length === 0) {
      return [{ value: 'default', label: modelsLoading ? '加载模型…' : '默认模型' }];
    }
    return models
      .filter(m => m.enabled !== false)
      .map(m => ({
        value: m.id,
        label: m.name || m.modelName,
      }));
  }, [models, modelsLoading]);

  const activeModelValue =
    selectedModelId ??
    (defaultModelId && modelOptions.some(o => o.value === defaultModelId)
      ? defaultModelId
      : undefined) ??
    modelOptions[0]?.value ??
    'default';

  return (
    <div className="flex items-center gap-1.5">
      <Select
        ariaLabel="选择对话模式"
        value={selectedMode}
        options={MODE_OPTIONS}
        disabled={disabled}
        onValueChange={nextMode => setSessionModeOverride(sessionId, nextMode)}
        className="h-7 min-w-[84px] px-2 text-xs"
      />
      <Select
        ariaLabel="选择 AI 模型"
        value={activeModelValue}
        options={modelOptions}
        disabled={disabled || models.length === 0}
        onValueChange={nextModelId => {
          if (nextModelId !== 'default') {
            void selectSessionModel(sessionId, nextModelId).catch(() => {});
          }
        }}
        className="h-7 min-w-[148px] max-w-[220px] px-2 text-xs"
      />
    </div>
  );
}
