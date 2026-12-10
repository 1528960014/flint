import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock, type TestContext } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createContext, runInContext } from 'node:vm';
import type { BrowserWindowConstructorOptions, NotificationConstructorOptions, Rectangle } from 'electron';

// Only the DOM operations used by the card. Execute the script supplied by the
// real WebContents caller, not a test implementation of rendering or dismissal.
class DomNode extends EventTarget {
  tag: string;
  id = '';
  className = '';
  textContent = '';
  style = { transform: '' };
  classList = { add: (name: string) => { this.className += ' ' + name; } };
  parent?: DomNode;
  children: DomNode[] = [];
  onclick?: (event: { target: DomNode }) => void;
  onanimationend?: (event: { target: DomNode; animationName: string }) => void;

  constructor(tag: string) { super(); this.tag = tag; }
  setAttribute(_key: string, _value: string) {}
  set innerHTML(_: string) { assert.fail('notification markup sink'); }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }
  append(...nodes: DomNode[]) {
    for (const node of nodes) { node.remove(); node.parent = this; this.children.push(node); }
  }
  replaceChildren(...nodes: DomNode[]) {
    for (const node of [...this.children]) node.remove();
    this.append(...nodes);
  }
  *tree(): Generator<DomNode> {
    yield this;
    for (const node of this.children) yield* node.tree();
  }
  contains(node: DomNode) { return [...this.tree()].includes(node); }
  hasClass(name: string) { return this.className.split(/\s+/).includes(name); }
  find(name: string) {
    const found = [...this.tree()].find(n => name.startsWith('.') ? n.hasClass(name.slice(1)) : n.tag === name);
    assert.ok(found, `missing ${name} in ${this.tag}`);
    return found;
  }
  animationEnd(target: DomNode, animationName: string) {
    assert.ok(this.onanimationend, 'expected a renderer animation listener');
    this.onanimationend({ target, animationName });
  }
}

const screen = Object.assign(new EventEmitter(), {
  getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
});
const windows: FakeWindow[] = [];
const native: FakeNotification[] = [];

class FakeWindow extends EventEmitter {
  options: BrowserWindowConstructorOptions;
  bounds: Rectangle;
  visible = false;
  destroyed = false;
  url = '';
  get html() { return decodeURIComponent(this.url.slice(this.url.indexOf(',') + 1)); }
  stack = Object.assign(new DomNode('main'), { id: 'stack' });
  outgoing = Object.assign(new DomNode('div'), { id: 'outgoing' });
  private world = createContext({
    Event, setTimeout, clearTimeout, setInterval, clearInterval,
    getComputedStyle: (node: DomNode) => node.style,
    document: {
      createElement: (tag: string) => new DomNode(tag),
      getElementById: (id: string) => [...this.stack.tree(), ...this.outgoing.tree()].find(n => n.id === id) ?? null,
    },
  });
  scripts: { world: number; code: string }[] = [];
  openLink!: () => unknown;
  webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: (handler: () => unknown) => { this.openLink = handler; },
    executeJavaScriptInIsolatedWorld: async (world: number, [{ code }]: { code: string }[]) => {
      this.scripts.push({ world, code });
      return runInContext(code, this.world);
    },
  });

  constructor(options: BrowserWindowConstructorOptions & Rectangle) {
    super();
    this.options = options;
    const { x, y, width, height } = options;
    this.bounds = { x, y, width, height };
    windows.push(this);
  }
  async loadURL(url: string) { this.url = url; }
  getBounds() { return this.bounds; }
  setBounds(bounds: Rectangle) { this.bounds = bounds; }
  isVisible() { return this.visible; }
  showInactive = mock.fn(() => { this.visible = true; });
  show = mock.fn(() => { this.visible = true; });
  focus = mock.fn();
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed'); }
}

class FakeNotification extends EventEmitter {
  options: NotificationConstructorOptions;
  constructor(options: NotificationConstructorOptions) { super(); this.options = options; }
  static isSupported() { return true; }
  show() { native.push(this); }
}

mock.module('electron', { namedExports: { BrowserWindow: FakeWindow, Notification: FakeNotification, screen } });
const { NotificationOverlay } = await import('../notificationOverlay.ts');

function setup(t: TestContext) {
  windows.length = native.length = 0;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const activate = t.mock.fn();
  const overlay = new NotificationOverlay({ mode: 'overlay', activate });
  t.after(() => overlay.dispose());
  return { overlay, activate };
}

test('overlay has no app bridge and sends literal title, body and tag only into a private world', async t => {
  const { overlay } = setup(t);
  const data = {
    title: '<sample-title>A & B</sample-title>',
    body: 'Line one\n<sample-body>"notes" \\ shelf</sample-body>',
    tag: '<sample-tag>R&D</sample-tag>',
  };
  overlay.show(data);
  await settle();
  const [win] = windows;
  const prefs = win.options.webPreferences!;
  assert.equal(prefs.preload, undefined);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.partition, 'flint-notifications');
  assert.deepEqual(win.openLink(), { action: 'deny' });
  const preventDefault = t.mock.fn();
  win.webContents.emit('will-navigate', { preventDefault });
  assert.equal(preventDefault.mock.callCount(), 1);
  assert.match(win.url, /^data:text\/html;charset=utf-8,/);
  assert.match(win.html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none';/);
  assert.doesNotMatch(win.html, /sample-(title|body|tag)/);
  assert.equal(win.scripts.length, 1);
  assert.ok(win.scripts[0].world > 999, 'not the main world or the Electron preload world');
  assert.doesNotMatch(win.scripts[0].code, /<\/?sample-/, 'escape literal markup in the serialized argument');
  for (const [selector, value] of [['h1', data.title], ['p', data.body], ['.tag', data.tag]]) {
    const node = win.stack.find(selector);
    assert.equal(node.textContent, value);
    assert.equal(node.children.length, 0);
  }
  assert.equal(native.length, 0);
});

test('preload burst and mounted burst keep the newest three in one non-activating window', async t => {
  const { overlay, activate } = setup(t);
  const show = (n: number) => overlay.show({ title: String(n) });
  for (let n = 1; n <= 5; n++) show(n);
  const [win] = windows;
  assert.equal(win.options.show, false);
  assert.equal(win.options.focusable, false);
  assert.equal(win.visible, false);
  await settle();
  const titles = (root: DomNode) => root.children.map(slot => slot.find('h1').textContent);
  assert.deepEqual(titles(win.stack), ['3', '4', '5']);
  for (let n = 6; n <= 9; n++) {
    show(n);
    assert.deepEqual(titles(win.stack), [n - 2, n - 1, n].map(String));
    assert.deepEqual(titles(win.outgoing), [String(n - 3)]);
  }
  await settle(); // Late retire replies must not remove a newer card.
  assert.deepEqual(titles(win.stack), ['7', '8', '9']);
  assert.equal(windows.length, 1);
  assert.equal(win.visible, true);
  assert.equal(win.showInactive.mock.callCount(), 1);
  assert.equal(win.show.mock.callCount(), 0);
  assert.equal(win.focus.mock.callCount(), 0);
  assert.equal(activate.mock.callCount(), 0);
  assert.equal(native.length, 0);
});

// No layout engine in the fake Electron. Feed animationend from the loaded
// page's meter duration and play-state; the actual renderer decides what leaves.
test('hover holds only that card and resumes its remaining meter time', async t => {
  const { overlay, activate } = setup(t);
  overlay.show({ title: 'Held' });
  overlay.show({ title: 'Running' });
  await settle();
  const [win] = windows;
  const rules = [...win.html.matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const rule = (selector: string) => rules.find(([, s]) => s.trim() === selector)?.[2] ?? '';
  const animation = /\banimation:\s*([\w-]+)\s+([\d.]+)(ms|s)\b/.exec(rule('.meter'));
  assert.ok(animation, 'rendered meter needs an expiry animation');
  const [, name, value, unit] = animation;
  const duration = Number(value) * (unit === 's' ? 1000 : 1);
  assert.ok(duration > 1);
  assert.ok(win.html.includes('@keyframes ' + name));
  const meters = win.stack.children.map(slot => {
    const card = slot.find('.card');
    return { card, meter: card.find('.meter'), remaining: duration };
  });
  const [held, running] = meters;
  const advance = async (ms: number, hovered?: DomNode) => {
    t.mock.timers.tick(ms);
    for (const state of meters) {
      const style = state.card === hovered ? rule('.card:hover .meter') : rule('.meter');
      if (/\banimation-play-state:\s*paused\s*(?:;|$)/.test(style) || state.remaining <= 0) continue;
      state.remaining -= ms;
      if (state.remaining <= 0) state.card.animationEnd(state.meter, name);
    }
    await settle();
  };
  await advance(duration - 1);
  assert.equal(running.card.hasClass('leaving'), false);
  await advance(duration * 2, held.card);
  assert.equal(held.card.hasClass('leaving'), false);
  assert.equal(running.card.hasClass('leaving'), true);
  running.card.animationEnd(running.card, 'depart');
  await settle();
  assert.deepEqual(win.stack.children.map(s => s.find('h1').textContent), ['Held']);
  assert.equal(win.visible, true);
  await advance(1);
  assert.equal(held.card.hasClass('leaving'), true);
  held.card.animationEnd(held.card, 'depart');
  await settle();
  assert.equal(win.visible, false);
  assert.equal(activate.mock.callCount(), 0);
  assert.equal(native.length, 0);
});

test('last dismissal removes the visible surface, pending shrink, watchdog and display listeners', async t => {
  const { overlay, activate } = setup(t);
  const delays = t.mock.method(globalThis, 'setTimeout').mock;
  const cancels = t.mock.method(globalThis, 'clearTimeout').mock;
  const intervals = t.mock.method(globalThis, 'setInterval').mock;
  const stops = t.mock.method(globalThis, 'clearInterval').mock;
  // No time elapses before the last dismissal: every handle must be explicitly cleared.
  const pending = () => [...delays.calls, ...intervals.calls].filter(({ result }) =>
    ![...cancels.calls, ...stops.calls].some(call => call.arguments[0] === result)).length;

  overlay.show({ title: 'First' });
  overlay.show({ title: 'Last' });
  assert.ok(pending() > 0, 'exercise a pending page-load watchdog');
  await settle();
  assert.equal(pending(), 0);
  const [win] = windows;
  const dismissFirst = async () => {
    const card = win.stack.children[0].find('.card');
    card.onclick!({ target: card.find('button') });
    card.animationEnd(card, 'depart');
    await settle();
  };
  await dismissFirst();
  assert.ok(pending() > 0, 'exercise a scheduled shrink while one card remains');
  assert.equal(win.stack.find('h1').textContent, 'Last');
  assert.equal(win.visible, true);
  await dismissFirst();
  assert.equal(win.stack.children.length, 0);
  assert.equal(win.visible, false);
  assert.equal(win.destroyed, true);
  assert.equal(pending(), 0);
  assert.deepEqual(screen.eventNames(), []);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(windows.length, 1);
  assert.equal(native.length, 0);
  assert.equal(activate.mock.callCount(), 0);
});

for (const fault of ['load timeout', 'renderer rejection'] as const) {
  test(`${fault} falls back exactly once per pending notice, without implicit activation`, async t => {
    const { overlay, activate } = setup(t);
    let finishLoad!: () => void;
    if (fault === 'load timeout') {
      t.mock.method(FakeWindow.prototype, 'loadURL', () => new Promise<void>(resolve => { finishLoad = resolve; }));
    }
    const first = { title: 'First', body: 'One' };
    const second = { title: 'Second', body: 'Two' };
    overlay.show(first);
    const [win] = windows;
    if (fault === 'renderer rejection') {
      await settle();
      assert.equal(win.stack.find('h1').textContent, first.title);
      t.mock.method(win.webContents, 'executeJavaScriptInIsolatedWorld', async () => { throw new Error('Renderer unavailable'); });
    }
    overlay.show(second);
    assert.equal(native.length, 0);
    if (fault === 'load timeout') {
      t.mock.timers.tick(5000);
      finishLoad(); // The stale success must not resurrect the failed window.
    }
    await settle();
    win.webContents.emit('render-process-gone');
    t.mock.timers.tick(60_000);
    await settle();
    assert.deepEqual(native.map(toast => toast.options), [first, second]);
    assert.equal(windows.length, 1);
    assert.equal(win.destroyed, true);
    assert.equal(win.visible, false);
    assert.equal(activate.mock.callCount(), 0);
    native[0].emit('click');
    native[0].emit('click');
    assert.equal(activate.mock.callCount(), 1);
  });
}
