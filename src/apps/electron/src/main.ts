import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  screen,
  shell,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from 'electron';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FlintDaemonClient } from './daemonClient';
import { IPC_CHANNELS, type HostEventEnvelope } from './protocol';
import { createFlintTray, type FlintTrayController } from './tray';
import { attachWindowBoundsPersistence, loadPersistedWindowBounds } from './windowState';

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

let mainWindow: BrowserWindow | null = null;
let trayController: FlintTrayController | null = null;
const windowsByLabel = new Map<string, BrowserWindow>();

function broadcastHostEvent(envelope: HostEventEnvelope): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.TRANSPORT_EVENT, envelope);
    }
  }
}

function sendHostEventTo(target: string, envelope: HostEventEnvelope): void {
  const win = windowsByLabel.get(target);
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC_CHANNELS.TRANSPORT_EVENT, envelope);
    return;
  }
  broadcastHostEvent(envelope);
}

const daemonClient = new FlintDaemonClient({
  onHostEvent: envelope => broadcastHostEvent(envelope),
  onLog: (level, message) => {
    if (level === 'error') {
      console.error(message);
    } else if (level === 'warn') {
      console.warn(message);
    } else {
      console.log(message);
    }
  },
});

interface OpenDialogPayload {
  title?: string;
  defaultPath?: string;
  directory?: boolean;
  multiple?: boolean;
  canCreateDirectories?: boolean;
  filters?: Array<{ name: string; extensions: string[] }>;
}

interface SaveDialogPayload {
  title?: string;
  defaultPath?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
}

interface MessageDialogPayload {
  title?: string;
  kind?: 'info' | 'warning' | 'error';
  okLabel?: string;
}

function resolveSenderWindow(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
}

function registerIpcHandlers(): void {
  ipcMain.handle(
    IPC_CHANNELS.TRANSPORT_INVOKE,
    async (_event, command: string, args?: Record<string, unknown>) => {
      return daemonClient.invoke(command, args);
    },
  );

  ipcMain.handle(IPC_CHANNELS.TRANSPORT_EMIT, (_event, eventName: string, payload?: unknown) => {
    broadcastHostEvent({ event: eventName, payload });
  });

  ipcMain.handle(
    IPC_CHANNELS.TRANSPORT_EMIT_TO,
    (_event, target: string, eventName: string, payload?: unknown) => {
      sendHostEventTo(target, { event: eventName, payload });
    },
  );

  ipcMain.handle(IPC_CHANNELS.DIALOG_OPEN, async (event, options?: OpenDialogPayload) => {
    const win = resolveSenderWindow(event);
    const properties: NonNullable<OpenDialogOptions['properties']> = [];
    properties.push(options?.directory ? 'openDirectory' : 'openFile');
    if (options?.multiple) properties.push('multiSelections');
    if (options?.canCreateDirectories) properties.push('createDirectory');

    const dialogOptions: OpenDialogOptions = {
      title: options?.title,
      defaultPath: options?.defaultPath,
      filters: options?.filters,
      properties,
    };

    const result = win
      ? await dialog.showOpenDialog(win, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }
    return options?.multiple ? result.filePaths : result.filePaths[0];
  });

  ipcMain.handle(IPC_CHANNELS.DIALOG_SAVE, async (event, options?: SaveDialogPayload) => {
    const win = resolveSenderWindow(event);
    const dialogOptions: SaveDialogOptions = {
      title: options?.title,
      defaultPath: options?.defaultPath,
      filters: options?.filters,
    };
    const result = win
      ? await dialog.showSaveDialog(win, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions);
    return result.canceled ? null : (result.filePath ?? null);
  });

  ipcMain.handle(
    IPC_CHANNELS.DIALOG_MESSAGE,
    async (event, message: string, options?: MessageDialogPayload) => {
      const win = resolveSenderWindow(event);
      const boxOptions = {
        type: options?.kind ?? 'info',
        title: options?.title ?? 'Flint',
        message,
        buttons: [options?.okLabel ?? 'OK'],
      } as const;
      if (win) {
        await dialog.showMessageBox(win, boxOptions);
      } else {
        await dialog.showMessageBox(boxOptions);
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.PATH_HOME_DIR, () => os.homedir());
  ipcMain.handle(IPC_CHANNELS.PATH_DOWNLOAD_DIR, () => app.getPath('downloads'));
  ipcMain.handle(IPC_CHANNELS.PATH_APP_DATA_DIR, () => app.getPath('userData'));
  ipcMain.handle(IPC_CHANNELS.PATH_JOIN, (_event, parts: string[]) => path.join(...parts));

  ipcMain.handle(IPC_CHANNELS.OPENER_OPEN_URL, async (_event, url: string) => {
    const parsed = new URL(url);
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
      throw new Error(`Blocked external URL protocol: ${parsed.protocol}`);
    }
    await shell.openExternal(url);
  });

  ipcMain.handle(IPC_CHANNELS.OPENER_OPEN_PATH, async (_event, targetPath: string) => {
    const errorMessage = await shell.openPath(targetPath);
    if (errorMessage) {
      throw new Error(errorMessage);
    }
  });

  ipcMain.handle(IPC_CHANNELS.FS_READ_FILE, async (_event, targetPath: string) => {
    return fs.readFile(targetPath);
  });

  ipcMain.handle(IPC_CHANNELS.FS_WRITE_FILE, async (_event, targetPath: string, data: Uint8Array) => {
    await fs.writeFile(targetPath, Buffer.from(data));
  });

  ipcMain.handle(IPC_CHANNELS.FS_WRITE_TEXT_FILE, async (_event, targetPath: string, content: string) => {
    await fs.writeFile(targetPath, content, 'utf8');
  });

  ipcMain.handle(IPC_CHANNELS.FS_EXISTS, async (_event, targetPath: string) => {
    try {
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.FS_MKDIR,
    async (_event, targetPath: string, options?: { recursive?: boolean }) => {
      await fs.mkdir(targetPath, { recursive: options?.recursive ?? false });
    },
  );

  ipcMain.handle(IPC_CHANNELS.FS_READ_DIR, async (_event, targetPath: string) => {
    const entries = await fs.readdir(targetPath, { withFileTypes: true });
    return Promise.all(
      entries.map(async entry => {
        const fullPath = path.join(targetPath, entry.name);
        let size: number | undefined;
        let mtimeMs: number | undefined;
        let isSymlink = entry.isSymbolicLink();
        try {
          const stat = await fs.lstat(fullPath);
          isSymlink = stat.isSymbolicLink();
          size = stat.size;
          mtimeMs = stat.mtimeMs;
        } catch {
          // Ignore stat failures for transient entries.
        }
        return {
          name: entry.name,
          isFile: entry.isFile(),
          isDirectory: entry.isDirectory(),
          isSymlink,
          size,
          mtimeMs,
        };
      }),
    );
  });

  ipcMain.handle(IPC_CHANNELS.CLIPBOARD_READ_TEXT, () => clipboard.readText());
  ipcMain.handle(IPC_CHANNELS.CLIPBOARD_WRITE_TEXT, (_event, text: string) => {
    clipboard.writeText(text);
  });

  ipcMain.handle(IPC_CHANNELS.WINDOW_SHOW, event => {
    resolveSenderWindow(event)?.show();
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_SET_FOCUS, event => {
    resolveSenderWindow(event)?.focus();
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_MINIMIZE, event => {
    resolveSenderWindow(event)?.minimize();
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_MAXIMIZE, event => {
    resolveSenderWindow(event)?.maximize();
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_UNMAXIMIZE, event => {
    resolveSenderWindow(event)?.unmaximize();
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_TOGGLE_MAXIMIZE, event => {
    const win = resolveSenderWindow(event);
    if (!win) return;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_CLOSE, event => {
    resolveSenderWindow(event)?.close();
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_VISIBLE, event => {
    return resolveSenderWindow(event)?.isVisible() ?? false;
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_MINIMIZED, event => {
    return resolveSenderWindow(event)?.isMinimized() ?? false;
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_MAXIMIZED, event => {
    return resolveSenderWindow(event)?.isMaximized() ?? false;
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_IS_FULLSCREEN, event => {
    return resolveSenderWindow(event)?.isFullScreen() ?? false;
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_SCALE_FACTOR, event => {
    const win = resolveSenderWindow(event);
    if (!win) return 1;
    return screen.getDisplayMatching(win.getBounds()).scaleFactor || 1;
  });
  ipcMain.handle(IPC_CHANNELS.WINDOW_SET_ZOOM, (event, factor: number) => {
    event.sender.setZoomFactor(factor);
  });

  ipcMain.on(IPC_CHANNELS.LOG_FORWARD, (_event, level: string, message: string) => {
    if (level === 'error') {
      console.error(`[renderer] ${message}`);
    } else if (level === 'warn') {
      console.warn(`[renderer] ${message}`);
    } else {
      console.log(`[renderer:${level}] ${message}`);
    }
  });
}

function createMainWindow(): BrowserWindow {
  const isMac = process.platform === 'darwin';
  const persisted = loadPersistedWindowBounds();
  const win = new BrowserWindow({
    ...(persisted.x !== undefined ? { x: persisted.x } : {}),
    ...(persisted.y !== undefined ? { y: persisted.y } : {}),
    width: persisted.width,
    height: persisted.height,
    minWidth: 960,
    minHeight: 620,
    show: false,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac ? { trafficLightPosition: { x: 14, y: 14 }, vibrancy: 'sidebar' as const } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  windowsByLabel.set('main', win);
  attachWindowBoundsPersistence(win);

  win.once('ready-to-show', () => {
    if (persisted.maximized) {
      win.maximize();
    }
    win.show();
  });

  win.on('resize', () => {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.WINDOW_EVENT_RESIZED);
    }
  });
  win.on('focus', () => {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.WINDOW_EVENT_FOCUS, true);
    }
  });
  win.on('blur', () => {
    if (!win.isDestroyed()) {
      win.webContents.send(IPC_CHANNELS.WINDOW_EVENT_FOCUS, false);
    }
  });
  win.on('closed', () => {
    windowsByLabel.delete('main');
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  const devUrl = process.env.FLINT_RENDERER_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    const distIndex = path.resolve(__dirname, '..', '..', '..', '..', 'dist', 'index.html');
    void win.loadFile(distIndex);
  }

  return win;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  void app.whenReady().then(() => {
    registerIpcHandlers();
    daemonClient.start();
    mainWindow = createMainWindow();
    trayController = createFlintTray({
      getMainWindow: () => mainWindow,
      broadcastHostEvent,
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      }
    });
  });

  app.on('before-quit', () => {
    trayController?.destroy();
    trayController = null;
    daemonClient.stop();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
