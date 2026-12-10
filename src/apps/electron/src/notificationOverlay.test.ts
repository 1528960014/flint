import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import test, { beforeEach, mock, type TestContext } from 'node:test';
import type { BrowserWindowConstructorOptions, Rectangle } from 'electron';

// Execute the actual isolated-world function against a small DOM. No display,
// Electron binary, jsdom dependency or live desktop notification needed.
class Element extends EventTarget {
  id = '';
  className = '';
  textContent = '';
  children: Element[] = [];
  parent?: Element;
  readonly tag: string;
  constructor(tag: string) { super(); this.tag = tag; }
  style = { transform: '' };
  classList = { add: (cls: string) => { this.className += ' ' + cls; } };
  setAttribute() {}
  set innerHTML(_: string) { throw new Error('HTML sink used'); }
  append(...nodes: Element[]) {
    for (const n of nodes) { n.remove(); this.children.push(n); n.parent = this; }
  }
  replaceChildren(...nodes: Element[]) { for (const n of [...this.children]) n.remove(); this.append(...nodes); }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }
  contains(node: Element): boolean { return this === node || this.children.some(child => child.contains(node)); }
  find(predicate: (e: Element) => boolean): Element | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) { const found = child.find(predicate); if (found) return found; }
  }
  onclick?: (event: { target: Element }) => void;
  oncontextmenu?: (event: { preventDefault: () => void }) => void;
  onanimationend?: (event: { target: Element; animationName: string }) => void;
}

const desktop = { x: -1280, y: 36, width: 1280, height: 720 };
let area = desktop;
const screen = Object.assign(new EventEmitter(), { getPrimaryDisplay: mock.fn(() => ({ workArea: area })) });
const windows: TestWindow[] = [];
const toasts: Toast[] = [];
let failCreate = false;
let load: () => Promise<void> = () => Promise.resolve();

class TestWindow extends EventEmitter {
  options: BrowserWindowConstructorOptions;
  bounds: Rectangle;
  visible = false;
  destroyed = false;
  shows = 0;
  html = '';
  stack = new Element('main');
  outgoing = new Element('div');
  constructor(options: BrowserWindowConstructorOptions) {
    super();
    if (failCreate) throw new Error('Compositor unavailable');
    this.options = options;
    const { x, y, width, height } = options;
    this.bounds = { x: x!, y: y!, width: width!, height: height! };
    this.stack.id = 'stack';
    this.outgoing.id = 'outgoing';
    windows.push(this);
  }
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: mock.fn((_handler: () => { action: string }) => {}),
    executeJavaScriptInIsolatedWorld: async (world: number, [{ code }]: { code: string }[]) => {
      assert.ok(world > 999);
      return runInNewContext(code, { Event, getComputedStyle: () => ({ transform: 'none' }), document: {
        createElement: (tag: string) => new Element(tag),
        getElementById: (id: string) => this.stack.find(n => n.id === id) ?? this.outgoing.find(n => n.id === id),
      } });
    },
  });
  loadURL(url: string) { this.html = decodeURIComponent(url.split(',').slice(1).join(',')); return load(); }
  isVisible() { return this.visible; }
  showInactive() { this.shows++; this.visible = true; }
  getBounds() { return this.bounds; }
  setBounds(bounds: Rectangle) { this.bounds = bounds; }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
}

class Toast extends EventEmitter {
  static isSupported = () => true;
  options: unknown;
  constructor(options: unknown) { super(); this.options = options; }
  show() { toasts.push(this); }
}

mock.module('electron', { namedExports: { screen, BrowserWindow: TestWindow, Notification: Toast } });
const { notificationLayout, notificationMode, NotificationOverlay } = await import('./notificationOverlay.ts');
beforeEach(() => {
  area = desktop;
  windows.length = toasts.length = 0;
  failCreate = false;
  load = () => Promise.resolve();
  screen.getPrimaryDisplay.mock.resetCalls();
});

function setup(t: TestContext, mode: ReturnType<typeof notificationMode> = 'overlay') {
  const activate = mock.fn();
  const overlay = new NotificationOverlay({ mode, activate });
  t.after(() => overlay.dispose());
  return { overlay, activate };
}

test('stack is anchored in primary work-area DIPs with clearance beyond the taskbar', () => {
  const single = notificationLayout(area, 1);
  const full = notificationLayout(area, 50);
  assert.equal(full.capacity, 3);
  assert.deepEqual(full.bounds, { x: -388, y: 276, width: 378, height: 428 });
  assert.equal(single.bounds.y + single.bounds.height, full.bounds.y + full.bounds.height);
  assert.equal(full.bounds.height - single.bounds.height, 2 * (128 + 10));
  const tiny = { x: 900, y: -410, width: 260, height: 130 };
  const { capacity, bounds } = notificationLayout(tiny, 3);
  assert.equal(capacity, 1);
  assert.ok(bounds.x >= tiny.x && bounds.x + bounds.width < tiny.x + tiny.width);
  assert.ok(bounds.y >= tiny.y && bounds.y + bounds.height < tiny.y + tiny.height);
});

test('one inactive, sandboxed, bridge-free window; burst eviction works before and after load', async t => {
  const { overlay, activate } = setup(t);
  for (let i = 1; i <= 5; i++) overlay.show({ title: 'Task ' + i });
  assert.equal(windows.length, 1);
  const [win] = windows;
  assert.equal(win.visible, false);
  await flush();
  for (const [key, expected] of Object.entries({
    show: false, focusable: false, alwaysOnTop: true, frame: false, transparent: true, skipTaskbar: true, resizable: false,
  })) assert.equal(win.options[key as keyof BrowserWindowConstructorOptions], expected, key);
  assert.deepEqual(win.options.webPreferences, {
    sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false, partition: 'flint-notifications',
  });
  assert.deepEqual(win.webContents.setWindowOpenHandler.mock.calls[0].arguments[0](), { action: 'deny' });
  const preventDefault = mock.fn();
  win.webContents.emit('will-navigate', { preventDefault });
  assert.equal(preventDefault.mock.callCount(), 1);
  const titles = () => win.stack.children.map(s => s.find(n => n.tag === 'h1')!.textContent);
  assert.deepEqual(titles(), ['Task 3', 'Task 4', 'Task 5']);
  overlay.show({ title: 'Task 6' });
  await flush();
  assert.deepEqual(titles(), ['Task 4', 'Task 5', 'Task 6']);
  assert.equal(win.outgoing.children.length, 1);
  assert.deepEqual(win.bounds, notificationLayout(area, 3).bounds);
  area = { x: 20, y: 0, width: 640, height: 245 };
  screen.emit('display-metrics-changed');
  await flush();
  assert.deepEqual(titles(), ['Task 6']);
  assert.deepEqual(win.bounds, notificationLayout(area, 1).bounds);
  assert.equal(win.shows, 1);
  assert.equal(activate.mock.callCount(), 0);
});

test('renderer treats title/body/tag as literal text, with light/dark tokens and a hover-paused expiry clock', async t => {
  const { overlay } = setup(t);
  const title = 'Error: </script> " & \u2028 <i>title</i>';
  const body = 'Two\nlines </p> \\ ${literal}';
  const tag = '<b>tag</b>';
  overlay.show({ title, body, tag });
  await flush();
  const [win] = windows;
  const find = (tag: string) => win.stack.find(n => n.tag === tag);
  assert.equal(find('h1')?.textContent, title);
  assert.equal(find('p')?.textContent, body);
  assert.equal(win.stack.find(n => n.className === 'tag')?.textContent, tag);
  assert.equal(find('article')?.className, 'card alert');
  assert.equal(find('i'), undefined);
  assert.equal(win.html.includes(tag), false);
  assert.match(win.html, /default-src 'none'; script-src 'none'/);
  assert.match(win.html, /color-scheme: dark[\s\S]+--surface:/);
  assert.match(win.html, /animation: drain 5600ms/);
  assert.match(win.html, /\.card:hover \.meter\s*\{\s*animation-play-state: paused/);
  overlay.show({ title: '任务完成' });
  overlay.show({ body: 'Reminder' });
  await flush();
  assert.deepEqual(win.stack.children.map(s => s.children[0].className), ['card alert', 'card success', 'card reminder']);
});

test('only a card click activates Flint; ×, context menu and expiry retire without focusing; last exit frees the renderer', async t => {
  const { overlay, activate } = setup(t);
  for (const gesture of ['close', 'context', 'expire', 'open']) {
    overlay.show(null);
    await flush();
    const win = windows.at(-1)!;
    const card = win.stack.children[0].children[0];
    if (gesture === 'context') {
      const preventDefault = mock.fn();
      card.oncontextmenu!({ preventDefault });
      assert.equal(preventDefault.mock.callCount(), 1);
    } else if (gesture === 'expire') {
      card.onanimationend!({ target: card.find(n => n.className === 'meter')!, animationName: 'drain' });
    } else {
      card.onclick!({ target: gesture === 'open' ? card : card.find(n => n.tag === 'button')! });
    }
    assert.match(card.className, /\bleaving\b/);
    card.onanimationend!({ target: card, animationName: 'depart' });
    await flush();
    assert.equal(win.destroyed, true);
    assert.equal(screen.eventNames().length, 0);
    assert.equal(activate.mock.callCount(), gesture === 'open' ? 1 : 0);
  }
  assert.equal(toasts.length, 0);
});

test('smoke, headless and isolated profiles suppress both custom and native notifications', t => {
  for (const mode of [
    notificationMode(true, false, { FLINT_ELECTRON_NOTIFICATION_OVERLAY: '0' }, []),
    notificationMode(false, true, {}, []),
    notificationMode(false, false, { FLINT_ELECTRON_QA_HEADLESS: '1' }, []),
    notificationMode(false, false, {}, ['--headless=new']),
  ]) {
    assert.equal(mode, 'silent');
    setup(t, mode).overlay.show({ title: 'Quiet' });
  }
  assert.equal(windows.length + toasts.length + screen.getPrimaryDisplay.mock.callCount(), 0);
});

test('native opt-out and constructor failure preserve native title/body and explicit activation', t => {
  const mode = notificationMode(false, false, { FLINT_ELECTRON_NOTIFICATION_OVERLAY: '0' }, []);
  assert.equal(mode, 'native');
  assert.equal(notificationMode(false, false, {}, []), 'overlay');
  const { overlay, activate } = setup(t, mode);
  overlay.show({ title: 'Legacy', body: 'Message' });
  assert.deepEqual(toasts[0].options, { title: 'Legacy', body: 'Message' });
  toasts[0].emit('click');
  assert.equal(activate.mock.callCount(), 1);
  failCreate = true;
  setup(t).overlay.show({ title: '  ', body: false });
  assert.deepEqual(toasts[1].options, { title: 'Flint' });
  assert.equal(windows.length, 0);
});

test('load failure and renderer loss fall back once; quit cancels pending work without new windows or toasts', async t => {
  const { overlay } = setup(t);
  load = () => Promise.reject(new Error('Page unavailable'));
  overlay.show({ title: 'First' });
  await flush();
  assert.equal(windows[0].destroyed, true);
  load = () => Promise.resolve();
  overlay.show({ title: 'Second' });
  await flush();
  windows[1].webContents.emit('render-process-gone');
  assert.equal(windows[1].destroyed, true);
  overlay.show({ title: 'Pending at quit' });
  overlay.dispose();
  await flush();
  overlay.show({ title: 'After quit' });
  assert.equal(windows.length, 3);
  assert.equal(windows[2].shows, 0);
  assert.equal(windows[2].destroyed, true);
  assert.equal(screen.eventNames().length, 0);
  assert.deepEqual(toasts.map(t => t.options), [{ title: 'First' }, { title: 'Second' }]);
});
