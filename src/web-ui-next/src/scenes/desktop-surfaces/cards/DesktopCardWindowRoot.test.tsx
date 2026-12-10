import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { click, find, focus, frames, key, mount, slot } from '@/ui/primitives/__tests__/harness';
import { DesktopCardWindowRoot, type DesktopCardWindowRootProps } from './index';

type Client = NonNullable<DesktopCardWindowRootProps['client']>;
type Card = Awaited<ReturnType<Client['get']>>;
type Listener = Parameters<Client['onChanged']>[0];

function card(template: Card['template'], extra: Partial<Card> = {}): Card {
  return { id: 'mine', title: 'My card', template, visible: true, alwaysOnTop: false,
    createdAtMs: 2, updatedAtMs: 5, ...extra };
}
function client(record: Card) {
  const listeners = new Set<Listener>();
  return {
    get: vi.fn<Client['get']>().mockResolvedValue(record),
    refresh: vi.fn<Client['refresh']>(),
    setAlwaysOnTop: vi.fn<Client['setAlwaysOnTop']>(),
    setVisible: vi.fn<Client['setVisible']>(),
    setChecklistItem: vi.fn<Client['setChecklistItem']>(),
    openSourceSession: vi.fn<Client['openSourceSession']>().mockResolvedValue(undefined),
    showMainWindow: vi.fn<Client['showMainWindow']>().mockResolvedValue(undefined),
    onChanged: vi.fn<Client['onChanged']>(fn => { listeners.add(fn); return () => { listeners.delete(fn); }; }),
    emit(event: Parameters<Listener>[0]) { listeners.forEach(fn => fn(event)); },
  } satisfies Client & { emit(event: Parameters<Listener>[0]): void };
}
async function show(record: Card) {
  const port = client(record);
  const view = await mount(<DesktopCardWindowRoot client={port} />);
  return { ...view, port, update: (next: Partial<Card>) => act(async () =>
    port.emit({ cardId: record.id, deleted: false, card: { ...record, ...next } })) };
}

describe('desktop card templates and snapshots', () => {
  it('renders a multiline note as text', async () => {
    const note = 'Line 1\n<em>Line 2</em>';
    await show(card({ kind: 'note', text: note }));
    expect(slot('desktop-card-note').textContent).toBe(note);
    expect(slot('desktop-card-note').childElementCount).toBe(0);
  });

  it('renders a running countdown and switches to expired on a new deadline', async () => {
    const now = Date.now();
    const { update } = await show(card({ kind: 'countdown', targetAtMs: now + 120_000,
      startedAtMs: now - 60_000, message: 'Deploy freeze' }));
    expect(find('[role="timer"]').textContent).toMatch(/\d\d:\d\d/);
    expect(slot('desktop-card-countdown').textContent).toContain('Deploy freeze');
    await update({ template: { kind: 'countdown', targetAtMs: now - 1000 } });
    expect(find('[role="status"]').textContent).toContain('时间已到');
  });

  it('changes a checklist item only on the scoped command receipt', async () => {
    const item = { id: 'qa', text: 'Review release', done: false };
    const record = card({ kind: 'checklist', items: [item] });
    const { port } = await show(record);
    let accept!: (c: Card) => void;
    port.setChecklistItem.mockImplementationOnce(() => new Promise(yes => { accept = yes; }));
    const box = find('[role="checkbox"][aria-label="Review release"]');
    await click(box);
    expect(port.setChecklistItem.mock.calls).toEqual([['qa', true]]);
    expect(box.getAttribute('aria-checked')).toBe('false');
    await act(async () => accept({ ...record, template: { kind: 'checklist', items: [{ ...item, done: true }] } }));
    expect(box.getAttribute('aria-checked')).toBe('true');
  });

  it('renders progress from the command snapshot rather than inline defaults', async () => {
    const { host } = await show(card({ kind: 'progress', valuePath: '/n', maxPath: '/total', statusPath: '/stage' },
      { dataSource: { kind: 'command' }, data: { n: 0, total: 99, stage: 'stale inline' },
        lastData: { fetchedAtMs: 50, value: { n: 3, total: 4, stage: 'Verified' } } }));
    expect(slot('desktop-card-progress').textContent).toContain('3 / 4');
    expect(host.textContent).toContain('Verified');
    expect(host.textContent).not.toContain('stale inline');
    expect(slot('desktop-card-snapshot').textContent).toContain('快照时间');
  });

  it('renders metric bindings, warnings, failures and HTTP timestamp-only receipts without inventing data', async () => {
    const record = card({ kind: 'metrics', items: [{ label: 'Latency', path: '/a~1b/p99', suffix: ' ms' }] },
      { dataSource: { kind: 'http' }, data: { 'a/b': { p99: 900 } },
        lastData: { fetchedAtMs: 10, warning: 'cached reading', value: { 'a/b': { p99: 37 } } } });
    const { update } = await show(record);
    expect(slot('desktop-card-metrics').textContent).toContain('37 ms');
    expect(slot('desktop-card-snapshot').textContent).toContain('cached reading');
    await update({ lastData: { fetchedAtMs: 15, error: 'source unavailable' } });
    expect(slot('desktop-card-metrics').querySelector('dd')?.textContent).toBe('—');
    expect(slot('desktop-card-snapshot').textContent).toContain('source unavailable');
    await update({ lastData: { fetchedAtMs: 17 } });
    expect(slot('desktop-card-metrics').querySelector('dd')?.textContent).toBe('—');
    expect(slot('desktop-card-snapshot').textContent).toBe('尚未收到数据源快照');
  });

  it.each(['bar', 'column', 'line', 'stacked', 'donut'])('projects bound chart data into the %s chart and its text values', async chart => {
    await show(card({ kind: 'chart', chart, caption: 'Unit runs', itemsPath: '/runs', labelKey: 'suite', valueKey: 'count' },
      { data: { runs: [{ suite: 'UI', count: 7 }, { suite: 'RPC', count: 23 }] } }));
    expect(find('figure').getAttribute('aria-label')).toBe('Unit runs');
    const legend = slot('desktop-card-chart-values');
    expect([...legend.querySelectorAll('dt')].map(el => el.textContent)).toEqual(['UI', 'RPC']);
    expect(legend.querySelectorAll('dd')[1]?.textContent).toMatch(/^23\b/);
    expect(slot('desktop-card-chart').dataset.chart).toBe(chart);
  });

  it('shows only a matching cron job projection, not a different job or fabricated state', async () => {
    const job = { id: 'nightly', name: 'Nightly build', enabled: true, state: { lastRunStatus: 'ok' } };
    const { host, update } = await show(card({ kind: 'cronJob', jobId: job.id }, { data: { cronJob: job } }));
    expect(slot('desktop-card-cron').textContent).toContain(job.name);
    expect(slot('desktop-card-cron').textContent).toContain('成功');
    await update({ data: { cronJob: { ...job, id: 'other' } } });
    expect(host.textContent).not.toContain(job.name);
    expect(slot('desktop-card-cron-empty').textContent).toContain('nightly');
  });

  it('places the active custom template in an opaque scripts-only sandbox, outside the host DOM', async () => {
    const html = '<output id="widget-reading"></output><script>openbitfunCard.onData(function(s) {' +
      'document.querySelector("output").textContent = s.data.reading; });</script>';
    const { host, update } = await show(card({ kind: 'custom', html }, {
      origin: { sessionId: 'not-widget-data' }, data: { reading: 'ready' },
    }));
    const iframe = find<HTMLIFrameElement>('iframe');
    expect(iframe.title).toBe('My card');
    expect(iframe.getAttribute('sandbox')?.trim().split(/\s+/)).toEqual(['allow-scripts']);
    expect(iframe.srcdoc).toContain('widget-reading');
    expect(host.querySelector('#widget-reading')).toBeNull();

    // Updating data should feed the live widget, not replace its document or
    // hand it the complete host record (including the source session).
    const doc = iframe.srcdoc;
    const deliver = vi.spyOn(iframe.contentWindow!, 'postMessage');
    try {
      await update({ data: { reading: 'published' } });
      expect(host.querySelector('iframe')).toBe(iframe);
      expect(iframe.srcdoc).toBe(doc);
      const message = deliver.mock.calls.at(-1)?.[0];
      expect(message).toMatchObject({ payload: { card: { id: 'mine' }, data: { reading: 'published' } } });
      expect(message.payload.card).not.toHaveProperty('origin');
    } finally { deliver.mockRestore(); }
  });
});

describe('standalone card window', () => {
  async function openMenu() {
    const trigger = find('[aria-label="卡片菜单"]');
    await focus(trigger);
    await key(trigger, 'ArrowDown');
    await frames();
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  }
  async function choose(label: string) {
    const item = (await openMenu()).find(el => el.textContent === label);
    if (!item) throw new Error('Missing menu item: ' + label);
    await click(item);
    await frames();
  }

  it('settles a confirmed native move inside the card gutter, not on refresh; reduce snaps in flight', async () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 200));
    try {
      const { update, port } = await show(card({ kind: 'note', text: 'Stay put' }, { position: { x: 0, y: 16 } }));
      const face = slot('desktop-card-face'), action = find('[aria-label="刷新卡片"]');
      await focus(action); await update({ title: 'New data only' });
      expect(face.style.transform).toBe('');
      await update({ position: { x: 900, y: -250 } });
      expect(face.style.transform).toMatch(/^translate\(/);
      const offsets = face.style.transform.match(/-?[\d.]+(?=px)/g)!.map(Number);
      expect(offsets.every(v => Math.abs(v) <= 4)).toBe(true);
      expect(action).toBe(document.activeElement);
      await act(async () => { document.documentElement.dataset.flintReducedMotion = 'reduce'; });
      expect(face.style.transform).toBe('');
      await update({ position: { x: 50, y: 16 } });
      expect(face.style.transform).toBe('');
      expect(slot('desktop-card-face')).toBe(face);
      expect(port.get).toHaveBeenCalledTimes(1);
      expect(port.refresh).not.toHaveBeenCalled();
    } finally { delete document.documentElement.dataset.flintReducedMotion; rect.mockRestore(); }
  });

  it('uses scoped actions for main window, source, topmost, refresh and hide', async () => {
    const record = card({ kind: 'note', text: 'Before refresh' }, { origin: { sessionId: 'src' } });
    const { port } = await show(record);
    await choose('打开主窗口');
    await choose('打开来源会话');
    expect(port.showMainWindow.mock.calls).toEqual([[]]);
    expect(port.openSourceSession.mock.calls).toEqual([[]]);
    port.setAlwaysOnTop.mockResolvedValueOnce({ ...record, alwaysOnTop: true });
    await choose('窗口置顶');
    expect(port.setAlwaysOnTop.mock.calls).toEqual([[true]]);
    expect((await openMenu()).some(item => item.textContent === '取消置顶')).toBe(true);
    await key(find('[role="menu"]'), 'Escape');
    await frames();
    port.refresh.mockResolvedValueOnce({ ...record, template: { kind: 'note', text: 'From daemon' } });
    await click(find('[aria-label="刷新卡片"]'));
    expect(port.refresh.mock.calls).toEqual([[]]);
    expect(slot('desktop-card-note').textContent).toBe('From daemon');
    port.setVisible.mockResolvedValueOnce({ ...record, visible: false });
    await click(find('[aria-label="隐藏卡片"]'));
    expect(port.setVisible.mock.calls).toEqual([[false]]);
    expect(find('[role="status"]').textContent).toBe('卡片已隐藏');
  });

  it('filters foreign events around the initial read and retires a card on its own tombstone', async () => {
    const record = card({ kind: 'note', text: 'Initial' });
    const port = client(record);
    let read!: (c: Card) => void;
    port.get.mockImplementationOnce(() => new Promise(yes => { read = yes; }));
    const { host } = await mount(<DesktopCardWindowRoot client={port} />);
    const own = { ...record, updatedAtMs: 15, template: { kind: 'note', text: 'New snapshot' } };
    const foreign = { ...own, id: 'other', title: 'Other window', updatedAtMs: 30 };
    await act(async () => {
      port.emit({ cardId: foreign.id, card: foreign, deleted: false });
      port.emit({ cardId: own.id, card: own, deleted: false });
      read(record);
    });
    expect(find('h1').textContent).toBe(record.title);
    expect(slot('desktop-card-note').textContent).toBe('New snapshot');
    expect((await openMenu()).some(item => item.textContent === '打开来源会话')).toBe(false);
    await key(find('[role="menu"]'), 'Escape');
    await act(async () => port.emit({ cardId: foreign.id, card: null, deleted: true }));
    expect(slot('desktop-card-note').textContent).toBe('New snapshot');
    await act(async () => port.emit({ cardId: own.id, card: null, deleted: true }));
    expect(host.querySelector('[role="status"]')?.textContent).toBe('卡片已删除');
    expect(host.querySelector('button')).toBeNull();
  });
});
