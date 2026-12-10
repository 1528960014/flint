import { FolderSearch, PanelsTopLeft, SquareTerminal, Waypoints } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SshSavedConnection, SshStore, SshStoreSnapshot } from '@/domains/remote-workspaces/sshStoreTypes';
import { localSshIntent, remoteWorkbench, type RegisteredSshWorkspace, type RemoteWorkspaceIntent } from '@/domains/remote-workspaces/workbench';
import { Badge, Button } from '@/ui/primitives';
import { PortForwardDialog } from './PortForwardDialog';
import { RemoteFileBrowser } from './RemoteFileBrowser';
import { RemoteTerminalView } from './RemoteTerminalView';
import type { RemoteXtermAdapter } from './terminalRendererPort';
import { WorkspacePathForm } from './WorkspacePathForm';

export interface WorkspaceToolProps {
  /** The existing xtermLazy module from the local terminal scene. No local shell callbacks. */
  xterm?: RemoteXtermAdapter;
  /** Only after a verified open_remote_workspace receipt, never a bare path. */
  onWorkspaceOpened?: (intent: RemoteWorkspaceIntent) => void | Promise<void>;
}
interface Props extends WorkspaceToolProps {
  profile: SshSavedConnection;
  snapshot: SshStoreSnapshot;
  store: SshStore;
}

export function ConnectionTools({ store, profile, snapshot, xterm, onWorkspaceOpened }: Props) {
  const [ports, setPorts] = useState(false);
  const portButton = useRef<HTMLButtonElement>(null);
  const owner = useRef<AbortController | null>(null);
  const handoff = useRef<AbortSignal | null>(null);
  const [recent, setRecent] = useState<RegisteredSshWorkspace[]>([]);
  const [registering, setRegistering] = useState(false);
  const [notice, setNotice] = useState('');
  const registration = useRef(false);
  const { connectionId, generation, workspace, rootPath, busy } = snapshot;
  const connected = snapshot.connected && connectionId === profile.id;
  const scopeKey = JSON.stringify(['local', connectionId, generation]);
  useLayoutEffect(() => {
    const life = new AbortController();
    owner.current = life;
    return () => { life.abort(); };
  }, [store, profile.id]);
  // Opening a different workspace (even the same path with a new daemon ID)
  // retires handoffs without aborting the open request which changed generation.
  useLayoutEffect(() => {
    const life = new AbortController();
    handoff.current = life.signal;
    return () => life.abort();
  }, [store, connectionId, generation, workspace?.workspaceId]);
  useEffect(() => {
    const life = new AbortController();
    void remoteWorkbench.recent(life.signal).then(rows => {
      if (!life.signal.aborted) setRecent(rows);
    }).catch(() => { /* Recent items are optional, not readiness evidence. */ });
    return () => life.abort();
  }, [profile.id]);
  async function open(path: string) {
    const signal = owner.current?.signal;
    if (!connected || !connectionId || signal?.aborted) throw new Error('连接已切换');
    await store.openWorkspace(connectionId, path, signal);
    if (signal?.aborted) return;
    const now = store.getSnapshot();
    if (!now.connected || now.connectionId !== connectionId || now.workspace?.remotePath !== path) return;
    setNotice('已打开远端工作区。');
    setRecent(rows => [{ workspaceId: now.workspace!.workspaceId, connectionId, rootPath: path, name: path },
      ...rows.filter(r => r.connectionId !== connectionId || r.rootPath !== path)].slice(0, 24));
  }
  async function register() {
    if (registration.current || !onWorkspaceOpened || !workspace || !connected ||
        workspace.connectionId !== profile.id || !snapshot.fileServiceReady) return;
    const signal = handoff.current;
    const current = () => {
      const now = store.getSnapshot();
      return !signal?.aborted && now.connected && now.connectionId === profile.id && now.generation === generation &&
        now.workspaceId === workspace.workspaceId;
    };
    if (!signal || !current()) return;
    registration.current = true; setRegistering(true); setNotice('');
    try {
      const record = await remoteWorkbench.register({ connectionId: profile.id, connectionName: profile.name,
        rootPath: workspace.remotePath, sshHost: workspace.sshHost });
      if (!current()) return;
      await onWorkspaceOpened(localSshIntent(record, { generation, signal, assertCurrent() {
        if (!current()) throw new Error('远端工作区所属连接已变更');
      } }));
      if (current()) setNotice('已将已验证的远端工作区交给工作台。');
    } catch { if (current()) setNotice('未能将远端工作区交给工作台。'); }
    finally { registration.current = false; if (!signal?.aborted) setRegistering(false); }
  }
  if (!connected || !connectionId) return null;
  return <div data-slot="remote-connection-tools" className="grid gap-4">
    <WorkspacePathForm initialPath={profile.defaultWorkspace || rootPath || '/'} connectionId={connectionId}
      recent={recent} disabled={!!busy} onOpen={open} />
    <div className="flex flex-wrap items-center gap-2">
      {!snapshot.fileServiceReady && <Button size="sm" disabled={!!busy}
        onClick={() => void store.verifyFiles(connectionId, '/', owner.current?.signal).catch(() => {})}>
        <FolderSearch aria-hidden className="size-3.5" />先浏览远端目录
      </Button>}
      <Button size="sm" ref={portButton} onClick={() => setPorts(true)}>
        <Waypoints aria-hidden className="size-3.5" />监听端口与转发
      </Button>
      {workspace && onWorkspaceOpened && <Button size="sm" disabled={!snapshot.fileServiceReady || registering || !!busy}
        onClick={() => void register()}><PanelsTopLeft aria-hidden className="size-3.5" />在工作台打开</Button>}
      {workspace && <Badge tone="info">{workspace.remotePath}</Badge>}
    </div>
    {notice && <p role="status" className="text-sm text-text-muted">{notice}</p>}
    {rootPath && <RemoteFileBrowser key={scopeKey} connectionId={connectionId} workspaceId={snapshot.workspaceId}
      rootPath={rootPath} scopeKey={scopeKey} connected={connected} fileServiceReady={snapshot.fileServiceReady}
      transferReady={Boolean(workspace && snapshot.fileServiceReady)} selectDirectoriesOnly={!workspace}
      onSelect={!workspace ? path => { void open(path).catch(() => {}); } : undefined} />}
    {workspace && store.verifyPty && !snapshot.ptyReady && <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={!!busy} onClick={() => {
        void store.verifyPty?.(connectionId, workspace.workspaceId, owner.current?.signal).catch(() => {});
      }}><SquareTerminal className="size-3.5" aria-hidden />验证远端 PTY</Button>
      <span className="text-xs text-text-muted">仅在此 SSH 工作区尝试建立并关闭测试终端，不发送命令。</span>
    </div>}
    <RemoteTerminalView xterm={xterm} connectionId={connectionId} workspaceId={snapshot.workspaceId}
      rootPath={workspace?.remotePath ?? ''} connected={connected} ptyReady={snapshot.ptyReady} key={'pty' + scopeKey} />
    <PortForwardDialog key={'ports' + scopeKey} open={ports} onClose={() => setPorts(false)} returnFocusRef={portButton}
      connectionId={connectionId} workspaceId={snapshot.workspaceId} scopeKey={scopeKey} connected={connected}
      portProbeReady={connected} forwarding={snapshot.forwardingReady ? 'live' : 'registry-only'} />
  </div>;
}
