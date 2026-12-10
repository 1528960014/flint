import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PeerReadReceipt, PeerSessionActionTarget } from '@/domains/remote-workspaces/peerReadReceipt';
import type { PeerHistoryPage } from '@/domains/remote-workspaces/peerTypes';
import { body, button, card, catalog, click, deferred, device, fixture, page, panelHarness, workspace } from './RemoteDevicesTestHarness';

const browse = '查看工作区目录';
const project = /^Project w1/;

function readback(target: PeerSessionActionTarget): PeerReadReceipt {
  return { kind: 'peer-readback', deviceId: target.deviceId, workspaceId: target.workspace.workspaceId,
    sessionId: target.session.sessionId, epoch: target.scope.epoch, signal: target.signal };
}

describe('Remote device catalogs', () => {
  const ui = panelHarness();

  it('reads only the expanded host and workspace; pages on demand and replaces history on reset', async () => {
    const { devices } = fixture();
    const lease = catalog(workspace('A'));
    lease.listHistory.mockResolvedValueOnce(page(['alpha'], 'c1'))
      .mockResolvedValueOnce(page(['alpha', 'beta'], 'c2')).mockResolvedValueOnce(page(['fresh'], null, true));
    devices.openCatalog.mockReturnValue(lease);
    await ui.show({ devices });
    expect(devices.openCatalog).not.toHaveBeenCalled();
    await click(browse, card('A'));
    expect(devices.openCatalog).toHaveBeenCalledExactlyOnceWith({ kind: 'peer', deviceId: 'A' });
    expect(lease.listWorkspaces).toHaveBeenCalledTimes(1);
    expect(lease.listHistory).not.toHaveBeenCalled();
    await click(project, card('A'));
    expect(lease.listHistory.mock.calls).toEqual([['w1', undefined]]);
    expect(body()).toContain('当前为只读历史');
    expect(body()).not.toContain('打开会话');
    await click('加载更多历史');
    expect(card('A').textContent).toContain('已显示 2 条会话');
    expect(body()).toContain('alpha'); expect(body()).toContain('beta');
    await click('加载更多历史');
    expect(lease.listHistory.mock.calls).toEqual([['w1', undefined], ['w1', 'c1'], ['w1', 'c2']]);
    expect(body()).toContain('fresh'); expect(body()).not.toMatch(/alpha|beta|加载更多历史/);
    await click('收起工作区目录', card('A'));
    expect(lease.dispose).toHaveBeenCalledTimes(1);
    expect(devices.connect).not.toHaveBeenCalled(); expect(devices.watchSession).not.toHaveBeenCalled();
  });

  it('drops late history from A after expanding the identically named workspace on B', async () => {
    const { devices } = fixture();
    const a = catalog(workspace('A')), b = catalog(workspace('B'));
    const late = deferred<PeerHistoryPage>();
    a.listHistory.mockReturnValue(late.promise);
    b.listHistory.mockResolvedValue(page(['only B']));
    devices.openCatalog.mockReturnValueOnce(a).mockReturnValueOnce(b);
    await ui.show({ devices });
    await click(browse, card('A')); await click(project, card('A'));
    await click(browse, card('B')); await click(project, card('B'));
    expect(a.dispose).toHaveBeenCalledOnce();
    await act(async () => late.resolve(page(['private to A'])));
    expect(card('B').textContent).toContain('only B');
    expect(body()).not.toContain('private to A');
    expect(devices.openCatalog.mock.calls).toEqual([[{ kind: 'peer', deviceId: 'A' }], [{ kind: 'peer', deviceId: 'B' }]]);
    expect(devices.selectLocal).not.toHaveBeenCalled();
  });

  it('ignores a late directory response and never substitutes local data when a peer read fails', async () => {
    const { devices } = fixture();
    const a = catalog(), b = catalog();
    const late = deferred<ReturnType<typeof workspace>[]>();
    a.listWorkspaces.mockReturnValue(late.promise);
    b.listWorkspaces.mockRejectedValueOnce({ kind: 'unsupported' });
    devices.openCatalog.mockReturnValueOnce(a).mockReturnValueOnce(b);
    await ui.show({ devices }); await click(browse, card('A')); await click(browse, card('B'));
    await act(async () => late.resolve([workspace('A', 'private to A')]));
    expect(a.dispose).toHaveBeenCalledOnce();
    expect(body()).not.toContain('private to A');
    expect(card('B').querySelector('[role=alert]')?.textContent).toBe('目标宿主不支持此操作。');
    expect(devices.openCatalog.mock.calls).toEqual([[{ kind: 'peer', deviceId: 'A' }], [{ kind: 'peer', deviceId: 'B' }]]);
  });

  it('a still-expanded card replaces its lease across epochs, even for the same peer', async () => {
    const { devices, activate } = fixture();
    const a = catalog(workspace('A', 'old')), b = catalog(workspace('A', 'new'));
    const late = deferred<PeerHistoryPage>();
    a.listHistory.mockReturnValue(late.promise);
    devices.openCatalog.mockReturnValueOnce(a).mockReturnValueOnce(b);
    const props = { device: device('A'), devices, expanded: true, onExpand: vi.fn(), onNotice: vi.fn() };
    const select = () => activate({ kind: 'peer', deviceId: 'A' });
    select(); await ui.showCard({ ...props, snapshot: devices.getSnapshot() });
    await click(/^Project old/);
    select(); await ui.showCard({ ...props, snapshot: devices.getSnapshot() });
    expect(a.dispose).toHaveBeenCalledOnce();
    await act(async () => late.resolve(page(['stale result'])));
    expect(body()).not.toMatch(/Project old|stale result/); expect(body()).toContain('Project new');
    expect(b.listHistory).not.toHaveBeenCalled();
  });

  it('gates actions on a live receipt for the selected session and aborts them on live loss', async () => {
    const { devices, activate } = fixture();
    activate({ kind: 'peer', deviceId: 'A' });
    const lease = catalog(workspace('A')), stop = vi.fn();
    lease.listHistory.mockResolvedValue(page(['s1']));
    devices.openCatalog.mockReturnValue(lease);
    devices.watchSession.mockReturnValue(stop);
    const open = vi.fn(), receipt = deferred<void>();
    const markRead = Object.assign(vi.fn(async (target: PeerSessionActionTarget) => {
      await receipt.promise;
      return readback(target);
    }), { supports: () => true });
    await ui.show({ devices, sessionActions: { open, markRead } });
    await click(browse, card('A')); await click(project);
    expect(devices.watchSession).not.toHaveBeenCalled();
    await click('s1');
    expect(devices.watchSession).toHaveBeenCalledExactlyOnceWith('s1', expect.any(Function));
    const notify = devices.watchSession.mock.calls[0]![1];
    for (const state of ['pending', 'unavailable', 'reconnecting'] as const) {
      await act(async () => notify(state));
      expect(button('打开会话').disabled).toBe(true);
      await click('标为已读'); expect(markRead).not.toHaveBeenCalled();
    }
    await act(async () => notify('live'));
    await click('打开会话');
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: 'A', workspace: workspace('A'), session: expect.objectContaining({ sessionId: 's1' }),
      scope: expect.objectContaining({ ...workspace('A').surface, epoch: devices.getSnapshot().active.epoch }),
    }));
    await click('标为已读');
    expect(button('标为已读').disabled).toBe(true);
    await act(async () => notify('reconnecting'));
    expect(markRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ signal: expect.objectContaining({ aborted: true }) }));
    await act(async () => receipt.resolve());
    expect(body()).not.toContain('已标记为已读');
    await act(async () => notify('live'));
    await click('标为已读');
    expect(body()).toContain('已标记为已读。');
    await act(async () => activate({ kind: 'peer', deviceId: 'B' }));
    expect(stop).toHaveBeenCalledOnce(); expect(lease.dispose).toHaveBeenCalledOnce();
    await act(async () => notify('live'));
    expect(body()).not.toContain('打开会话'); expect(devices.openCatalog).toHaveBeenCalledOnce();
  });

  it('never announces success for a void callback, a bare ACK or a mismatched readback', async () => {
    const { devices, activate } = fixture();
    activate({ kind: 'peer', deviceId: 'A' });
    const lease = catalog(workspace('A'));
    lease.listHistory.mockResolvedValue(page(['s1']));
    devices.openCatalog.mockReturnValue(lease);
    devices.watchSession.mockImplementation((_id, notify) => { notify('live'); return () => {}; });
    // Untyped injection can still violate the return contract at runtime.
    const markRead = Object.assign(vi.fn(), { supports: vi.fn(() => true) });
    await ui.show({ devices, sessionActions: { markRead } });
    await click(browse, card('A')); await click(project); await click('s1');
    const wrong = [
      () => undefined, () => Promise.resolve(), () => ({ ok: true }),
      (r: PeerReadReceipt) => ({ ...r, deviceId: 'B' }), (r: PeerReadReceipt) => ({ ...r, sessionId: 'other' }),
      (r: PeerReadReceipt) => ({ ...r, workspaceId: 'other' }), (r: PeerReadReceipt) => ({ ...r, epoch: r.epoch - 1 }),
      (r: PeerReadReceipt) => ({ ...r, signal: new AbortController().signal }),
    ];
    for (const reply of wrong) {
      markRead.mockImplementationOnce((target: PeerSessionActionTarget) => reply(readback(target)));
      await click('标为已读');
      expect(body()).not.toContain('已标记为已读');
      expect(card('A').querySelector('[role=alert]')?.textContent).toBe('尚未收到宿主确认，请刷新状态。');
    }
    expect(markRead).toHaveBeenCalledTimes(wrong.length);
    markRead.supports.mockReturnValue(false); // The injected capability is not for this activation.
    await ui.show({ devices, sessionActions: { markRead } });
    expect(button('标为已读').disabled).toBe(true);
    await click('标为已读');
    expect(markRead).toHaveBeenCalledTimes(wrong.length);
    expect(devices.selectLocal).not.toHaveBeenCalled();
  });

  it('a live receipt cannot enable an operation the host has not supplied', async () => {
    const { devices, activate } = fixture();
    activate({ kind: 'peer', deviceId: 'A' });
    const lease = catalog(workspace('A'));
    lease.listHistory.mockResolvedValue(page(['s1']));
    devices.openCatalog.mockReturnValue(lease);
    devices.watchSession.mockImplementation((_id, notify) => { notify('live'); return () => {}; });
    const open = vi.fn().mockRejectedValue({ kind: 'unsupported' });
    await ui.show({ devices, sessionActions: { open } });
    await click(browse, card('A')); await click(project); await click('s1');
    expect(button('标为已读').disabled).toBe(true);
    await click('打开会话');
    expect(card('A').querySelector('[role=alert]')?.textContent).toBe('目标宿主不支持此操作。');
    expect(devices.selectLocal).not.toHaveBeenCalled();
  });
});
