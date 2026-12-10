import { FolderOpen, History } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import type { RegisteredSshWorkspace } from '@/domains/remote-workspaces/workbench';
import { Button, Input } from '@/ui/primitives';
import { remoteDirectory } from './RemoteFilePaths';

export interface WorkspacePathFormProps {
  connectionId: string;
  initialPath: string;
  recent: readonly RegisteredSshWorkspace[];
  disabled?: boolean;
  onOpen(path: string): Promise<void>;
}
/** Mount per connection. This field always denotes a path on the named host. */
export function WorkspacePathForm({ connectionId, initialPath, recent, disabled, onOpen }: WorkspacePathFormProps) {
  const id = useId();
  const [path, setPath] = useState(initialPath);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef(false);
  const trimmed = path.trim();
  const entries = [...new Set(recent.filter(row => row.connectionId === connectionId).map(row => row.rootPath))].slice(0, 5);
  const canonical = remoteDirectory(trimmed);
  const valid = canonical !== null;
  async function submit() {
    if (!valid || flight.current || disabled) return;
    flight.current = true; setPending(true); setError('');
    try { await onOpen(canonical); }
    catch { setError('没有打开工作区。请确认仍已连接、远端目录存在且有权读取。'); }
    finally { flight.current = false; setPending(false); }
  }
  return <form data-slot="remote-workspace-path-form" className="space-y-2" onSubmit={event => {
    event.preventDefault(); void submit();
  }} onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) event.preventDefault(); }}>
    <label htmlFor={id} className="text-sm font-medium">远端工作区路径</label>
    <div className="flex flex-wrap items-center gap-2">
      <Input id={id} value={path} onChange={e => { setPath(e.target.value); setError(''); }}
        spellCheck={false} disabled={pending || disabled} autoComplete="off"
        aria-describedby={id + '-help'} className="min-w-0 flex-[1_1_12rem] font-mono"
        placeholder="/srv/project" invalid={path !== '' && !valid} />
      <Button size="sm" type="submit" variant="primary" disabled={!valid || pending || disabled}>
        <FolderOpen className="size-3.5" aria-hidden />{pending ? '正在打开…' : '打开远端目录'}
      </Button>
    </div>
    <p id={id + '-help'} className="text-xs text-text-muted">输入该主机上的绝对路径，不使用本机目录选择器。</p>
    {entries.length > 0 && <div className="flex flex-wrap items-center gap-1" aria-label="此连接的最近工作区">
      <History aria-hidden className="size-3.5 text-text-muted" /><span className="text-xs text-text-muted">最近</span>
      {entries.map(value => <Button size="sm" variant="ghost" disabled={disabled || pending} key={value}
        onClick={() => { setPath(value); setError(''); }} className="max-w-full truncate font-mono">{value}</Button>)}
    </div>}
    {error && <p className="text-sm text-danger" role="alert">{error}</p>}
  </form>;
}
