import { useState } from 'react';
import { Button, Checkbox, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, Textarea } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import type { AIModelConfig, ModelCapability } from '@/infrastructure/config/types';
import { getEffectiveModelCapabilities } from '@/infrastructure/config/services/modelCategory';
import { useNotification } from '@/shared/notification-system';
import { settingsCopy } from '../../pages/shared/settingsCopy';

interface Props {
  model: AIModelConfig;
  onSave: (id: string, patch: Partial<AIModelConfig>) => Promise<void>;
  onClose: () => void;
}

const CAPABILITY_OPTIONS: readonly ModelCapability[] = [
  'text_chat',
  'function_calling',
  'image_understanding',
  'speech_recognition',
];

const REASONING_MODE_OPTIONS = [
  { value: '', label: 'Default' },
  { value: 'none', label: 'Off' },
  { value: 'enabled', label: 'Enabled' },
  { value: 'adaptive', label: 'Adaptive' },
];

/** Single-model editor dialog for context window, capabilities, reasoning mode and custom headers. */
export function ModelEditDialog({ model, onSave, onClose }: Props) {
  const { i18n } = useTranslation('settings/models');
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const notification = useNotification();

  const [contextWindow, setContextWindow] = useState(model.context_window ? String(model.context_window) : '');
  const [maxTokens, setMaxTokens] = useState(model.max_tokens ? String(model.max_tokens) : '');
  const [caps, setCaps] = useState<Set<ModelCapability>>(() => new Set(getEffectiveModelCapabilities(model)));
  const [reasoningMode, setReasoningMode] = useState<string>(
    model.reasoning && typeof model.reasoning === 'object' && 'mode' in model.reasoning
      ? String((model.reasoning as Record<string, unknown>).mode ?? '')
      : '',
  );
  const [headersJson, setHeadersJson] = useState(() => (
    model.custom_headers ? JSON.stringify(model.custom_headers, null, 2) : ''
  ));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const capLabel = (cap: ModelCapability) => {
    if (cap === 'text_chat') return s('Chat', '对话', '對話');
    if (cap === 'function_calling') return s('Tools', '工具', '工具');
    if (cap === 'image_understanding') return s('Vision', '视觉', '視覺');
    return s('Speech', '语音', '語音');
  };

  const toggleCap = (cap: ModelCapability, checked: boolean) => {
    setCaps(prev => {
      const next = new Set(prev);
      if (checked) next.add(cap);
      else next.delete(cap);
      return next;
    });
  };

  const handleSubmit = async () => {
    if (!model.id || saving) return;
    setError(null);
    let parsedHeaders: Record<string, string> | undefined;
    if (headersJson.trim()) {
      try {
        const obj = JSON.parse(headersJson);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          throw new Error('headers must be a JSON object');
        }
        parsedHeaders = Object.fromEntries(
          Object.entries(obj as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
        );
      } catch {
        setError(s('Custom headers must be a valid JSON object.', '自定义请求头必须是合法的 JSON 对象。', '自訂請求標頭必須是合法的 JSON 物件。'));
        return;
      }
    }

    const cwNum = contextWindow.trim() ? Number(contextWindow.trim()) : undefined;
    const mtNum = maxTokens.trim() ? Number(maxTokens.trim()) : undefined;
    if (cwNum !== undefined && (!Number.isInteger(cwNum) || cwNum < 1024)) {
      setError(s('Context window must be an integer >= 1024.', '上下文窗口必须是 >= 1024 的整数。', '上下文視窗必須是 >= 1024 的整數。'));
      return;
    }
    if (mtNum !== undefined && (!Number.isInteger(mtNum) || mtNum < 1)) {
      setError(s('Max output tokens must be a positive integer.', '最大输出 Token 必须是正整数。', '最大輸出 Token 必須是正整數。'));
      return;
    }

    const baseReasoning = model.reasoning && typeof model.reasoning === 'object'
      ? { ...(model.reasoning as Record<string, unknown>) }
      : {};
    const nextReasoning = reasoningMode
      ? { ...baseReasoning, mode: reasoningMode }
      : (Object.keys(baseReasoning).length > 0 ? { ...baseReasoning, mode: undefined } : undefined);

    setSaving(true);
    try {
      await onSave(model.id, {
        context_window: cwNum,
        max_tokens: mtNum,
        capabilities: Array.from(caps),
        custom_headers: parsedHeaders,
        reasoning: nextReasoning as AIModelConfig['reasoning'],
      });
      notification.success(s('Model updated', '模型配置已更新', '模型設定已更新'));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : s('Failed to save model', '保存模型失败', '儲存模型失敗'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }} size="md">
      <DialogHeader>
        <DialogTitle>{s(`Edit ${model.model_name}`, `编辑 ${model.model_name}`, `編輯 ${model.model_name}`)}</DialogTitle>
        <DialogClose disabled={saving} />
      </DialogHeader>
      <DialogBody>
        <div style={{ display: 'grid', gap: 14 }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Field label={s('Context window', '上下文窗口', '上下文視窗')} controlWidth="fill">
              <Input size="sm" inputMode="numeric" placeholder="128000" value={contextWindow} disabled={saving}
                onChange={e => setContextWindow(e.target.value)} />
            </Field>
            <Field label={s('Max output tokens', '最大输出 Token', '最大輸出 Token')} controlWidth="fill">
              <Input size="sm" inputMode="numeric" placeholder="8192" value={maxTokens} disabled={saving}
                onChange={e => setMaxTokens(e.target.value)} />
            </Field>
          </div>
          <Field label={s('Capabilities', '能力标签', '能力標籤')} controlWidth="fill">
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
              {CAPABILITY_OPTIONS.map(cap => (
                <Checkbox key={cap} label={capLabel(cap)} checked={caps.has(cap)} disabled={saving}
                  onChange={e => toggleCap(cap, e.target.checked)} />
              ))}
            </div>
          </Field>
          <Field label={s('Reasoning mode', '推理模式', '推理模式')} controlWidth="fill">
            <Select size="sm" value={reasoningMode} disabled={saving}
              options={REASONING_MODE_OPTIONS.map(opt => ({
                value: opt.value,
                label: opt.value === '' ? s('Default', '默认', '預設')
                  : opt.value === 'none' ? s('Off', '关闭', '關閉')
                    : opt.value === 'enabled' ? s('Enabled', '开启', '開啟')
                      : s('Adaptive', '自适应', '自適應'),
              }))}
              onValueChange={val => setReasoningMode(String(Array.isArray(val) ? val[0] : val))} />
          </Field>
          <Field label={s('Custom headers (JSON)', '自定义请求头 (JSON)', '自訂請求標頭 (JSON)')} controlWidth="fill">
            <Textarea rows={4} placeholder={'{\n  "X-Custom": "value"\n}'} value={headersJson} disabled={saving}
              onChange={e => setHeadersJson(e.target.value)} />
          </Field>
          {error && <p role="alert" style={{ color: 'var(--color-danger, #ef4444)', margin: 0 }}>{error}</p>}
        </div>
      </DialogBody>
      <DialogFooter separator>
        <Button size="sm" variant="outline" disabled={saving} onClick={onClose}>{s('Cancel', '取消', '取消')}</Button>
        <Button size="sm" variant="primary" loading={saving} onClick={() => void handleSubmit()}>
          {s('Save', '保存', '儲存')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
