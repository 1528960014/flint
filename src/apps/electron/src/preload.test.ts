import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock } from 'node:test';
import { IPC_CHANNELS } from './protocol.ts';

mock.module('electron', {
  namedExports: {
    contextBridge: {
      exposeInMainWorld: () => {},
    },
    ipcRenderer: {
      invoke: async () => {},
      send: () => {},
      on: () => {},
      removeListener: () => {},
    },
    webUtils: {
      getPathForFile: () => '',
    },
  },
});

const { createDesktopHostBridge, reconstructInvokeError } = await import('./preload.ts');

class MockIpc extends EventEmitter {
  invokeCalls: Array<{ channel: string; args: unknown[] }> = [];
  sendCalls: Array<{ channel: string; args: unknown[] }> = [];
  nextInvokeResult: ((channel: string, ...args: unknown[]) => unknown) | null = null;

  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.invokeCalls.push({ channel, args });
    if (this.nextInvokeResult) {
      return this.nextInvokeResult(channel, ...args);
    }
    return undefined;
  }

  send(channel: string, ...args: unknown[]): void {
    this.sendCalls.push({ channel, args });
  }
}

class MockWindowTarget {
  devicePixelRatio = 2;
  innerWidth = 800;
  innerHeight = 600;
  listeners = new Map<string, Set<{ fn: EventListenerOrEventListenerObject; once: boolean }>>();

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    const once = typeof options === 'object' && options !== null ? Boolean(options.once) : false;
    set.add({ fn: listener, once });
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.fn === listener) {
        set.delete(entry);
      }
    }
  }

  dispatch(type: string, eventObj: Record<string, unknown> = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of [...set]) {
      if (entry.once) {
        set.delete(entry);
      }
      if (typeof entry.fn === 'function') {
        entry.fn(eventObj as unknown as Event);
      } else {
        entry.fn.handleEvent(eventObj as unknown as Event);
      }
    }
  }

  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

test('preload multiplexes window and host events without exceeding 1 listener per IPC channel', () => {
  const ipc = new MockIpc();
  const win = new MockWindowTarget();
  const bridge = createDesktopHostBridge({
    ipc,
    win,
    argv: ['--flint-window-label=desktop-card-1'],
  });
  assert.equal(bridge.window.label, 'desktop-card-1');

  let resizeHits = 0;
  const unsubs: Array<() => void> = [];
  for (let i = 0; i < 15; i += 1) {
    unsubs.push(
      bridge.window.onResized(() => {
        resizeHits += 1;
      }),
    );
  }
  assert.equal(ipc.listenerCount(IPC_CHANNELS.WINDOW_EVENT_RESIZED), 1);

  ipc.emit(IPC_CHANNELS.WINDOW_EVENT_RESIZED, {});
  assert.equal(resizeHits, 15);

  // Unsubscribe 14 -> listener remains attached
  for (let i = 0; i < 14; i += 1) {
    unsubs[i]();
  }
  assert.equal(ipc.listenerCount(IPC_CHANNELS.WINDOW_EVENT_RESIZED), 1);

  // Unsubscribe last -> listener removed from ipcRenderer
  unsubs[14]();
  assert.equal(ipc.listenerCount(IPC_CHANNELS.WINDOW_EVENT_RESIZED), 0);

  // Host event bus multiplexing & cleanup
  const received: unknown[] = [];
  const u1 = bridge.transport.listen('config://changed', p => received.push(p));
  const u2 = bridge.transport.listen('config://changed', p => received.push(p));
  assert.equal(ipc.listenerCount(IPC_CHANNELS.TRANSPORT_EVENT), 1);
  ipc.emit(IPC_CHANNELS.TRANSPORT_EVENT, {}, { event: 'config://changed', payload: { path: 'a' } });
  assert.equal(received.length, 2);
  u1();
  assert.equal(ipc.listenerCount(IPC_CHANNELS.TRANSPORT_EVENT), 1);
  u2();
  assert.equal(ipc.listenerCount(IPC_CHANNELS.TRANSPORT_EVENT), 0);
});

test('preload reconstructs structured errors preserving code and data (ExternalSourceOperationError)', async () => {
  const err = reconstructInvokeError({
    error: 'External source failed',
    code: -32001,
    data: { code: 'host_unavailable', detail: 'Remote disconnected', retryable: true },
  });
  assert.equal(err instanceof Error, true);
  assert.equal(err.message, 'External source failed');
  assert.equal(err.code, -32001);
  assert.deepEqual(err.data, {
    code: 'host_unavailable',
    detail: 'Remote disconnected',
    retryable: true,
  });
  assert.deepEqual(err.details, err.data);

  const ipc = new MockIpc();
  ipc.nextInvokeResult = () => ({
    ok: false,
    error: 'External source failed',
    code: -32001,
    data: { code: 'host_unavailable', detail: 'Unavailable', retryable: false },
  });
  const bridge = createDesktopHostBridge({ ipc, win: new MockWindowTarget() });

  await assert.rejects(
    () => bridge.transport.invoke('get_external_source_status'),
    (thrown: Error & { code?: unknown; data?: { code?: string }; details?: { code?: string } }) =>
      thrown.code === -32001 &&
      thrown.data?.code === 'host_unavailable' &&
      thrown.details?.code === 'host_unavailable',
  );
});

test('preload file-drop bridge uses subscriber refcount and cleans up on pagehide', () => {
  const ipc = new MockIpc();
  const win = new MockWindowTarget();
  const bridge = createDesktopHostBridge({
    ipc,
    win,
    getPathForFile: file => (file as File & { mockPath?: string }).mockPath ?? '',
  });

  const events1: unknown[] = [];
  const events2: unknown[] = [];
  const unsub1 = bridge.window.onDragDropEvent(p => events1.push(p));
  assert.equal(win.count('dragenter'), 1);
  assert.equal(win.count('drop'), 1);

  const unsub2 = bridge.window.onDragDropEvent(p => events2.push(p));
  assert.equal(win.count('dragenter'), 1); // still 1

  const fakeFile = { mockPath: '/tmp/hello.txt' };
  const fakeTransfer = {
    types: ['Files'],
    dropEffect: 'none',
    files: {
      length: 1,
      item: (i: number) => (i === 0 ? fakeFile : null),
    },
  };
  win.dispatch('dragenter', {
    dataTransfer: fakeTransfer,
    clientX: 10,
    clientY: 20,
    preventDefault: () => {},
  });
  assert.equal(events1.length, 1);
  assert.equal(events2.length, 1);
  assert.deepEqual(events1[0], {
    type: 'enter',
    paths: ['/tmp/hello.txt'],
    position: { x: 20, y: 40 }, // DPR = 2
  });

  // Unsubscribing first keeps bridge alive
  unsub1();
  assert.equal(win.count('dragenter'), 1);

  // Unsubscribing last tears down DOM listeners
  unsub2();
  assert.equal(win.count('dragenter'), 0);
  assert.equal(win.count('dragover'), 0);
  assert.equal(win.count('dragleave'), 0);
  assert.equal(win.count('drop'), 0);
  assert.equal(win.count('dragend'), 0);
  assert.equal(win.count('blur'), 0);

  // Stuck nested dragDepth resets reliably on blur, dragend, or viewport exit
  const resetEvents: unknown[] = [];
  const unsubReset = bridge.window.onDragDropEvent(p => resetEvents.push(p));
  win.dispatch('dragenter', { dataTransfer: fakeTransfer, clientX: 10, clientY: 20, preventDefault: () => {} });
  win.dispatch('dragenter', { dataTransfer: fakeTransfer, clientX: 10, clientY: 20, preventDefault: () => {} });
  win.dispatch('blur');
  assert.deepEqual(resetEvents.at(-1), { type: 'leave' });

  win.dispatch('dragenter', { dataTransfer: fakeTransfer, clientX: 10, clientY: 20, preventDefault: () => {} });
  win.dispatch('dragenter', { dataTransfer: fakeTransfer, clientX: 10, clientY: 20, preventDefault: () => {} });
  win.dispatch('dragleave', { dataTransfer: fakeTransfer, relatedTarget: null, clientX: -1, clientY: 20 });
  assert.deepEqual(resetEvents.at(-1), { type: 'leave' });
  unsubReset();

  // Re-subscribe + window event + pagehide cleanup
  bridge.window.onDragDropEvent(() => {});
  bridge.window.onFocusChanged(() => {});
  bridge.transport.listen('x', () => {});
  assert.equal(win.count('dragenter'), 1);
  assert.equal(ipc.listenerCount(IPC_CHANNELS.WINDOW_EVENT_FOCUS), 1);
  assert.equal(ipc.listenerCount(IPC_CHANNELS.TRANSPORT_EVENT), 1);

  win.dispatch('pagehide');
  assert.equal(win.count('dragenter'), 0);
  assert.equal(ipc.listenerCount(IPC_CHANNELS.WINDOW_EVENT_FOCUS), 0);
  assert.equal(ipc.listenerCount(IPC_CHANNELS.TRANSPORT_EVENT), 0);
});

test('file-drop positions preserve the release point at 150% DPI', () => {
  const win = new MockWindowTarget();
  win.devicePixelRatio = 1.5;
  const bridge = createDesktopHostBridge({ ipc: new MockIpc(), win });
  const events: unknown[] = [];
  const stop = bridge.window.onDragDropEvent(payload => events.push(payload));
  const drag = { dataTransfer: { types: ['Files'] }, preventDefault() {} };

  win.dispatch('dragenter', { ...drag, clientX: 11, clientY: 21 });
  win.dispatch('dragover', { ...drag, clientX: 13, clientY: 23 });
  win.dispatch('drop', { ...drag, clientX: 15, clientY: 25 });
  assert.deepEqual(events, [
    { type: 'enter', paths: [], position: { x: 16.5, y: 31.5 } },
    { type: 'over', position: { x: 19.5, y: 34.5 } },
    { type: 'drop', paths: [], position: { x: 22.5, y: 37.5 } },
  ]);
  stop();
});

test('preload startDragging and startResizeDragging wire start/stop IPC channels', async () => {
  const ipc = new MockIpc();
  const win = new MockWindowTarget();
  const bridge = createDesktopHostBridge({ ipc, win });

  await bridge.window.startDragging();
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_START_DRAGGING);

  win.dispatch('pointerup');
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_STOP_DRAGGING);

  await bridge.window.startResizeDragging('SouthEast');
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_START_RESIZE_DRAGGING);
  assert.deepEqual(ipc.invokeCalls.at(-1)?.args, ['SouthEast']);

  win.dispatch('mouseup');
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_STOP_DRAGGING);

  // Released primary mouse button detected on pointermove stops drag even if mouseup occurred outside window
  await bridge.window.startDragging();
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_START_DRAGGING);
  win.dispatch('pointermove', { buttons: 1 });
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_START_DRAGGING);
  win.dispatch('pointermove', { buttons: 0 });
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_STOP_DRAGGING);

  // Mouse leaving window with button released stops drag; leaving while still pressed keeps dragging
  await bridge.window.startDragging();
  win.dispatch('mouseleave', { buttons: 1 });
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_START_DRAGGING);
  win.dispatch('mouseleave', { buttons: 0 });
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_STOP_DRAGGING);

  // Fast pointerup occurring BEFORE WINDOW_START_DRAGGING IPC resolves still triggers WINDOW_STOP_DRAGGING
  let releaseStart!: () => void;
  ipc.nextInvokeResult = channel =>
    channel === IPC_CHANNELS.WINDOW_START_DRAGGING
      ? new Promise<void>(resolve => {
          releaseStart = resolve;
        })
      : undefined;
  const pendingDrag = bridge.window.startDragging();
  win.dispatch('pointerup');
  releaseStart();
  await pendingDrag;
  assert.equal(ipc.invokeCalls.at(-1)?.channel, IPC_CHANNELS.WINDOW_STOP_DRAGGING);
});
