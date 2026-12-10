import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonSdk, DaemonEventStream, daemonRpc } from './index';

const stream = new DaemonEventStream();
const { terminal } = createDaemonSdk(daemonRpc, stream);
afterEach(() => vi.restoreAllMocks());

describe('daemon-rpc/terminal.rs wire contract', () => {
  it('reads shell descriptors and workspace-filtered SessionResponse snapshots', async () => {
    const shell = { id: 'bash-a', name: 'Bash', shellType: 'Bash', path: '/bin/bash', version: null, discoverySource: 'path', available: true };
    const snapshot = { id: 't', workspaceId: 'ws', name: 'build', cwd: '/repo/src', initialCwd: '/repo', cols: 90, rows: 31, shellType: 'Bash', pid: null, status: 'Stopped', source: 'user' };
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValueOnce([shell]).mockResolvedValueOnce([snapshot]);
    const signal = new AbortController().signal;
    expect(await terminal.getShells(signal)).toEqual([shell]);
    expect(await terminal.list('ws', signal)).toEqual([{
      id: 't', workspaceId: 'ws', title: 'build', cwd: '/repo/src', initialCwd: '/repo', cols: 90, rows: 31,
      shell: 'Bash', pid: null, status: 'Stopped', source: 'user', alive: false,
    }]);
    expect(invoke).toHaveBeenCalledWith('terminal_get_shells', undefined, expect.objectContaining({ signal, idempotent: true }));
    expect(invoke).toHaveBeenCalledWith('terminal_list', { workspaceId: 'ws' }, expect.objectContaining({ signal, idempotent: true }));
  });

  it('keeps shell ID distinct from shell family and sends CreateSessionRequest fields', async () => {
    const target = { rootPath: '/repo', connectionId: 'connection' };
    const fields = { workspaceId: 'ws', sessionId: 't', hostWorkspaceTarget: target, connectionId: 'connection', source: 'user', shellId: 'bash-a', env: { TERM: 'xterm' }, cols: 92, rows: 30 };
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValue({
      workspaceId: 'ws', id: 't', name: 'build', shellType: 'Bash', cwd: '/repo', status: 'Running',
      pid: 12, cols: 92, rows: 30, source: 'user', connectionId: 'connection',
    });
    const created = await terminal.create({ ...fields, title: 'build', cwd: '/repo', shell: 'Bash' });
    expect(invoke).toHaveBeenCalledWith('terminal_create', { request: { ...fields, name: 'build', workingDirectory: '/repo', shellType: 'Bash' } }, expect.objectContaining({ idempotent: false }));
    expect(created).toMatchObject({ id: 't', title: 'build', shell: 'Bash', alive: true, pid: 12, connectionId: 'connection' });
  });

  it('keeps replay geometry, truncation and byte offsets distinct from text length', async () => {
    const page = { sessionId: 't', data: '界', nextOffset: 13, cursor: 20, historySize: 10, truncated: true,
      cols: 90, rows: 30, events: [{ cols: 80, rows: 24, data: '界' }, { cols: 90, rows: 30, data: '' }] };
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValue(page);
    expect(await terminal.getHistoryPage('t', 0)).toEqual(page);
    expect(invoke).toHaveBeenCalledWith('terminal_get_history', { sessionId: 't', afterOffset: 0 }, expect.objectContaining({ idempotent: true }));
  });

  it('output/closed carry terminal_id, not data or a nested session_id; subscriptions release', () => {
    const handlers = new Map<string, (raw: unknown) => void>();
    vi.spyOn(stream, 'listen').mockImplementation((name, handler) => {
      handlers.set(name, handler);
      return () => { handlers.delete(name); };
    });
    const output = vi.fn(), closed = vi.fn();
    const stopOutput = terminal.onOutput(output), stopClosed = terminal.onClosed(closed);
    handlers.get('terminal-output')?.({ terminal_id: 't' });
    handlers.get('terminal-output')?.({ payload: { session_id: 'wrong' } });
    handlers.get('terminal-closed')?.({ terminal_id: 't' });
    expect(output.mock.calls).toEqual([['t']]);
    expect(closed.mock.calls).toEqual([['t']]);
    stopOutput(); stopClosed();
    expect(handlers.size).toBe(0);
  });
});
