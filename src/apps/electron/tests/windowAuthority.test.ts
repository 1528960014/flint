import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import test, { mock } from 'node:test';
import { IPC_CHANNELS as C } from '../src/protocol.ts';

class TestWindow extends EventEmitter {
  sent: unknown[][] = [];
  destroyed = false;
  visible = false;
  url = '';
  options: Electron.BrowserWindowConstructorOptions;
  frame = { url: '', detached: false, send: (...args: unknown[]) => this.sent.push(args) };
  webContents = Object.assign(new EventEmitter(), {
    mainFrame: this.frame, setWindowOpenHandler() {},
    isDestroyed: () => this.destroyed, send: this.frame.send,
  });
  constructor(options = {}) { super(); this.options = options; }
  async loadURL(url: string) { this.frame.url = this.url = url; }
  async loadFile() {}
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.emit('closed'); }
  show() { this.visible = true; }
  focus() {}
  hide() { this.visible = false; }
  bounds = { x: 0, y: 0, width: 360, height: 240 };
  getBounds() { return { ...this.bounds }; }
  setPosition(x: number, y: number) { Object.assign(this.bounds, { x, y }); }
  setContentSize(width: number, height: number) { Object.assign(this.bounds, { width, height }); }
  isVisible() { return this.visible; }
  isFocused() { return false; }
  isMinimized() { return false; }
  getTitle() { return ''; }
  setTitle() {}
  setAlwaysOnTop() {}
  isAlwaysOnTop() { return false; }
  get event() { return { sender: this.webContents, senderFrame: this.frame }; }
}

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handles = new Map<string, Handler>();
const listeners = new Map<string, Handler>();
mock.module('electron', { namedExports: {
  app: { getPath: () => '' }, BrowserWindow: TestWindow, ipcMain: {
    handle: (ch: string, cb: Handler) => handles.set(ch, cb),
    on: (ch: string, cb: Handler) => listeners.set(ch, cb),
  },
  clipboard: {}, dialog: {}, Menu: {}, nativeImage: {}, nativeTheme: {}, Notification: {},
  powerSaveBlocker: {}, screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) }, session: {}, shell: {}, net: {}, protocol: {}, Tray: class {},
  contextBridge: {}, ipcRenderer: {}, webUtils: {},
} });

const { FlintWindowManager } = await import('../src/windows.ts');
const { registerIpcHandlers } = await import('../src/main.ts');
const { desktopPreloadRole } = await import('../src/preload.ts');

function setup() {
  const manager = new FlintWindowManager('/desktop-preload.js');
  const main = new TestWindow();
  main.frame.url = 'flint://app/index.html';
  manager.registerMainWindow(main as unknown as Electron.BrowserWindow);
  registerIpcHandlers(manager);
  const open = async (label: string, url?: string, kind?: 'spark-pip' | 'desktop-card') => {
    await manager.openAuxiliaryWindow({ label, url, kind });
    return manager.getWindowByLabel(label) as unknown as TestWindow;
  };
  return { manager, main, open };
}

test('PiP and preview display their documents without a desktop preload or role argument', async () => {
  const { open } = setup();
  for (const [label, url, kind] of [
    ['spark-pip', 'spark://timer.localhost/?surface=pip', 'spark-pip'],
    ['desktop-card-forged', 'flint-preview://preview-id/index.html', 'desktop-card'],
    ['ordinary', 'spark://timer.localhost/', undefined],
    ['pip-web', 'https://example.invalid/', 'spark-pip'],
  ] as const) {
    const win = await open(label, url, kind);
    assert.equal(win.url, url);
    assert.deepEqual(win.options.webPreferences, { contextIsolation: true, nodeIntegration: false, sandbox: true });
    win.destroy();
  }

  const mainArgs = ['--flint-window-role=main', '--flint-bridge-site=flint://app'];
  assert.equal(desktopPreloadRole(mainArgs, true, 'flint://app/index.html'), 'main');
  assert.equal(desktopPreloadRole(mainArgs, false, 'flint://app/index.html'), null);
  for (const url of ['spark://timer.localhost/', 'flint-preview://preview-id/', 'flint://not-app/', 'about:blank']) {
    assert.equal(desktopPreloadRole(mainArgs, true, url), null);
  }
  assert.equal(desktopPreloadRole(['--flint-window-label=main'], true, 'flint://app/'), null);
});

test('registered IPC handlers check the sender, role and current top frame before dispatch', async () => {
  const { manager, main, open } = setup();
  const pip = await open('spark-pip', 'spark://timer.localhost/', 'spark-pip');
  const preview = await open('preview', 'flint-preview://report/');
  const unknown = new TestWindow();
  unknown.frame.url = main.frame.url;
  // A trusted URL alone (including after navigation in an auxiliary window) is not a principal.
  preview.frame.url = main.frame.url;
  const denied = [pip.event, preview.event, unknown.event, { ...main.event, senderFrame: { ...main.frame } },
    { ...main.event, senderFrame: null }];
  for (const [channel, handle] of handles) {
    for (const event of denied) assert.throws(() => handle(event), /Desktop IPC denied/, channel);
  }
  assert.ok(listeners.has(C.LOG_FORWARD));
  const invoke = handles.get(C.TRANSPORT_INVOKE)!;
  assert.deepEqual(await invoke(main.event, 'debug_devtools_available'), { ok: true, value: true });
  assert.deepEqual(await invoke(main.event, 'flint_spark_pip_open', { request: { appId: 'timer' } }), { ok: true, value: null });
  assert.equal(pip.url, 'spark://timer.localhost/?surface=pip');
  assert.equal(pip.options.webPreferences?.preload, undefined);
  assert.equal(await handles.get(C.PATH_JOIN)!(main.event, ['a', 'b']), path.join('a', 'b'));

  const card = await open('desktop-card-x', undefined, 'desktop-card');
  card.frame.url = 'flint://app/index.html?openbitfunWindow=desktop-card&cardId=x';
  assert.equal(manager.allowsIpc(card.event as unknown as Electron.IpcMainEvent, C.TRANSPORT_INVOKE,
    ['desktop_card_get', { request: { cardId: 'x' } }]), true);
  assert.throws(() => invoke(card.event, 'desktop_card_get', { request: { cardId: 'y' } }), /denied/);
  assert.throws(() => invoke(card.event, 'debug_devtools_available'), /denied/);
  assert.throws(() => handles.get(C.FS_EXISTS)!(card.event, '.'), /denied/);
  const replacement = await open('desktop-card-x', 'flint-preview://report/', 'desktop-card');
  assert.ok(card.destroyed);
  assert.equal(replacement.options.webPreferences?.preload, undefined);

  for (const url of ['spark://timer.localhost/', 'flint-preview://report/', 'https://untrusted.invalid/']) {
    const event = { preventDefault: mock.fn(), url, isMainFrame: true };
    main.webContents.emit('will-navigate', event, url);
    main.webContents.emit('will-redirect', event);
    assert.equal(event.preventDefault.mock.callCount(), 2);
    main.frame.url = url;
    assert.throws(() => handles.get(C.PATH_HOME_DIR)!(main.event), /denied/);
  }
});

test('global and targeted host events never reach PiP, preview or an untrusted main document', async () => {
  const { manager, main, open } = setup();
  const pip = await open('spark-pip', 'spark://timer.localhost/', 'spark-pip');
  const preview = await open('preview', 'flint-preview://report/');
  const card = await open('desktop-card-x', undefined, 'desktop-card');
  card.frame.url = 'flint://app/index.html';
  const sessionEvent = { event: 'session://changed', payload: { id: 'fixture' } };
  manager.broadcastHostEvent(sessionEvent);
  manager.sendHostEventTo('spark-pip', sessionEvent);
  manager.sendHostEventTo('preview', sessionEvent);
  manager.sendHostEventTo('unknown-label', sessionEvent);
  assert.deepEqual(main.sent, [[C.TRANSPORT_EVENT, sessionEvent]]);
  assert.deepEqual([pip.sent, preview.sent, card.sent], [[], [], []]);
  main.frame.url = 'flint-preview://report/';
  manager.broadcastHostEvent(sessionEvent);
  manager.sendHostEventTo('main', sessionEvent);
  assert.equal(main.sent.length, 1);
  const ownCard = { event: 'desktop-card://changed', payload: { cardId: 'x' } };
  manager.broadcastHostEvent(ownCard);
  assert.deepEqual(card.sent, [[C.TRANSPORT_EVENT, ownCard]]);
  assert.deepEqual([pip.sent, preview.sent], [[], []]);
});
