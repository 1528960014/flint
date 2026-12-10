import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonEventStream, daemonRpc, DaemonSdkError } from '@/daemon-sdk';
import { HomeScene } from '../index';
import type { RangeRequest } from '../ledger';
import { directory, NOW, wire, ZONE } from './wireFixtures';

function mockHost() {
  const listeners = new Map<string, () => void>();
  const register = (key: string, callback: () => void) => {
    listeners.set(key, callback);
    return () => { listeners.delete(key); };
  };
  const listen = vi.spyOn(daemonEventStream, 'listen').mockImplementation((name, fn) => register(name, () => fn({})));
  vi.spyOn(daemonEventStream, 'onLagged').mockImplementation(fn => register('lagged', () => fn({})));
  vi.spyOn(daemonEventStream, 'onStateChange').mockImplementation(fn => register('ready', () => fn('ready', null)));
  let respond: (q: RangeRequest) => unknown = wire;
  const rpc = vi.spyOn(daemonRpc, 'invoke').mockImplementation(async (command, args) => {
    switch (command) {
      case 'get_token_usage_statistics': return respond(args?.request as RangeRequest);
      case 'get_assistant_workspaces': return directory;
      case 'list_sessions': return [{ sessionId: 's1', totalTokens: 999999 }, { sessionId: 's1' }];
      default: throw new Error('Unexpected RPC: ' + command);
    }
  });
  return { rpc, listen, listeners, respondWith: (fn: typeof respond) => { respond = fn; },
    calls: (name = 'get_token_usage_statistics') => rpc.mock.calls.filter(([cmd]) => cmd === name) };
}

describe('HomeScene · RPC to rendering', () => {
  let container: HTMLDivElement, root: Root, host: ReturnType<typeof mockHost>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    host = mockHost();
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const mount = () => act(async () => { root.render(<HomeScene timeZone={ZONE} />); });
  const find = <T extends Element>(selector: string) => {
    const el = container.querySelector<T>(selector);
    expect(el, selector).not.toBeNull();
    return el!;
  };
  const click = (selector: string) => act(async () => find<HTMLButtonElement>(selector).click());
  const total = () => find('[data-metric="tokens"] [data-slot="number-ticker"] .sr-only').textContent;
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('renders real annual history beside the selected period; 7/30/90/year share one annual read', async () => {
    await mount();
    expect(total()).toBe('195');
    expect(host.calls()).toHaveLength(2);
    expect(host.calls('get_assistant_workspaces')).toHaveLength(1);
    expect(host.calls('list_sessions')).toHaveLength(0);
    expect(container.querySelectorAll('[data-date]')).toHaveLength(364);
    await act(async () => { find('[data-date="2026-08-10"]').dispatchEvent(new Event('pointerover', { bubbles: true })); });
    expect(find('.home-chart-foot output').textContent).toBe('2026-08-10 · 20 Tokens');
    await act(async () => { find('[data-date="2026-10-31"]').dispatchEvent(new Event('pointerover', { bubbles: true })); });
    expect(find('.home-chart-foot output').textContent).toBe('2026-10-31 · 60 Tokens');
    await act(async () => { find('.home-heat-svg').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })); });
    expect(find('.home-chart-foot output').textContent).toBe('2026-11-03 · 0 Tokens');
    expect(container.querySelectorAll('[data-hour]')).toHaveLength(24);
    expect(find('[data-hour="1"] title').textContent).toBe('01:00 · 110 Tokens');
    expect(find('[data-metric="tokens"]').textContent).toContain('主代理160 · 子代理35');
    await click('[data-range="7"]');
    expect(total()).toBe('170');
    expect(host.calls()).toHaveLength(3);
    await click('[data-range="90"]');
    expect(total()).toBe('215');
    await click('[data-range="365"]');
    expect(total()).toBe('215');
    expect(find('[data-range="365"]').getAttribute('aria-pressed')).toBe('true');
    expect(host.calls()).toHaveLength(4);
    expect(host.calls('get_assistant_workspaces')).toHaveLength(1);
    expect(host.listen).toHaveBeenCalledTimes(2);
  });

  it('drills into exact assistant AND channel identities; the scoped session catalog never supplies usage', async () => {
    await mount();
    expect(container.querySelectorAll('[data-channel]')).toHaveLength(2); // same label, distinct bindings
    await click('[data-assistant="agent-a"]');
    expect(total()).toBe('170');
    expect(host.calls('list_sessions')[0]?.[1]).toEqual({ request: { workspaceId: 'ws-a' } });
    expect(container.textContent).toContain('已发布会话：1（不限日期）');
    await click('[data-channel="channel:cfg:v1"]');
    expect(total()).toBe('110');
    expect(host.calls().at(-1)?.[1]?.request).toMatchObject({
      assistantId: 'agent-a', workspaceId: 'ws-a', channelKey: 'channel:cfg:v1', includeSubagent: true, timeZone: ZONE,
    });
    expect(container.querySelectorAll('[data-route-tokens]')).toHaveLength(1);
    expect(find('[data-route-tokens="110"] title').textContent).toBe('Atlas → Gateway · 110 Tokens');
    await act(async () => { find('[data-date="2026-10-31"]').dispatchEvent(new Event('pointerover', { bubbles: true })); });
    expect(find('.home-chart-foot output').textContent).toBe('2026-10-31 · 0 Tokens');
    expect(find('[data-hour="3"] title').textContent).toBe('03:00 · 0 Tokens');
    await click('button[aria-label="移除助理筛选：Atlas"]');
    expect(total()).toBe('135');
    expect(host.calls('list_sessions')).toHaveLength(1);
    await click('button[aria-label="移除渠道筛选：Gateway"]');
    expect(total()).toBe('195');
  });

  it('downloads only the displayed scope as a self-contained SVG', async () => {
    let file = '', href = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      file = this.download; href = this.href;
    });
    await mount();
    await click('[data-assistant="agent-b"]');
    const button = [...container.querySelectorAll('button')].find(b => b.textContent === '导出快照')!;
    await act(async () => button.click());
    expect(file).toBe('flint-overview-2026-11-03-30d.svg');
    const doc = new DOMParser().parseFromString(decodeURIComponent(href.split(',')[1]!), 'image/svg+xml');
    expect(doc.querySelector('parsererror, script, image, foreignObject')).toBeNull();
    expect(doc.documentElement.textContent).toContain('30天   /   Beacon');
    expect([...doc.querySelectorAll('text')].some(t => t.textContent === '25')).toBe(true);
    expect(doc.documentElement.textContent).not.toContain('Atlas');
  });

  it('renders a successful empty ledger differently from a disconnected host', async () => {
    host.respondWith(() => wire({ channelKey: 'none' }));
    await mount();
    expect(total()).toBe('0');
    expect(container.textContent).toContain('这个区间还没有用量记录');
    expect(container.querySelectorAll('[data-route-tokens]')).toHaveLength(0);
    host.respondWith(() => { throw new DaemonSdkError({ kind: 'DISCONNECTED', command: 'read', message: 'offline' }); });
    await click('[aria-label="刷新账本"]');
    expect(find('[role="alert"]').textContent).toContain('尚未连接到flint-daemon');
    expect(container.querySelector('[data-metric]')).toBeNull();
    expect([...container.querySelectorAll('button')].find(b => b.textContent === '导出快照')?.disabled).toBe(true);
  });

  it('keeps known totals usable on legacy hosts but refuses an ignored exact filter', async () => {
    host.respondWith(q => ({ ...wire({ start: q.start }), hourOfDay: undefined, mainTokens: undefined, byAssistantChannel: undefined }));
    await mount();
    expect(total()).toBe('195');
    expect(container.textContent).toContain('主机未提供完整的小时分布');
    expect(find('[data-metric="tokens"]').textContent).toContain('主代理— · 子代理—');
    expect(container.querySelectorAll('[data-route-tokens]')).toHaveLength(0);
    await click('[data-channel="channel:cfg:v1"]');
    expect(find('[role="alert"]').textContent).toContain('当前主机无法确认精确归属');
    expect(container.querySelector('[data-metric]')).toBeNull();
    await click('button[aria-label="移除渠道筛选：Gateway"]');
    expect(total()).toBe('195');
  });

  it('degrades failed annual reads and event setup independently, preserving period data and manual retry', async () => {
    host.listen.mockImplementationOnce(() => { throw new Error('preload event unavailable'); });
    host.respondWith(q => {
      if (q.start.startsWith('2025-')) throw new Error('annual statistics unavailable');
      return wire(q);
    });
    await mount();
    expect(total()).toBe('195');
    expect(container.textContent).toContain('部分实时通知不可用，可手动刷新账本');
    expect(container.querySelectorAll('[data-date]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-hour]')).toHaveLength(24);
    host.respondWith(wire);
    await click('[aria-label="刷新账本"]');
    expect(container.querySelectorAll('[data-date]')).toHaveLength(364);
    await act(async () => { root.render(null); });
    expect(host.listeners.size).toBe(0);
  });

  it('coalesces record/reset bursts and in-flight invalidations without polling or rescanning the roster', async () => {
    await mount();
    await advance(60_000);
    expect(host.calls()).toHaveLength(2);
    const release: (() => void)[] = [];
    host.respondWith(q => new Promise(resolve => release.push(() => resolve(wire(q)))));
    const burst = () => { for (let i = 0; i < 20; i++) host.listeners.get('token_usage://recorded')!(); };
    burst(); await advance(350);
    host.listeners.get('token_usage://reset')!(); await advance(499);
    expect(host.calls()).toHaveLength(2);
    await advance(1);
    expect(host.calls()).toHaveLength(4);
    burst(); await advance(500); burst(); await advance(500);
    expect(host.calls()).toHaveLength(4); // one outstanding read per distinct window
    host.respondWith(wire);
    await act(async () => { release.forEach(f => f()); });
    expect(host.calls()).toHaveLength(6); // only one trailing read per window
    expect(host.calls('get_assistant_workspaces')).toHaveLength(1);
  });

  it('aborts obsolete reads, ignores late replies and removes ALL readers, subscriptions and timers on deactivation', async () => {
    let finish: () => void = () => { throw new Error('Expected a pending 30-day read'); };
    host.respondWith(q => q.start.startsWith('2026-10-05')
      ? new Promise(resolve => { finish = () => resolve(wire(q)); }) : wire(q));
    await mount();
    expect(container.textContent).toContain('正在读取用量账本');
    const oldSignal = host.calls().find(call => (call[1]?.request as RangeRequest).start.startsWith('2026-10-05'))?.[2]?.signal;
    await click('[data-range="7"]');
    expect(oldSignal?.aborted).toBe(true);
    expect(total()).toBe('170');
    await act(async () => finish());
    expect(total()).toBe('170');
    host.listeners.get('lagged')!();
    const count = host.calls().length;
    await act(async () => { root.render(<HomeScene isActive={false} timeZone={ZONE} />); });
    expect(host.listeners.size).toBe(0);
    expect(host.rpc.mock.calls.every(call => call[2]?.signal?.aborted)).toBe(true);
    await advance(10_000);
    expect(host.calls()).toHaveLength(count);
    expect(container.childElementCount).toBe(0);
  });
});
