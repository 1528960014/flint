import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CircleCheck, CircleHelp, CirclePause, Hourglass, QrCode, RefreshCw, ShieldAlert, Unlink } from 'lucide-react';
import { PairingSession, type PairingApi, type PairingMethod, type PairingNotice,
  type StopScope } from '@/domains/remote-workspaces/pairing';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogTitle, Badge, Button, Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, NativeSelect } from '@/ui/primitives';
import { QrPairingMaterial } from './QrPairingMaterial';

const methods: Record<PairingMethod, string> = {
  openbitfun_server: '官方 Relay', lan: '局域网', bot_telegram: 'Telegram 机器人',
  bot_feishu: '飞书机器人', bot_weixin: '微信机器人',
};
const notices: Record<PairingNotice, string> = {
  ready: '选择配对方式，再生成配对材料。',
  empty: '当前宿主没有提供可用的配对方式。',
  unavailable: '无法读取配对状态。请检查与宿主的连接后刷新。',
  blocked: '远程控制权限已关闭，不能生成配对材料。',
  'permission-unknown': '无法确认远程控制权限，不能生成配对材料。',
  'token-expired': '登录已过期。请重新登录后再配对。',
  waiting: '线路已就绪，正在等待手机连接。',
  clients: '此线路已有客户端连接，不能据此确认本次扫码成功。',
  'bot-issued': '机器人配对码已生成，尚不能确认手机已绑定。',
  'lan-only': '宿主仅提供局域网地址，未验证手机能否访问。',
  expired: '本地展示已超时，配对材料已隐藏。线路不会因此停用。',
  changed: '线路状态已变更，已隐藏原配对材料。请重新核对。',
  unusable: '宿主未返回可安全使用的配对材料。请检查线路状态。',
  'start-unconfirmed': '未能确认生成结果。请检查线路状态；不会自动重试。',
  stopped: '已核实所选范围内的连接已停用。',
  'stop-unconfirmed': '未能确认连接已停用。配对材料已隐藏，请刷新核实。',
};

function StatusBadge({ busy, notice }: { busy: boolean; notice: PairingNotice }) {
  if (busy) return <Badge tone="info" icon={<Hourglass />}>处理中</Badge>;
  switch (notice) {
    case 'ready': return <Badge tone="neutral" icon={<QrCode />}>待生成</Badge>;
    case 'waiting':
    case 'bot-issued': return <Badge tone="info" icon={<Hourglass />}>待配对</Badge>;
    case 'clients':
    case 'lan-only': return <Badge tone="info" icon={<CircleHelp />}>待核实</Badge>;
    case 'expired': return <Badge tone="neutral" icon={<CirclePause />}>展示结束</Badge>;
    case 'stopped': return <Badge tone="success" icon={<CircleCheck />}>已停用</Badge>;
    default: return <Badge tone="warning" icon={<ShieldAlert />}>需留意</Badge>;
  }
}

export interface QrPairingModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  api?: PairingApi;
}

function PairingControls({ api }: Pick<QrPairingModalProps, 'api'>) {
  const session = useMemo(() => new PairingSession(api), [api]);
  const view = useSyncExternalStore(session.listen, session.snapshot, session.snapshot);
  const [confirm, setConfirm] = useState<StopScope | null>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // Page suspension is a local close, not a request to tear down a shared route.
    const hide = () => session.deactivate();
    const sync = () => { if (document.hidden) hide(); else session.activate(); };
    const off = session.listen(() => setConfirm(null));
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', sync);
    sync();
    return () => {
      off();
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', sync);
      hide();
    };
  }, [session]);
  const { busy, stopScope } = view;
  const confirming = confirm !== null && stopScope === confirm && !busy;
  return <div data-slot="qr-pairing-controls" className="grid min-w-0 gap-3">
    {!!view.methods?.length && <label className="grid gap-1">配对方式
      <NativeSelect value={view.method} disabled={!!busy || confirming} onChange={e => session.select(e.target.value)}>
        {view.methods.map(id => <option key={id} value={id}>{methods[id]}</option>)}
      </NativeSelect>
    </label>}
    <div role="status" className="flex flex-wrap items-baseline gap-2">
      <StatusBadge busy={!!busy} notice={view.notice} />
      <p className="min-w-0 flex-1 basis-48 text-text-muted">{busy === 'checking' ? '正在核对配对状态…' : busy === 'starting' ? '正在生成配对材料…'
      : busy === 'stopping' ? '正在停用连接…' : notices[view.notice]}</p>
    </div>
    {view.material && !confirming && <QrPairingMaterial material={view.material} copyValue={field => session.copyValue(field)} />}
    <div className="flex flex-wrap gap-2">
      {!view.material && <Button size="sm" variant="primary" disabled={!!busy || !view.canIssue}
        onClick={() => void session.start()}><QrCode aria-hidden size={14} />生成配对材料</Button>}
      <Button size="sm" disabled={!!busy} onClick={() => void session.refresh()}><RefreshCw aria-hidden size={14} />刷新状态</Button>
      {stopScope && <Button ref={stopButton} size="sm" variant="danger" disabled={!!busy} onClick={() => setConfirm(stopScope)}>
        <Unlink aria-hidden size={14} />撤销配对…</Button>}
    </div>
    <AlertDialog open={confirming} onOpenChange={next => { if (!next) setConfirm(null); }}>
      <AlertDialogContent finalFocus={stopButton} className="grid gap-3 p-4">
        <AlertDialogTitle>确认撤销配对？</AlertDialogTitle>
        <AlertDialogDescription>{confirm === 'all' ? '此操作会停用全部远程连接，包括其他线路和机器人。'
          : confirm ? `将停用「${methods[confirm]}」线路，并断开使用该线路的所有客户端。` : null}
          这不是仅撤销一个二维码，也不能清除已复制的内容。</AlertDialogDescription>
        <div className="flex flex-wrap justify-end gap-2"><AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction closeOnSuccess={false} onConfirm={() => {
            if (!confirming || session.snapshot() !== view) return;
            setConfirm(null);
            void session.stop(confirm);
          }}>{confirm === 'all' ? '确认停用全部连接' : '确认停用此线路'}</AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}

export function QrPairingModal({ open, onOpenChange, api }: QrPairingModalProps) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="grid min-w-0 gap-3 p-4 text-sm">
      <DialogTitle className="flex items-center gap-2">
        <QrCode aria-hidden size={20} strokeWidth={1.75} className="shrink-0 text-accent" />手机配对
      </DialogTitle>
      <DialogDescription>仅与自己的设备配对。请勿把二维码、链接或配对码发到群聊。</DialogDescription>
      {open && <PairingControls api={api} />}
      <DialogClose render={<Button size="sm" className="justify-self-end" />}>关闭</DialogClose>
    </DialogContent>
  </Dialog>;
}
