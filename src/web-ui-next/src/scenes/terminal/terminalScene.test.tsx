import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonEventStream, daemonRpc, daemonSdk } from '@/daemon-sdk';
import { useEngineeringSceneStore } from '@/domains/stores/engineeringSceneStore';
import { __setXtermLoaderForTest } from './adapters/xtermLazy';
import { TerminalInstanceManager, terminalInstanceManager } from './terminalInstanceManager';
import { TerminalScene } from './TerminalScene';
import type {
  LoadedXtermModules,
  XtermFitAddonLike,
  XtermTerminalLike,
  XtermWebglAddonLike,
} from './types';

interface MockTerminalRecord {
  writes: string[];
  disposed: boolean;
  fitDisposed: boolean;
  webglDisposed: boolean;
  triggerContextLoss: () => void;
  triggerInput: (data: string) => void;
  instance: XtermTerminalLike;
}

function createMockXtermEnv(options: { webglThrows?: boolean } = {}) {
  const terminals: MockTerminalRecord[] = [];

  const loader = async (): Promise<LoadedXtermModules> => {
    class MockTerminal implements XtermTerminalLike {
      cols = 80;
      rows = 24;
      options: Record<string, unknown> = {};
      private readonly rec: MockTerminalRecord;
      private dataCb: ((d: string) => void) | null = null;

      constructor(opts?: Record<string, unknown>) {
        this.options = opts ?? {};
        this.rec = {
          writes: [] as string[],
          disposed: false,
          fitDisposed: false,
          webglDisposed: false,
          triggerContextLoss: () => {},
          triggerInput: (d: string) => this.dataCb?.(d),
          instance: this,
        };
        terminals.push(this.rec);
      }
      open(container: HTMLElement): void {
        container.setAttribute('data-xterm-opened', 'true');
      }
      loadAddon(addon: XtermFitAddonLike | XtermWebglAddonLike): void {
        const maybeBind = addon as { _bindRec?: (r: MockTerminalRecord) => void };
        maybeBind._bindRec?.(this.rec);
      }
      write(data: string): void {
        this.rec.writes.push(data);
      }
      clear(): void {
        this.rec.writes.length = 0;
      }
      focus(): void {}
      onData(listener: (data: string) => void) {
        this.dataCb = listener;
        return { dispose: () => { this.dataCb = null; } };
      }
      onResize(_listener: (size: { cols: number; rows: number }) => void) {
        return { dispose: () => {} };
      }
      dispose(): void {
        this.rec.disposed = true;
      }
    }

    class MockFitAddon implements XtermFitAddonLike {
      private recRef: (typeof terminals)[number] | null = null;
      _bindRec(r: (typeof terminals)[number]) {
        this.recRef = r;
      }
      fit(): void {}
      dispose(): void {
        if (this.recRef) this.recRef.fitDisposed = true;
      }
    }

    class MockWebglAddon implements XtermWebglAddonLike {
      private lossCb: (() => void) | null = null;
      private recRef: (typeof terminals)[number] | null = null;
      constructor() {
        if (options.webglThrows) {
          throw new Error('WebGL2 unavailable');
        }
      }
      _bindRec(r: (typeof terminals)[number]) {
        this.recRef = r;
        r.triggerContextLoss = () => this.lossCb?.();
      }
      onContextLoss(listener: () => void) {
        this.lossCb = listener;
        return { dispose: () => { this.lossCb = null; } };
      }
      dispose(): void {
        if (this.recRef) this.recRef.webglDisposed = true;
      }
    }

    return {
      Terminal: MockTerminal,
      FitAddon: MockFitAddon,
      WebglAddon: MockWebglAddon,
    };
  };

  return { loader, terminals };
}

describe('TerminalInstanceManager & TerminalScene', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    useEngineeringSceneStore.getState().reset();
    terminalInstanceManager.disposeAll();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    terminalInstanceManager.disposeAll();
    container.remove();
    __setXtermLoaderForTest(null);
    useEngineeringSceneStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('preserves buffer across tab switches, degrades WebGL->DOM on context loss, and releases all resources on dispose', async () => {
    const env = createMockXtermEnv();
    __setXtermLoaderForTest(env.loader);

    const daemonBus: { listener: ((payload: unknown) => void) | null } = { listener: null };
    const unsubSpy = vi.fn(() => {
      daemonBus.listener = null;
    });
    vi.spyOn(daemonEventStream, 'listen').mockImplementation((_ev, listener) => {
      daemonBus.listener = listener;
      return unsubSpy;
    });
    vi.spyOn(daemonRpc, 'invoke').mockImplementation(async cmd => {
      if (cmd === 'terminal_get_history') return { data: '' };
      return undefined;
    });

    const mgr = new TerminalInstanceManager();
    const viewport = document.createElement('div');
    document.body.appendChild(viewport);

    await mgr.attach('t1', viewport);
    await Promise.resolve();
    expect(mgr.hasDaemonSubscription()).toBe(true);
    expect(mgr.getRendererMode('t1')).toBe('webgl');

    // Stream data to t1, then switch to t2, keep streaming to t1 while hidden
    daemonBus.listener?.({ type: 'Data', payload: { session_id: 't1', data: 'line-1\r\n' } });
    mgr.detach('t1');
    await mgr.attach('t2', viewport);
    await Promise.resolve();
    daemonBus.listener?.({ type: 'Data', payload: { session_id: 't1', data: 'line-2-background\r\n' } });

    // Re-attach t1: same xterm instance, zero buffer loss
    mgr.detach('t2');
    await mgr.attach('t1', viewport);
    expect(env.terminals).toHaveLength(2);
    expect(env.terminals[0]?.disposed).toBe(false);
    expect(env.terminals[0]?.writes).toEqual(['line-1\r\n', 'line-2-background\r\n']);

    // Simulate WebGL context loss on t1 -> degrades cleanly to DOM
    env.terminals[0]?.triggerContextLoss();
    expect(env.terminals[0]?.webglDisposed).toBe(true);
    expect(mgr.getRendererMode('t1')).toBe('dom');

    // Dispose both terminals -> WebGL, FitAddon, xterm, and daemon listener are all released
    mgr.dispose('t1');
    expect(env.terminals[0]?.disposed).toBe(true);
    expect(env.terminals[0]?.fitDisposed).toBe(true);
    expect(mgr.hasDaemonSubscription()).toBe(true);

    mgr.dispose('t2');
    expect(env.terminals[1]?.disposed).toBe(true);
    expect(env.terminals[1]?.webglDisposed).toBe(true);
    expect(mgr.getActiveCount()).toBe(0);
    expect(mgr.hasDaemonSubscription()).toBe(false);
    expect(unsubSpy).toHaveBeenCalledTimes(1);

    viewport.remove();
  });

  it('gracefully falls back to DOM renderer when WebglAddon construction throws', async () => {
    const env = createMockXtermEnv({ webglThrows: true });
    __setXtermLoaderForTest(env.loader);
    vi.spyOn(daemonEventStream, 'listen').mockReturnValue(() => {});
    vi.spyOn(daemonRpc, 'invoke').mockResolvedValue({ data: '' });

    const mgr = new TerminalInstanceManager();
    const viewport = document.createElement('div');
    await mgr.attach('t-fallback', viewport);
    await Promise.resolve();

    expect(mgr.getRendererMode('t-fallback')).toBe('dom');
    mgr.disposeAll();
  });

  it('renders TerminalScene, creates/closes terminal tabs, and forwards interrupt', async () => {
    const env = createMockXtermEnv();
    __setXtermLoaderForTest(env.loader);

    vi.spyOn(daemonEventStream, 'listen').mockReturnValue(() => {});
    vi.spyOn(daemonSdk.terminal, 'getShells').mockResolvedValue([
      { id: 'pwsh', name: 'PowerShell 7', path: 'pwsh.exe', isDefault: true },
    ]);
    const rpcSpy = vi.spyOn(daemonRpc, 'invoke').mockImplementation(async cmd => {
      if (cmd === 'terminal_list') return [];
      if (cmd === 'terminal_create') {
        return { id: 'term-new', name: 'Terminal 1', cwd: '/repo', shellType: 'PowerShellCore', cols: 80, rows: 24, status: 'running' };
      }
      if (cmd === 'terminal_get_history') return { data: 'welcome\r\n' };
      return undefined;
    });

    await act(async () => {
      root.render(<TerminalScene sessionId="s1" workspaceId="ws-1" workspacePath="/repo" />);
    });

    const createBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('新建终端'));
    await act(async () => {
      createBtn?.click();
    });

    expect(container.querySelector('[data-terminal-tab="term-new"]')).not.toBeNull();
    expect(container.querySelector('[data-terminal-viewport="term-new"]')).not.toBeNull();

    const interruptBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('中断'));
    await act(async () => {
      interruptBtn?.click();
    });
    expect(rpcSpy).toHaveBeenCalledWith('terminal_interrupt', { sessionId: 'term-new' }, expect.any(Object));

    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭终端 Terminal 1"]');
    await act(async () => {
      closeBtn?.click();
    });
    expect(rpcSpy).toHaveBeenCalledWith('terminal_close', { sessionId: 'term-new' }, expect.any(Object));
    expect(terminalInstanceManager.has('term-new')).toBe(false);
  });
});
