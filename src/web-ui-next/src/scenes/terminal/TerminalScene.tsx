import { Plus, SquareTerminal } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import { Button, EmptyState, ErrorCard, cn } from '@/ui';
import { terminalInstanceManager } from './terminalInstanceManager';
import { TerminalTabBar } from './TerminalTabBar';
import type { TerminalRendererMode, TerminalSceneProps } from './types';

export function TerminalScene({
  workspaceId,
  workspacePath,
  className,
}: TerminalSceneProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [creating, setCreating] = useState(false);
  const [rendererMode, setRendererMode] = useState<TerminalRendererMode>('dom');
  const [attachError, setAttachError] = useState<string | null>(null);

  const {
    terminalsById,
    terminalOrder,
    activeTerminalId,
    terminalShells,
    terminalLoading,
    terminalError,
    loadTerminals,
    createTerminal,
    setActiveTerminal,
    closeTerminal,
    interruptTerminal,
  } = useEngineeringSceneStore(
    useShallow(s => ({
      terminalsById: s.terminalsById,
      terminalOrder: s.terminalOrder,
      activeTerminalId: s.activeTerminalId,
      terminalShells: s.terminalShells,
      terminalLoading: s.terminalLoading,
      terminalError: s.terminalError,
      loadTerminals: s.loadTerminals,
      createTerminal: s.createTerminal,
      setActiveTerminal: s.setActiveTerminal,
      closeTerminal: s.closeTerminal,
      interruptTerminal: s.interruptTerminal,
    })),
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadTerminals(workspaceId, controller.signal);
    return () => controller.abort();
  }, [loadTerminals, workspaceId]);

  // Mount/re-parent the active xterm instance; detach (NOT dispose) on switch to preserve scrollback buffer.
  useEffect(() => {
    if (!activeTerminalId || !viewportRef.current) return;
    let cancelled = false;
    setAttachError(null);

    void terminalInstanceManager
      .attach(activeTerminalId, viewportRef.current, {
        onRendererMode: mode => {
          if (!cancelled) setRendererMode(mode);
        },
      })
      .then(mode => {
        if (!cancelled) setRendererMode(mode);
      })
      .catch(err => {
        if (!cancelled) {
          setAttachError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      cancelled = true;
      terminalInstanceManager.detach(activeTerminalId);
    };
  }, [activeTerminalId]);

  const handleCreate = useCallback(
    async (shell?: string) => {
      if (creating) return;
      setCreating(true);
      try {
        await createTerminal({
          workspaceId: workspaceId ?? undefined,
          cwd: workspacePath ?? undefined,
          shell,
          title: `Terminal ${terminalOrder.length + 1}`,
        });
      } finally {
        setCreating(false);
      }
    },
    [createTerminal, creating, terminalOrder.length, workspaceId, workspacePath],
  );

  const handleClose = useCallback(
    (terminalId: string) => {
      terminalInstanceManager.dispose(terminalId);
      void closeTerminal(terminalId);
    },
    [closeTerminal],
  );

  const activeTerminal = activeTerminalId ? terminalsById[activeTerminalId] : undefined;

  return (
    <div
      data-scene="terminal"
      className={cn('flex h-full min-h-0 w-full flex-col bg-term-bg text-term-fg', className)}
    >
      <TerminalTabBar
        terminalOrder={terminalOrder}
        terminalsById={terminalsById}
        activeTerminalId={activeTerminalId}
        shells={terminalShells}
        creating={creating}
        onSelect={setActiveTerminal}
        onCreate={shell => void handleCreate(shell)}
        onClose={handleClose}
        onInterrupt={id => void interruptTerminal(id)}
        onClear={id => terminalInstanceManager.clear(id)}
      />

      {terminalError || attachError ? (
        <div className="shrink-0 bg-canvas p-2.5">
          <ErrorCard title="终端异常" detail={terminalError ?? attachError ?? ''} />
        </div>
      ) : null}

      {activeTerminal ? (
        <div
          ref={viewportRef}
          data-terminal-viewport={activeTerminal.id}
          onClick={() => terminalInstanceManager.focus(activeTerminal.id)}
          className="min-h-0 flex-1 overflow-hidden bg-term-bg p-2"
        />
      ) : (
        <div className="flex flex-1 items-center justify-center bg-canvas p-6">
          <EmptyState
            icon={<SquareTerminal className="h-6 w-6" />}
            title={terminalLoading ? '正在读取终端会话…' : '暂无活跃终端'}
            description="点击下方按钮启动交互式 PTY 终端，支持多标签保活与 WebGL/DOM 自适应渲染。"
            action={
              <Button
                variant="primary"
                size="sm"
                disabled={creating}
                onClick={() => void handleCreate(undefined)}
              >
                <Plus className="h-3.5 w-3.5" />
                <span>新建终端</span>
              </Button>
            }
            className="max-w-md"
          />
        </div>
      )}

      <footer className="flex h-6 shrink-0 items-center justify-between border-t-[length:var(--flint-hairline)] border-border bg-surface px-3 text-[11px] text-text-muted">
        <span className="truncate font-mono">
          {activeTerminal ? `${activeTerminal.shell} · ${activeTerminal.cwd || workspacePath || '~'}` : 'Terminal Ready'}
        </span>
        <div className="flex shrink-0 items-center gap-3">
          {activeTerminal ? (
            <>
              <span data-terminal-renderer={rendererMode}>
                渲染器: {rendererMode === 'webgl' ? 'WebGL' : 'DOM'}
              </span>
              <span>
                {activeTerminal.cols}×{activeTerminal.rows}
              </span>
              <span className={activeTerminal.alive ? 'text-success' : 'text-text-muted'}>
                {activeTerminal.alive ? '运行中' : '已退出'}
              </span>
            </>
          ) : null}
        </div>
      </footer>
    </div>
  );
}

export default TerminalScene;
