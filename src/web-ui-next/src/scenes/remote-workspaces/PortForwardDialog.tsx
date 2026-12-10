import { RefreshCw } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { controllerPortForwards } from '@/domains/remote-workspaces/PortForwardAdapter';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogTitle, AlertDialogTrigger, Button, Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle,
} from '@/ui/primitives';
import type { PortForwardAdapter, PortForwardDialogProps, PortForwardTarget } from './PortForwardDialogProps';
import { PortForwardForm } from './PortForwardForm';
import { usePortForwardData } from './PortForwardState';

export type { PortForwardDialogProps } from './PortForwardDialogProps';

interface PortViewProps {
  target: PortForwardTarget;
  adapter?: PortForwardAdapter;
  portProbeReady: boolean;
  forwarding: PortForwardDialogProps['forwarding'];
}

function PortView({ target, adapter, portProbeReady, forwarding }: PortViewProps) {
  const [selectedPort, setSelectedPort] = useState('');
  const live = useRef<AbortSignal | undefined>(undefined);
  useLayoutEffect(() => {
    if (adapter || forwarding !== 'live') return;
    const activation = new AbortController();
    live.current = activation.signal;
    return () => activation.abort();
  }, [target, adapter, forwarding]);
  const access = useMemo(() => adapter ?? controllerPortForwards(target, () => live.current), [adapter, target]);
  const { listeners, forwards, refresh, pending, notice, start, stop } = usePortForwardData(target, access, portProbeReady, forwarding);
  return <div data-slot="port-forward-view" className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-medium">远端监听端口</h3>
      <Button size="sm" disabled={pending} onClick={refresh}><RefreshCw className="size-3.5" aria-hidden />刷新</Button>
    </div>
    {!portProbeReady ? <p>当前连接不支持探测监听端口。</p>
      : listeners.error ? <p role="alert">监听端口读取失败，请检查连接后刷新。</p>
      : !listeners.rows ? <p role="status">正在读取监听端口…</p>
      : !listeners.rows.length ? <p>未获得监听端口，远端可能没有可用的探测工具。</p>
      : <ul aria-label="远端监听端口" className="max-h-40 overflow-auto">
        {listeners.rows.map(row => <li key={JSON.stringify([row.bindAddress, row.port])} className="flex flex-wrap items-center gap-2 py-1">
          <span className="break-all font-mono">{row.bindAddress} · {row.port}</span>
          {row.process && <span className="break-all text-text-muted">{row.process}</span>}
          {forwarding === 'live' && <Button size="sm" variant="ghost" disabled={pending}
            aria-label={`填写远端端口 ${row.port}`} onClick={() => setSelectedPort(String(row.port))}>填写端口</Button>}
        </li>)}
      </ul>}
    <h3 className="text-sm font-medium">端口转发</h3>
    {forwarding !== 'live' && <p role="status" className="rounded-md border border-border p-2">
      {forwarding === 'registry-only'
        ? '此宿主仅登记转发记录，不建立网络隧道。不能启动或停止转发；记录不表示端口可访问。'
        : '此宿主不支持端口转发。'}</p>}
    {forwarding !== 'unsupported' && <>
      <h4 className="text-xs font-medium text-text-muted">此 SSH 连接的转发记录</h4>
      {forwards.error ? <p role="alert">无法读取转发记录，请刷新。</p>
        : !forwards.rows ? <p role="status">正在读取转发记录…</p>
        : !forwards.rows.length ? <p>没有转发记录。</p>
        : <ul className="max-h-40 overflow-auto">{forwards.rows.map(row => <li key={row.id} className="flex flex-wrap items-center gap-2 py-1">
          <span className="break-all font-mono">{row.localHost}:{row.localPort} → {row.remoteHost}:{row.remotePort}</span>
          {row.lastError && <span className="text-danger">宿主报告错误</span>}
          {forwarding === 'live' && row.direction === 'local' && <AlertDialog>
            <AlertDialogTrigger render={<Button size="sm" />} disabled={pending}
              aria-label={`停止转发 ${row.localPort}`}>停止转发</AlertDialogTrigger>
            <AlertDialogContent className="grid gap-3 p-4">
              <AlertDialogTitle>停止此端口转发？</AlertDialogTitle>
              <AlertDialogDescription className="break-all">
                停止 {target.connectionId} 的 {row.localHost}:{row.localPort} → {row.remoteHost}:{row.remotePort}
                转发可能中断正在使用它的连接。
              </AlertDialogDescription>
              <div className="flex justify-end gap-2"><AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogAction disabled={pending} onConfirm={() => stop(row.id)}>确认停止转发</AlertDialogAction>
              </div>
            </AlertDialogContent>
          </AlertDialog>}
        </li>)}</ul>}
    </>}
    {forwarding === 'live' && <PortForwardForm target={target} remotePort={selectedPort} setRemotePort={setSelectedPort}
      pending={pending} onStart={start} />}
    {notice && <p role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </div>;
}

export function PortForwardDialog(props: PortForwardDialogProps) {
  const { connectionId, workspaceId, scopeKey, surface = 'controller', adapter, forwarding = 'registry-only' } = props;
  const target = useMemo(() => connectionId ? { connectionId, workspaceId, scopeKey } : null, [connectionId, workspaceId, scopeKey]);
  return <Dialog open={props.open} onOpenChange={open => { if (!open) props.onClose(); }}>
    <DialogContent finalFocus={props.returnFocusRef} className="grid gap-3 p-4 text-sm">
      <DialogTitle>监听端口与转发</DialogTitle>
      <DialogDescription>仅查看和管理当前 SSH 连接的端口。监听探测不验证转发是否可达。</DialogDescription>
      {props.open && (props.connected && target && (adapter || surface === 'controller')
        ? <PortView key={JSON.stringify([surface, connectionId, workspaceId, scopeKey, forwarding])}
            target={target} adapter={adapter} portProbeReady={props.portProbeReady} forwarding={forwarding} />
        : <p role="status">{!target || !props.connected ? '连接后才能查看端口。' : '此设备没有提供自己的端口接口。'}</p>)}
      <DialogClose render={<Button size="sm" className="justify-self-end" />}>关闭</DialogClose>
    </DialogContent>
  </Dialog>;
}
