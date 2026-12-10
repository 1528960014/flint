import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteWorkspacesScene } from './RemoteWorkspacesScene';

vi.mock('./RemoteDevicesPanel', () => ({ RemoteDevicesPanel: () => <div>device panel</div> }));
vi.mock('./ConnectionsPanel', () => ({ ConnectionsPanel: () => <div>local SSH manager</div> }));
describe('remote tool activation boundary', () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

  it('retires controller-local SSH tools on peer activation, even for the same SSH connection ID', async () => {
    const execution = { kind: 'ssh', connectionId: 'same-id' } as const;
    await act(async () => root.render(<RemoteWorkspacesScene surface={{ execution, control: { kind: 'local' } }} />));
    expect(host.textContent).toContain('local SSH manager');
    await act(async () => root.render(<RemoteWorkspacesScene surface={{ execution, control: { kind: 'peer', deviceId: 'other' } }} />));
    expect(host.textContent).not.toContain('local SSH manager');
    expect(host.textContent).toContain('当前控制面属于另一台设备');
  });
  it('does not mount device/catalog subscriptions in an inactive workbench or a different tab', async () => {
    await act(async () => root.render(<RemoteWorkspacesScene defaultTab="devices" isActive={false} />));
    expect(host.textContent).not.toContain('device panel');
    await act(async () => root.render(<RemoteWorkspacesScene defaultTab="devices" />));
    expect(host.textContent).toContain('device panel');
    expect(host.textContent).not.toContain('local SSH manager');
  });
});
