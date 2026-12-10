import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConnectionsPanel } from './ConnectionsPanel';

function host() {
  let register!: (value: unknown) => void;
  const commands = vi.fn(async (name: string, args?: Record<string, unknown>) => {
    switch (name) {
      case 'ssh_list_saved_connections': return [{ id: 'A', name: 'Test SSH', host: 'lab.example.test',
        port: 22, username: 'dev', authType: { type: 'Agent' }, defaultWorkspace: '/same' }];
      case 'get_recent_workspaces': return [{ id: 'other', connectionId: 'B', rootPath: '/other-host', workspaceKind: 'remote' }];
      case 'ssh_connect': return { success: true, connectionId: 'A' };
      case 'ssh_get_server_info': return { osType: 'linux', hostname: 'lab', homeDir: '/home/dev' };
      case 'remote_read_dir':
        expect(args?.connectionId).toBe('A');
        return [{ isDir: false, isFile: true, isSymlink: false, name: 'remote-only.txt', path: '/same/remote-only.txt' }];
      case 'remote_open_workspace': return null;
      case 'remote_get_workspace_info': return { workspaceId: 'remote-pointer', connectionId: 'A', connectionName: 'Test SSH', remotePath: '/same' };
      case 'open_remote_workspace': return new Promise(done => { register = done; });
      default: throw new Error('Unknown test command');
    }
  });
  vi.stubGlobal('__FLINT_DESKTOP_HOST__', { host: 'electron', transport: { invoke: commands, listen: () => () => {} } });
  return { commands, acknowledge: () => register({ id: 'stable-registration', rootPath: '/same', connectionId: 'A', workspaceKind: 'remote' }) };
}
function click(text: string) {
  const button = [...document.querySelectorAll('button')].find(b => b.textContent === text);
  if (!button || button.disabled) throw new Error('Missing enabled button: ' + text);
  return act(async () => button.click());
}
describe('local-control SSH manager handoff', () => {
  let container: HTMLElement, root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it.each([false, true])('only hands a matched registered workspace to a still-current consumer (leave=%s)', async leave => {
    const { commands, acknowledge } = host(), opened = vi.fn();
    await act(async () => root.render(<ConnectionsPanel onWorkspaceOpened={opened} />));
    expect(container.textContent).toContain('Test SSH');
    await click('连接目标');
    expect(container.textContent).not.toContain('/other-host');
    expect(container.textContent).not.toContain('remote-only.txt');
    await click('打开远端目录');
    expect(container.textContent).toContain('remote-only.txt');
    expect(container.textContent).toContain('PTY 未就绪');
    expect(commands.mock.calls.some(([name]) => name === 'terminal_create')).toBe(false);
    await click('在工作台打开');
    expect(opened).not.toHaveBeenCalled();
    if (leave) await act(async () => root.render(null));
    await act(async () => acknowledge());
    if (leave) expect(opened).not.toHaveBeenCalled();
    else {
      expect(opened).toHaveBeenCalledOnce();
      expect(opened.mock.calls[0]![0]).toMatchObject({ workspaceId: 'stable-registration', connectionId: 'A', rootPath: '/same',
        surface: { control: { kind: 'local' }, execution: { kind: 'ssh', connectionId: 'A' } } });
      const { assertCurrent, signal } = opened.mock.calls[0]![0];
      expect(assertCurrent).not.toThrow();
      expect(signal.aborted).toBe(false);
      await click('打开远端目录'); // same path and same test pointer ID; distinct generation
      expect(signal.aborted).toBe(true);
      expect(assertCurrent).toThrow();
      await act(async () => root.render(null));
      expect(assertCurrent).toThrow();
    }
    expect(commands.mock.calls.every(([name]) => name !== 'get_directory_children' && name !== 'read_file_content')).toBe(true);
  });
});
