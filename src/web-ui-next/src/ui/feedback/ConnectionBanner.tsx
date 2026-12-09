import { RefreshCw, WifiOff } from 'lucide-react';
import { Button } from '../primitives/Button';
import { cn } from '../primitives/cn';

export type ConnectionBannerState = 'starting' | 'recovering' | 'disconnected' | 'stopped';

export interface ConnectionBannerProps {
  state: ConnectionBannerState;
  detail?: string | null;
  onRetry?: () => void;
  className?: string;
}

export function ConnectionBanner({
  state,
  detail,
  onRetry,
  className,
}: ConnectionBannerProps) {
  const isRecovering = state === 'starting' || state === 'recovering';
  return (
    <div
      role="status"
      className={cn(
        'flex items-center justify-between gap-3 border-b-[length:var(--flint-hairline)] px-4 py-2 text-xs',
        isRecovering
          ? 'border-warning/35 bg-warning/10 text-warning'
          : 'border-danger/35 bg-danger/10 text-danger',
        className,
      )}
    >
      <div className="flex items-center gap-2 min-w-0">
        {isRecovering ? (
          <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin" />
        ) : (
          <WifiOff className="h-3.5 w-3.5 shrink-0" />
        )}
        <span className="truncate font-medium">
          {isRecovering ? '正在重连 flint-daemon…' : 'flint-daemon 连接已断开'}
          {detail ? `（${detail}）` : ''}
        </span>
      </div>
      {onRetry ? (
        <Button variant="ghost" size="sm" onClick={onRetry}>
          重试
        </Button>
      ) : null}
    </div>
  );
}
