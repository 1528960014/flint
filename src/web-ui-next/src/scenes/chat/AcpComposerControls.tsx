import { useEffect, useState } from 'react';
import type { AcpSessionOptions } from '@/daemon-sdk';
import { loadAcpControls, setAcpControl, setAcpModel, type AcpTarget } from '@/domains/chat-engine/composerControls';
import { ComposerSelect } from './ComposerSelect';

export function AcpComposerControls({ target, disabled, run }: {
  target: AcpTarget; disabled: boolean; run: (op: () => Promise<void>) => void;
}) {
  const { sessionId, clientId, workspaceId, workspacePath } = target;
  const [options, setOptions] = useState<AcpSessionOptions | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void loadAcpControls({ sessionId, clientId, workspaceId, workspacePath }, controller.signal).then(result => {
      if (!controller.signal.aborted) setOptions(result);
    }).catch(e => { if (!controller.signal.aborted) setError(String(e)); });
    return () => controller.abort();
  }, [sessionId, clientId, workspaceId, workspacePath]);
  const choices = options?.availableModels ?? [];
  return <>
    <span className="px-1 text-xs text-accent">ACP · {clientId}</span>
    {choices.length > 0 && <ComposerSelect label="选择 AI 模型" value={options?.currentModelId ?? ''} disabled={disabled}
      options={[...(!options?.currentModelId ? [{ value: '', label: '会话默认' }] : []), ...choices.map(m => ({ value: m.id, label: m.name }))]}
      onChange={id => run(async () => setOptions(await setAcpModel(target, id)))} />}
    {options?.configOptions?.filter(o => o.id !== options.modelConfigId).map(o => <ComposerSelect key={o.id} label={o.name || o.id}
      value={String(o.currentValue)} disabled={disabled} options={o.type === 'boolean' ?
        [{ value: 'false', label: '关' }, { value: 'true', label: '开' }] : o.options.map(v => ({ value: v.value, label: v.name }))}
      onChange={v => run(async () => setOptions(await setAcpControl(target, o.id, o.type === 'boolean' ? v === 'true' : v)))} />)}
    {(!choices.length || error) && <button type="button" disabled={disabled} title={error || '连接代理并读取其声明的模型与档位'}
      onClick={() => run(async () => { setOptions(await loadAcpControls(target, undefined, false)); setError(''); })}
      className="text-xs text-text-muted">{error ? '选项读取失败 · 连接重试' : '连接并读取 ACP 选项'}</button>}
  </>;
}
