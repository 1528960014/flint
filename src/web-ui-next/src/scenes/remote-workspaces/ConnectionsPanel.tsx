import { Cable, CircleX, KeyRound, Pencil, Plus, RefreshCw, Trash2, Unplug } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { pickCredentialPath, savedConfig, sshDialogCommands, targetRestriction } from '@/domains/remote-workspaces/connectionCommands';
import { createSshStore } from '@/domains/remote-workspaces/sshStore';
import type { SshSavedConnection, SshStore } from '@/domains/remote-workspaces/sshStoreTypes';
import { ErrorCard } from '@/ui/feedback';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle,
  Badge, Button, Card, CardContent, CardHeader, CardTitle,
} from '@/ui/primitives';
import { CapabilityStrip } from './CapabilityStrip';
import { ConnectionDirectory } from './ConnectionDirectory';
import { ConnectionTools, type WorkspaceToolProps } from './ConnectionTools';
import { SshAuthPromptDialog } from './SshAuthPromptDialog';
import { SshConnectionDialog } from './SshConnectionDialog';

export interface ConnectionsPanelProps extends WorkspaceToolProps {
  /** Provide a store per local-control surface. The default owns its own generation. */
  sshStore?: SshStore;
  /** Set only if this serving host supports interactive (non-BatchMode) auth. */
  interactiveAuth?: boolean;
}
type Overlay = { kind: 'new' } | { kind: 'edit' | 'auth' | 'delete' | 'disconnect'; id: string };

export function ConnectionsPanel({ sshStore, interactiveAuth = false, ...tools }: ConnectionsPanelProps) {
  const store = useMemo(() => sshStore ?? createSshStore(), [sshStore]);
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [selectedId, select] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [error, setError] = useState('');
  const trigger = useRef<HTMLElement | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  const owner = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    owner.current = new AbortController();
    return () => owner.current?.abort();
  }, [store]);
  useEffect(() => {
    const release = store.start();
    const offline = () => { store.invalidate(); setOverlay(null); setError('网络连接已中断，请在恢复后重新连接。'); };
    const refresh = () => {
      if (document.visibilityState === 'visible' && !store.getSnapshot().busy) {
        void store.refresh(owner.current?.signal).catch(() => {});
      }
    };
    window.addEventListener('offline', offline);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('offline', offline); window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh); release();
    };
  }, [store]);
  useEffect(() => {
    if (state.catalogStatus === 'error' || state.catalogStatus === 'idle') setOverlay(null);
  }, [state.catalogStatus]);
  const profiles = state.savedConnections;
  const selected = profiles.find(p => p.id === (selectedId ?? state.connectionId)) ?? (!selectedId ? profiles[0] : undefined);
  const target = overlay && 'id' in overlay ? profiles.find(p => p.id === overlay.id) : undefined;
  const verified = !!selected && state.connectionId === selected.id && state.connected;
  const restricted = selected ? targetRestriction(selected) : null;
  const blocked = state.busy !== null;
  function show(next: Overlay, element: HTMLElement) {
    trigger.current = element; setError(''); setOverlay(next);
  }
  async function connect(profile: SshSavedConnection, element: HTMLElement) {
    const config = savedConfig(profile);
    if (!config) { show({ kind: 'auth', id: profile.id }, element); return; }
    const signal = owner.current?.signal;
    setError('');
    let success = false;
    try { success = (await store.connect(config, signal)).success; } catch { /* no raw stderr */ }
    if (signal?.aborted || success) return;
    if (!profile.wsl && !profile.container?.local && profile.authType.type !== 'None') show({ kind: 'auth', id: profile.id }, element);
    else setError('宿主没有确认连接。请检查目标是否可用后重试。');
  }
  const returnFocusRef = trigger;
  return <section aria-label="SSH 连接管理" data-slot="remote-connections" className="space-y-4">
    <header className="flex flex-wrap items-center gap-2">
      <h2 className="mr-auto flex items-center gap-2 text-base font-semibold">连接目录
        {state.catalogStatus === 'ready' && <Badge>{profiles.length}</Badge>}
      </h2>
      <Button size="sm" variant="ghost" disabled={blocked || state.catalogStatus === 'loading'} aria-label="刷新 SSH 连接"
        onClick={() => { setError(''); void store.refresh(owner.current?.signal).catch(() => {}); }}><RefreshCw className="size-3.5" aria-hidden /></Button>
      <Button size="sm" ref={add} variant="primary" disabled={blocked || state.catalogStatus !== 'ready'} onClick={e => show({ kind: 'new' }, e.currentTarget)}>
        <Plus className="size-3.5" aria-hidden />添加连接
      </Button>
    </header>
    {(error || state.error) && <ErrorCard title="SSH 操作未完成" detail={error || state.error || undefined} />}
    {state.catalogStatus === 'loading' && <p role="status" className="text-sm text-text-muted">正在读取连接目录…</p>}
    {(state.catalogStatus === 'ready' || profiles.length > 0) && <ConnectionDirectory profiles={profiles}
      selectedId={selected?.id ?? null} disabled={blocked} onSelect={id => { select(id); setOverlay(null); setError(''); }} />}
    {selected && <Card variant="outlined">
      <CardHeader className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0"><p className="mb-1 text-xs text-text-muted">本机控制 · 当前目标</p>
          <CardTitle level={3} className="break-all">{selected.name || selected.host}</CardTitle></div>
        <div className="flex flex-wrap gap-1">
          {verified ? <Button size="sm" disabled={blocked} onClick={e => show({ kind: 'disconnect', id: selected.id }, e.currentTarget)}>
              <Unplug className="size-3.5" aria-hidden />断开连接</Button>
            : <Button size="sm" variant="primary" disabled={blocked || !!restricted}
                onClick={e => void connect(selected, e.currentTarget)}><Cable className="size-3.5" aria-hidden />
                {state.busy === 'connect' ? '正在连接…' : '连接目标'}</Button>}
          {!verified && !restricted && !selected.wsl && !selected.container?.local && selected.authType.type !== 'None' &&
            <Button size="sm" variant="ghost" disabled={blocked} onClick={e => show({ kind: 'auth', id: selected.id }, e.currentTarget)}>
              <KeyRound className="size-3.5" aria-hidden />重新认证
            </Button>}
          <Button size="sm" disabled={blocked || selected.hasProxyCommand || verified}
            onClick={e => show({ kind: 'edit', id: selected.id }, e.currentTarget)}><Pencil className="size-3.5" aria-hidden />编辑</Button>
          <Button size="sm" variant="ghost" disabled={blocked} aria-label="删除连接配置"
            onClick={e => show({ kind: 'delete', id: selected.id }, e.currentTarget)}><Trash2 className="size-3.5" aria-hidden /></Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <CapabilityStrip connected={verified} filesReady={verified && state.fileServiceReady}
          ptyReady={verified && state.ptyReady} forwardingReady={verified && state.forwardingReady} />
        {restricted && <p className="flex items-center gap-2 text-sm text-text-muted"><CircleX className="size-4 shrink-0" aria-hidden />{restricted}</p>}
        {verified && !restricted && <ConnectionTools key={selected.id} profile={selected} snapshot={state} store={store} {...tools} />}
      </CardContent>
    </Card>}
    {(overlay?.kind === 'new' || (overlay?.kind === 'edit' && target)) && <SshConnectionDialog
      open scopeKey={'local:' + (target?.id ?? 'new')} saved={target} savedConnections={profiles} interactiveAuth={interactiveAuth}
      onClose={() => setOverlay(null)} returnFocusRef={returnFocusRef} onPickKeyPath={pickCredentialPath}
      onListConfigHosts={sshDialogCommands.hosts} onListDockerContainers={sshDialogCommands.containers}
      onListWslDistributions={sshDialogCommands.wsl} onTest={sshDialogCommands.test}
      onSave={async (profile, signal) => { await store.saveConnection(profile, signal); if (!signal.aborted) select(profile.id); }} />}
    {overlay?.kind === 'auth' && target && <SshAuthPromptDialog open saved={target} scopeKey={'local:' + target.id}
      returnFocusRef={returnFocusRef} interactiveAuth={interactiveAuth} onClose={() => setOverlay(null)}
      onPickKeyPath={pickCredentialPath} onAuthenticate={(config, signal) => store.connect(config, signal)} />}
    {target && (overlay?.kind === 'disconnect' || overlay?.kind === 'delete') &&
      <AlertDialog open onOpenChange={next => { if (!next) setOverlay(null); }}
        formatError={() => '宿主尚未确认操作。请核对连接状态后重试。'}>
        <AlertDialogContent className="grid gap-4 p-5" finalFocus={overlay.kind === 'delete' ? add : trigger}>
          <AlertDialogTitle>{overlay.kind === 'delete' ? '删除连接配置' : '断开连接'}：{target.name}？</AlertDialogTitle>
          <AlertDialogDescription>{overlay.kind === 'delete'
            ? '此配置将从宿主移除，活动连接和转发也会断开。不删除远端主机上的文件。'
            : '文件操作、交互终端和此连接上的端口转发会被中断。配置会保留。'}</AlertDialogDescription>
          <div className="flex justify-end gap-2"><AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onConfirm={async () => {
              if (overlay.kind === 'delete') { await store.deleteConnection(target.id); select(null); }
              else await store.disconnect(target.id);
              setOverlay(null);
            }}>{overlay.kind === 'delete' ? '删除配置' : '断开连接'}</AlertDialogAction></div>
        </AlertDialogContent>
      </AlertDialog>}
  </section>;
}
