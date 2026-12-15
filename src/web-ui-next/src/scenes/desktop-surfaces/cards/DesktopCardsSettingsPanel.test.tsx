import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DesktopCardChangedPayload, DesktopCardList, DesktopCardManager, DesktopCardRecord } from '@/domains/desktop-surfaces/cards';
import { click, find, focus, frames, key, mount, slot } from '@/ui/primitives/__tests__/harness';
import { DesktopCardsSettingsPanel } from './index';

function card(id: string, extra: Partial<DesktopCardRecord> = {}): DesktopCardRecord {
  return { id, title: id, template: { kind: 'note' }, visible: true, alwaysOnTop: false,
    createdAtMs: 1, updatedAtMs: 10, ...extra };
}
const list = (cards: DesktopCardRecord[], enabled = true): DesktopCardList =>
  ({ enabled, cards, desktopPinningSupported: false });

function manager(...cards: DesktopCardRecord[]) {
  const listeners = new Set<(event: DesktopCardChangedPayload) => void>();
  return {
    onChanged: vi.fn<DesktopCardManager['onChanged']>(fn => {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    }),
    list: vi.fn<DesktopCardManager['list']>().mockResolvedValue(list(cards)),
    setVisible: vi.fn<DesktopCardManager['setVisible']>(),
    setAlwaysOnTop: vi.fn<DesktopCardManager['setAlwaysOnTop']>(),
    refresh: vi.fn<DesktopCardManager['refresh']>(),
    delete: vi.fn<DesktopCardManager['delete']>(),
    emit(event: DesktopCardChangedPayload) { listeners.forEach(fn => fn(event)); },
    listeners,
  };
}

function deferred<T>() {
  let resolve!: (result: T) => void, reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const control = (label: string) => find(`[aria-label="${label}"]`);
const dialog = () => document.querySelector('[role="alertdialog"]');
const titles = () => [...document.querySelectorAll('li h3')].map(node => node.textContent);

describe('DesktopCardsSettingsPanel', () => {
  it('requires a verified main-window capability when mounted without an injected manager', async () => {
    await mount(<DesktopCardsSettingsPanel />);
    expect(find('[role="alert"]').textContent).toContain('Verified main window required');
    expect(document.querySelector('[role="switch"]')).toBeNull();
  });

  it('distinguishes loading, failed read, empty list and disabled management', async () => {
    const port = manager();
    const first = deferred<DesktopCardList>();
    port.list.mockReturnValueOnce(first.promise);
    const view = await mount(<DesktopCardsSettingsPanel manager={port} />);
    expect(find('[role="status"]').textContent).toContain('正在读取');
    await act(async () => first.reject(new Error('host unavailable')));
    expect(find('[role="alert"]').textContent).toContain('host unavailable');
    expect(port.listeners.size).toBe(0);
    await click(find('button'));
    expect(view.host.textContent).toContain('暂无桌面卡片');
    expect(port.listeners.size).toBe(1);

    const disabled = manager();
    disabled.list.mockResolvedValue(list([card('Paused')], false));
    await view.render(<DesktopCardsSettingsPanel manager={disabled} />);
    expect(port.listeners.size).toBe(0);
    expect(titles()).toEqual(['Paused']);
    expect(find('[role="status"]').textContent).toContain('只读');
    await click(control('在桌面显示「Paused」'));
    await click(control('窗口置顶「Paused」'));
    await click(control('刷新「Paused」'));
    await click(control('删除「Paused」'));
    expect(disabled.setVisible).not.toHaveBeenCalled();
    expect(disabled.setAlwaysOnTop).not.toHaveBeenCalled();
    expect(disabled.refresh).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('merges changes during list by id and timestamp, including deletions and new hidden cards', async () => {
    const port = manager();
    const initial = deferred<DesktopCardList>();
    port.list.mockReturnValueOnce(initial.promise);
    await mount(<DesktopCardsSettingsPanel manager={port} />);
    const b = card('B', { updatedAtMs: 12, visible: false, title: 'Hidden B' });
    await act(async () => {
      port.emit({ cardId: 'A', card: null, deleted: true });
      port.emit({ cardId: 'B', card: b, deleted: false });
      port.emit({ cardId: 'B', card: card('B'), deleted: false });
      port.emit({ cardId: 'C', card: card('C', { updatedAtMs: 11 }), deleted: false });
      initial.resolve(list([card('A'), card('B'), card('D')]));
    });
    expect(port.onChanged.mock.invocationCallOrder[0]).toBeLessThan(port.list.mock.invocationCallOrder[0]!);
    expect(titles()).toEqual(['Hidden B', 'C', 'D']);
    expect(control('在桌面显示「Hidden B」').getAttribute('aria-checked')).toBe('false');
  });

  it('uses confirmed visibility and always-on-top, with a per-card lock and no desktop-layer switch', async () => {
    const a = card('A', { visible: false, desktopPinned: true, desktopPinningSupported: true });
    const b = card('B');
    const port = manager(a, b);
    const receipt = deferred<DesktopCardRecord>();
    port.setVisible.mockReturnValueOnce(receipt.promise);
    // The host can return a state other than the one requested.
    port.setAlwaysOnTop.mockResolvedValueOnce(b).mockResolvedValueOnce({ ...b, alwaysOnTop: true });
    const { host } = await mount(<DesktopCardsSettingsPanel manager={port} />);
    expect(host.querySelectorAll('[role="switch"]')).toHaveLength(4);
    expect(host.querySelector('button[aria-label*="固定到桌面"]')).toBeNull();
    expect(host.textContent).not.toMatch(/已固定到桌面|已贴层/);
    const visible = control('在桌面显示「A」'), top = control('窗口置顶「B」');
    await click(visible);
    await click(visible);
    expect(port.setVisible.mock.calls).toEqual([['A', true]]);
    expect(visible.getAttribute('aria-checked')).toBe('false');
    expect((control('刷新「A」') as HTMLButtonElement).disabled).toBe(true);
    await click(top);
    expect(top.getAttribute('aria-checked')).toBe('false');
    await click(top);
    expect(top.getAttribute('aria-checked')).toBe('true');
    expect(port.setAlwaysOnTop.mock.calls).toEqual([['B', true], ['B', true]]);
    await act(async () => receipt.resolve({ ...a, visible: true }));
    expect(visible.getAttribute('aria-checked')).toBe('true');
  });

  it('surfaces command failure and presents the actual refresh snapshot, not a synthetic success', async () => {
    const a = card('A', { dataSource: { kind: 'http' } });
    const port = manager(a);
    port.refresh.mockRejectedValueOnce(new Error('daemon offline'))
      .mockResolvedValueOnce({ ...a, lastData: { fetchedAtMs: 52, error: 'upstream timeout' } })
      .mockResolvedValueOnce({ ...a, lastData: { fetchedAtMs: 53 } });
    await mount(<DesktopCardsSettingsPanel manager={port} />);
    const refresh = control('刷新「A」');
    await click(refresh);
    expect(find('[role="alert"]').textContent).toContain('daemon offline');
    await click(refresh);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(slot('desktop-cards-settings-snapshot').textContent).toContain('upstream timeout');
    await click(refresh);
    expect(slot('desktop-cards-settings-snapshot').textContent).toBe('尚未收到数据源快照');
    expect(port.refresh.mock.calls).toEqual([['A'], ['A'], ['A']]);
  });

  it('confirms deletion in a real alert dialog: cancel, failed receipt, retry and removal', async () => {
    const port = manager(card('A'), card('B'));
    const deletion = deferred<void>();
    port.delete.mockRejectedValueOnce(new Error('delete denied')).mockReturnValueOnce(deletion.promise);
    await mount(<DesktopCardsSettingsPanel manager={port} />);
    const trigger = control('删除「B」');
    await focus(trigger);
    await click(trigger);
    await frames();
    expect(dialog()?.textContent).toContain('删除「B」？');
    expect(document.activeElement).toBe(slot('alert-dialog-cancel'));
    await click(slot('alert-dialog-cancel'));
    await frames();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(port.delete).not.toHaveBeenCalled();

    await click(trigger);
    await click(slot('alert-dialog-action'));
    expect(find('[role="alert"]', dialog()!).textContent).toBe('delete denied');
    expect(titles()).toContain('B');
    await click(slot('alert-dialog-action'));
    await click(slot('alert-dialog-action'));
    await key(slot('alert-dialog-content'), 'Escape');
    expect(dialog()?.getAttribute('aria-busy')).toBe('true');
    expect(titles()).toContain('B');
    expect(port.delete.mock.calls).toEqual([['B'], ['B']]);
    await act(async () => deletion.resolve());
    await frames();
    expect(dialog()).toBeNull();
    expect(titles()).toEqual(['A']);
    expect(document.activeElement).toBe(find('h2'));
  });

  it('does not let a late refresh overwrite a newer event or resurrect a removed row', async () => {
    const a = card('A'), b = card('B');
    const port = manager(a, b);
    const pendingA = deferred<DesktopCardRecord>(), pendingB = deferred<DesktopCardRecord>();
    port.refresh.mockReturnValueOnce(pendingA.promise).mockReturnValueOnce(pendingB.promise);
    await mount(<DesktopCardsSettingsPanel manager={port} />);
    await click(control('刷新「A」'));
    await click(control('刷新「B」'));
    await act(async () => {
      port.emit({ cardId: 'A', card: { ...a, title: 'New A', updatedAtMs: 20 }, deleted: false });
      port.emit({ cardId: 'B', card: null, deleted: true });
      pendingA.resolve({ ...a, updatedAtMs: 18 });
      pendingB.resolve({ ...b, updatedAtMs: 21 });
    });
    expect(titles()).toEqual(['New A']);
  });

  it('retires the prior subscription, destructive dialog and in-flight work when the manager changes', async () => {
    const a = card('shared');
    const old = manager(a), next = manager({ ...a, title: 'New host' });
    const receipt = deferred<void>();
    old.delete.mockReturnValueOnce(receipt.promise);
    const view = await mount(<DesktopCardsSettingsPanel manager={old} />);
    const queued = old.onChanged.mock.calls[0]![0];
    await click(control('删除「shared」'));
    await click(slot('alert-dialog-action'));
    await view.render(<DesktopCardsSettingsPanel manager={next} />);
    await frames();
    expect(dialog()).toBeNull();
    expect(old.listeners.size).toBe(0);
    await act(async () => {
      queued({ cardId: a.id, deleted: true, card: null });
      receipt.resolve();
    });
    expect(titles()).toEqual(['New host']);
    expect(next.delete).not.toHaveBeenCalled();
    await view.unmount();
    expect(next.listeners.size).toBe(0);
  });
});
