import { describe, expect, it, vi } from 'vitest';
import type { TerminalSessionSummary } from '@/daemon-sdk/types/terminal';
import { openRemotePty, type RemotePtyPort, type RemotePtyScope } from './terminalSession';

const scope: RemotePtyScope = { connectionId: 'ssh:lab', workspaceId: 'ws:remote', rootPath: '/work', connected: true, ptyReady: true };
const size = { cols: 80, rows: 24 };
function fixture() {
  let notify = (_id: string) => {};
  let ended = (_id: string, _code?: number) => {};
  const off = vi.fn();
  const port = {
    create: vi.fn<RemotePtyPort['create']>(async r => ({
      ...size, id: r.sessionId!, connectionId: r.connectionId, workspaceId: r.workspaceId!,
      title: 'Remote terminal', cwd: '/work', shell: 'sh', alive: true,
    })),
    write: vi.fn<RemotePtyPort['write']>().mockResolvedValue(),
    close: vi.fn<RemotePtyPort['close']>().mockResolvedValue(),
    resize: vi.fn<RemotePtyPort['resize']>().mockResolvedValue(),
    onOutput: (fn: typeof notify) => { notify = fn; return off; },
    onExit: (fn: typeof ended) => { ended = fn; return off; },
    onClosed: () => off, onDisconnect: () => off,
    getHistoryPage: vi.fn<RemotePtyPort['getHistoryPage']>(async (id, after) => ({
      sessionId: id, events: [], data: !after ? 'remote' : '', historySize: 6, nextOffset: 6,
      cursor: 6, truncated: false, ...size,
    })),
  } satisfies RemotePtyPort;
  const observer = { output: vi.fn(), ended: vi.fn(), failed: vi.fn() };
  return { port, observer, life: new AbortController(), off, notify: (id: string) => notify(id), end: (id: string) => ended(id, 0) };
}

describe('SSH-only PTY lease', () => {
  it.each<Partial<RemotePtyScope>>([{ connectionId: '   ' }, { workspaceId: null }, { rootPath: '' }, { connected: false }, { ptyReady: false },
    { surface: { control: { kind: 'peer', deviceId: 'other' }, execution: { kind: 'ssh', connectionId: 'ssh:lab' } } },
    { surface: { control: { kind: 'local' }, execution: { kind: 'ssh', connectionId: 'different' } } }])(
    'does not create, read, resize or write when scope/capability is missing: %s', async patch => {
      const { port, observer, life } = fixture();
      await expect(openRemotePty({ ...scope, ...patch }, size, observer, life.signal, port)).rejects.toThrow();
      expect(port.create).not.toHaveBeenCalled();
      expect(port.getHistoryPage).not.toHaveBeenCalled();
      expect(port.write).not.toHaveBeenCalled();
    });
  it('pins request, receipt, replay cursor, input, resize and exit to the new remote session', async () => {
    const { port, observer, life, notify, end, off } = fixture();
    const geometry = { ...size, connectionId: '', hostWorkspaceTarget: { rootPath: '/controller' } };
    const pty = await openRemotePty(scope, geometry, observer, life.signal, port);
    const request = port.create.mock.calls[0]![0];
    const id = request.sessionId!;
    expect(request).toMatchObject({ connectionId: scope.connectionId, workspaceId: scope.workspaceId,
      cwd: '/work', cols: 80, rows: 24 });
    expect(request).not.toHaveProperty('hostWorkspaceTarget');
    expect(observer.output).toHaveBeenCalledWith('remote');
    notify('same-path-on-local'); end('same-path-on-local');
    expect(port.getHistoryPage).toHaveBeenCalledTimes(1);
    pty.write('z'); pty.resize(100, 32);
    expect(port.write).toHaveBeenCalledWith(id, 'z'); expect(port.resize).toHaveBeenCalledWith(id, 100, 32);
    end(id);
    expect(observer.ended).toHaveBeenCalledWith(0);
    expect(port.getHistoryPage.mock.lastCall?.slice(0, 2)).toEqual([id, 6]);
    life.abort(); pty.write('stale');
    expect(off).toHaveBeenCalledTimes(4);
    expect(port.close).toHaveBeenCalledWith(id);
    expect(port.write).toHaveBeenCalledTimes(1);
  });
  it('rejects a local/unscoped receipt; never retries terminal_create without connectionId', async () => {
    const { port, observer, life } = fixture();
    port.create.mockImplementationOnce(async r => ({
      id: r.sessionId!, workspaceId: r.workspaceId, alive: true,
    } as TerminalSessionSummary));
    await expect(openRemotePty(scope, size, observer, life.signal, port)).rejects.toThrow();
    expect(port.create).toHaveBeenCalledTimes(1);
    expect(port.close).toHaveBeenCalledTimes(1);
    expect(port.getHistoryPage).not.toHaveBeenCalled();
    port.create.mockImplementationOnce(async () => ({ id: 'unrelated' } as TerminalSessionSummary));
    await expect(openRemotePty(scope, size, observer, life.signal, port)).rejects.toThrow();
    expect(port.close).not.toHaveBeenCalledWith('unrelated');
  });
  it('closes its own late create receipt after switching connection; never attaches it', async () => {
    const { port, observer, life } = fixture();
    let resolve!: () => void;
    port.create.mockImplementationOnce(r => new Promise(done => {
      resolve = () => done({ id: r.sessionId!, workspaceId: r.workspaceId, connectionId: r.connectionId } as TerminalSessionSummary);
    }));
    const pending = openRemotePty(scope, size, observer, life.signal, port);
    life.abort(); resolve();
    await expect(pending).rejects.toThrow();
    expect(port.close).toHaveBeenCalledTimes(1);
    expect(port.getHistoryPage).not.toHaveBeenCalled();
  });
  it('serializes rapid writes, resets on truncated pages, and drains final output on close', async () => {
    let closedCb = (_id: string) => {};
    const { port, observer, life } = fixture();
    const portWithClose: RemotePtyPort = {
      ...port,
      onClosed: fn => { closedCb = fn; return vi.fn(); },
    };
    let resolveFirstWrite!: () => void;
    const writes: string[] = [];
    port.write.mockImplementation((_id, data) => {
      writes.push(data);
      if (writes.length === 1) return new Promise<void>(resolve => { resolveFirstWrite = resolve; });
      return Promise.resolve();
    });

    // Ensure sessionId matches the minted sessionId dynamically.
    let mintedId = '';
    port.create.mockImplementationOnce(async r => {
      mintedId = r.sessionId!;
      return {
        ...size, id: mintedId, connectionId: r.connectionId, workspaceId: r.workspaceId!,
        title: 'Remote terminal', cwd: '/work', shell: 'sh', alive: true,
      };
    });
    port.getHistoryPage.mockReset()
      .mockImplementationOnce(async id => ({
        sessionId: id, events: [], data: 'trunc-tail', historySize: 10, nextOffset: 10,
        cursor: 10, truncated: true, ...size,
      }))
      .mockImplementationOnce(async id => ({
        sessionId: id, events: [], data: 'final-bye', historySize: 19, nextOffset: 19,
        cursor: 19, truncated: false, ...size,
      }));

    const pty = await openRemotePty(scope, size, observer, life.signal, portWithClose);
    expect(observer.output).toHaveBeenCalledWith('\x1bctrunc-tail');

    pty.write('x');
    pty.write('y');
    pty.write('z');
    expect(writes).toEqual(['x']);
    resolveFirstWrite();
    await vi.waitFor(() => expect(writes).toEqual(['x', 'yz']));

    closedCb(mintedId);
    await vi.waitFor(() => expect(observer.output).toHaveBeenCalledWith('final-bye'));
    expect(observer.ended).toHaveBeenCalledTimes(1);
  });
});
