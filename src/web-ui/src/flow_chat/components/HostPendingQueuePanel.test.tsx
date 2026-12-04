/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { HostDialogQueue, type QueueOutboxRecord, type QueueRequest, type QueueSnapshot } from '../../../../shared/dialog-queue/HostDialogQueue';
import { HostPendingQueuePanel } from './HostPendingQueuePanel';

vi.mock('@/infrastructure/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../services/flow-chat-manager/PendingQueueModule', () => ({ pendingQueueManager: { enqueue: vi.fn() } }));

const queuedItem = (turnId: string, displayContent = `message ${turnId}`, extra: Record<string, unknown> = {}) => ({
  turnId, displayContent, status: 'queued' as const, previewTruncated: false, attachmentCount: 0, agentType: 'Standard',
  createdAtMs: 1, reason: null, targetTurnId: null, steeringId: null, ...extra,
});

it.each([false, true])('keeps a normal send hidden and shows recovery only on failure (failure=%s)', async failure => {
  const records = new Map<string, QueueOutboxRecord>();
  const started = Promise.withResolvers<void>();
  const acknowledgement = Promise.withResolvers<void>();
  const finish = acknowledgement.resolve;
  const snapshot: QueueSnapshot = { sessionId: 'session', queueEpoch: 'epoch', revision: 0,
    activeTurnId: null, items: [], capacity: 20, used: 0, receipt: null };
  const queue = new HostDialogQueue('scope', 'session', async request => {
    if (request.action !== 'submit') return snapshot;
    started.resolve();
    await acknowledgement.promise;
    if (failure) throw new Error('Connection lost');
    return { ...snapshot, revision: 1, receipt: { turnId: request.message.turnId,
      displayContent: request.message.content, status: 'started', previewTruncated: false,
      attachmentCount: 0, agentType: 'Standard', createdAtMs: 1, reason: null,
      targetTurnId: null, steeringId: null } };
  }, {
    list: async () => [...records.values()],
    put: async record => { records.set(record.key, record); },
    remove: async key => { records.delete(key); },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostPendingQueuePanel queue={queue} onRestore={() => true} />));
    let sending!: Promise<unknown>;
    await act(async () => {
      sending = queue.submit({ content: 'hello', agentType: 'Standard', attachments: [], metadata: {} }).catch(() => undefined);
      await started;
      await queue.refresh();
    });
    expect(records.size).toBe(1);
    expect(container.textContent).toBe('');
    await act(async () => { finish(); await sending; });
    if (failure) {
      expect(container.textContent).toContain('hostQueue.unknown');
      expect(container.textContent).toContain('hello');
    } else {
      expect(container.textContent).toBe('');
    }
  } finally {
    finish();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('keeps four queued messages compact with two light actions each and hides agent mail', async () => {
  const requests: QueueRequest[] = [];
  let items = [
    queuedItem('0', '1', { attachmentCount: 2 }),
    queuedItem('1', '2'),
    // Agent-mail wakeups never clutter the user's queue bar.
    queuedItem('mail', 'item wakeup', { origin: 'flint_item' }),
    queuedItem('2', '3'),
    queuedItem('3', '4'),
  ];
  const queue = new HostDialogQueue('scope', 'session', async request => {
    requests.push(request);
    if (request.action === 'cancel' || request.action === 'promote') items = items.filter(item => item.turnId !== request.turnId);
    return { sessionId: 'session', queueEpoch: 'epoch', revision: requests.length, activeTurnId: 'active',
      items, capacity: 20, used: items.length, receipt: null, supportsReorder: true };
  }, { list: async () => [], put: async () => {}, remove: async () => {} });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostPendingQueuePanel queue={queue} onRestore={() => true} />));
    expect(container.querySelectorAll('li')).toHaveLength(4);
    expect(container.textContent).not.toContain('item wakeup');
    expect(container.textContent).not.toContain('hostQueue.memoryNotice');
    expect(container.textContent).not.toContain('hostQueue.queued');
    // Scheme A: independent floating card has no collapse header or toggle clutter.
    expect(container.querySelector('[data-openbitfun-part="header"]')).toBeNull();
    expect(container.querySelector('.host-pending-queue__toggle')).toBeNull();
    expect(container.querySelectorAll('.host-pending-queue__dot')).toHaveLength(4);
    const badge = container.querySelector('[data-openbitfun-part="attachmentCount"]')!;
    expect(badge.closest('[data-openbitfun-part="message"]')?.querySelector('[data-openbitfun-product-part="preview"]')?.textContent).toBe('1');
    expect(badge.previousElementSibling?.getAttribute('data-openbitfun-product-part')).toBe('preview');
    // Scheme A: exactly two crisp icon actions per queued row (Zap steer + X remove).
    expect(container.querySelectorAll('[data-testid="host-queue-steer"]')).toHaveLength(4);
    expect(container.querySelectorAll('[data-testid="host-queue-remove"]')).toHaveLength(4);
    expect(container.querySelector('[aria-label="pendingQueue.actions.more"]')).toBeNull();
    // Zap interrupts the active turn and promotes immediately.
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="host-queue-steer"]')!.click());
    expect(requests).toContainEqual(expect.objectContaining({
      action: 'promote', turnId: '0', interruptActive: true,
    }));
    expect(container.querySelectorAll('li')).toHaveLength(3);
    // X removes from queue.
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="host-queue-remove"]')!.click());
    expect(requests).toContainEqual(expect.objectContaining({ action: 'cancel', turnId: '1' }));
    expect(container.querySelectorAll('li')).toHaveLength(2);
    // Subsequent steer still interrupts cleanly.
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="host-queue-steer"]')!.click());
    expect(requests[requests.length - 1]).toMatchObject({ action: 'promote', interruptActive: true });
    expect(container.querySelectorAll('li')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('pulls the queued message text back into the composer on click', async () => {
  const requests: string[] = [];
  let items = [queuedItem('a', 'queued text'), queuedItem('b', 'second')];
  const queue = new HostDialogQueue('scope', 'session', async request => {
    requests.push(request.action);
    if (request.action === 'cancel') items = items.filter(item => item.turnId !== request.turnId);
    return { sessionId: 'session', queueEpoch: 'epoch', revision: requests.length, activeTurnId: 'active',
      items, capacity: 20, used: items.length, receipt: null,
      ...(request.action === 'cancel' && request.turnId ? { receipt: { turnId: request.turnId,
        displayContent: 'queued text', status: 'cancelled', previewTruncated: false, attachmentCount: 0,
        agentType: 'Standard', createdAtMs: 1, reason: null, targetTurnId: null, steeringId: null } } : {}) };
  }, { list: async () => [], put: async () => {}, remove: async () => {} });
  const onRestore = vi.fn(() => true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostPendingQueuePanel queue={queue} onRestore={onRestore} />));
    await act(async () => { await queue.refresh(); });
    const savedDraft = vi.fn(async () => ({ key: 'k', scope: 'scope', accepted: true,
      request: { sessionId: 'session', queueEpoch: 'epoch', action: 'submit' as const,
        message: { turnId: 'a', content: 'queued text', displayContent: 'queued text',
          agentType: 'Standard', attachments: [], metadata: {} } } }));
    Object.assign(queue, { savedDraft });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-openbitfun-product-part="preview"]')!.click());
    await act(async () => { await vi.waitFor(() => expect(onRestore).toHaveBeenCalled()); });
    expect(requests).toContain('cancel');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('copies the complete unresolved draft after an owner restart without resending or deleting it', async () => {
  const saved: QueueOutboxRecord = { key: 'draft', scope: 'scope', accepted: true,
    request: { sessionId: 'session', queueEpoch: 'old-owner', action: 'submit',
      message: { turnId: 'turn', content: 'full prompt', displayContent: 'display prompt',
        agentType: 'Standard', attachments: [], metadata: { context: 'original' } } },
    draft: { composerDraft: { text: 'full prompt' }, imageContexts: [{ id: 'attachment' }] } };
  const records = new Map([[saved.key, saved]]);
  const invoke = vi.fn(async () => ({ sessionId: 'session', queueEpoch: 'new-owner', revision: 0,
    activeTurnId: null, items: [], capacity: 20, used: 0, receipt: null }));
  const queue = new HostDialogQueue('scope', 'session', invoke, {
    list: async () => [...records.values()], put: async record => { records.set(record.key, record); },
    remove: async key => { records.delete(key); },
  });
  const onRestore = vi.fn(() => true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostPendingQueuePanel queue={queue} onRestore={onRestore} />));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="hostQueue.copyDraft"]')!.click());
    expect(onRestore).toHaveBeenCalledWith(expect.objectContaining({
      content: 'full prompt', displayMessage: 'display prompt', composerDraft: { text: 'full prompt' },
      imageContexts: [{ id: 'attachment' }], userMessageMetadata: { context: 'original' },
    }));
    expect(invoke.mock.calls).toHaveLength(1);
    expect(records.has(saved.key)).toBe(true);
    expect(queue.getSnapshot().pending).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

const queueItem = (turnId: string, status: 'queued' | 'blocked', displayContent = `message ${turnId}`) => ({
  turnId, displayContent, status, previewTruncated: false, attachmentCount: 0, agentType: 'Standard', createdAtMs: 1,
  reason: status === 'blocked' ? 'owner restarted' : null, targetTurnId: null, steeringId: null });

it('keeps blocked and unconfirmed recovery rows visible with their decision affordances', async () => {
  const unconfirmed: QueueOutboxRecord = { key: 'draft', scope: 'scope', accepted: true,
    request: { sessionId: 'session', queueEpoch: 'old-owner', action: 'submit',
      message: { turnId: 'lost', content: 'lost prompt', displayContent: 'lost prompt',
        agentType: 'Standard', attachments: [], metadata: {} } } };
  const records = new Map([[unconfirmed.key, unconfirmed]]);
  const queue = new HostDialogQueue('scope', 'session', async () => ({ sessionId: 'session', queueEpoch: 'epoch',
    revision: 1, activeTurnId: 'active', items: [queueItem('a', 'queued'), queueItem('b', 'blocked')], capacity: 20, used: 2,
    receipt: null }), { list: async () => [...records.values()], put: async record => { records.set(record.key, record); },
    remove: async key => { records.delete(key); } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostPendingQueuePanel queue={queue} onRestore={() => true} />));
    await act(async () => { await queue.refresh(); });
    const list = container.querySelector<HTMLUListElement>('ul')!;
    expect(list.hidden).toBe(false);
    expect(container.querySelector('.host-pending-queue__toggle')).toBeNull();
    const rows = list.querySelectorAll('li');
    expect([...rows].map(row => row.textContent)).toEqual([
      expect.stringContaining('message a'),
      expect.stringContaining('hostQueue.blocked'),
      expect.stringContaining('hostQueue.unknown'),
    ]);
    // Blocked and unconfirmed rows keep their recovery affordances directly in the floating card.
    expect(rows[1].querySelector('[data-testid="host-queue-remove"]')).not.toBeNull();
    expect(rows[2].querySelector('[aria-label="hostQueue.checkRetry"]')?.textContent).toContain('hostQueue.retry');
    expect(rows[2].querySelector('[data-openbitfun-part="message"] [data-openbitfun-part="status"]')).toBeNull();
    expect(document.querySelector('[role="menu"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('shows hover tooltip for truncated preview and separate tooltips on steer/remove icons', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const revealTooltip = () => {
    act(() => vi.advanceTimersByTime(500));
    act(() => vi.advanceTimersByTime(20));
  };
  const longText = 'Summarize the migration plan and list every follow-up owner';
  const queue = new HostDialogQueue('scope', 'session', async () => ({
    sessionId: 'session', queueEpoch: 'epoch', revision: 1, activeTurnId: 'active',
    items: [queueItem('a', 'queued', longText)], capacity: 20, used: 1, receipt: null,
  }), { list: async () => [], put: async () => {}, remove: async () => {} });
  const onRestore = vi.fn(() => true);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-overflow') ? 100 : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-overflow') || this.hasAttribute('data-overflow-content')
      ? (this.textContent?.length ?? 0) * 8 : 0;
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostPendingQueuePanel queue={queue} onRestore={onRestore} />));
    await act(async () => { await queue.refresh(); });
    act(() => vi.advanceTimersByTime(1));
    const previewButton = container.querySelector<HTMLButtonElement>('[data-openbitfun-product-part="preview"]')!;
    expect(previewButton.tagName).toBe('BUTTON');

    await act(async () => previewButton.focus());
    expect(document.activeElement).toBe(previewButton);
    revealTooltip();
    const tooltips = document.querySelectorAll('[role="tooltip"]');
    expect(tooltips).toHaveLength(1);
    expect(tooltips[0].textContent).toBe(longText);

    // Leaving the preview dismisses its tooltip; the Zap steer button tooltip shows alone.
    const steer = container.querySelector<HTMLButtonElement>('[data-testid="host-queue-steer"]')!;
    await act(async () => steer.focus());
    revealTooltip();
    expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0);
    await act(async () => { steer.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    revealTooltip();
    expect([...document.querySelectorAll('[role="tooltip"]')].map(tooltip => tooltip.textContent)).toEqual(['hostQueue.steerNow']);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('restores a locally queued message directly from item content when no IndexedDB draft exists', async () => {
  const requests: string[] = [];
  let items = [queuedItem('local-1', '111111111111')];
  const queue = new HostDialogQueue('scope', 'session', async request => {
    requests.push(request.action);
    if (request.action === 'cancel') items = items.filter(item => item.turnId !== request.turnId);
    return {
      sessionId: 'session', queueEpoch: 'epoch', revision: requests.length, activeTurnId: 'active',
      items, capacity: 20, used: items.length,
      receipt: request.action === 'cancel' ? { ...queuedItem('local-1', '111111111111'), status: 'cancelled' } : null,
    };
  }, { list: async () => [], put: async () => {}, remove: async () => {} });
  const onRestore = vi.fn(() => true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostPendingQueuePanel queue={queue} onRestore={onRestore} />));
    await act(async () => { await queue.refresh(); });
    await act(async () => container.querySelector<HTMLButtonElement>('.host-pending-queue__preview-edit')!.click());
    await act(async () => { await vi.waitFor(() => expect(onRestore).toHaveBeenCalled()); });
    expect(requests).toContain('cancel');
    expect(onRestore).toHaveBeenCalledWith(expect.objectContaining({
      id: 'local-1',
      content: '111111111111',
      displayMessage: '111111111111',
      composerDraft: { value: '111111111111', contexts: [], pendingLargePastes: {} },
    }));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('translates queue failures, labels not-sent records, and retires a stale failure after a newer snapshot', async () => {
  const records = new Map<string, QueueOutboxRecord>();
  let revision = 0;
  let failCancel = true;
  const snapshot = (): QueueSnapshot => ({ sessionId: 'session', queueEpoch: 'epoch', revision,
    activeTurnId: 'running', items: [queueItem('a', 'queued', 'queued text')], capacity: 20, used: 1, receipt: null });
  const queue = new HostDialogQueue('scope', 'session', async request => {
    if (request.action === 'cancel' && failCancel) throw new Error('too_late: the message already started');
    return snapshot();
  }, {
    list: async () => [...records.values()],
    put: async record => { records.set(record.key, record); },
    remove: async key => { records.delete(key); },
  });
  const unsent: QueueOutboxRecord = { key: 'unsent', scope: 'scope', notSubmitted: true,
    request: { sessionId: 'session', queueEpoch: 'epoch', action: 'submit',
      message: { turnId: 'unsent-turn', content: 'never arrived', agentType: 'Standard', attachments: [], metadata: {} } } };
  records.set(unsent.key, unsent);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<HostPendingQueuePanel queue={queue} onRestore={() => true} />));
    await act(async () => { await queue.refresh(); });
    expect(container.textContent).toContain('hostQueue.notSent');
    expect(container.textContent).not.toContain('hostQueue.unknown');

    // A host refusal is shown as translated copy, never its raw code.
    await act(async () => { await queue.act(snapshot().items[0], 'cancel').catch(() => undefined); });
    let alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('hostQueue.errors.tooLate');
    expect(alert?.textContent).not.toContain('too_late:');
    failCancel = false;
    await act(async () => { await queue.refresh(); });
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // Panel failures keep their copy until a newer snapshot arrives.
    failCancel = true;
    await act(async () => container.querySelector<HTMLButtonElement>('.host-pending-queue__preview-edit')!.click());
    alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('hostQueue.errors.tooLate');
    failCancel = false;
    // A poll of the unchanged queue publishes a new snapshot object but is
    // not a newer queue state.
    await act(async () => { await queue.refresh(); });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('hostQueue.errors.tooLate');
    revision = 1;
    await act(async () => { await queue.refresh(); });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
