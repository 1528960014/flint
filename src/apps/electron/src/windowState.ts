import { app, screen, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

export interface PersistedWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

const DEFAULT_BOUNDS: PersistedWindowBounds = {
  width: 1360,
  height: 880,
};

function stateFilePath(): string {
  return path.join(app.getPath('userData'), 'flint-window-state.json');
}

function isRectVisibleOnAnyDisplay(bounds: PersistedWindowBounds): boolean {
  if (typeof bounds.x !== 'number' || typeof bounds.y !== 'number') {
    return true;
  }
  const displays = screen.getAllDisplays();
  return displays.some(display => {
    const area = display.workArea;
    return (
      bounds.x! + bounds.width > area.x + 80 &&
      bounds.x! < area.x + area.width - 80 &&
      bounds.y! + bounds.height > area.y + 80 &&
      bounds.y! < area.y + area.height - 80
    );
  });
}

export function loadPersistedWindowBounds(): PersistedWindowBounds {
  try {
    const raw = fs.readFileSync(stateFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedWindowBounds>;
    const width = typeof parsed.width === 'number' && parsed.width >= 640 ? parsed.width : DEFAULT_BOUNDS.width;
    const height = typeof parsed.height === 'number' && parsed.height >= 480 ? parsed.height : DEFAULT_BOUNDS.height;
    const candidate: PersistedWindowBounds = {
      width,
      height,
      ...(typeof parsed.x === 'number' ? { x: parsed.x } : {}),
      ...(typeof parsed.y === 'number' ? { y: parsed.y } : {}),
      maximized: Boolean(parsed.maximized),
    };
    if (!isRectVisibleOnAnyDisplay(candidate)) {
      return { width, height, maximized: candidate.maximized };
    }
    return candidate;
  } catch {
    return { ...DEFAULT_BOUNDS };
  }
}

export function attachWindowBoundsPersistence(win: BrowserWindow): void {
  let saveTimer: NodeJS.Timeout | null = null;
  let lastNormalBounds = win.getNormalBounds();

  const flush = (): void => {
    if (win.isDestroyed()) return;
    if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) {
      lastNormalBounds = win.getBounds();
    }
    const payload: PersistedWindowBounds = {
      x: lastNormalBounds.x,
      y: lastNormalBounds.y,
      width: lastNormalBounds.width,
      height: lastNormalBounds.height,
      maximized: win.isMaximized(),
    };
    try {
      fs.mkdirSync(path.dirname(stateFilePath()), { recursive: true });
      fs.writeFileSync(stateFilePath(), JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // Non-fatal if userData is temporarily unwritable.
    }
  };

  const scheduleFlush = (): void => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      flush();
    }, 250);
  };

  win.on('resize', scheduleFlush);
  win.on('move', scheduleFlush);
  win.on('maximize', scheduleFlush);
  win.on('unmaximize', scheduleFlush);
  win.on('close', () => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    flush();
  });
}
