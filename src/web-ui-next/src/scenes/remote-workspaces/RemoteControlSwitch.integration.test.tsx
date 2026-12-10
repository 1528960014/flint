import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { createPeerDevices } from '@/domains/remote-workspaces/peerDevices';
import { RemoteWorkspacesScene } from './RemoteWorkspacesScene';

const click = (text: string, root: Element) => act(async () => {
  const button = [...root.querySelectorAll('button')].find(el => el.textContent === text && !el.disabled);
  if (!button) throw new Error('Missing button: ' + text);
  button.click();
});

describe('control target across the SSH and devices tabs', () => {
  it('retains the explicitly attached peer and never opens local SSH on loss of that peer', async () => {
    const listeners = new Map<string, (value: unknown) => void>();
    const invoke = vi.fn(async (name: string, args?: Record<string, unknown>) => {
      switch (name) {
        case 'ssh_list_saved_connections': return [];
        case 'account_status': return { logged_in: true, user_id: 'owner' };
        case 'account_token_expired': return false;
        case 'remote_connect_status': return { remote_control_allowed: false };
        case 'remote_connect_get_device_info': return { device_id: 'local' };
        case 'account_connect_devices': return [{ device_id: 'peer-A' }];
        case 'account_list_devices': return [{ device_id: 'peer-A', device_name: 'My peer', device_kind: 'desktop', online: true }];
        case 'account_device_rpc': {
          expect(args?.targetDeviceId).toBe('peer-A');
          const { command } = JSON.parse(String(args?.commandJson));
          const value = command === 'peer_mode_ping' ? { peer: true, ok: true, device_id: 'peer-A', host_ui_ready: true }
            : command === 'peer_control_attach' ? { attached: true } : { detached: true };
          return JSON.stringify({ resp: 'host_invoke_result', ok: true, value });
        }
        default: throw new Error('Unexpected command: ' + name);
      }
    });
    vi.stubGlobal('__FLINT_DESKTOP_HOST__', { host: 'electron', transport: {
      invoke, listen(name: string, fn: (value: unknown) => void) { listeners.set(name, fn); return () => listeners.delete(name); },
    } });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      const devices = createPeerDevices();
      await act(async () => root.render(<RemoteWorkspacesScene devicePanelProps={{ devices }} />));
      expect(invoke.mock.calls.map(([name]) => name)).toEqual(['ssh_list_saved_connections']);
      await click('设备与手机', host);
      await click('控制此设备', host);
      expect(devices.getSnapshot().active.control).toEqual({ kind: 'peer', deviceId: 'peer-A' });
      const localReads = () => invoke.mock.calls.filter(([name]) => name.startsWith('ssh_')).length;
      await click('SSH 工作区', host);
      expect(host.textContent).toContain('当前控制面属于另一台设备');
      expect(localReads()).toBe(1);
      // Retiring the authenticated scope must not select the controller on the user's behalf.
      const active = devices.getSnapshot().active;
      await act(async () => listeners.get('account://login-state')?.({ logged_in: false }));
      expect(active.signal.aborted).toBe(true);
      expect(host.textContent).toContain('所选设备尚无可用的控制连接');
      expect(host.textContent).not.toContain('peer-A');
      expect(localReads()).toBe(1);
      await click('返回本机', host);
      expect(localReads()).toBe(2);
      expect(listeners.size).toBe(0);
    } finally {
      act(() => root.unmount()); host.remove(); vi.unstubAllGlobals();
    }
  });
});
