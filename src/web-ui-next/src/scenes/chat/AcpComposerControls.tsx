import { useEffect, useState } from 'react';
import type { AcpSessionOptions } from '@/daemon-sdk';
import { loadAcpControls, setAcpControl, setAcpModel, type AcpTarget } from '@/domains/chat-engine/composerControls';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { ComposerSelect } from './ComposerSelect';
import { ReasoningEffortControl } from './ReasoningEffortControl';

function isThoughtOption(option: { id: string; category?: string | null; type: string }) {
  if (option.type !== 'select') return false;
  const cat = (option.category ?? '').toLowerCase();
  const id = option.id.toLowerCase();
  return cat === 'thought_level' || id === 'thought_level' || id === 'thinking' || id.includes('reasoning') || id.includes('effort');
}

export function AcpComposerControls({ target, disabled, run }: {
  target: AcpTarget; disabled: boolean; run: (op: () => Promise<void>) => void;
}) {
  const { sessionId, clientId, workspaceId, workspacePath } = target;
  const [options, setOptions] = useState<AcpSessionOptions | null>(null);
  const [error, setError] = useState('');
  const [reloadSeq, setReloadSeq] = useState(0);
  const [fallbackNotice, setFallbackNotice] = useState('');
  const isAntigravity = /^antigravity/i.test(clientId);

  useEffect(() => {
    if (!isAntigravity) return;
    return domainEventBus.on('acp:accountSwitched', () => {
      setFallbackNotice('');
      setReloadSeq(n => n + 1);
    });
  }, [isAntigravity]);

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void loadAcpControls({ sessionId, clientId, workspaceId, workspacePath }, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setOptions(result);
      const list = result.availableModels ?? [];
      if (result.currentModelId && list.length > 0 && !list.some(m => m.id === result.currentModelId)) {
        setFallbackNotice(`原模型 ${result.currentModelId} 在当前账号不可用，已回退到可用列表`);
      } else {
        setFallbackNotice('');
      }
    }).catch(e => { if (!controller.signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [sessionId, clientId, workspaceId, workspacePath, reloadSeq]);

  const choices = options?.availableModels ?? [];
  const currentId = options?.currentModelId ?? '';
  const matched = currentId ? choices.some(m => m.id === currentId) : false;
  const effectiveModelId = matched ? currentId : (choices[0]?.id ?? '');
  return <>
    <span className="px-1 text-xs text-accent">ACP · {clientId}</span>
    {choices.length > 0 && <ComposerSelect label="选择 AI 模型" shortLabel="" value={effectiveModelId} disabled={disabled}
      options={[...(!effectiveModelId ? [{ value: '', label: '会话默认' }] : []), ...choices.map(m => ({ value: m.id, label: m.name }))]}
      onChange={id => run(async () => {
        try {
          setOptions(await setAcpModel(target, id));
          setFallbackNotice('');
        } catch (err) {
          setReloadSeq(n => n + 1);
          throw err;
        }
      })} />}
    {fallbackNotice ? <span role="status" className="text-meta text-warning">{fallbackNotice}</span> : null}
    {options?.configOptions?.filter(o => o.id !== options.modelConfigId).map(o => isThoughtOption(o) && o.type === 'select' ? (
      <ReasoningEffortControl key={o.id} label={o.name || o.id} shortLabel="思考" value={String(o.currentValue)} disabled={disabled}
        options={o.options.map(v => ({ value: v.value, label: v.name }))}
        onChange={v => run(async () => setOptions(await setAcpControl(target, o.id, v)))} />
    ) : (
      <ComposerSelect key={o.id} label={o.name || o.id}
        value={String(o.currentValue)} disabled={disabled} options={o.type === 'boolean' ?
          [{ value: 'false', label: '关' }, { value: 'true', label: '开' }] : o.options.map(v => ({ value: v.value, label: v.name }))}
        onChange={v => run(async () => setOptions(await setAcpControl(target, o.id, o.type === 'boolean' ? v === 'true' : v)))} />
    ))}
    {(!choices.length || error) && <button type="button" disabled={disabled} title={error || '连接代理并读取其声明的模型与档位'}
      onClick={() => run(async () => { setOptions(await loadAcpControls(target, undefined, false)); setError(''); })}
      className="text-xs text-text-muted">{error ? '选项读取失败 · 连接重试' : '连接并读取 ACP 选项'}</button>}
  </>;
}
