import { app, screen, type BrowserWindow } from 'electron';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

export interface PersistedWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface DisplayWorkAreaLike {
  workArea: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface WindowBoundsPersistenceOptions {
  /** Returns false while transient geometry (e.g. login/onboarding modal) is active. */
  shouldPersist?: () => boolean;
  /** Override state file path (primarily for unit tests). */
  filePath?: string;
  /** Debounce interval in ms (default 250). */
  debounceMs?: number;
}

export interface WindowBoundsPersistenceHandle {
  flushAsync(): Promise<void>;
  dispose(): void;
}

export const DEFAULT_WINDOW_BOUNDS: PersistedWindowBounds = {
  width: 1200,
  height: 800,
};

function stateFilePath(): string {
  return path.join(app.getPath('userData'), 'flint-window-state.json');
}

export function isRectVisibleOnAnyDisplay(
  bounds: PersistedWindowBounds,
  displays: readonly DisplayWorkAreaLike[] = screen.getAllDisplays(),
): boolean {
  if (typeof bounds.x !== 'number' || typeof bounds.y !== 'number') {
    return true;
  }
  if (!Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)) {
    return false;
  }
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

export function parsePersistedWindowBounds(
  raw: string,
  displays?: readonly DisplayWorkAreaLike[],
): PersistedWindowBounds {
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedWindowBounds> | null;
    if (!parsed || typeof parsed !== 'object') {
      return { ...DEFAULT_WINDOW_BOUNDS };
    }
    const width =
      typeof parsed.width === 'number' && Number.isFinite(parsed.width) && parsed.width >= 640
        ? Math.round(parsed.width)
        : DEFAULT_WINDOW_BOUNDS.width;
    const height =
      typeof parsed.height === 'number' && Number.isFinite(parsed.height) && parsed.height >= 480
        ? Math.round(parsed.height)
        : DEFAULT_WINDOW_BOUNDS.height;
    const candidate: PersistedWindowBounds = {
      width,
      height,
      ...(typeof parsed.x === 'number' && Number.isFinite(parsed.x) ? { x: Math.round(parsed.x) } : {}),
      ...(typeof parsed.y === 'number' && Number.isFinite(parsed.y) ? { y: Math.round(parsed.y) } : {}),
      maximized: Boolean(parsed.maximized),
    };
    if (!isRectVisibleOnAnyDisplay(candidate, displays)) {
      return { width, height, maximized: candidate.maximized };
    }
    return candidate;
  } catch {
    return { ...DEFAULT_WINDOW_BOUNDS };
  }
}

export function loadPersistedWindowBounds(filePath?: string): PersistedWindowBounds {
  try {
    const raw = fs.readFileSync(filePath ?? stateFilePath(), 'utf8');
    return parsePersistedWindowBounds(raw);
  } catch {
    return { ...DEFAULT_WINDOW_BOUNDS };
  }
}

export function attachWindowBoundsPersistence(
  win: BrowserWindow,
  options?: WindowBoundsPersistenceOptions,
): WindowBoundsPersistenceHandle {
  let saveTimer: NodeJS.Timeout | null = null;
  let lastNormalBounds = win.getNormalBounds();
  let disposed = false;
  let writeGeneration = 0;
  let writeChain: Promise<void> = Promise.resolve();

  const resolveTargetPath = (): string => options?.filePath ?? stateFilePath();
  const canPersist = (): boolean => (options?.shouldPersist ? options.shouldPersist() : true);

  const collectPayload = (): PersistedWindowBounds | null => {
    if (disposed || win.isDestroyed() || !canPersist()) {
      return null;
    }
    if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) {
      lastNormalBounds = win.getBounds();
    }
    return {
      x: lastNormalBounds.x,
      y: lastNormalBounds.y,
      width: lastNormalBounds.width,
      height: lastNormalBounds.height,
      maximized: win.isMaximized(),
    };
  };

  const clearTimer = (): void => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  };

  const flushAsync = (): Promise<void> => {
    const payload = collectPayload();
    if (!payload) {
      return writeChain;
    }
    const targetPath = resolveTargetPath();
    const generation = ++writeGeneration;
    writeChain = writeChain.then(async () => {
      if (generation !== writeGeneration) {
        return;
      }
      try {
        await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
        await fsPromises.writeFile(targetPath, JSON.stringify(payload, null, 2), 'utf8');
      } catch {
        // Non-fatal if userData is temporarily unwritable.
      }
    });
    return writeChain;
  };

  const flushSync = (): void => {
    const payload = collectPayload();
    if (!payload) {
      return;
    }
    const targetPath = resolveTargetPath();
    writeGeneration += 1;
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // Non-fatal if userData is temporarily unwritable.
    }
  };

  const scheduleFlush = (): void => {
    if (disposed || win.isDestroyed() || !canPersist()) {
      return;
    }
    clearTimer();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flushAsync();
    }, options?.debounceMs ?? 250);
  };

  const onClose = (): void => {
    clearTimer();
    flushSync();
  };

  const onClosed = (): void => {
    disposed = true;
    clearTimer();
  };

  win.on('resize', scheduleFlush);
  win.on('move', scheduleFlush);
  win.on('maximize', scheduleFlush);
  win.on('unmaximize', scheduleFlush);
  win.on('close', onClose);
  win.on('closed', onClosed);

  return {
    flushAsync,
    dispose: () => {
      disposed = true;
      clearTimer();
      win.removeListener('resize', scheduleFlush);
      win.removeListener('move', scheduleFlush);
      win.removeListener('maximize', scheduleFlush);
      win.removeListener('unmaximize', scheduleFlush);
      win.removeListener('close', onClose);
      win.removeListener('closed', onClosed);
    },
  };
}
