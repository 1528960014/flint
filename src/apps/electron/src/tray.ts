import { app, Menu, nativeImage, Tray, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostEventEnvelope } from './protocol.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TRAY_MARK_ALL_READ_EVENT = 'tray://mark-all-read';
const WINDOWS_TRAY_BLUR_GRACE_MS = 350;

export interface TrayLocaleStrings {
  showApp: string;
  restartApp: string;
  quitApp: string;
  markAllRead: string;
  minimizeToTray: string;
  cancel: string;
  closePrompt: string;
  discardPrompt: string;
}

const STRINGS_ZH_CN: TrayLocaleStrings = {
  showApp: '显示主界面',
  restartApp: '重启应用',
  quitApp: '退出',
  markAllRead: '全部标为已读',
  minimizeToTray: '最小化到托盘',
  cancel: '取消',
  closePrompt: '退出Flint，还是最小化到托盘继续运行？',
  discardPrompt: '有尚未保存的更改。放弃更改并退出Flint？',
};

const STRINGS_ZH_TW: TrayLocaleStrings = {
  showApp: '顯示主介面',
  restartApp: '重啟應用',
  quitApp: '退出',
  markAllRead: '全部標為已讀',
  minimizeToTray: '最小化至系統匣',
  cancel: '取消',
  closePrompt: '結束Flint，還是最小化至系統匣繼續執行？',
  discardPrompt: '有尚未儲存的變更。放棄變更並結束Flint？',
};

const STRINGS_EN_US: TrayLocaleStrings = {
  showApp: 'Show main window',
  restartApp: 'Restart application',
  quitApp: 'Quit',
  markAllRead: 'Mark all as read',
  minimizeToTray: 'Minimize to Tray',
  cancel: 'Cancel',
  closePrompt: 'Quit Flint or keep it running in the system tray?',
  discardPrompt: 'There are unsaved changes. Discard them and quit Flint?',
};

export function resolveTrayStrings(locale?: string | null): TrayLocaleStrings {
  const normalized = (locale ?? '').trim().toLowerCase();
  if (
    normalized === 'zh-tw' ||
    normalized === 'zh-hk' ||
    normalized === 'zh-mo' ||
    normalized.startsWith('zh-hant')
  ) {
    return STRINGS_ZH_TW;
  }
  if (normalized === 'en' || normalized.startsWith('en-')) {
    return STRINGS_EN_US;
  }
  return STRINGS_ZH_CN;
}

export interface FlintTrayController {
  setUnreadCount(count: number): void;
  getUnreadCount(): number;
  setLocale(locale: string): void;
  getLocale(): string;
  destroy(): void;
}

export function normalizeUnreadCount(count: number): number {
  return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
}

function resolveTrayIconPath(): string | null {
  const candidates = [
    ...(process.resourcesPath
      ? [
          path.join(
            process.resourcesPath,
            'icons',
            'hicolor',
            '32x32',
            'apps',
            'openbitfun-desktop.png',
          ),
          path.join(process.resourcesPath, 'icons', 'openbitfun-app-icon.png'),
          path.join(process.resourcesPath, 'icons', 'openbitfun-app-icon.ico'),
        ]
      : []),
    path.resolve(
      __dirname,
      '..',
      '..',
      'desktop',
      'icons',
      'hicolor',
      '32x32',
      'apps',
      'openbitfun-desktop.png',
    ),
    path.resolve(__dirname, '..', '..', 'desktop', 'icons', 'openbitfun-app-icon.png'),
    path.resolve(__dirname, '..', '..', 'desktop', 'icons', 'openbitfun-app-icon.ico'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function createFlintTray(options: {
  getMainWindow: () => BrowserWindow | null;
  broadcastHostEvent: (envelope: HostEventEnvelope) => void;
  onRestart?: () => void;
  onQuit?: () => void;
  locale?: string;
  platform?: NodeJS.Platform;
  iconPath?: string | null;
}): FlintTrayController | null {
  const iconPath = options.iconPath !== undefined ? options.iconPath : resolveTrayIconPath();
  const icon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  if (icon.isEmpty()) {
    return null;
  }

  const platform = options.platform ?? process.platform;
  const tray = new Tray(icon.resize({ width: 16, height: 16 }));
  let unreadCount = 0;
  let currentLocale = options.locale?.trim() || 'zh-CN';
  let lastMainWindowBlurAt = 0;
  let trackedBlurWindow: BrowserWindow | null = null;

  const onWindowBlur = (): void => {
    lastMainWindowBlurAt = Date.now();
  };

  const detachBlurTracker = (): void => {
    if (trackedBlurWindow && typeof trackedBlurWindow.removeListener === 'function') {
      trackedBlurWindow.removeListener('blur', onWindowBlur);
    }
    trackedBlurWindow = null;
  };

  const ensureBlurTracker = (win: BrowserWindow | null): void => {
    if (win === trackedBlurWindow) return;
    detachBlurTracker();
    if (win && !win.isDestroyed() && typeof win.on === 'function') {
      trackedBlurWindow = win;
      win.on('blur', onWindowBlur);
    }
  };

  ensureBlurTracker(options.getMainWindow());

  const showMainWindow = (): void => {
    const win = options.getMainWindow();
    if (!win || win.isDestroyed()) return;
    ensureBlurTracker(win);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };

  const toggleMainWindow = (): void => {
    const win = options.getMainWindow();
    if (!win || win.isDestroyed()) return;
    ensureBlurTracker(win);
    if (win.isMinimized()) {
      showMainWindow();
      return;
    }
    const visible = typeof win.isVisible === 'function' ? win.isVisible() : false;
    const focused = typeof win.isFocused === 'function' ? win.isFocused() : false;
    const blurredJustBeforeClick =
      lastMainWindowBlurAt > 0 && Date.now() - lastMainWindowBlurAt < WINDOWS_TRAY_BLUR_GRACE_MS;
    if (visible && (focused || blurredJustBeforeClick)) {
      if (typeof win.hide === 'function') {
        win.hide();
      }
      return;
    }
    showMainWindow();
  };

  const handleRestart = (): void => {
    if (options.onRestart) {
      options.onRestart();
      return;
    }
    app.relaunch();
    app.exit(0);
  };

  const handleQuit = (): void => {
    if (options.onQuit) {
      options.onQuit();
      return;
    }
    app.quit();
  };

  const rebuildMenu = (): void => {
    const strings = resolveTrayStrings(currentLocale);
    const labelSuffix = unreadCount > 0 ? ` (${unreadCount})` : '';
    tray.setToolTip(`Flint${labelSuffix}`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: `${strings.markAllRead}${labelSuffix}`,
          enabled: unreadCount > 0,
          click: () =>
            options.broadcastHostEvent({ event: TRAY_MARK_ALL_READ_EVENT, payload: null }),
        },
        { type: 'separator' },
        { label: strings.showApp, click: showMainWindow },
        { type: 'separator' },
        { label: strings.restartApp, click: handleRestart },
        { label: strings.quitApp, click: handleQuit },
      ]),
    );
  };

  tray.on('click', () => {
    if (platform === 'darwin') {
      showMainWindow();
    } else {
      toggleMainWindow();
    }
  });
  tray.on('double-click', showMainWindow);
  rebuildMenu();

  return {
    setUnreadCount(count: number): void {
      const normalized = normalizeUnreadCount(count);
      if (normalized === unreadCount) return;
      unreadCount = normalized;
      rebuildMenu();
    },
    getUnreadCount(): number {
      return unreadCount;
    },
    setLocale(locale: string): void {
      const next = locale.trim() || 'zh-CN';
      if (next === currentLocale) return;
      currentLocale = next;
      rebuildMenu();
    },
    getLocale(): string {
      return currentLocale;
    },
    destroy(): void {
      detachBlurTracker();
      if (!tray.isDestroyed()) {
        tray.destroy();
      }
    },
  };
}
