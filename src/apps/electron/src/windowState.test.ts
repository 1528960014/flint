import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-winstate-'));
const mockDisplays = [
  { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
];

mock.module('electron', {
  namedExports: {
    app: {
      getPath: (name: string) => (name === 'userData' ? tempUserData : tempUserData),
    },
    screen: {
      getAllDisplays: () => mockDisplays,
    },
  },
});

const {
  attachWindowBoundsPersistence,
  DEFAULT_WINDOW_BOUNDS,
  isRectVisibleOnAnyDisplay,
  loadPersistedWindowBounds,
  parsePersistedWindowBounds,
} = await import('./windowState.ts');

class MockWindow extends EventEmitter {
  destroyed = false;
  maximized = false;
  minimized = false;
  fullscreen = false;
  bounds = { x: 120, y: 80, width: 1200, height: 800 };

  isDestroyed(): boolean {
    return this.destroyed;
  }
  isMaximized(): boolean {
    return this.maximized;
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  isFullScreen(): boolean {
    return this.fullscreen;
  }
  getBounds() {
    return { ...this.bounds };
  }
  getNormalBounds() {
    return { ...this.bounds };
  }
}

test('parsePersistedWindowBounds handles corrupt JSON, tiny dimensions, and off-screen reset', () => {
  assert.deepEqual(parsePersistedWindowBounds('{corrupt json'), DEFAULT_WINDOW_BOUNDS);
  assert.deepEqual(parsePersistedWindowBounds('null'), DEFAULT_WINDOW_BOUNDS);

  const tiny = parsePersistedWindowBounds(
    JSON.stringify({ x: 100, y: 100, width: 200, height: 100, maximized: true }),
    mockDisplays,
  );
  assert.deepEqual(tiny, {
    x: 100,
    y: 100,
    width: DEFAULT_WINDOW_BOUNDS.width,
    height: DEFAULT_WINDOW_BOUNDS.height,
    maximized: true,
  });

  // Off-screen coordinates reset x/y while keeping valid width/height/maximized
  const offscreen = parsePersistedWindowBounds(
    JSON.stringify({ x: 5000, y: 3000, width: 1100, height: 760, maximized: false }),
    mockDisplays,
  );
  assert.deepEqual(offscreen, { width: 1100, height: 760, maximized: false });

  // On-screen coordinates are preserved
  const onscreen = parsePersistedWindowBounds(
    JSON.stringify({ x: 100, y: 120, width: 1100, height: 760, maximized: true }),
    mockDisplays,
  );
  assert.deepEqual(onscreen, {
    x: 100,
    y: 120,
    width: 1100,
    height: 760,
    maximized: true,
  });

  assert.equal(
    isRectVisibleOnAnyDisplay({ x: -2000, y: 100, width: 800, height: 600 }, mockDisplays),
    false,
  );
});

test('loadPersistedWindowBounds reads valid file and falls back when missing or corrupt', () => {
  const file = path.join(tempUserData, 'missing-state.json');
  assert.deepEqual(loadPersistedWindowBounds(file), DEFAULT_WINDOW_BOUNDS);

  fs.writeFileSync(file, 'not-json', 'utf8');
  assert.deepEqual(loadPersistedWindowBounds(file), DEFAULT_WINDOW_BOUNDS);

  fs.writeFileSync(
    file,
    JSON.stringify({ x: 50, y: 60, width: 1024, height: 700, maximized: false }),
    'utf8',
  );
  assert.deepEqual(loadPersistedWindowBounds(file), {
    x: 50,
    y: 60,
    width: 1024,
    height: 700,
    maximized: false,
  });
});

test('attachWindowBoundsPersistence debounces async writes, clears timer on closed, flushes on close, and respects transient geometry', async () => {
  const stateFile = path.join(tempUserData, 'persist-test.json');
  const win = new MockWindow();
  let transient = false;

  const handle = attachWindowBoundsPersistence(win as unknown as Electron.BrowserWindow, {
    filePath: stateFile,
    debounceMs: 30,
    shouldPersist: () => !transient,
  });

  // Rapid resize events coalesce into one async write
  win.bounds = { x: 150, y: 120, width: 1000, height: 700 };
  win.emit('resize');
  win.bounds = { x: 160, y: 130, width: 1050, height: 720 };
  win.emit('move');

  await new Promise(resolve => setTimeout(resolve, 70));
  const written = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(written, {
    x: 160,
    y: 130,
    width: 1050,
    height: 720,
    maximized: false,
  });

  // Transient geometry skips persisting bounds
  transient = true;
  win.bounds = { x: 500, y: 300, width: 640, height: 500 };
  win.emit('resize');
  await new Promise(resolve => setTimeout(resolve, 60));
  const stillPrevious = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(stillPrevious.width, 1050);

  // Sync flush on close when not transient
  transient = false;
  win.bounds = { x: 200, y: 180, width: 1300, height: 820 };
  win.emit('close');
  const onCloseWritten = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(onCloseWritten.width, 1300);

  // Timer scheduled then cancelled by 'closed' must not overwrite
  const win2 = new MockWindow();
  const stateFile2 = path.join(tempUserData, 'closed-timer.json');
  attachWindowBoundsPersistence(win2 as unknown as Electron.BrowserWindow, {
    filePath: stateFile2,
    debounceMs: 40,
  });
  win2.emit('resize');
  win2.destroyed = true;
  win2.emit('closed');
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(fs.existsSync(stateFile2), false);

  handle.dispose();
});

test.after(() => {
  fs.rmSync(tempUserData, { recursive: true, force: true });
});
