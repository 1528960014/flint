import { useEffect, useRef, useState, type FormEvent } from 'react';
import { daemonSdk, type AcpClientSummary } from '@/daemon-sdk';
import { NativeSelect, Textarea, Button, Dialog, DialogContent, DialogDescription, DialogTitle, Input } from '@/ui/primitives';
import {
  configureAssistant, createAssistant, errorMessage,
  type AssistantWorkspace, type WorkspacePatch,
} from './assistantData';

interface Props {
  workspace?: AssistantWorkspace;
  onClose: () => void;
  onSaved: (ws: AssistantWorkspace) => void;
}

function EngineField({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const [clients, setClients] = useState<AcpClientSummary[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void Promise.all([
      daemonSdk.acp.listClients(controller.signal),
      daemonSdk.acp.probeClientRequirements(controller.signal),
    ]).then(([catalog, probes]) => {
      if (controller.signal.aborted) return;
      const runnable = new Set(probes.filter(probe => probe.runnable === true).map(probe => probe.id));
      setClients(catalog.filter(client => client.enabled === true && runnable.has(client.id)));
    }).catch(reason => {
      if (!controller.signal.aborted) setError(errorMessage(reason));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [attempt]);

  return (
    <div className="grid gap-1.5">
      <label className="grid gap-1.5">引擎
        <NativeSelect value={value} onChange={event => onChange(event.target.value)}
          className="w-full">
          <option value="builtin">Standard（内置）</option>
          {value !== 'builtin' && !clients.some(client => client.id === value) && (
            <option value={value} disabled>{value}（当前配置）</option>
          )}
          {clients.map(client => <option key={client.id} value={client.id}>{client.name || client.id}</option>)}
        </NativeSelect>
      </label>
      {loading && <p role="status" className="text-xs text-text-muted">正在检查可用引擎…</p>}
      {error && (
        <div className="flex items-center gap-2">
          <p role="alert" className="min-w-0 break-words text-xs text-danger">无法加载可用引擎：{error}</p>
          <Button size="sm" onClick={() => setAttempt(n => n + 1)}>重新检查</Button>
        </div>
      )}
    </div>
  );
}

type SaveState =
  | { status: 'idle' | 'saving' }
  | { status: 'failed'; message: string }
  | { status: 'saved'; workspace: AssistantWorkspace };

export function AssistantConfigDialog({ workspace, onClose, onSaved }: Props) {
  return <AssistantForm key={workspace?.id ?? ''} workspace={workspace} onClose={onClose} onSaved={onSaved} />;
}

function AssistantForm({ workspace, onClose, onSaved }: Props) {
  // Keep the opened draft's baseline if a roster refresh arrives mid-edit.
  const [original] = useState(workspace);
  const currentEngine = original?.harnessType?.trim();
  const initialEngine = !currentEngine || currentEngine === 'flint' ? 'builtin' : currentEngine;
  const [name, setName] = useState(original?.name ?? '');
  const [description, setDescription] = useState(original?.description ?? '');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [engine, setEngine] = useState(initialEngine);
  const [save, setSave] = useState<SaveState>({ status: 'idle' });
  const submitted = useRef(false);
  useEffect(() => () => { submitted.current = false; }, []);

  const patch: WorkspacePatch = {};
  if (name.trim() !== original?.name.trim()) patch.name = name.trim();
  if (description.trim() !== (original?.description ?? '').trim()) patch.description = description.trim() || null;
  if (engine !== initialEngine) {
    patch.harnessType = engine;
    patch.harnessModelId = null; // A model selected for the previous engine may not exist in the new one.
  }
  const canSave = !!name.trim() && (!original || Object.keys(patch).length > 0);
  const busy = save.status === 'saving';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSave || submitted.current) return;
    submitted.current = true;
    setSave({ status: 'saving' });
    let saved: AssistantWorkspace;
    try {
      saved = original
        ? await configureAssistant(original.id, patch)
        : await createAssistant(name.trim(), description.trim(), systemPrompt.trim());
    } catch (reason) {
      if (submitted.current) {
        submitted.current = false;
        setSave({ status: 'failed', message: errorMessage(reason) });
      }
      return;
    }
    if (!submitted.current) return;
    setSave({ status: 'saved', workspace: saved });
    onSaved(saved);
  }

  return (
    <Dialog open canClose={() => !busy} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-md space-y-4 overflow-y-auto p-5">
        <DialogTitle>{original ? '配置助理' : '新建助理'}</DialogTitle>
        <DialogDescription>
          {original ? '修改工作区名称、描述或运行引擎。' : '新助理使用默认引擎，创建后可在配置中更改。'}
        </DialogDescription>
        {save.status === 'saved' ? (
          <>
            <div role="status" className="grid gap-1 break-words text-sm">
              <strong>{original ? '已保存' : '已创建'}：{save.workspace.name}</strong>
              <span className="break-all text-text-muted">{save.workspace.rootPath}</span>
            </div>
            <div className="flex justify-end"><Button onClick={onClose}>完成</Button></div>
          </>
        ) : (
          <form onSubmit={submit} aria-busy={busy} className="space-y-4">
            <fieldset disabled={busy} className="grid min-w-0 gap-3 text-sm">
              <label className="grid gap-1.5">工作区名称
                <Input required value={name} onChange={event => setName(event.target.value)} />
              </label>
              <label className="grid gap-1.5">描述
                <Textarea rows={2} value={description} onChange={event => setDescription(event.target.value)} />
              </label>
              {original ? <EngineField value={engine} onChange={setEngine} /> : (
                <label className="grid gap-1.5">系统提示（可选）
                  <Textarea rows={3} value={systemPrompt} onChange={event => setSystemPrompt(event.target.value)} />
                </label>
              )}
            </fieldset>
            {save.status === 'failed' && <p role="alert" className="break-words text-sm text-danger">保存失败：{save.message}</p>}
            <div className="flex justify-end gap-2">
              <Button disabled={busy} onClick={onClose}>取消</Button>
              <Button type="submit" variant="primary" disabled={busy || !canSave}>
                {busy ? '保存中…' : save.status === 'failed' ? '重试' : original ? '保存' : '创建'}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
