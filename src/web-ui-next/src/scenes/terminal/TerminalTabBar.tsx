import { useId } from 'react';
import { SpringPill } from '@/ui/motion';
import { Eraser, PanelBottomClose, PanelBottomOpen, Plus, SquareTerminal, StopCircle, X } from 'lucide-react';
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
  panel?: { id: string; expanded: boolean; toggle: () => void };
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
  onClear, panel,
}: TerminalTabBarProps) {
  const pill = useId();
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
                'relative isolate flex h-7 max-w-[180px] shrink-0 items-center gap-1.5 rounded-md border-[length:var(--flint-hairline)] px-2 text-xs transition-colors',
                isActive
                  ? 'border-control-edge text-text font-medium shadow-control'
                  : 'border-transparent text-text-muted hover:bg-hover-wash hover:text-text',
              )}
            >
              <SpringPill active={isActive} layoutId={pill} className="bg-canvas" />
              <button
                type="button" aria-pressed={isActive}
                onClick={() => onSelect(id)}
                onKeyDown={e => {
                  if (e.nativeEvent.isComposing || (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft')) return;
                  const next = terminalOrder[(terminalOrder.indexOf(id) + (e.key === 'ArrowRight' ? 1 : -1) + terminalOrder.length) % terminalOrder.length];
                  if (next) { e.preventDefault(); onSelect(next); }
                }}
                className="flint-focus-inset flex min-h-6 min-w-0 flex-1 items-center gap-1.5 truncate text-left cursor-pointer"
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
                className="flint-focus-inset grid size-6 shrink-0 place-items-center rounded text-text-muted hover:bg-surface-elevated hover:text-text hover:opacity-100 cursor-pointer"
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
          {panel && <Button variant="ghost" size="icon" className="size-7" aria-controls={panel.id} aria-expanded={panel.expanded}
            aria-label={panel.expanded ? '收起终端面板' : '展开终端面板'} onClick={panel.toggle}>
            {panel.expanded ? <PanelBottomClose size={15} /> : <PanelBottomOpen size={15} />}
          </Button>}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onInterrupt(activeTerminalId)}
            title="发送 Ctrl+C 中断当前命令"
            className="h-6 px-2 text-meta"
          >
            <StopCircle className="h-3.5 w-3.5 text-warning" />
            <span>中断</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onClear(activeTerminalId)}
            title="清空当前终端屏幕"
            className="h-6 px-2 text-meta"
          >
            <Eraser className="h-3.5 w-3.5" />
            <span>清屏</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
