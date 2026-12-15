import { memo, useEffect, useRef, useState } from 'react';
import { selectSessionModel, selectSessionMode } from '@/domains/chat-engine';
import { loadHarnesses, type Choice } from '@/domains/chat-engine/composerControls';
import { updateComposer, type ServiceTier } from '@/domains/chat-engine/composerDraft';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { AcpComposerControls } from './AcpComposerControls';
import { ComposerSelect } from './ComposerSelect';
import { ReasoningEffortControl } from './ReasoningEffortControl';
import { useComposerRouting } from './useComposerRouting';

export interface ModelSelectorProps {
  sessionId: string; workspaceId?: string | null; workspacePath?: string | null; disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
}

export const ModelSelector = memo(function ModelSelector({ sessionId, workspaceId, workspacePath, disabled = false, onBusyChange }: ModelSelectorProps) {
  const { draft, models, model, modelId, mode, clientId, supportsTier } = useComposerRouting(sessionId, workspaceId, true);
  const loading = useChatInteractionStore(s => s.modelsLoading);
  const [presets, setPresets] = useState<Choice[]>([]);
  const [presetError, setPresetError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  useEffect(() => {
    if (clientId) return;
    const controller = new AbortController();
    setPresetError('');
    void loadHarnesses(workspacePath, controller.signal).then(rows => {
      if (!controller.signal.aborted) setPresets(rows);
    }).catch(e => { if (!controller.signal.aborted) setPresetError(String(e)); });
    return () => controller.abort();
  }, [workspacePath, clientId, refresh]);
  const run = (op: () => Promise<void>) => {
    if (disabled || pending.current) return;
    pending.current = true; setBusy(true); onBusyChange?.(true);
    void op().catch(error => useChatStreamStore.getState().setSessionError(sessionId, String(error)))
      .finally(() => { pending.current = false; setBusy(false); onBusyChange?.(false); });
  };
  const locked = disabled || busy;
  if (clientId) return <AcpComposerControls key={sessionId + clientId} disabled={locked} run={run}
    target={{ sessionId, clientId, workspaceId: workspaceId ?? undefined, workspacePath: workspacePath ?? undefined }} />;
  const modelChoices = models.filter(m => m.enabled !== false).map(m => ({ value: m.id, label: (m.name || m.modelName) + ' · ' + m.provider }));
  if (!model) modelChoices.unshift({ value: modelId ?? '', label: loading ? '加载模型…' : modelId || '会话默认' });
  const presetValue = mode || 'standard';
  const efforts = model?.efforts ?? [];
  return <>
    <ComposerSelect label="选择 AI 模型" shortLabel="" disabled={locked || !models.length} value={modelId ?? ''} options={modelChoices}
      onChange={id => run(() => selectSessionModel(sessionId, id))} />
    <ReasoningEffortControl label="思考强度" shortLabel="思考" disabled={locked || !efforts.length} value={draft.reasoningEffort ?? ''}
      options={[{ value: '', label: efforts.length ? '自动' : '未声明' }, ...efforts]}
      onChange={id => { if (model) run(() => selectSessionModel(sessionId, model.id, undefined, id || null)); }} />
    <ComposerSelect label="速度档" shortLabel="速度" disabled={locked || !supportsTier} value={supportsTier ? draft.serviceTier ?? '' : ''}
      options={[...(!draft.serviceTier || !supportsTier ? [{ value: '', label: supportsTier ? '跟随会话' : '未声明' }] : []),
        { value: 'default', label: '标准' }, { value: 'priority', label: '快速' }, { value: 'flex', label: '弹性' }]}
      onChange={id => updateComposer(sessionId, () => ({ serviceTier: id as ServiceTier }))} />
    <ComposerSelect label="Harness" shortLabel="模式" disabled={locked || !presets.length} value={presetValue}
      options={presets.some(p => p.value === presetValue) ? presets : [{ value: presetValue, label: presetValue }, ...presets]}
      onChange={id => run(() => selectSessionMode(sessionId, id))} />
    {presetError && <button type="button" className="text-xs text-warning" title={presetError} onClick={() => setRefresh(n => n + 1)}>重试预设</button>}
  </>;
});
