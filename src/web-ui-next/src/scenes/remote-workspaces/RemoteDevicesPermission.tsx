import { ShieldCheck } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { PeerDevices, PeerDevicesSnapshot } from '@/domains/remote-workspaces/peerTypes';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogTitle, Switch,
} from '@/ui/primitives';
import { peerProblem } from './RemoteDevicesAccess';

export interface RemoteDevicesPermissionProps {
  devices: PeerDevices;
  snapshot: PeerDevicesSnapshot;
  disabled: boolean;
}

function canChange(snapshot: PeerDevicesSnapshot) {
  return snapshot.status === 'ready' && snapshot.account === 'signed-in' && snapshot.allowed !== null;
}

export function RemoteDevicesPermission({ devices, snapshot, disabled }: RemoteDevicesPermissionProps) {
  const hint = useId();
  const trigger = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // Capture the requested direction: a snapshot update must never invert an open confirmation.
  const [intent, setIntent] = useState<{ source: PeerDevices; allow: boolean } | null>(null);
  const open = intent?.source === devices && snapshot.account === 'signed-in';
  const allow = intent?.allow === true;
  useEffect(() => { if (intent && !open) setIntent(null); }, [intent, open]);

  async function confirm() {
    const latest = devices.getSnapshot();
    if (disabled || !open || !canChange(latest) || latest.allowed === allow) throw { kind: 'scope' };
    await devices.setAllowed(allow);
    const receipt = devices.getSnapshot();
    if (!canChange(receipt) || receipt.allowed !== allow) throw { kind: 'unconfirmed' };
  }

  return <div data-slot="remote-devices-permission"
    className="flex items-center justify-between gap-4 rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface p-3">
    <div className="flex min-w-0 items-start gap-2">
      <ShieldCheck aria-hidden size={16} className="mt-0.5 shrink-0 text-text-muted" />
      <div><h3 ref={heading} tabIndex={-1} className="text-sm font-medium flint-focus">允许其他设备控制本机</h3>
        <p id={hint} className="text-xs text-text-muted">
          {snapshot.allowed === null ? '本机权限尚未确认' : snapshot.allowed ? '本机已允许远程控制' : '本机不允许远程控制'}。
          此开关不更改其他设备的权限。
        </p></div>
    </div>
    <Switch ref={trigger} ariaLabel="允许其他设备控制本机" aria-describedby={hint} aria-haspopup="dialog"
      checked={snapshot.allowed ?? (open && !allow)} disabled={disabled || !canChange(snapshot)}
      onCheckedChange={next => setIntent({ source: devices, allow: next })} />
    <AlertDialog open={open} onOpenChange={next => { if (!next) setIntent(null); }}
      formatError={cause => peerProblem(cause, '未能更改本机远程控制权限。')}>
      <AlertDialogContent finalFocus={() => !disabled && canChange(devices.getSnapshot()) ? trigger.current : heading.current}
        className="grid gap-3 p-4">
        <AlertDialogTitle>{allow ? '允许其他设备控制本机？' : '停用本机远程控制？'}</AlertDialogTitle>
        <AlertDialogDescription>{allow
          ? '开启后，同一账号下的其他设备可以请求控制本机。请确认这些设备均受你信任。'
          : '停用后，本机不再接受其他设备的控制请求，正在使用的控制连接可能中断。设备不会从账号中移除。'}</AlertDialogDescription>
        <div className="flex flex-wrap justify-end gap-2">
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction disabled={disabled || !canChange(snapshot) || snapshot.allowed === allow}
            onConfirm={confirm}>{allow ? '确认允许' : '确认停用'}</AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
