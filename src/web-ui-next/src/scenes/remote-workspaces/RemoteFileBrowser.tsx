import { ArrowUp, Download, File, Folder, Link, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { controllerRemoteFiles } from '@/domains/remote-workspaces/RemoteFileAdapter';
import { Button, cn } from '@/ui/primitives';
import type { RemoteFileBrowserAdapter, RemoteFileBrowserProps, RemoteFileEntry, RemoteFileTarget } from './RemoteFileBrowserProps';
import { checkedListing, remoteDirectory } from './RemoteFilePaths';
import { RemoteFileTransferPanel } from './RemoteFileTransferPanel';
import { useRemoteFileTransfer } from './RemoteFileTransferState';

export type { RemoteFileBrowserProps } from './RemoteFileBrowserProps';

type DirectoryView = { directory: string; revision: number; adapter: RemoteFileBrowserAdapter } &
  ({ entries: RemoteFileEntry[]; failed?: false } | { failed: true });

function DirectoryBrowser({ adapter, target, root, transferReady, onSelect, selectDirectoriesOnly }:
  Pick<RemoteFileBrowserProps, 'transferReady' | 'onSelect' | 'selectDirectoriesOnly'> &
  { adapter: RemoteFileBrowserAdapter; target: RemoteFileTarget; root: string }) {
  const [directory, setDirectory] = useState(root);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<DirectoryView | null>(null);
  const refresh = () => setRevision(r => r + 1);
  useEffect(() => {
    const owner = new AbortController();
    const stamp = { directory, revision, adapter };
    async function load() {
      try {
        const entries = checkedListing(directory, await adapter.readDir(target, directory, owner.signal));
        if (!owner.signal.aborted) setResult({ ...stamp, entries });
      } catch {
        if (!owner.signal.aborted) setResult({ ...stamp, failed: true });
      }
    }
    void load();
    return () => owner.abort();
  }, [adapter, directory, revision, target]);

  // Do not leave the previous directory actionable while the new READDIR is pending.
  const current = result?.directory === directory && result.revision === revision && result.adapter === adapter ? result : null;
  const port = transferReady && target.workspaceId ? adapter.transfer : undefined;
  const transfer = useRemoteFileTransfer(target, port, refresh);
  const enter = (path: string) => { setDirectory(path); refresh(); };
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={directory === root || transfer.busy}
        onClick={() => enter(directory.slice(0, directory.lastIndexOf('/')) || '/')}>
        <ArrowUp aria-hidden className="size-3.5" />上一级
      </Button>
      <Button size="sm" disabled={transfer.busy} onClick={refresh}><RefreshCw aria-hidden className="size-3.5" />刷新目录</Button>
      {onSelect && <Button size="sm" disabled={!current || current.failed || transfer.busy}
        onClick={() => onSelect(directory, target)}>选择当前目录</Button>}
    </div>
    <p className="break-all font-mono text-sm" aria-label="当前远端目录">{directory}</p>
    {!current ? <p role="status">正在读取远端目录…</p> :
      current.failed ? <p role="alert">无法读取远端目录。请检查连接和目录权限后刷新。</p> :
      current.entries.length === 0 ? <p role="status">远端目录为空。</p> :
      <ul aria-label="远端目录项" className="max-h-72 overflow-auto">
        {current.entries.map(entry => {
          const Icon = entry.isSymlink ? Link : entry.isDir ? Folder : File;
          return <li key={entry.path} className="flex flex-wrap items-center gap-2 border-b border-border py-1">
            <Icon aria-hidden className="size-4 shrink-0 text-text-muted" />
            {!entry.isSymlink && (entry.isDir || (entry.isFile && onSelect && !selectDirectoriesOnly))
              ? <Button size="sm" variant="ghost" className="max-w-full whitespace-normal break-all"
                  disabled={transfer.busy} onClick={() => entry.isDir ? enter(entry.path) : onSelect?.(entry.path, target)}>
                  {entry.name}</Button>
              : <span className="break-all text-sm">{entry.name}{entry.isSymlink && '（符号链接，不跟随）'}</span>}
            {entry.isFile && !entry.isDir && !entry.isSymlink && <Button size="sm" variant="ghost"
              aria-label={`下载 ${entry.name}`} disabled={!port || transfer.busy}
              onClick={() => void transfer.pick('download', directory, entry)}>
              <Download aria-hidden className="size-3.5" />下载</Button>}
          </li>;
        })}
      </ul>}
    <RemoteFileTransferPanel controls={transfer} available={!!port} directory={current && !current.failed ? directory : null} />
  </>;
}

/** No controller fallback for a peer, even when connection and workspace IDs happen to match. */
export function RemoteFileBrowser(props: RemoteFileBrowserProps) {
  const { connectionId, workspaceId, scopeKey, surface = 'controller' } = props;
  const adapter = props.adapter ?? (surface === 'controller' ? controllerRemoteFiles : undefined);
  const target = useMemo(() => connectionId ? { connectionId, workspaceId, scopeKey } : null, [connectionId, workspaceId, scopeKey]);
  const root = remoteDirectory(props.rootPath);
  const reason = !target || !props.connected ? '连接后才能浏览远端文件。' : !props.fileServiceReady
    ? '远端文件服务尚未就绪。' : !root ? '需要有效的远端绝对目录。' : !adapter ? '此设备没有提供远端文件接口。' : '';
  return <section data-slot="remote-file-browser" aria-label="远端文件" className={cn('grid min-w-0 gap-3', props.className)}>
    <h3 className="text-sm font-medium">远端文件</h3>
    {reason || !target || !root || !adapter ? <p role="status" className="text-sm text-text-muted">{reason}</p>
      : <DirectoryBrowser key={JSON.stringify([surface, connectionId, workspaceId, scopeKey, root])}
          adapter={adapter} target={target} root={root} onSelect={props.onSelect}
          selectDirectoriesOnly={props.selectDirectoriesOnly} transferReady={props.transferReady} />}
  </section>;
}
