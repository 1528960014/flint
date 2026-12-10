import { Plus, SquareTerminal } from 'lucide-react';
import { useCallback, useEffect, useId, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { reportTerminalError, useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import { MotionProvider, SpringPresence } from '@/ui/motion';
import { Button, EmptyState, ErrorCard, cn } from '@/ui';
import { TerminalInstanceManager } from './terminalInstanceManager';
import { TerminalTabBar } from './TerminalTabBar';
import type { TerminalRendererMode, TerminalSceneProps } from './types';

const NO_TERMINALS: string[] = [];

export function TerminalScene({
  workspaceId,
  workspacePath,
  className,
}: TerminalSceneProps) {
  const [instances] = useState(() => new TerminalInstanceManager());
  useEffect(() => () => instances.disposeAll(), [instances, workspaceId]);
  // Keep xterm painted during SpringPresence's inert exit. Detach only
  // when its viewport unmounts; a fast reversal reuses the same live host.
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(true);
  const [attempt, retry] = useState(0);
  const [attaching, setAttaching] = useState(false);
  const panelId = useId();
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
      terminalOrder: s.terminalWorkspaceId === workspaceId ? s.terminalOrder : NO_TERMINALS,
      activeTerminalId: s.terminalWorkspaceId === workspaceId ? s.activeTerminalId : null,
      terminalShells: s.terminalShells,
      terminalLoading: s.terminalWorkspaceId !== workspaceId || s.terminalLoading,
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
    if (!activeTerminalId || !viewport) return;
    setAttaching(true);
    let cancelled = false;
    setAttachError(null);

    void instances
      .attach(activeTerminalId, viewport, {
        onRendererMode: mode => {
          if (!cancelled) setRendererMode(mode);
        },
      })
      .then(mode => {
        if (!cancelled) { setRendererMode(mode); setAttaching(false); }
      })
      .catch(err => {
        if (!cancelled) {
          setAttaching(false);
          setAttachError(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      cancelled = true;
      instances.detach(activeTerminalId);
    };
  }, [activeTerminalId, instances, workspaceId, viewport, attempt]);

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
      } catch (err) {
        reportTerminalError(err);
      } finally {
        setCreating(false);
      }
    },
    [createTerminal, creating, terminalOrder.length, workspaceId, workspacePath],
  );

  const handleClose = useCallback(
    (terminalId: string) => {
      void closeTerminal(terminalId).then(() => instances.dispose(terminalId)).catch(reportTerminalError);
    },
    [closeTerminal, instances],
  );

  const activeTerminal = activeTerminalId ? terminalsById[activeTerminalId] : undefined;

  if (!workspaceId) return (
    <div data-scene="terminal" className="flex h-full items-center justify-center">
      <EmptyState title="尚未绑定工作区" description="请选择工作区后再打开终端。" />
    </div>
  );

  return (
    <div
      data-scene="terminal"
      className={cn('flex h-full min-h-0 w-full flex-col bg-term-bg text-term-fg', className)}
    >
      <MotionProvider features="max"><TerminalTabBar
        terminalOrder={terminalOrder}
        terminalsById={terminalsById}
        activeTerminalId={activeTerminalId}
        shells={terminalShells}
        creating={creating || terminalLoading}
        panel={{ id: panelId, expanded, toggle: () => setExpanded(open => !open) }}
        onSelect={id => { setExpanded(true); setActiveTerminal(id); }}
        onCreate={shell => void handleCreate(shell)}
        onClose={handleClose}
        onInterrupt={id => void interruptTerminal(id).catch(reportTerminalError)}
        onClear={id => instances.clear(id)}
      /></MotionProvider>

      {terminalError || attachError ? (
        <div className="shrink-0 bg-canvas p-2.5">
          <ErrorCard title="终端异常" detail={terminalError ?? attachError ?? ''} action={<Button size="sm"
            onClick={() => { if (attachError) { setExpanded(true); retry(n => n + 1); }
              else void loadTerminals(workspaceId); }}>{attachError ? '重新连接视图' : '刷新会话'}</Button>} />
        </div>
      ) : null}

      {activeTerminal ? (
        <div id={panelId} className="relative min-h-0 flex-1 overflow-hidden">
          <MotionProvider><SpringPresence present={expanded} preset="thought" className="absolute inset-0 flex flex-col">
            <div ref={setViewport} data-terminal-viewport={activeTerminal.id}
              onClick={() => instances.focus(activeTerminal.id)} className="min-h-0 flex-1 overflow-hidden bg-term-bg p-2" />
          </SpringPresence></MotionProvider>
          {attaching && expanded && <p role="status" className="pointer-events-none absolute start-3 top-2 text-xs">正在打开终端视图…</p>}
          {!expanded && <p className="p-3 text-xs text-text-muted">面板已收起，终端会话保留。</p>}
        </div>
      ) : terminalError ? null : (
        <div role={terminalLoading ? 'status' : undefined} className="flex flex-1 items-center justify-center bg-canvas p-6">
          <EmptyState
            icon={<SquareTerminal className="h-6 w-6" />}
            title={terminalLoading ? '正在读取终端会话…' : '暂无活跃终端'}
            description="点击下方按钮启动交互式 PTY 终端，支持多标签保活与 WebGL/DOM 自适应渲染。"
            action={
              <Button
                variant="primary"
                size="sm"
                disabled={creating || terminalLoading}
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
          {activeTerminal ? `${activeTerminal.shell} · ${activeTerminal.cwd || workspacePath || '~'}` : terminalLoading || terminalError ? null : 'Terminal Ready'}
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
