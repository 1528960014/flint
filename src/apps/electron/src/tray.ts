import { app, Menu, nativeImage, Tray, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { HostEventEnvelope } from './protocol';

const TRAY_MARK_ALL_READ_EVENT = 'tray://mark-all-read';

export interface FlintTrayController {
  setUnreadCount(count: number): void;
  destroy(): void;
}

function resolveTrayIconPath(): string | null {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'desktop', 'icons', '32x32.png'),
    path.resolve(__dirname, '..', '..', 'desktop', 'icons', 'icon.png'),
    path.resolve(process.resourcesPath ?? '', 'icons', '32x32.png'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function createFlintTray(options: {
  getMainWindow: () => BrowserWindow | null;
  broadcastHostEvent: (envelope: HostEventEnvelope) => void;
}): FlintTrayController | null {
  const iconPath = resolveTrayIconPath();
  const icon = iconPath ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  if (icon.isEmpty()) {
    return null;
  }

  const tray = new Tray(icon.resize({ width: 16, height: 16 }));
  let unreadCount = 0;

  const showMainWindow = (): void => {
    const win = options.getMainWindow();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };

  const rebuildMenu = (): void => {
    const labelSuffix = unreadCount > 0 ? ` (${unreadCount})` : '';
    tray.setToolTip(`Flint${labelSuffix}`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Show Flint', click: showMainWindow },
        {
          label: `Mark All Read${labelSuffix}`,
          enabled: unreadCount > 0,
          click: () => options.broadcastHostEvent({ event: TRAY_MARK_ALL_READ_EVENT, payload: null }),
        },
        { type: 'separator' },
        { label: 'Quit Flint', click: () => app.quit() },
      ]),
    );
  };

  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);
  rebuildMenu();

  return {
    setUnreadCount(count: number): void {
      const normalized = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
      if (normalized === unreadCount) return;
      unreadCount = normalized;
      rebuildMenu();
    },
    destroy(): void {
      if (!tray.isDestroyed()) {
        tray.destroy();
      }
    },
  };
}
