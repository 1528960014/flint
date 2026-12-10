import { Cable, WifiOff } from 'lucide-react';
import { Button } from '../primitives/Button';
import { cn } from '../primitives/cn';

export type ConnectionBannerState = 'starting' | 'recovering' | 'disconnected' | 'stopped';
export interface ConnectionBannerProps {
  state: ConnectionBannerState;
  detail?: string | null;
  onRetry?: () => void;
  className?: string;
}

const messages = {
  starting: '正在连接 flint-daemon…', recovering: '正在重连 flint-daemon…',
  disconnected: 'flint-daemon 连接已断开', stopped: 'flint-daemon 已停止',
};

export function ConnectionBanner({ state, detail, onRetry, className }: ConnectionBannerProps) {
  const busy = state === 'starting' || state === 'recovering';
  const Icon = busy ? Cable : WifiOff;
  return <div data-slot="connection-banner" data-connection={state} className={cn(
    'flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 border-b-[length:var(--flint-hairline)] px-4 py-2 text-xs',
    busy ? 'border-warning/35 bg-warning/5' : 'border-danger/35 bg-danger/5', className)}>
    <div role="status" className="flex min-w-0 flex-[1_1_14rem] items-start gap-2 text-text">
      <Icon aria-hidden className={cn('mt-px size-3.5 shrink-0', busy ? 'text-warning' : 'text-danger')} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{messages[state]}
        {detail && <span className="ms-1 select-text text-text-muted">{detail}</span>}
      </span>
    </div>
    {onRetry && <Button variant="secondary" size="sm" loading={busy} onClick={onRetry}>重试连接</Button>}
  </div>;
}
