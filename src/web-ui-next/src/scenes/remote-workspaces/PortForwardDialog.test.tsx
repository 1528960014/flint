import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortForwardDialog } from './PortForwardDialog';
import type { PortForwardAdapter, PortForwardDialogProps, PortForwardRecord } from './PortForwardDialogProps';

const target = { connectionId: 'ssh-a', workspaceId: 'work-a', scopeKey: 'generation-1' };
const props: PortForwardDialogProps = { ...target,
  open: true, connected: true, portProbeReady: true, forwarding: 'registry-only', onClose: () => {},
};
const record: PortForwardRecord = { id: 'forward-a', connectionId: 'ssh-a', localHost: '127.0.0.1',
  localPort: 48123, remoteHost: '127.0.0.1', remotePort: 8080, direction: 'local' };
function fixture() {
  const probe = vi.fn<PortForwardAdapter['probe']>().mockResolvedValue([{ bindAddress: '0.0.0.0', port: 8080 }]);
  const list = vi.fn<PortForwardAdapter['list']>().mockResolvedValue([]);
  const start = vi.fn<PortForwardAdapter['start']>().mockResolvedValue(record);
  const stop = vi.fn<PortForwardAdapter['stop']>().mockResolvedValue(undefined);
  return { probe, list, start, stop };
}
const button = (name: string) => [...document.querySelectorAll('button')]
  .find(b => (b.getAttribute('aria-label') ?? b.textContent) === name);
function click(name: string) {
  const b = button(name);
  if (!b) throw new Error('Missing button: ' + name);
  return act(async () => b.click());
}
function input(index: number, value: string) {
  const el = document.querySelectorAll<HTMLInputElement>('input[inputmode=numeric]')[index]!;
  return act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
describe('SSH port forwarding', () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  const show = (patch: Partial<PortForwardDialogProps>) => act(async () => root.render(<PortForwardDialog {...props} {...patch} />));
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); host = document.createElement('div');
    document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

  it('separates real probe results from registry-only records; no connect URL, start or stop', async () => {
    const adapter = fixture();
    adapter.list.mockResolvedValue([record, { ...record, id: 'foreign', connectionId: 'other', localPort: 49099 }]);
    await show({ adapter });
    expect(adapter.probe).toHaveBeenCalledWith(target, expect.any(AbortSignal));
    expect(adapter.list).toHaveBeenCalledWith(target, expect.any(AbortSignal));
    expect(document.body.textContent).toContain('0.0.0.0 · 8080');
    expect(document.body.textContent).toContain('不建立网络隧道');
    expect(document.body.textContent).toContain('127.0.0.1:48123');
    expect(document.body.textContent).not.toContain('49099');
    expect(document.querySelector('a')).toBe(null);
    expect(button('请求转发')).toBeUndefined();
    expect(button('停止转发 48123')).toBeUndefined();
    expect(adapter.start).not.toHaveBeenCalled(); expect(adapter.stop).not.toHaveBeenCalled();
  });

  it('never probes inactive targets and never falls back from a peer to the controller', async () => {
    const adapter = fixture();
    for (const patch of [{ open: false }, { connectionId: null }, { connected: false },
      { portProbeReady: false, forwarding: 'unsupported' as const }]) await show({ adapter, ...patch });
    expect(adapter.probe).not.toHaveBeenCalled(); expect(adapter.list).not.toHaveBeenCalled();
    await show({ surface: 'peer', forwarding: 'live' });
    expect(document.body.textContent).toContain('没有提供自己的端口接口');
    expect(button('请求转发')).toBeUndefined();
  });

  it('validates ranges and defaults to loopback; uses the returned local port, not the requested one', async () => {
    const adapter = fixture();
    await show({ adapter, forwarding: 'live' });
    expect(button('请求转发')?.disabled).toBe(true);
    await click('填写远端端口 8080');
    expect(adapter.start).not.toHaveBeenCalled();
    for (const bad of ['0', '65536', '2e1', '-1']) {
      await input(1, bad); expect(button('请求转发')?.disabled).toBe(true);
    }
    await input(1, '3000');
    adapter.list.mockResolvedValue([record]);
    await click('请求转发');
    expect(adapter.start).toHaveBeenCalledExactlyOnceWith(target,
      { remoteHost: '127.0.0.1', remotePort: 8080, localPort: 3000, exposeOnLan: false });
    expect(document.body.textContent).toContain('宿主返回本地绑定 127.0.0.1:48123');
    expect(document.body.textContent).toContain('尚未验证端到端可达性');
    adapter.list.mockResolvedValue([]);
    await click('停止转发 48123');
    expect(document.querySelector('[role=alertdialog]')?.textContent).toContain('ssh-a');
    expect(adapter.stop).not.toHaveBeenCalled();
    await click('取消');
    expect(adapter.stop).not.toHaveBeenCalled();
    await click('停止转发 48123'); await click('确认停止转发');
    expect(adapter.stop).toHaveBeenCalledExactlyOnceWith(target, record.id);
    expect(button('停止转发 48123')).toBeUndefined();
  });

  it('requires explicit confirmation for this LAN binding; cancellation cannot dispatch it', async () => {
    const adapter = fixture();
    adapter.start.mockResolvedValue({ ...record, localHost: '0.0.0.0' });
    await show({ adapter, forwarding: 'live' });
    await input(0, '8080');
    await act(async () => document.querySelector<HTMLElement>('[role=switch]')!.click());
    await click('请求转发');
    expect(document.querySelector('[role=alertdialog]')?.textContent).toContain('ssh-a · 127.0.0.1:8080');
    expect(adapter.start).not.toHaveBeenCalled();
    await click('取消');
    expect(adapter.start).not.toHaveBeenCalled();
    await click('请求转发'); await click('确认开放到局域网');
    expect(adapter.start).toHaveBeenCalledExactlyOnceWith(target,
      { remoteHost: '127.0.0.1', remotePort: 8080, localPort: undefined, exposeOnLan: true });
    expect(document.querySelector('[role=switch]')?.getAttribute('aria-checked')).toBe('false');
  });

  it('rejects an unexpected wildcard receipt on a loopback request', async () => {
    const adapter = fixture();
    adapter.start.mockResolvedValue({ ...record, localHost: '0.0.0.0' });
    await show({ adapter, forwarding: 'live' }); await input(0, '8080'); await click('请求转发');
    expect(document.body.textContent).toContain('未取得匹配的成功回执');
    expect(document.body.textContent).not.toContain('宿主返回本地绑定');
    expect(adapter.start).toHaveBeenCalledOnce();
  });

  it('ignores late reads and starts on a new activation even with the same connection id', async () => {
    const adapter = fixture();
    let lateList!: (rows: PortForwardRecord[]) => void;
    let lateStart!: (row: PortForwardRecord) => void;
    adapter.list.mockReturnValueOnce(new Promise(resolve => { lateList = resolve; }));
    adapter.start.mockReturnValueOnce(new Promise(resolve => { lateStart = resolve; }));
    await show({ adapter, forwarding: 'live' }); await input(0, '8080'); await click('请求转发');
    const old = adapter.list.mock.calls[0]![1];
    await show({ adapter, forwarding: 'live', scopeKey: 'generation-2' });
    expect(old.aborted).toBe(true);
    await act(async () => { lateList([record]); lateStart(record); });
    expect(document.body.textContent).not.toContain('48123');
    expect(adapter.list).toHaveBeenCalledTimes(2);
  });
});
