import { Skeleton } from '@/ui/feedback';
import { useLayoutEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { SlidingPill, Textarea, Button, Tabs, TabsList, TabsPanel, TabsTrigger } from '@/ui';
import { errorMessage, usableWorkspace, type AssistantWorkspace, type WorkspaceScope } from './assistantData';
import { personaFiles, readPersonaFile, writePersonaFile, type PersonaFile } from './personaApi';

const labels: Record<PersonaFile, string> = {
  'IDENTITY.md': '身份',
  'SOUL.md': '核心人设',
  'USER.md': '用户画像',
};
const documentKey = (workspace: WorkspaceScope, file: PersonaFile) =>
  JSON.stringify([workspace.id, workspace.rootPath, file]);

interface Buffer {
  baseline: string;
  text: string;
  phase: 'idle' | 'saving' | 'saved';
  error?: string;
}

// draftGuard's single port belongs to the engineering editor. Keep persona
// drafts in renderer memory across tab, assistant and scene unmounts instead.
const useBuffers = create<Record<string, Buffer | undefined>>(() => ({}));
const views = new Map<string, number>();
function releaseIfClean(key: string) {
  const buffer = useBuffers.getState()[key];
  if (views.has(key) || !buffer || buffer.phase === 'saving' || buffer.text !== buffer.baseline) return;
  const remaining = { ...useBuffers.getState() };
  delete remaining[key];
  useBuffers.setState(remaining, true);
}

function FileTab({ workspace, file }: { workspace: WorkspaceScope; file: PersonaFile }) {
  const key = documentKey(workspace, file);
  const dirty = useBuffers(state => state[key]?.text !== state[key]?.baseline);
  return <TabsTrigger value={file}>
    {labels[file]} · {file}{dirty && <span aria-label="未保存"> *</span>}
  </TabsTrigger>;
}

function DocumentEditor({ workspace: { id, rootPath }, file, onSaved }: {
  workspace: WorkspaceScope; file: PersonaFile; onSaved?: () => void;
}) {
  const key = documentKey({ id, rootPath }, file);
  const buffer = useBuffers(state => state[key]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const view = useRef<AbortSignal | null>(null);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    view.current = signal;
    views.set(key, (views.get(key) ?? 0) + 1);
    if (!useBuffers.getState()[key]) {
      setLoadError(null);
      void readPersonaFile({ id, rootPath }, file, signal).then(text => {
        if (!signal.aborted && !useBuffers.getState()[key]) {
          useBuffers.setState({ [key]: { baseline: text, text, phase: 'idle' } });
        }
      }).catch(reason => { if (!signal.aborted) setLoadError(errorMessage(reason)); });
    }
    return () => {
      controller.abort();
      const count = views.get(key)! - 1;
      if (count) views.set(key, count);
      else views.delete(key);
      releaseIfClean(key);
    };
  }, [key, id, rootPath, file, attempt]);

  function edit(text: string) {
    const current = useBuffers.getState()[key];
    if (!current || current.phase === 'saving' || view.current?.aborted) return;
    useBuffers.setState({ [key]: { baseline: current.baseline, text, phase: 'idle' } });
  }

  async function save() {
    const origin = view.current;
    const current = useBuffers.getState()[key];
    if (!origin || origin.aborted || !current || current.phase === 'saving' || current.text === current.baseline) return;
    useBuffers.setState({ [key]: { ...current, phase: 'saving', error: undefined } });
    // Keep the original target locked until its write settles, even if the
    // user switches away and back. No late result can mark another file saved.
    try {
      await writePersonaFile({ id, rootPath }, file, current.text);
    } catch (reason) {
      useBuffers.setState({ [key]: { ...current, phase: 'idle', error: errorMessage(reason) } });
      return;
    }
    useBuffers.setState({ [key]: { baseline: current.text, text: current.text, phase: 'saved' } });
    releaseIfClean(key);
    if (!origin.aborted) onSaved?.();
  }

  if (!buffer) {
    return loadError !== null
      ? <div className="space-y-2"><p role="alert">读取{file}失败：{loadError}</p>
          <Button size="sm" onClick={() => setAttempt(n => n + 1)}>重试</Button></div>
      : <div role="status" aria-busy="true" className="space-y-2"><p className="text-label text-text-muted">正在读取{file}…</p><Skeleton className="h-40" /></div>;
  }
  const dirty = buffer.text !== buffer.baseline;
  const saving = buffer.phase === 'saving';
  return <div className="space-y-3">
    <Textarea aria-label={file} value={buffer.text} readOnly={saving} rows={10} spellCheck={false}
      onChange={event => edit(event.target.value)}
      className="font-mono" />
    {buffer.error !== undefined && <p role="alert" className="break-words text-sm text-danger">
      保存{file}失败，草稿已保留：{buffer.error}
    </p>}
    <div className="flex flex-wrap items-center gap-2">
      <p role="status" className="mr-auto text-xs text-text-muted">
        {saving ? '正在保存…' : dirty ? '未保存' : buffer.phase === 'saved' ? `${file}已保存` : ''}
      </p>
      <Button size="sm" disabled={!dirty || saving} onClick={() => edit(buffer.baseline)}>取消</Button>
      <Button size="sm" variant="primary" disabled={!dirty || saving} onClick={() => void save()}>保存</Button>
    </div>
  </div>;
}

export function PersonaEditor({ workspace, onSaved }: { workspace: AssistantWorkspace; onSaved?: () => void }) {
  const [file, setFile] = useState<PersonaFile>('IDENTITY.md');
  if (!usableWorkspace(workspace)) return <p role="alert">助理工作区不可用，无法编辑人设文件。</p>;
  return <Tabs value={file} onValueChange={value => {
    const selected = personaFiles.find(name => name === value);
    if (selected) setFile(selected);
  }}>
    <TabsList aria-label="人设文件" className="flex-wrap">
      <SlidingPill />
      {personaFiles.map(name => <FileTab key={name} workspace={workspace} file={name} />)}
    </TabsList>
    <TabsPanel value={file} className="mt-3">
      <DocumentEditor key={documentKey(workspace, file)} workspace={workspace} file={file} onSaved={onSaved} />
    </TabsPanel>
  </Tabs>;
}
