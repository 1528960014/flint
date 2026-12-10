import { act } from 'react';
import { describe, expect, it } from 'vitest';
import { body, button, card, catalog, click, deferred, device, fixture, panelHarness } from './RemoteDevicesTestHarness';

describe('RemoteDevicesPanel', () => {
  const ui = panelHarness();

  it('does not offer control or read a catalog for controller-only, offline or incompatible hosts', async () => {
    const { devices } = fixture({ devices: [device('phone', { kind: 'mobile' }), device('watch', { kind: 'watch' }),
      device('old', { compatible: false }), device('away', { online: false })] });
    await ui.show({ devices });
    for (const name of ['phone', 'watch', 'old', 'away']) {
      expect(button('查看工作区目录', card(name)).disabled).toBe(true);
      if (name === 'phone' || name === 'watch') expect(card(name).textContent).not.toContain('控制此设备');
      else expect(button('控制此设备', card(name)).disabled).toBe(true);
    }
    expect(devices.openCatalog).not.toHaveBeenCalled(); expect(devices.connect).not.toHaveBeenCalled();
  });

  it('shows refusals and unsupported replies without attaching, reading or falling back locally', async () => {
    const { devices, publish } = fixture();
    devices.connect.mockRejectedValueOnce({ kind: 'refused', message: 'private detail' })
      .mockRejectedValueOnce({ kind: 'unsupported' });
    await ui.show({ devices });
    await click('控制此设备', card('A'));
    expect(card('A').querySelector('[role=alert]')?.textContent).toBe('目标设备已拒绝此请求。');
    await act(async () => publish({ connections: [{ deviceId: 'A', health: 'refused', hostKind: null, failures: 1 }] }));
    expect(button('查看工作区目录', card('A')).disabled).toBe(true);
    await click('重试连接', card('A'));
    expect(card('A').querySelector('[role=alert]')?.textContent).toBe('目标宿主不支持此操作。');
    expect(devices.connect.mock.calls).toEqual([['A'], ['A']]);
    expect(body()).not.toContain('private detail');
    expect(devices.openCatalog).not.toHaveBeenCalled(); expect(devices.selectLocal).not.toHaveBeenCalled();
  });

  it('disconnects only the selected device and keeps a failed disconnect visible', async () => {
    const { devices, activate } = fixture();
    activate({ kind: 'peer', deviceId: 'A' });
    devices.disconnect.mockRejectedValueOnce({ kind: 'unconfirmed' })
      .mockImplementationOnce(async () => activate({ kind: 'local' }));
    await ui.show({ devices });
    await click('断开控制', card('A'));
    expect(card('A').textContent).toContain('当前控制面');
    expect(card('A').querySelector('[role=alert]')?.textContent).toContain('尚未收到宿主确认');
    await click('断开控制', card('A'));
    expect(devices.disconnect.mock.calls).toEqual([['A'], ['A']]);
    expect(card('local').textContent).toContain('当前控制面');
    expect(card('A').textContent).not.toMatch(/当前控制面|断开控制/);
    expect(devices.revokeDevice).not.toHaveBeenCalled();
  });

  it('cancels or confirms revocation, retires the directory and reports only the actual removal receipt', async () => {
    const { devices } = fixture();
    const lease = catalog(), receipt = deferred<'directory-removed'>();
    devices.openCatalog.mockReturnValue(lease);
    devices.revokeDevice.mockRejectedValueOnce({ kind: 'unconfirmed' }).mockReturnValueOnce(receipt.promise);
    await ui.show({ devices });
    await click('查看工作区目录', card('B'));
    await click('撤销设备…', card('B'));
    await click('取消');
    expect(devices.revokeDevice).not.toHaveBeenCalled(); expect(lease.dispose).not.toHaveBeenCalled();
    await click('撤销设备…', card('B')); await click('确认撤销');
    expect(lease.dispose).toHaveBeenCalledOnce();
    expect(document.querySelector('[role=alertdialog] [role=alert]')?.textContent).toContain('尚未收到宿主确认');
    await click('确认撤销');
    expect(button('确认撤销').disabled).toBe(true);
    expect(body()).not.toContain('已从设备目录移除');
    await act(async () => receipt.resolve('directory-removed'));
    expect(document.querySelector('[role=alertdialog]')).toBeNull();
    expect(body()).toContain('已从设备目录移除「B」。尚未验证 Relay 端撤销。');
    expect(devices.revokeDevice.mock.calls).toEqual([['B'], ['B']]);
  });

  it('opens the pairing modal only on request without connecting or changing permission', async () => {
    const { devices, listeners, stop } = fixture();
    await ui.show({ devices });
    expect(document.querySelector('[role=dialog]')).toBeNull();
    await click('扫码配对');
    expect(document.querySelector('[role=dialog]')?.textContent).toContain('手机配对');
    await click('关闭');
    expect(document.querySelector('[role=dialog]')).toBeNull();
    expect(devices.setAllowed).not.toHaveBeenCalled(); expect(devices.connect).not.toHaveBeenCalled();
    await ui.hide(); expect(stop).toHaveBeenCalledOnce(); expect(listeners.size).toBe(0);
  });
});
