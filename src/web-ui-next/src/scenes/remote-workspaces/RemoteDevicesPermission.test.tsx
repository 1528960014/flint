import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { body, button, click, deferred, fixture, panelHarness } from './RemoteDevicesTestHarness';

const control = () => document.querySelector<HTMLElement>('[role=switch]')!;
const dialog = () => document.querySelector<HTMLElement>('[role=alertdialog]');
const toggle = () => act(async () => { control().focus(); control().click(); });

const expectFocus = (target: () => Element | null) => act(async () => {
  await vi.waitFor(() => expect(document.activeElement).toBe(target()));
});
const escape = () => act(async () => {
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
});

describe('Local inbound control permission', () => {
  const ui = panelHarness();

  it.each([false, true])('confirms the change from %s, defaults focus to cancel and waits for the host', async allowed => {
    const { devices, publish } = fixture({ allowed });
    const receipt = deferred<void>();
    devices.setAllowed.mockImplementationOnce(async () => {
      publish({ allowed: null }); await receipt.promise; publish({ allowed: !allowed });
    });
    await ui.show({ devices });
    await toggle();
    expect(dialog()).not.toBeNull();
    expect(control().getAttribute('aria-checked')).toBe(String(allowed));
    expect(devices.setAllowed).not.toHaveBeenCalled();
    await expectFocus(() => button('取消'));
    if (allowed) await escape(); else await click('取消');
    expect(dialog()).toBeNull();
    await expectFocus(control);
    expect(devices.setAllowed).not.toHaveBeenCalled();
    await toggle();
    const confirm = allowed ? '确认停用' : '确认允许';
    await click(confirm);
    expect(devices.setAllowed).toHaveBeenCalledExactlyOnceWith(!allowed);
    expect(dialog()?.getAttribute('aria-busy')).toBe('true');
    expect(button(confirm).disabled).toBe(true); expect(button('取消').disabled).toBe(true);
    await click(confirm); await click('取消'); await escape();
    expect(dialog()).not.toBeNull();
    expect(body()).toContain('本机权限尚未确认');
    expect(control().getAttribute('aria-checked')).toBe(String(allowed));
    await act(async () => receipt.resolve());
    expect(dialog()).toBeNull();
    expect(control().getAttribute('aria-checked')).toBe(String(!allowed));
    await expectFocus(control);
    expect(devices.setAllowed).toHaveBeenCalledOnce();
  });

  it('does not confirm a mismatching readback or expose a raw host error', async () => {
    const { devices } = fixture();
    devices.setAllowed.mockResolvedValueOnce(undefined).mockRejectedValueOnce({ kind: 'refused', message: 'sensitive error' });
    await ui.show({ devices });
    await toggle(); await click('确认允许');
    expect(dialog()?.querySelector('[role=alert]')?.textContent).toContain('尚未收到宿主确认');
    expect(control().getAttribute('aria-checked')).toBe('false');
    await click('确认允许');
    expect(dialog()?.querySelector('[role=alert]')?.textContent).toContain('目标设备已拒绝此请求');
    expect(body()).not.toContain('sensitive error');
    await click('取消');
    await expectFocus(control);
  });

  it('does not authorize while permission, account or device state is unknown or no longer current', async () => {
    const { devices, publish } = fixture();
    await ui.show({ devices }); await toggle();
    await act(async () => publish({ allowed: null }));
    expect(button('确认允许').disabled).toBe(true);
    await click('确认允许');
    await click('取消');
    await expectFocus(() => document.querySelector('[data-slot=remote-devices-permission] h3'));
    for (const invalid of [{ allowed: null }, { allowed: false, account: 'signed-out' }, { account: 'signed-in', status: 'loading' }] as const) {
      await act(async () => publish(invalid));
      await toggle(); expect(dialog()).toBeNull();
    }
    expect(devices.setAllowed).not.toHaveBeenCalled();
  });

  it('ignores a late receipt after replacing the device source', async () => {
    const previous = fixture(), current = fixture();
    const late = deferred<void>();
    previous.devices.setAllowed.mockReturnValueOnce(late.promise);
    await ui.show({ devices: previous.devices }); await toggle(); await click('确认允许');
    await ui.show({ devices: current.devices });
    expect(dialog()).toBeNull();
    await toggle();
    await act(async () => late.reject({ kind: 'offline' }));
    expect(dialog()).not.toBeNull(); expect(dialog()?.querySelector('[role=alert]')).toBeNull();
    expect(current.devices.setAllowed).not.toHaveBeenCalled();
    expect(control().getAttribute('aria-checked')).toBe('false');
  });
});
