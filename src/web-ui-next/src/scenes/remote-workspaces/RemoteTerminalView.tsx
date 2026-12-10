import { Cable, LockKeyhole, Play, SquareTerminal, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { canOpenRemotePty, openRemotePty, type RemotePtyScope } from '@/domains/remote-workspaces/terminalSession';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogTitle, AlertDialogTrigger, Badge, Button, Card, CardContent, cn,
} from '@/ui/primitives';
import type { RemoteXtermAdapter, RemoteXterm } from './terminalRendererPort';

export interface RemoteTerminalViewProps extends RemotePtyScope {
  /** Lane ⑤ injects the existing xtermLazy adapter, never a local terminal scene. */
  xterm?: RemoteXtermAdapter;
  className?: string;
}

/** Local control plane, SSH execution plane. A peer must use its negotiated transport instead. */
export function RemoteTerminalView({ className, xterm, ...scope }: RemoteTerminalViewProps) {
  return <RemoteTerminalBody key={JSON.stringify([scope.connectionId, scope.workspaceId, scope.rootPath,
    scope.connected, scope.ptyReady, scope.epoch, scope.surface?.control, scope.surface?.execution])} scope={scope} xterm={xterm} className={className} />;
}

function RemoteTerminalBody({ scope, xterm, className }: { scope: RemotePtyScope; xterm?: RemoteXtermAdapter; className?: string }) {
  const [started, setStarted] = useState(false);
  const ready = canOpenRemotePty(scope) && !!xterm;
  return <Card variant="outlined" className={cn('overflow-hidden', className)} data-slot="remote-terminal">
    <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
      <SquareTerminal className="size-4" aria-hidden />
      <h3 className="mr-auto text-sm font-semibold">远程终端</h3>
      <Badge tone={ready ? 'info' : 'neutral'} icon={ready ? <Cable /> : <LockKeyhole />}>
        {ready ? 'SSH · PTY' : canOpenRemotePty(scope) ? '渲染器未接入' : 'PTY 未就绪'}
      </Badge>
    </header>
    {started && ready
      ? <LivePty scope={scope} xterm={xterm} onClose={() => setStarted(false)} />
      : <CardContent className="flex flex-wrap items-center justify-between gap-4">
          <p className="max-w-prose text-sm text-text-muted">{ready
            ? '在远端工作区内启动交互式 shell。关闭此视图会结束本次终端。'
            : canOpenRemotePty(scope) ? '宿主支持远端 PTY；当前视图尚未接入终端渲染器。' : '需要已连接的工作区与宿主明确支持的交互 PTY。当前不会打开本机 shell。'}</p>
          <Button size="sm" disabled={!ready} onClick={() => setStarted(true)}><Play className="size-3.5" aria-hidden />启动远端终端</Button>
        </CardContent>}
  </Card>;
}

function LivePty({ scope, xterm, onClose }: { scope: RemotePtyScope; xterm: RemoteXtermAdapter; onClose: () => void }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<'starting' | 'live' | 'ended' | 'failed'>('starting');
  const [exitCode, setExitCode] = useState<number>();
  const { connectionId, workspaceId, rootPath, connected, ptyReady } = scope;
  const peer = scope.surface?.control.kind === 'peer';
  useLayoutEffect(() => {
    const host = viewport.current!;
    const life = new AbortController();
    let term: RemoteXterm | undefined;
    let resize: ResizeObserver | undefined;
    let skin: MutationObserver | undefined;
    const launch = async () => {
      const { Terminal, FitAddon } = await xterm.loadXtermModules();
      if (life.signal.aborted || peer) return;
      const t = new Terminal({ fontSize: 13, cursorBlink: false, scrollback: 5000,
        fontFamily: 'var(--flint-font-mono), monospace', theme: xterm.buildFlintXtermTheme(), disableStdin: true });
      term = t;
      const fit = new FitAddon();
      t.loadAddon(fit);
      t.open(host);
      const fitVisible = () => { if (host.clientWidth && host.clientHeight) fit.fit(); };
      fitVisible();
      let ended = false;
      const stream = await openRemotePty({ connectionId, workspaceId, rootPath, connected, ptyReady },
        { cols: t.cols, rows: t.rows }, {
          output: data => t.write(data),
          ended: code => { ended = true; t.options.disableStdin = true; setExitCode(code); setPhase('ended'); },
          failed: () => { ended = true; t.options.disableStdin = true; setPhase('failed'); },
        }, life.signal);
      if (life.signal.aborted) return;
      if (!ended) { t.options.disableStdin = false; setPhase('live'); }
      t.onData(stream.write);
      t.onResize(({ cols, rows }) => stream.resize(cols, rows));
      if (typeof ResizeObserver !== 'undefined') {
        resize = new ResizeObserver(fitVisible);
        resize.observe(host);
      }
      skin = new MutationObserver(() => { t.options.theme = xterm.buildFlintXtermTheme(); });
      skin.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'data-flint-skin'] });
      t.focus();
    };
    void launch().catch(() => { if (!life.signal.aborted) setPhase('failed'); });
    return () => {
      life.abort(); resize?.disconnect(); skin?.disconnect(); term?.dispose(); host.replaceChildren();
    };
  }, [connectionId, workspaceId, rootPath, connected, ptyReady, peer, xterm]);
  const status = phase === 'starting' ? '正在等待远端回执…' : phase === 'live' ? '已连接到远端 PTY'
    : phase === 'ended' ? `进程已结束${exitCode === undefined ? '' : ' · ' + exitCode}`
    : '远端终端不可用，或宿主未确认目标。未连接本机 shell。';
  return <>
    <div className="h-72 min-w-0 overflow-hidden bg-term-bg p-2 text-term-fg" ref={viewport}
      data-slot="remote-terminal-viewport" aria-label="SSH 终端输出" />
    <footer className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2">
      <span className="mr-auto text-xs text-text-muted" role="status">{status}</span>
      {phase === 'ended' || phase === 'failed' ? <Button size="sm" onClick={onClose}>返回</Button>
        : <AlertDialog><AlertDialogTrigger render={<Button size="sm" variant="ghost" />}>
            <X className="size-3.5" aria-hidden />结束终端
          </AlertDialogTrigger><AlertDialogContent>
            <AlertDialogTitle>结束这个远端终端？</AlertDialogTitle>
            <AlertDialogDescription>此终端中的前台进程可能被中断。SSH 工作区连接不受影响。</AlertDialogDescription>
            <div className="flex justify-end gap-2"><AlertDialogCancel>保留终端</AlertDialogCancel>
              <AlertDialogAction onConfirm={onClose}>结束终端</AlertDialogAction></div>
          </AlertDialogContent></AlertDialog>}
    </footer>
  </>;
}
