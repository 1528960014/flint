import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAIRING_DISPLAY_MS, type PairingApi } from '@/domains/remote-workspaces/pairing';
import { QrPairingModal } from './QrPairingModal';

type PairingStatus = Awaited<ReturnType<PairingApi['status']>>;
type PairingReceipt = Awaited<ReturnType<PairingApi['start']>>;
type ChangeListener = Parameters<PairingApi['onChange']>[0];
const method = 'openbitfun_server';
const endpoint = 'https://relay.example.org/relay';
const invite = endpoint + '/?v=1#/pair?did=fixture-device';
const route = { method, connected: true, url: endpoint, clientCount: 0 } as const;
const idle: PairingStatus = { allowed: true, tokenExpired: false, scopedStop: true, relayConnected: false,
  activeMethod: null, routes: [], bot: null };
const live: PairingStatus = { ...idle, activeMethod: method, relayConnected: true, routes: [route] };
const receipt: PairingReceipt = { method, state: 'waiting_for_scan', qrData: null, qrUrl: invite,
  qrSvg: null, botCode: null, botLink: null };

function fixture() {
  let listener: ChangeListener | undefined;
  const off = vi.fn(() => { listener = undefined; });
  return {
    methods: vi.fn<PairingApi['methods']>().mockResolvedValue([method]),
    status: vi.fn<PairingApi['status']>().mockResolvedValue(live),
    start: vi.fn<PairingApi['start']>().mockResolvedValue(receipt),
    stop: vi.fn<PairingApi['stop']>().mockResolvedValue(undefined),
    onChange: vi.fn<PairingApi['onChange']>(fn => { listener = fn; return off; }),
    emit: (kind: Parameters<ChangeListener>[0]) => act(async () => { listener?.(kind); }), off,
  };
}

const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent === name);
function click(name: string) {
  const el = button(name);
  if (!el) throw new Error('Missing button: ' + name);
  return act(async () => el.click());
}
const text = () => document.body.textContent;
const manualInput = () => document.querySelector<HTMLInputElement>('input[readonly]');
const countdown = () => document.querySelector('[role=timer]');
const useClock = () => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const generate = '生成配对材料';
const revoke = '撤销配对…';

describe('QrPairingModal', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let api: ReturnType<typeof fixture>;
  const onOpenChange = vi.fn();
  const show = (open = true) => act(async () => root.render(<QrPairingModal open={open} onOpenChange={onOpenChange} api={api} />));
  const writeText = vi.fn<(value: string) => Promise<void>>();
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    api = fixture(); onOpenChange.mockReset(); writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  });
  afterEach(() => {
    act(() => root.unmount()); host.remove(); Reflect.deleteProperty(navigator, 'clipboard');
    vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  });

  it('works with only open/onOpenChange, including when the host is unavailable', async () => {
    const render = (open: boolean) => act(async () => root.render(<QrPairingModal open={open} onOpenChange={onOpenChange} />));
    await render(false); expect(document.querySelector('[role=dialog]')).toBeNull();
    await render(true); expect(text()).toContain('无法读取配对状态');
    expect(button(generate)?.disabled).toBe(true);
    await click('关闭'); expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    await render(false); expect(button(generate)).toBeUndefined();
  });

  it('copies only by user action, with a selected read-only fallback and no clickable invite', async () => {
    await show(false); expect(api.onChange).not.toHaveBeenCalled(); expect(api.status).not.toHaveBeenCalled();
    await show(); expect(api.start).not.toHaveBeenCalled(); await click(generate);
    expect(text()).toContain('正在等待手机连接');
    expect(text()).toContain('没有可安全显示的二维码');
    expect(document.body.innerHTML).not.toContain(invite);
    expect(document.querySelector('a, img')).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
    await click('复制邀请链接');
    expect(writeText).toHaveBeenCalledExactlyOnceWith(invite);
    expect(text()).toContain('已复制');
    writeText.mockRejectedValueOnce(new Error(invite));
    await click('复制邀请链接');
    const input = manualInput()!;
    expect(input.value).toBe(invite); expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, invite.length]);
    expect(text()).not.toContain(invite);
    await click('隐藏邀请链接'); expect(manualInput()).toBeNull();
  });

  it('shows a local QR image, distinguishes existing clients from this scan, and retires changed routes', async () => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
    api.start.mockResolvedValue({ ...receipt, state: 'connected', qrData: png });
    await show(); await click(generate);
    const image = document.querySelector<HTMLImageElement>('img')!;
    expect(image.getAttribute('src')).toBe('data:image/png;base64,' + png);
    expect(text()).toContain('正在等待手机连接'); // receipt state alone isn't evidence
    act(() => { image.dispatchEvent(new Event('error')); });
    expect(document.querySelector('img')).toBeNull(); expect(button('复制邀请链接')).toBeDefined();
    api.status.mockResolvedValue({ ...live, routes: [{ ...route, clientCount: 1 }] });
    await api.emit('status'); expect(text()).toContain('不能据此确认本次扫码成功');
    await click('手动复制邀请链接');
    api.status.mockResolvedValue({ ...live, routes: [{ ...route, url: 'https://other.example.org/relay' }] });
    await api.emit('status'); expect(text()).toContain('线路状态已变更'); expect(manualInput()).toBeNull();
  });

  it('switches to the selected bot, with code-only copy and no invented QR or unsafe bot link', async () => {
    api.methods.mockResolvedValue([method, 'bot_telegram']);
    await show(); await click(generate); await click('手动复制邀请链接');
    api.status.mockResolvedValue({ ...idle, activeMethod: 'bot_telegram', bot: 'bot_telegram' });
    api.start.mockResolvedValue({ ...receipt, method: 'bot_telegram', botCode: '0123ABCD', botLink: 'https://other.example.org/' });
    const select = document.querySelector('select')!;
    await act(async () => { select.value = 'bot_telegram'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(manualInput()).toBeNull(); expect(button('复制邀请链接')).toBeUndefined();
    await click(generate);
    expect(api.start).toHaveBeenLastCalledWith('bot_telegram', expect.any(AbortSignal));
    expect(text()).toContain('尚不能确认手机已绑定');
    expect(document.querySelector('a, img')).toBeNull(); expect(button('复制机器人链接')).toBeUndefined();
    expect(document.body.innerHTML).not.toContain('0123ABCD');
    await click('复制配对码'); expect(writeText).toHaveBeenCalledExactlyOnceWith('0123ABCD');
  });

  it('ticks only for displayed material, resumes the same deadline after cancel and cleans up on close', async () => {
    useClock();
    await show(); expect(countdown()).toBeNull();
    await click(generate);
    expect(countdown()?.textContent).toContain('本地展示剩余 02:00');
    const reads = api.status.mock.calls.length;
    advance(1000); expect(countdown()?.textContent).toContain('01:59');
    await click(revoke); expect(countdown()).toBeNull();
    advance(2000); expect(document.querySelector('[role=alertdialog]')).not.toBeNull();
    await click('取消'); expect(countdown()?.textContent).toContain('01:57');
    expect(api.status).toHaveBeenCalledTimes(reads); // ticks are not daemon polls
    await show(false); expect(countdown()).toBeNull();
    advance(1000); expect(vi.getTimerCount()).toBe(0);
    await show(); expect(countdown()).toBeNull(); expect(api.stop).not.toHaveBeenCalled();
  });

  it('honors an earlier host deadline to the millisecond and clears the manual field at expiry', async () => {
    useClock();
    api.start.mockResolvedValue({ ...receipt, expiresAtMs: Date.now() + 1500 });
    await show(); await click(generate); await click('手动复制邀请链接');
    expect(countdown()?.textContent).toContain('00:02');
    advance(499); expect(countdown()?.textContent).toContain('00:02');
    advance(1); expect(countdown()?.textContent).toContain('00:01');
    advance(999); expect(manualInput()).not.toBeNull();
    advance(1); expect(countdown()).toBeNull(); expect(manualInput()).toBeNull();
    expect(button('复制邀请链接')).toBeUndefined(); expect(text()).toContain('本地展示已超时');
    await click(generate); expect(countdown()).toBeNull(); // receipt already expired
    expect(api.stop).not.toHaveBeenCalled();
  });

  it('does not extend the local cap or copy after a host deadline when timers are suspended', async () => {
    useClock();
    api.start.mockResolvedValueOnce({ ...receipt, expiresAtMs: Date.now() + 2 * PAIRING_DISPLAY_MS });
    await show(); await click(generate); expect(countdown()?.textContent).toContain('02:00');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(countdown()).toBeNull();
    advance(1000); expect(vi.getTimerCount()).toBe(0);
    await act(async () => { window.dispatchEvent(new Event('pageshow')); });
    const expiresAtMs = Date.now() + 500;
    api.start.mockResolvedValueOnce({ ...receipt, expiresAtMs });
    await click(generate); vi.setSystemTime(expiresAtMs);
    await click('复制邀请链接');
    expect(writeText).not.toHaveBeenCalled(); expect(countdown()).toBeNull();
    expect(api.stop).not.toHaveBeenCalled();
  });

  it('expires locally even when the timer is throttled; blocks native copy and never stops the route', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    await show(); await click(generate); await click('手动复制邀请链接');
    vi.setSystemTime(Date.now() + PAIRING_DISPLAY_MS); // the timeout has not run
    const event = new Event('copy', { bubbles: true, cancelable: true });
    act(() => { manualInput()!.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(manualInput()).toBeNull(); expect(text()).toContain('本地展示已超时');
    expect(writeText).not.toHaveBeenCalled(); expect(api.stop).not.toHaveBeenCalled();
    await click(generate);
    act(() => { vi.advanceTimersByTime(PAIRING_DISPLAY_MS); });
    expect(button('复制邀请链接')).toBeUndefined(); expect(api.stop).not.toHaveBeenCalled();
  });

  it('cancels or confirms the exact route, redacts before dispatch and checks status after stop', async () => {
    await show(); await click(generate); await click('手动复制邀请链接');
    await click(revoke);
    expect(document.querySelector('[role=alertdialog]')?.textContent).toContain('官方 Relay');
    expect(manualInput()).toBeNull(); expect(api.stop).not.toHaveBeenCalled();
    await click('取消'); expect(api.stop).not.toHaveBeenCalled(); expect(button('复制邀请链接')).toBeDefined();
    await click(revoke);
    let finish!: () => void;
    api.stop.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click('确认停用此线路');
    expect(api.stop).toHaveBeenCalledExactlyOnceWith(method, expect.any(AbortSignal));
    expect(text()).toContain('正在停用连接');
    expect(button('复制邀请链接')).toBeUndefined();
    api.status.mockResolvedValue(idle);
    await act(async () => finish());
    expect(text()).toContain('已核实所选范围内的连接已停用');
    expect(button(revoke)).toBeUndefined();
  });

  it('warns for stop-all and does not claim revocation when the readback still shows activity', async () => {
    api.status.mockResolvedValue({ ...live, scopedStop: false });
    await show(); await click(generate); await click(revoke);
    expect(document.querySelector('[role=alertdialog]')?.textContent).toContain('停用全部远程连接');
    await click('确认停用全部连接');
    expect(api.stop).toHaveBeenCalledExactlyOnceWith('all', expect.any(AbortSignal));
    expect(text()).toContain('未能确认连接已停用');
    expect(button('复制邀请链接')).toBeUndefined();
    await click('刷新状态'); expect(api.stop).toHaveBeenCalledOnce();
  });

  it('never broadens a confirmed scoped stop when the preflight now requires stop-all', async () => {
    await show(); await click(revoke);
    api.status.mockResolvedValue({ ...live, scopedStop: false });
    await click('确认停用此线路');
    expect(api.stop).not.toHaveBeenCalled(); expect(text()).toContain('未能确认连接已停用');
    await click(revoke); expect(button('确认停用全部连接')).toBeDefined();
    await api.emit('identity'); expect(document.querySelector('[role=alertdialog]')).toBeNull();
  });

  it('aborts an in-flight generation on close; a late receipt cannot repopulate a reopened modal', async () => {
    let finish!: (value: PairingReceipt) => void;
    api.start.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await show(); await click(generate);
    expect(text()).toContain('正在生成配对材料'); expect(button(generate)?.disabled).toBe(true);
    const signal = api.start.mock.calls[0]![1];
    await show(false); expect(signal.aborted).toBe(true); await show();
    await act(async () => finish(receipt));
    expect(button('复制邀请链接')).toBeUndefined(); expect(api.start).toHaveBeenCalledOnce();
  });

  it('does not revive a pending clipboard fallback across identity, page suspension or reopen', async () => {
    let deny!: (error: Error) => void;
    writeText.mockImplementationOnce(() => new Promise((_, reject) => { deny = reject; }));
    await show(); await click(generate); await click('复制邀请链接');
    await api.emit('identity');
    await act(async () => deny(new Error(invite)));
    expect(manualInput()).toBeNull(); expect(text()).not.toContain(invite);
    await click(generate); await click('手动复制邀请链接');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(manualInput()).toBeNull(); expect(api.off).toHaveBeenCalledOnce();
    await act(async () => { window.dispatchEvent(new Event('pageshow')); });
    expect(button('复制邀请链接')).toBeUndefined();
    await show(false); await show(); expect(button('复制邀请链接')).toBeUndefined();
    expect(api.stop).not.toHaveBeenCalled();
  });

  it.each([
    [{ allowed: false }, '远程控制权限已关闭'],
    [{ allowed: null }, '无法确认远程控制权限'],
    [{ tokenExpired: true }, '登录已过期'],
  ] as const)('fails closed for %j', async (patch, message) => {
    api.status.mockResolvedValue({ ...idle, ...patch });
    await show(); expect(text()).toContain(message); expect(button(generate)?.disabled).toBe(true);
    await click(generate); expect(api.start).not.toHaveBeenCalled();
  });

  it('distinguishes unavailable/empty from ready; never renders a daemon error or replays start', async () => {
    api.status.mockRejectedValueOnce(new Error(invite));
    await show(); expect(text()).toContain('无法读取配对状态'); expect(text()).not.toContain(invite);
    api.methods.mockResolvedValue([]);
    await click('刷新状态'); expect(text()).toContain('没有提供可用的配对方式');
    expect(button(generate)?.disabled).toBe(true);
    await show(false); api.methods.mockResolvedValue([method]); await show();
    api.start.mockRejectedValueOnce(new Error(invite));
    await click(generate); expect(text()).toContain('未能确认生成结果'); expect(text()).not.toContain(invite);
    await click('刷新状态'); expect(api.start).toHaveBeenCalledOnce();
  });
});
