import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sessions from '@/domains/remote-workspaces/terminalSession';
import type { RemoteXtermAdapter } from './terminalRendererPort';
import { RemoteTerminalView, type RemoteTerminalViewProps } from './RemoteTerminalView';

const renderer: RemoteXtermAdapter = {
  loadXtermModules: async () => { throw new Error('test renderer unavailable'); },
  buildFlintXtermTheme: () => ({}),
};
const scope: RemoteTerminalViewProps = { connectionId: 'ssh-A', workspaceId: 'work-A', rootPath: '/same/path',
  connected: true, ptyReady: true, xterm: renderer };
describe('remote terminal view', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each([{ connectionId: '' }, { workspaceId: '' }, { ptyReady: false }, { connected: false }, { xterm: undefined }])(
    'disables the operation without a confirmed complete capability: %s', async patch => {
      const load = vi.spyOn(renderer, 'loadXtermModules');
      const create = vi.spyOn(sessions, 'openRemotePty');
      await act(async () => root.render(<RemoteTerminalView {...scope} {...patch} />));
      const start = container.querySelector('button')!;
      expect(start.disabled).toBe(true);
      await act(async () => start.click());
      expect(load).not.toHaveBeenCalled(); expect(create).not.toHaveBeenCalled();
    });
  it('streams the verified SSH PTY through the renderer and fences input on reactivation', async () => {
    const events = new Map<string, (payload: unknown) => void>();
    const output = vi.fn(), dispose = vi.fn();
    let input!: (text: string) => void, resized!: (size: { cols: number; rows: number }) => void;
    class Fit { fit() {} dispose() {} }
    class Term {
      cols = 80; rows = 24; options = {};
      open() {} focus() {} loadAddon() {}
      write = output; dispose = dispose;
      onData(fn: typeof input) { input = fn; return { dispose() {} }; }
      onResize(fn: typeof resized) { resized = fn; return { dispose() {} }; }
    }
    const xterm: RemoteXtermAdapter = { loadXtermModules: async () => ({ Terminal: Term, FitAddon: Fit }), buildFlintXtermTheme: () => ({}) };
    let sessionId = '', acknowledge!: () => void;
    const invoke = vi.fn(async (name: string, args: Record<string, unknown>) => {
      switch (name) {
        case 'terminal_create': {
          const request = args.request as Record<string, unknown>;
          expect(request.hostWorkspaceTarget).toBeUndefined();
          expect(request).toMatchObject({ connectionId: 'ssh-A', workspaceId: 'work-A', workingDirectory: '/same/path' });
          sessionId = String(request.sessionId);
          return new Promise(resolve => { acknowledge = () => resolve({ id: sessionId, workspaceId: 'work-A', connectionId: 'ssh-A',
            initialCwd: '/same/path', status: 'Running' }); });
        }
        case 'terminal_get_history': return { sessionId, data: 'remote-output', nextOffset: 13, cursor: 13 };
        case 'terminal_write': case 'terminal_resize': case 'terminal_close': return null;
        default: throw new Error('Unexpected command');
      }
    });
    vi.stubGlobal('__FLINT_DESKTOP_HOST__', { host: 'electron', transport: { invoke,
      listen(name: string, fn: (payload: unknown) => void) { events.set(name, fn); return () => events.delete(name); },
    } });
    await act(async () => root.render(<RemoteTerminalView {...scope} xterm={xterm} epoch={1} />));
    await act(async () => container.querySelector('button')!.click());
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(['terminal_create']);
    expect(input).toBeUndefined();
    await act(async () => acknowledge());
    expect(container.textContent).toContain('已连接到远端 PTY');
    expect(output).toHaveBeenCalledWith('remote-output');
    await act(async () => { input('x'); resized({ cols: 120, rows: 42 }); });
    expect(invoke.mock.calls).toContainEqual(['terminal_write', { sessionId, data: 'x' }]);
    expect(invoke.mock.calls).toContainEqual(['terminal_resize', { sessionId, cols: 120, rows: 42 }]);
    await act(async () => root.render(<RemoteTerminalView {...scope} xterm={xterm} epoch={2} />));
    input('stale');
    expect(invoke.mock.calls.filter(([name]) => name === 'terminal_write')).toHaveLength(1);
    expect(invoke.mock.calls.at(-1)).toEqual(['terminal_close', { sessionId }]);
    expect(events.size).toBe(0); expect(dispose).toHaveBeenCalledOnce();
  });
  it('does not even lazy-load xterm on a ready view until the user starts it', async () => {
    const load = vi.spyOn(renderer, 'loadXtermModules').mockRejectedValue(new Error('unavailable'));
    await act(async () => root.render(<RemoteTerminalView {...scope} />));
    expect(load).not.toHaveBeenCalled();
    await act(async () => container.querySelector('button')!.click());
    expect(load).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('未连接本机 shell');
  });
});
