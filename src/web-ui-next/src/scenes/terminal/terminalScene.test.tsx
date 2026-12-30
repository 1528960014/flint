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
      private readonly addons: Array<XtermFitAddonLike | XtermWebglAddonLike> = [];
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
        this.addons.push(addon);
      }
      write(data: string, parsed?: () => void): void {
        this.rec.writes.push(data); parsed?.();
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
        for (const addon of this.addons) addon.dispose();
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

function mockTerminalBus() {
  const handlers = new Map<string, (payload: unknown) => void>();
  vi.spyOn(daemonEventStream, 'listen').mockImplementation((name, listener) => {
    handlers.set(name, listener);
    return () => { handlers.delete(name); };
  });
  return { handlers, emit: (name: string, payload: unknown) => handlers.get(name)?.(payload) };
}

function page(id: string, data = '', nextOffset = data.length, cursor = nextOffset) {
  return { sessionId: id, data, nextOffset, cursor, historySize: cursor,
    events: [{ data, cols: 80, rows: 24 }], truncated: false, cols: 80, rows: 24 };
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

    const bus = mockTerminalBus();
    let output = '';
    vi.spyOn(daemonRpc, 'invoke').mockImplementation(async (_cmd, args) => {
      const id = String(args?.sessionId);
      const text = id === 't1' ? output : '';
      return page(id, text.slice(Number(args?.afterOffset ?? 0)), text.length);
    });

    const mgr = new TerminalInstanceManager();
    const viewport = document.createElement('div');
    document.body.appendChild(viewport);

    await mgr.attach('t1', viewport);
    await Promise.resolve();
    expect(mgr.hasDaemonSubscription()).toBe(true);
    expect(mgr.getRendererMode('t1')).toBe('webgl');

    // Stream data to t1, then switch to t2, keep streaming to t1 while hidden
    output += 'line-1\r\n';
    bus.emit('terminal_event', { type: 'Data', payload: { session_id: 't1', data: output } });
    await vi.waitFor(() => expect(env.terminals[0]?.writes).toEqual(['line-1\r\n']));
    bus.emit('terminal-output', { terminal_id: 't1' }); // duplicate notification, not duplicate bytes
    mgr.detach('t1');
    await mgr.attach('t2', viewport);
    await Promise.resolve();
    output += 'line-2-background\r\n';
    bus.emit('terminal-output', { terminal_id: 't1' });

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
    expect(bus.handlers.size).toBe(0);

    viewport.remove();
  });

  it.each(['detach', 'dispose', 'disposeAll', 'closed'] as const)(
    'does not resurrect an instance when %s arrives during lazy import', async kind => {
      const bus = mockTerminalBus();
      const env = createMockXtermEnv();
      let finish!: (modules: LoadedXtermModules) => void;
      __setXtermLoaderForTest(() => new Promise(resolve => { finish = resolve; }));
      const mgr = new TerminalInstanceManager();
      const notify = vi.fn();
      const viewport = document.createElement('div');
      const attach = mgr.attach('t', viewport, { onRendererMode: notify });
      if (kind === 'closed') bus.emit('terminal-closed', { terminal_id: 't' });
      else if (kind === 'disposeAll') mgr.disposeAll();
      else mgr[kind]('t');
      finish(await env.loader());
      await attach;
      expect([viewport.childElementCount, mgr.getActiveCount(), bus.handlers.size, env.terminals.length]).toEqual([0, 0, 0, 0]);
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it('cannot steal focus or input if a cold selection is retired across the task yield', async () => {
    const bus = mockTerminalBus(), env = createMockXtermEnv(), mgr = new TerminalInstanceManager();
    __setXtermLoaderForTest(env.loader);
    const original = Object.getOwnPropertyDescriptor(window, 'scheduler');
    let entered!: () => void, resume!: () => void;
    const inGap = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    Object.defineProperty(window, 'scheduler', { configurable: true, value: { yield: () => { entered(); return gate; } } });
    try {
      const opening = mgr.attach('old', container);
      await inGap;
      mgr.detach('old');
      resume(); await opening;
      expect(env.terminals).toHaveLength(0);
      expect(container.childElementCount).toBe(0);
      expect(bus.handlers.size).toBe(0);
    } finally {
      resume(); mgr.disposeAll();
      if (original) Object.defineProperty(window, 'scheduler', original); else Reflect.deleteProperty(window, 'scheduler');
    }
  });

  it('late import cannot replace the newly selected tab', async () => {
    mockTerminalBus();
    const env = createMockXtermEnv();
    let finish!: (modules: LoadedXtermModules) => void;
    __setXtermLoaderForTest(vi.fn(env.loader).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })));
    vi.spyOn(daemonRpc, 'invoke').mockResolvedValue(page('b'));
    const mgr = new TerminalInstanceManager(), viewport = document.createElement('div');
    const a = mgr.attach('a', viewport);
    await mgr.attach('b', viewport);
    finish(await env.loader());
    await a;
    expect(viewport.firstElementChild?.getAttribute('data-xterm-host')).toBe('b');
    expect(env.terminals.length).toBe(1);
    mgr.disposeAll();
  });

  it('releases subscriptions on failed import and can attach again', async () => {
    const bus = mockTerminalBus();
    const env = createMockXtermEnv();
    __setXtermLoaderForTest(vi.fn(env.loader).mockRejectedValueOnce(new Error('load failed')));
    vi.spyOn(daemonRpc, 'invoke').mockResolvedValue(page('t'));
    const mgr = new TerminalInstanceManager();
    await expect(mgr.attach('t', container)).rejects.toThrow('load failed');
    expect(bus.handlers.size).toBe(0);
    await mgr.attach('t', container);
    expect(mgr.has('t')).toBe(true);
    mgr.disposeAll();
  });

  it('serializes output notifications during history load; no writes after remote close', async () => {
    const env = createMockXtermEnv();
    __setXtermLoaderForTest(env.loader);
    const bus = mockTerminalBus();
    let finish!: (r: ReturnType<typeof page>) => void;
    const read = vi.spyOn(daemonSdk.terminal, 'getHistoryPage')
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(page('t', 'B', 4, 5))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const mgr = new TerminalInstanceManager();
    await mgr.attach('t', container);
    bus.emit('terminal-output', { terminal_id: 't' });
    bus.emit('terminal-output', { terminal_id: 't' });
    expect(read).toHaveBeenCalledTimes(1);
    finish(page('t', '界', 3));
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    expect(read.mock.calls.map(call => call[1])).toEqual([undefined, 3, 4]);
    expect(env.terminals[0]?.writes).toEqual(['界', 'B']);
    bus.emit('terminal-closed', { terminal_id: 't' });
    finish(page('t', 'C', 5));
    await Promise.resolve();
    expect(env.terminals[0]?.writes).toEqual(['界', 'B']);
    expect(env.terminals[0]?.disposed).toBe(true);
    expect(bus.handlers.size).toBe(0);
  });

  it('gracefully falls back to DOM renderer when WebglAddon construction throws', async () => {
    const env = createMockXtermEnv({ webglThrows: true });
    __setXtermLoaderForTest(env.loader);
    vi.spyOn(daemonEventStream, 'listen').mockReturnValue(() => {});
    vi.spyOn(daemonRpc, 'invoke').mockResolvedValue(page('t-fallback'));

    const mgr = new TerminalInstanceManager();
    const viewport = document.createElement('div');
    await mgr.attach('t-fallback', viewport);
    await Promise.resolve();

    expect(mgr.getRendererMode('t-fallback')).toBe('dom');
    mgr.disposeAll();
  });

  it('surfaces create, interrupt and close errors without losing a running renderer', async () => {
    const env = createMockXtermEnv();
    __setXtermLoaderForTest(env.loader);
    mockTerminalBus();
    vi.spyOn(daemonSdk.terminal, 'getShells').mockResolvedValue([]);
    vi.spyOn(daemonSdk.terminal, 'list').mockResolvedValue([{
      id: 't', title: 'PTY', cwd: '/repo', shell: 'Bash', cols: 80, rows: 24, alive: true,
    }]);
    vi.spyOn(daemonSdk.terminal, 'getHistoryPage').mockResolvedValue(page('t'));
    vi.spyOn(daemonSdk.terminal, 'create').mockRejectedValue(new Error('create failed'));
    vi.spyOn(daemonSdk.terminal, 'interrupt').mockRejectedValue(new Error('signal failed'));
    vi.spyOn(daemonSdk.terminal, 'close').mockRejectedValue(new Error('close failed'));
    await act(async () => { root.render(<TerminalScene sessionId={null} workspaceId="ws" />); });
    await act(async () => { await vi.waitFor(() => expect(container.querySelector('[data-xterm-host="t"]')).not.toBeNull()); });
    for (const [label, error] of [['新建终端', 'create failed'], ['中断', 'signal failed']]) {
      const button = [...container.querySelectorAll('button')].find(b => b.textContent?.includes(label!));
      await act(async () => { button!.click(); });
      expect(container.textContent).toContain(error);
    }
    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="关闭终端 PTY"]')!.click(); });
    expect(container.textContent).toContain('close failed');
    expect(container.querySelector('[data-xterm-host="t"]')).not.toBeNull();
    expect(env.terminals[0]?.disposed).toBe(false);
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

    await act(async () => { await vi.waitFor(() => expect(container.querySelector('[data-xterm-host="term-new"]')).not.toBeNull()); });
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
    expect(env.terminals[0]?.disposed).toBe(true);
  });

  it('prepends reset on truncated replay, serializes rapid input writes, and resyncs on lagged stream', async () => {
    const env = createMockXtermEnv();
    __setXtermLoaderForTest(env.loader);
    mockTerminalBus();

    const laggedHandlers: Array<(payload: { dropped?: number }) => void> = [];
    vi.spyOn(daemonEventStream, 'onLagged').mockImplementation(cb => {
      laggedHandlers.push(cb);
      return () => {
        const idx = laggedHandlers.indexOf(cb);
        if (idx >= 0) laggedHandlers.splice(idx, 1);
      };
    });

    const getHistorySpy = vi.spyOn(daemonSdk.terminal, 'getHistoryPage')
      .mockResolvedValueOnce({ ...page('t-trunc', 'tail', 100, 100), truncated: true })
      .mockResolvedValueOnce(page('t-trunc', '+after-lag', 110, 110));

    let resolveFirstWrite!: () => void;
    const writes: string[] = [];
    vi.spyOn(daemonSdk.terminal, 'write').mockImplementation((_id, data) => {
      writes.push(data);
      if (writes.length === 1) {
        return new Promise<void>(resolve => { resolveFirstWrite = resolve; });
      }
      return Promise.resolve();
    });

    const mgr = new TerminalInstanceManager();
    await mgr.attach('t-trunc', container);
    await vi.waitFor(() => expect(env.terminals[0]?.writes).toEqual(['\x1bctail']));

    // Rapid keystrokes must coalesce into sequential FIFO writes while the first is in flight.
    env.terminals[0]?.triggerInput('a');
    env.terminals[0]?.triggerInput('b');
    env.terminals[0]?.triggerInput('c');
    expect(writes).toEqual(['a']);
    resolveFirstWrite();
    await vi.waitFor(() => expect(writes).toEqual(['a', 'bc']));

    // Stream lag triggers a cursor resync read.
    laggedHandlers.forEach(cb => cb({ dropped: 5 }));
    await vi.waitFor(() => expect(env.terminals[0]?.writes).toEqual(['\x1bctail', '+after-lag']));
    expect(getHistorySpy).toHaveBeenCalledTimes(2);
    mgr.disposeAll();
  });

  it('removes a dead tab when terminal_close reports the backend session is already gone', async () => {
    const env = createMockXtermEnv();
    __setXtermLoaderForTest(env.loader);
    mockTerminalBus();
    vi.spyOn(daemonSdk.terminal, 'getShells').mockResolvedValue([]);
    vi.spyOn(daemonSdk.terminal, 'list').mockResolvedValue([{
      id: 't-gone', title: 'Dead PTY', cwd: '/repo', shell: 'Bash', cols: 80, rows: 24, alive: false,
    }]);
    vi.spyOn(daemonSdk.terminal, 'getHistoryPage').mockResolvedValue(page('t-gone'));
    vi.spyOn(daemonSdk.terminal, 'close').mockRejectedValue(new Error("Terminal session 't-gone' not found"));

    await act(async () => { root.render(<TerminalScene sessionId={null} workspaceId="ws" />); });
    await act(async () => { await vi.waitFor(() => expect(container.querySelector('[data-xterm-host="t-gone"]')).not.toBeNull()); });

    await act(async () => { container.querySelector<HTMLButtonElement>('[aria-label="关闭终端 Dead PTY"]')!.click(); });
    await act(async () => { await vi.waitFor(() => expect(env.terminals[0]?.disposed).toBe(true)); });
    expect(container.querySelector('[data-terminal-tab="t-gone"]')).toBeNull();
  });
});
