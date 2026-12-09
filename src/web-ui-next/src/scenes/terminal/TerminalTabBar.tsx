import { Eraser, Plus, SquareTerminal, StopCircle, X } from 'lucide-react';
import type { TerminalSessionSummary, TerminalShellInfo } from '@/daemon-sdk/types/terminal';
import { Button, cn } from '@/ui';

export interface TerminalTabBarProps {
  terminalOrder: readonly string[];
  terminalsById: Readonly<Record<string, TerminalSessionSummary>>;
  activeTerminalId: string | null;
  shells: readonly TerminalShellInfo[];
  creating: boolean;
  onSelect: (terminalId: string) => void;
  onCreate: (shell?: string) => void;
  onClose: (terminalId: string) => void;
  onInterrupt: (terminalId: string) => void;
  onClear: (terminalId: string) => void;
}

export function TerminalTabBar({
  terminalOrder,
  terminalsById,
  activeTerminalId,
  shells,
  creating,
  onSelect,
  onCreate,
  onClose,
  onInterrupt,
  onClear,
}: TerminalTabBarProps) {
  const defaultShell = shells.find(s => s.isDefault)?.name ?? shells[0]?.name;

  return (
    <div
      data-terminal-tabbar="true"
      className="flex h-9 shrink-0 items-center justify-between gap-2 border-b-[length:var(--flint-hairline)] border-border bg-surface px-2"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        {terminalOrder.map(id => {
          const term = terminalsById[id];
          if (!term) return null;
          const isActive = id === activeTerminalId;
          return (
            <div
              key={id}
              data-terminal-tab={id}
              className={cn(
                'flex h-7 max-w-[180px] shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs transition-colors',
                isActive
                  ? 'border-border-strong bg-canvas text-text font-medium'
                  : 'border-transparent text-text-muted hover:bg-surface-elevated hover:text-text',
              )}
            >
              <button
                type="button"
                onClick={() => onSelect(id)}
                className="flex min-w-0 flex-1 items-center gap-1.5 truncate text-left cursor-pointer"
                title={`${term.title} (${term.cwd || term.shell})`}
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 shrink-0 rounded-full',
                    term.alive ? 'bg-success' : 'bg-text-muted/50',
                  )}
                />
                <SquareTerminal className="h-3 w-3 shrink-0 text-accent" />
                <span className="truncate">{term.title}</span>
              </button>
              <button
                type="button"
                aria-label={`关闭终端 ${term.title}`}
                onClick={() => onClose(id)}
                className="rounded p-0.5 text-text-muted opacity-75 hover:bg-surface-elevated hover:text-text hover:opacity-100 cursor-pointer"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        })}

        <Button
          variant="ghost"
          size="sm"
          disabled={creating}
          onClick={() => onCreate(undefined)}
          title={defaultShell ? `新建终端 (${defaultShell})` : '新建终端'}
          className="h-7 shrink-0 px-2 text-xs"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>新建终端</span>
        </Button>
      </div>

      {activeTerminalId ? (
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onInterrupt(activeTerminalId)}
            title="发送 Ctrl+C 中断当前命令"
            className="h-6 px-2 text-[11px]"
          >
            <StopCircle className="h-3.5 w-3.5 text-warning" />
            <span>中断</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onClear(activeTerminalId)}
            title="清空当前终端屏幕"
            className="h-6 px-2 text-[11px]"
          >
            <Eraser className="h-3.5 w-3.5" />
            <span>清屏</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
