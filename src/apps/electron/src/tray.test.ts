import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock } from 'node:test';
import type { HostEventEnvelope } from './protocol.ts';

interface MenuItemLike {
  label?: string;
  enabled?: boolean;
  type?: string;
  click?: () => void;
}

class MockTray extends EventEmitter {
  static lastInstance: MockTray | null = null;
  destroyed = false;
  tooltips: string[] = [];
  menus: MenuItemLike[][] = [];

  constructor(_icon: unknown) {
    super();
    MockTray.lastInstance = this;
  }

  setToolTip(tip: string): void {
    this.tooltips.push(tip);
  }

  setContextMenu(menu: MenuItemLike[]): void {
    this.menus.push(menu);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

let quitCalled = 0;
let relaunchCalled = 0;
let exitCalled = 0;

mock.module('electron', {
  namedExports: {
    app: {
      quit: () => {
        quitCalled += 1;
      },
      relaunch: () => {
        relaunchCalled += 1;
      },
      exit: () => {
        exitCalled += 1;
      },
    },
    Menu: {
      buildFromTemplate: (items: MenuItemLike[]) => items,
    },
    nativeImage: {
      createEmpty: () => ({
        isEmpty: () => true,
        resize: () => ({}),
      }),
      createFromPath: (p: string) => ({
        isEmpty: () => !p || p === 'empty',
        resize: () => ({ path: p }),
      }),
    },
    Tray: MockTray,
  },
});

const { createFlintTray, normalizeUnreadCount, resolveTrayStrings } = await import('./tray.ts');

test('normalizeUnreadCount clamps negatives, floats, and non-finite numbers', () => {
  assert.equal(normalizeUnreadCount(0), 0);
  assert.equal(normalizeUnreadCount(5), 5);
  assert.equal(normalizeUnreadCount(3.9), 3);
  assert.equal(normalizeUnreadCount(-4), 0);
  assert.equal(normalizeUnreadCount(Number.NaN), 0);
  assert.equal(normalizeUnreadCount(Number.POSITIVE_INFINITY), 0);
});

test('resolveTrayStrings returns localized labels for zh-CN, zh-TW, and en-US', () => {
  assert.equal(resolveTrayStrings('zh-CN').restartApp, '重启应用');
  assert.equal(resolveTrayStrings('zh-TW').restartApp, '重啟應用');
  assert.equal(resolveTrayStrings('zh-HK').showApp, '顯示主介面');
  assert.equal(resolveTrayStrings('en-US').restartApp, 'Restart application');
  assert.equal(resolveTrayStrings('en-GB').quitApp, 'Quit');
});

test('createFlintTray returns null when icon is missing or empty', () => {
  const controller = createFlintTray({
    getMainWindow: () => null,
    broadcastHostEvent: () => {},
    iconPath: null,
  });
  assert.equal(controller, null);
});

test('createFlintTray manages localized menu, setUnreadCount, Restart, Quit, and Windows/Linux left-click toggle', () => {
  MockTray.lastInstance = null;
  quitCalled = 0;
  relaunchCalled = 0;
  exitCalled = 0;
  const events: HostEventEnvelope[] = [];
  let shown = 0;
  let focused = 0;
  let hidden = 0;
  let visible = true;
  let isFocused = true;
  const fakeMainWindow = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isVisible: () => visible,
    isFocused: () => isFocused,
    restore: () => {},
    show: () => {
      visible = true;
      shown += 1;
    },
    focus: () => {
      isFocused = true;
      focused += 1;
    },
    hide: () => {
      visible = false;
      isFocused = false;
      hidden += 1;
    },
  } as unknown as Electron.BrowserWindow;

  const controller = createFlintTray({
    getMainWindow: () => fakeMainWindow,
    broadcastHostEvent: env => events.push(env),
    iconPath: '/mock/tray-icon.png',
    locale: 'en-US',
    platform: 'win32',
  });
  assert.ok(controller);
  const tray = MockTray.lastInstance!;
  assert.equal(tray.tooltips[0], 'Flint');
  assert.equal(tray.menus[0].find(i => i.label?.startsWith('Mark all as read'))?.enabled, false);

  // Setting same value (0) does not trigger redundant rebuild
  controller.setUnreadCount(0);
  assert.equal(tray.tooltips.length, 1);

  // Setting positive value updates tooltip & enables Mark all as read
  controller.setUnreadCount(4.7);
  assert.equal(controller.getUnreadCount(), 4);
  assert.equal(tray.tooltips.at(-1), 'Flint (4)');
  const markAllRead = tray.menus.at(-1)?.find(i => i.label === 'Mark all as read (4)');
  assert.equal(markAllRead?.enabled, true);

  markAllRead?.click?.();
  assert.deepEqual(events, [{ event: 'tray://mark-all-read', payload: null }]);

  // Switching locale updates labels dynamically
  controller.setLocale('zh-CN');
  assert.equal(controller.getLocale(), 'zh-CN');
  assert.ok(tray.menus.at(-1)?.some(i => i.label === '全部标为已读 (4)'));
  assert.ok(tray.menus.at(-1)?.some(i => i.label === '重启应用'));

  // Negative value resets to 0
  controller.setUnreadCount(-2);
  assert.equal(controller.getUnreadCount(), 0);
  assert.equal(tray.tooltips.at(-1), 'Flint');

  // Left-click on Windows toggles: visible & focused -> hide, then hidden -> show & focus
  tray.emit('click');
  assert.equal(hidden, 1);
  assert.equal(visible, false);

  tray.emit('click');
  assert.equal(shown, 1);
  assert.equal(focused, 1);
  assert.equal(visible, true);

  // Restart menu item triggers relaunch + exit
  const restartItem = tray.menus.at(-1)?.find(i => i.label === '重启应用');
  restartItem?.click?.();
  assert.equal(relaunchCalled, 1);
  assert.equal(exitCalled, 1);

  // Quit menu item triggers app.quit()
  const quitItem = tray.menus.at(-1)?.find(i => i.label === '退出');
  quitItem?.click?.();
  assert.equal(quitCalled, 1);

  controller.destroy();
  assert.equal(tray.isDestroyed(), true);
});
