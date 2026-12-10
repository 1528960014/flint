import { Cable, Check, FileStack, Minus, Split, SquareTerminal } from 'lucide-react';
import { MotionProvider } from '@/ui/motion';
import { ConnectionBadge } from './ConnectionBadge';

export interface CapabilityStripProps {
  connected: boolean;
  filesReady: boolean;
  ptyReady: boolean;
  forwardingReady: boolean;
}
export function CapabilityStrip({ connected, filesReady, ptyReady, forwardingReady }: CapabilityStripProps) {
  const entries = [
    { name: '连接', Icon: Cable, ready: connected },
    { name: '远端文件', Icon: FileStack, ready: filesReady },
    { name: '交互 PTY', Icon: SquareTerminal, ready: ptyReady },
    { name: '端口转发', Icon: Split, ready: forwardingReady },
  ];
  return <MotionProvider><dl data-slot="remote-capabilities" aria-label="当前连接的能力" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
    {entries.map(({ name, Icon, ready }) => <div key={name} className="min-w-0 space-y-2 rounded-lg border border-border bg-canvas p-3">
      <dt className="flex items-center gap-1.5 text-xs font-medium text-text-muted"><Icon aria-hidden className="size-3.5" />{name}</dt>
      <dd><ConnectionBadge announce={name === '连接'} label={ready ? '已就绪' : '未验证'}
        tone={ready ? 'success' : 'neutral'} icon={ready ? <Check /> : <Minus />} /></dd>
    </div>)}
  </dl></MotionProvider>;
}
