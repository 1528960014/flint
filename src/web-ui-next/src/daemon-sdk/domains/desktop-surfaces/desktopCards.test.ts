// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDesktopCardClient, createDesktopCardManager, getDesktopSurfaceRole,
  type DesktopCardRecord,
} from './desktopCards';

const ENTRY = 'flint://app/index.html';
const OWN = 'card-1';
const OTHER = 'card-2';
const QUERY = `?openbitfunWindow=desktop-card&cardId=${OWN}`;
const CHANGED = 'desktop-card://changed';
const OPEN_SESSION = 'agent-companion://open-session';
const HOST = '__FLINT_DESKTOP_HOST__';

// Electron preload.ts: only model the controls/transport used by this SDK. v1
// projects argv into capabilities, not a public role. invoke unwraps the IPC
// result, and listen delivers envelope.payload, not the IPC envelope.
function preload(kind: 'main' | 'desktop-card', id = OWN) {
  const invoke = vi.fn<(command: string, args?: unknown) => Promise<unknown>>();
  const emit = vi.fn<(event: string, payload: unknown) => Promise<void>>().mockResolvedValue(undefined);
  const off = vi.fn<() => void>();
  const listen = vi.fn<(_event: string, _cb: (payload: unknown) => void) => () => void>(() => off);
  const host = Object.freeze({
    host: 'electron', protocolVersion: 1, platform: 'win32',
    transport: Object.freeze({ invoke, listen, emit, ...(kind === 'main' && { emitTo: vi.fn() }) }),
    window: Object.freeze({
      label: kind === 'main' ? 'main' : `desktop-card-${id}`, supportsNativeControls: true,
      startDragging: vi.fn(), startResizeDragging: vi.fn(),
      ...(kind === 'main' && { listOpenWindows: vi.fn() }),
    }),
  });
  return { host, invoke, emit, listen, off };
}

// A fresh document allows an own, non-writable, non-configurable contextBridge
// property without mutating a shared jsdom Window or weakening its descriptor.
function page(href: string, descriptor?: PropertyDescriptor, child = false) {
  const win = { location: new URL(href), get top(): unknown { return child ? {} : this; } };
  if (descriptor) Object.defineProperty(win, HOST, descriptor);
  vi.stubGlobal('window', win);
  return win;
}
function mount(kind: 'main' | 'desktop-card', href = ENTRY + (kind === 'main' ? '' : QUERY)) {
  const bridge = preload(kind);
  return { ...bridge, win: page(href, { value: bridge.host }) };
}
function expectNoIpc({ host, invoke, emit, listen }: ReturnType<typeof preload>) {
  expect(invoke).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
  expect(listen).not.toHaveBeenCalled();
  if (host.transport.emitTo) expect(host.transport.emitTo).not.toHaveBeenCalled();
  if (host.window.listOpenWindows) expect(host.window.listOpenWindows).not.toHaveBeenCalled();
  expect(host.window.startDragging).not.toHaveBeenCalled();
  expect(host.window.startResizeDragging).not.toHaveBeenCalled();
}
function expectRestricted() {
  expect(getDesktopSurfaceRole()).toEqual({ kind: 'restricted' });
  expect(createDesktopCardManager).toThrow();
  expect(createDesktopCardClient).toThrow();
}

// remote_spark_voice.rs: annotated, camelCase checklist record. Option::None
// fields are omitted. Delete is JSON null; a refresh snapshot can be timestamp-only.
function record(id = OWN): DesktopCardRecord {
  return {
    id, title: 'Daily Checklist', template: { kind: 'checklist', items: [{ id: 'i1', text: 'Review', done: false }] },
    visible: true, alwaysOnTop: false, desktopPinned: false, desktopPinningSupported: true,
    origin: { sessionId: 'source-' + id }, createdAtMs: 1000, updatedAtMs: 1001,
  };
}
const update = (id: string) => ({ cardId: id, card: record(id), deleted: false });
const deletion = (id: string) => ({ cardId: id, card: null, deleted: true });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => vi.unstubAllGlobals());

describe('preload and route must agree before granting a capability', () => {
  it.each([ENTRY, 'http://127.0.0.1:1423/', 'file:///flint/dist/index.html'])('identifies both projections at %s', entry => {
    const main = mount('main', entry);
    expect(getDesktopSurfaceRole()).toEqual({ kind: 'main' });
    expect(Object.keys(createDesktopCardManager()).sort()).toEqual([
      'list', 'get', 'setVisible', 'setAlwaysOnTop', 'delete', 'refresh', 'setChecklistItem', 'onChanged',
    ].sort());
    expect(createDesktopCardClient).toThrow();
    expectNoIpc(main);

    const card = mount('desktop-card', entry + QUERY);
    expect(getDesktopSurfaceRole()).toEqual({ kind: 'desktop-card', cardId: OWN });
    expect(Object.keys(createDesktopCardClient()).sort()).toEqual([
      'get', 'setVisible', 'setAlwaysOnTop', 'delete', 'refresh', 'setChecklistItem',
      'showMainWindow', 'openSourceSession', 'onChanged',
    ].sort());
    expect(createDesktopCardManager).toThrow();
    expectNoIpc(card);
  });

  it.each([
    ['main', QUERY], ['main', '?openbitfunWindow=main'], ['main', '?cardId=' + OWN],
    ['desktop-card', ''], ['desktop-card', '?cardId=' + OWN], ['desktop-card', '?openbitfunWindow=desktop-card'],
    ['desktop-card', '?openbitfunWindow=main&cardId=' + OWN], ['desktop-card', QUERY + '&openbitfunWindow=desktop-card'],
    ['desktop-card', QUERY + '&openbitfunWindow=main'], ['desktop-card', QUERY + '&cardId=' + OWN],
    ['desktop-card', QUERY + '&cardId=' + OTHER], ['desktop-card', QUERY.replace(OWN, OTHER)],
  ] as const)('denies %s projection on %s', (kind, query) => {
    const bridge = mount(kind, ENTRY + query);
    expectRestricted();
    expectNoIpc(bridge);
  });

  it.each(['', 'a/b', ' a', 'a'.repeat(65)])('denies invalid ID %j even when label matches', id => {
    const bridge = preload('desktop-card', id);
    page(ENTRY + QUERY.replace(OWN, encodeURIComponent(id)), { value: bridge.host });
    expectRestricted();
    expectNoIpc(bridge);
  });

  it.each(['flint://preview/index.html', 'flint-preview://app/doc', 'spark://app/', 'https://user:pw@localhost/'])(
    'rejects a non-renderer scheme/authority or URL credentials: %s', href => {
      const bridge = mount('desktop-card', href + QUERY);
      expectRestricted();
      expectNoIpc(bridge);
    },
  );

  it('does not grant either factory to SSR, a bridge-less page, a child frame or a page property', () => {
    vi.stubGlobal('window', undefined);
    expectRestricted();
    const bridge = preload('main');
    const getter = vi.fn(() => bridge.host);
    page(ENTRY + QUERY);
    expectRestricted();
    page(ENTRY, { value: bridge.host }, true);
    expectRestricted();
    Object.setPrototypeOf(page(ENTRY), { [HOST]: bridge.host });
    expectRestricted();
    for (const descriptor of [{ get: getter }, { value: bridge.host, writable: true }, { value: bridge.host, configurable: true }]) {
      page(ENTRY, descriptor);
      expectRestricted();
    }
    expect(getter).not.toHaveBeenCalled();
    expectNoIpc(bridge);
  });

  it('does not let scene-supplied role, ID or bridge arguments grant either factory', () => {
    const card = mount('desktop-card');
    const main = preload('main');
    const claimMain = () => Reflect.apply(createDesktopCardManager, undefined, [{ kind: 'main' }, main.host]);
    expect(claimMain).toThrow();
    page(ENTRY);
    expect(claimMain).toThrow();
    expect(() => Reflect.apply(createDesktopCardClient, undefined, [{ kind: 'desktop-card', cardId: OWN }, card.host])).toThrow();
    expectNoIpc(card);
    expectNoIpc(main);
  });

  it('rejects conflicting role claims, relabelled or mixed projections, and incomplete bridges', () => {
    const main = preload('main');
    const card = preload('desktop-card');
    const m = main.host, c = card.host;
    for (const [query, value] of [
      ['', { ...m, role: 'desktop-card' }], [QUERY, { ...c, window: { ...c.window, role: 'main' } }],
      ['', { ...c, role: 'main', window: { ...c.window, label: 'main', role: 'main' } }],
      [QUERY, { ...m, role: 'desktop-card', window: { ...m.window, label: c.window.label } }],
      ['', { ...m, transport: c.transport }], ['', { ...m, window: { ...c.window, label: 'main' } }],
      [QUERY, { ...c, transport: m.transport }], [QUERY, { ...c, window: { ...m.window, label: c.window.label } }],
      [QUERY, { ...c, transport: { ...c.transport, listen: undefined } }],
      [QUERY, { ...c, window: { ...c.window, startResizeDragging: undefined } }],
      [QUERY, { ...c, window: { ...c.window, supportsNativeControls: false } }],
      [QUERY, { ...c, host: 'browser' }], [QUERY, { ...c, protocolVersion: 2 }],
    ] as const) {
      page(ENTRY + query, { value });
      expectRestricted();
    }
    expectNoIpc(main);
    expectNoIpc(card);
  });
});

// windows.ts CARD_COMMANDS. The card API takes no cardId; the main API does.
// Vary caller arguments and returned records independently of the request.
const commands = [
  { method: 'get', wire: 'desktop_card_get', args: [], fields: {}, patch: {} },
  { method: 'setVisible', wire: 'desktop_card_set_visible', args: [false], fields: { visible: false }, patch: { visible: false } },
  { method: 'setAlwaysOnTop', wire: 'desktop_card_set_always_on_top', args: [true], fields: { alwaysOnTop: true }, patch: { alwaysOnTop: true } },
  { method: 'refresh', wire: 'desktop_card_refresh', args: [], fields: {}, patch: { lastData: { fetchedAtMs: 1002 } } },
  { method: 'setChecklistItem', wire: 'desktop_card_set_checklist_item', args: ['i1', true], fields: { itemId: 'i1', done: true },
    patch: { template: { kind: 'checklist', items: [{ id: 'i1', text: 'Review', done: true }] } } },
  { method: 'delete', wire: 'desktop_card_delete', args: [], fields: {}, patch: {} },
] as const;

describe('daemon command and receipt boundaries', () => {
  it.each(commands)('$wire is bound to the issuing card; only main can address another ID', async ({ method, wire, args, fields, patch }) => {
    const card = mount('desktop-card');
    const client = createDesktopCardClient();
    const ownReceipt = method === 'delete' ? null : { ...record(), ...patch };
    card.invoke.mockResolvedValueOnce(ownReceipt);
    // JS callers can supply extra arguments; none can retarget the envelope.
    await expect(Reflect.apply(client[method], client, [...args, OTHER])).resolves.toEqual(ownReceipt ?? undefined);
    expect(card.invoke.mock.calls).toEqual([[wire, { request: { cardId: OWN, ...fields } }]]);

    const main = mount('main');
    const manager = createDesktopCardManager();
    const otherReceipt = method === 'delete' ? null : { ...record(OTHER), ...patch };
    main.invoke.mockResolvedValueOnce(otherReceipt);
    await expect(Reflect.apply(manager[method], manager, [OTHER, ...args])).resolves.toEqual(otherReceipt ?? undefined);
    expect(main.invoke.mock.calls).toEqual([[wire, { request: { cardId: OTHER, ...fields } }]]);
  });

  it.each(commands)('$wire does not accept a foreign record as success or retry', async ({ method, args, wire, fields }) => {
    const card = mount('desktop-card');
    const client = createDesktopCardClient();
    card.invoke.mockResolvedValueOnce(record(OTHER));
    await expect(Reflect.apply(client[method], client, args)).rejects.toThrow();
    expect(card.invoke.mock.calls).toEqual([[wire, { request: { cardId: OWN, ...fields } }]]);
    expect(card.emit).not.toHaveBeenCalled();
  });

  it('main must also match the receipt ID, even if it can manage both cards', async () => {
    const main = mount('main');
    const manager = createDesktopCardManager();
    main.invoke.mockResolvedValueOnce(record());
    await expect(manager.refresh(OTHER)).rejects.toThrow();
    expect(main.invoke.mock.calls).toEqual([['desktop_card_refresh', { request: { cardId: OTHER } }]]);
  });

  it('rejects invalid IDs, booleans and checklist input before invoking', async () => {
    const main = mount('main');
    const manager = createDesktopCardManager();
    for (const id of ['', '../card', 'a'.repeat(65)]) await expect(manager.delete(id)).rejects.toThrow();
    expectNoIpc(main);
    const card = mount('desktop-card');
    const client = createDesktopCardClient();
    await expect(Reflect.apply(client.setVisible, client, [OTHER, false])).rejects.toThrow();
    await expect(Reflect.apply(client.setAlwaysOnTop, client, [1])).rejects.toThrow();
    await expect(Reflect.apply(client.setChecklistItem, client, ['i1', 'false'])).rejects.toThrow();
    await expect(client.setChecklistItem(' ', true)).rejects.toThrow();
    expectNoIpc(card);
  });

  it('returns only a validated main list, not a partial list or an IPC wrapper', async () => {
    const main = mount('main');
    const manager = createDesktopCardManager();
    const list = { enabled: true, cards: [record(), record(OTHER)], desktopPinningSupported: false };
    main.invoke.mockResolvedValueOnce(list);
    await expect(manager.list()).resolves.toEqual(list);
    expect(main.invoke.mock.calls).toEqual([['desktop_card_list', { request: {} }]]);
    for (const bad of [{ ...list, cards: [record(), { id: OTHER }] }, { ...list, desktopPinningSupported: 'yes' }, { ok: true, value: list }]) {
      main.invoke.mockResolvedValueOnce(bad);
      await expect(manager.list()).rejects.toThrow();
    }
  });

  it('preserves refresh error/warning snapshots and propagates daemon failure without retry', async () => {
    const card = mount('desktop-card');
    const client = createDesktopCardClient();
    for (const lastData of [{ fetchedAtMs: 1002, error: 'unavailable' }, { fetchedAtMs: 1003, value: 7, warning: 'partial' }]) {
      const receipt = { ...record(), lastData };
      card.invoke.mockResolvedValueOnce(receipt);
      await expect(client.refresh()).resolves.toEqual(receipt);
    }
    const failure = new Error('daemon denied the mutation');
    card.invoke.mockRejectedValueOnce(failure);
    await expect(client.setVisible(false)).rejects.toBe(failure);
    expect(card.invoke).toHaveBeenCalledTimes(3);
  });
});

describe('desktop-card://changed', () => {
  it.each(['main', 'desktop-card'] as const)('delivers only valid, in-scope updates and tombstones (%s)', kind => {
    const bridge = mount(kind);
    const port = kind === 'main' ? createDesktopCardManager() : createDesktopCardClient();
    const listener = vi.fn();
    const off = port.onChanged(listener);
    expect(bridge.listen).toHaveBeenCalledExactlyOnceWith(CHANGED, expect.any(Function));
    const receive = bridge.listen.mock.calls[0]![1];
    for (const bad of [
      null, { event: CHANGED, payload: update(OWN) }, { ...update(OWN), card: record(OTHER) },
      { ...update(OTHER), card: record() }, { ...update(OWN), card: { ...record(), visible: 'yes' } },
      { ...update(OWN), deleted: true }, { ...deletion(OWN), deleted: false }, { cardId: OWN, deleted: true },
    ]) receive(bad);
    expect(listener).not.toHaveBeenCalled();
    for (const payload of [update(OTHER), deletion(OTHER), update(OWN), deletion(OWN)]) receive(payload);
    const accepted = kind === 'main' ? [update(OTHER), deletion(OTHER), update(OWN), deletion(OWN)] : [update(OWN), deletion(OWN)];
    expect(listener.mock.calls).toEqual(accepted.map(payload => [payload]));
    off();
    off();
    receive(update(OWN)); // Even an already queued preload callback is now inert.
    expect(bridge.off).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(accepted.length);
  });
});

describe('navigation and outstanding authority', () => {
  it.each(['cardId', 'path', 'document'] as const)('invalidates old calls and queued events after a %s change', async change => {
    const href = 'http://127.0.0.1:1423/' + QUERY;
    const bridge = mount('desktop-card', href);
    const client = createDesktopCardClient();
    const listener = vi.fn();
    const off = client.onChanged(listener);
    const receive = bridge.listen.mock.calls[0]![1];
    const replacement = change === 'document' ? mount('desktop-card', href) : null;
    if (change === 'path') bridge.win.location.pathname = '/different';
    if (change === 'cardId') bridge.win.location.searchParams.set('cardId', OTHER);
    await expect(client.get()).rejects.toThrow();
    await expect(client.setVisible(false)).rejects.toThrow();
    await expect(client.showMainWindow()).rejects.toThrow();
    await expect(client.openSourceSession()).rejects.toThrow();
    expect(() => client.onChanged(listener)).toThrow();
    receive(update(OWN));
    expect(listener).not.toHaveBeenCalled();
    expect(bridge.listen).toHaveBeenCalledTimes(1);
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(bridge.emit).not.toHaveBeenCalled();
    if (replacement) expectNoIpc(replacement);
    off();
    expect(bridge.off).toHaveBeenCalledTimes(1);
  });

  it('a main manager cannot list, mutate or deliver an outstanding receipt after moving to a card', async () => {
    const main = mount('main');
    const manager = createDesktopCardManager();
    const pending = deferred<unknown>();
    main.invoke.mockReturnValueOnce(pending.promise);
    const listener = vi.fn();
    const off = manager.onChanged(listener);
    const result = manager.get(OTHER);
    const card = mount('desktop-card');
    main.listen.mock.calls[0]![1](update(OTHER));
    expect(listener).not.toHaveBeenCalled();
    expect(() => manager.onChanged(listener)).toThrow();
    off();
    pending.resolve(record(OTHER));
    await expect(result).rejects.toThrow();
    await expect(manager.delete(OTHER)).rejects.toThrow();
    await expect(manager.list()).rejects.toThrow();
    expect(main.invoke.mock.calls).toEqual([['desktop_card_get', { request: { cardId: OTHER } }]]);
    expectNoIpc(card);
  });

  it('does not acknowledge an outstanding show_main_window on a different route', async () => {
    const card = mount('desktop-card');
    const pending = deferred<unknown>();
    card.invoke.mockReturnValueOnce(pending.promise);
    const shown = createDesktopCardClient().showMainWindow();
    expect(card.invoke.mock.calls).toEqual([['show_main_window']]);
    card.win.location.search = '';
    pending.resolve(null);
    await expect(shown).rejects.toThrow();
    expect(card.invoke).toHaveBeenCalledTimes(1);
  });
});

describe('openSourceSession', () => {
  it('reads the current origin, emits only its sessionId, then shows main after emit succeeds', async () => {
    const card = mount('desktop-card', ENTRY + QUERY + '&sessionId=from-query');
    const client = createDesktopCardClient();
    card.invoke.mockResolvedValueOnce(record());
    await client.get(); // previously observed origin is not authority for this action
    const fresh = { ...record(), origin: { sessionId: 'fresh', workspacePath: '/workspace' } };
    card.invoke.mockResolvedValueOnce(fresh).mockResolvedValueOnce(null);
    const emitting = deferred<void>();
    const started = deferred<void>();
    card.emit.mockImplementationOnce(() => { started.resolve(); return emitting.promise; });
    const opened = Reflect.apply(client.openSourceSession, client, ['from-caller']);
    await started.promise;
    expect(card.emit.mock.calls).toEqual([[OPEN_SESSION, { sessionId: 'fresh' }]]);
    expect(card.invoke.mock.calls).toEqual(Array(2).fill(['desktop_card_get', { request: { cardId: OWN } }]));
    emitting.resolve();
    await opened;
    expect(card.invoke.mock.calls.slice(2)).toEqual([['show_main_window']]);
  });

  it.each([
    ['foreign card', record(OTHER)], ['no origin', { ...record(), origin: undefined }],
    ['blank session', { ...record(), origin: { sessionId: '  ' } }],
    ['invalid origin', { ...record(), origin: { sessionId: 42 } }],
    ['malformed record', { ...record(), template: [] }], ['IPC envelope', { ok: true, value: record() }],
  ])('does not emit or show for %s', async (_case, receipt) => {
    const card = mount('desktop-card');
    card.invoke.mockResolvedValueOnce(receipt);
    await expect(createDesktopCardClient().openSourceSession()).rejects.toThrow();
    expect(card.invoke.mock.calls).toEqual([['desktop_card_get', { request: { cardId: OWN } }]]);
    expect(card.emit).not.toHaveBeenCalled();
  });

  it('does not emit an in-flight read into the next route', async () => {
    const card = mount('desktop-card');
    const read = deferred<unknown>();
    card.invoke.mockReturnValueOnce(read.promise);
    const opened = createDesktopCardClient().openSourceSession();
    card.win.location.searchParams.set('cardId', OTHER);
    read.resolve(record());
    await expect(opened).rejects.toThrow();
    expect(card.invoke.mock.calls).toEqual([['desktop_card_get', { request: { cardId: OWN } }]]);
    expect(card.emit).not.toHaveBeenCalled();
  });

  it.each(['denied', 'navigated'])('does not show main if emit was %s', async outcome => {
    const card = mount('desktop-card');
    card.invoke.mockResolvedValueOnce(record());
    card.emit.mockImplementationOnce(async () => {
      if (outcome === 'denied') throw new Error('event denied');
      card.win.location.search = '';
    });
    await expect(createDesktopCardClient().openSourceSession()).rejects.toThrow();
    expect(card.emit.mock.calls).toEqual([[OPEN_SESSION, { sessionId: 'source-' + OWN }]]);
    expect(card.invoke.mock.calls).toEqual([['desktop_card_get', { request: { cardId: OWN } }]]);
  });
});
