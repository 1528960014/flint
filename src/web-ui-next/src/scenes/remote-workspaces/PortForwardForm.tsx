import { useId, useRef, useState } from 'react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogTitle, Button, Input, Switch,
} from '@/ui/primitives';
import type { PortForwardRequest, PortForwardTarget } from './PortForwardDialogProps';

interface PortForwardFormProps {
  target: PortForwardTarget;
  remotePort: string;
  setRemotePort(value: string): void;
  pending: boolean;
  onStart(request: PortForwardRequest): Promise<void>;
}

function portNumber(value: string) {
  if (!/^\d{1,5}$/.test(value)) return undefined;
  const n = Number(value);
  return n > 0 && n <= 65535 ? n : undefined;
}

export function PortForwardForm({ target, remotePort, setRemotePort, pending, onStart }: PortForwardFormProps) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [local, setLocal] = useState('');
  const [lan, setLan] = useState(false);
  const [confirmation, setConfirmation] = useState<PortForwardRequest | null>(null);
  const remoteNumber = portNumber(remotePort);
  const localNumber = portNumber(local);
  const valid = remoteNumber !== undefined && (local === '' || localNumber !== undefined);
  return <form data-slot="port-forward-form" className="grid gap-2 border-t border-border pt-3"
    onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) event.preventDefault(); }}
    onSubmit={event => {
      event.preventDefault();
      if (!valid || pending || confirmation) return;
      const request = { remoteHost: '127.0.0.1', remotePort: remoteNumber, localPort: localNumber, exposeOnLan: lan };
      if (lan) setConfirmation(request);
      else void onStart(request);
    }}>
    <label htmlFor={id + '-remote'}>远端端口（127.0.0.1）</label>
    <Input id={id + '-remote'} inputMode="numeric" value={remotePort} disabled={pending}
      invalid={!!remotePort && !remoteNumber} aria-describedby={id + '-range'} onChange={e => setRemotePort(e.target.value)} />
    <label htmlFor={id + '-local'}>本地端口（可留空）</label>
    <Input id={id + '-local'} inputMode="numeric" value={local} disabled={pending} placeholder="自动分配"
      invalid={!!local && !localNumber} aria-describedby={id + '-range'} onChange={e => setLocal(e.target.value)} />
    <p id={id + '-range'} className="text-xs text-text-muted">端口范围 1–65535。留空时，以宿主回执中的本地端口为准。</p>
    <label className="flex items-center gap-2"><Switch checked={lan} onCheckedChange={setLan}
      ariaLabel="允许局域网访问" disabled={pending} />允许局域网访问</label>
    <p className="text-xs text-text-muted">默认只绑定本机回环地址。向局域网开放前需再次确认。</p>
    <Button type="submit" ref={trigger} size="sm" disabled={pending || !valid} className="justify-self-start">请求转发</Button>
    <AlertDialog open={confirmation !== null} onOpenChange={open => { if (!open) setConfirmation(null); }}>
      <AlertDialogContent finalFocus={trigger} className="grid gap-3 p-4">
        <AlertDialogTitle>向局域网开放此端口？</AlertDialogTitle>
        <AlertDialogDescription>其他能访问本机的设备可能连接到远端服务。此转发不增加身份认证。</AlertDialogDescription>
        {confirmation && <p className="break-all font-mono text-sm">
          0.0.0.0:{confirmation.localPort ?? '自动分配'} → {target.connectionId} · {confirmation.remoteHost}:{confirmation.remotePort}
        </p>}
        <div className="flex justify-end gap-2"><AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction closeOnSuccess={false} onConfirm={() => {
            if (!confirmation || pending) return;
            setConfirmation(null); setLan(false);
            void onStart(confirmation);
          }}>确认开放到局域网</AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  </form>;
}
