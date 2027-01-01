import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import test, { mock } from 'node:test';
import {
  buildDaemonSpawnEnv,
  FlintDaemonClient,
  DaemonRpcError,
  resolveBundledDshProfileDir,
  resolveBundledFlashgrepBin,
} from './daemonClient.ts';
import { IPC_CHANNELS } from './protocol.ts';
let nextPowerSaveId = 0;
const activePowerSaveIds = new Set<number>();
const clipboardWrittenImages: Buffer[] = [];
const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
let mockCursorScreenPoint = { x: 200, y: 200 };
let mockDisplayFrequencyHz: number | undefined = 60;
mock.module('electron', {
  namedExports: {
    app: {
      setName: () => {},
      setAppUserModelId: () => {},
      getPath: () => '',
      quit: () => {},
      relaunch: () => {},
      exit: () => {},
      setLoginItemSettings: () => {},
    },
    BrowserWindow: class {},
    clipboard: {
      writeImage: (image: { toPNG?: () => Buffer }) => {
        if (typeof image?.toPNG === 'function') {
          clipboardWrittenImages.push(image.toPNG());
        }
      },
    },
    dialog: {},
    ipcMain: { handle: (channel: string, cb: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => handlers.set(channel, cb), on: () => {} },
    contextBridge: {},
    ipcRenderer: {},
    webUtils: {},
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
    nativeImage: {
      createFromBuffer: (buffer: Buffer) => ({
        isEmpty: () => buffer.length === 0,
        toPNG: () => buffer,
      }),
    },
    nativeTheme: { shouldUseDarkColors: false },
    Notification: { isSupported: () => false },
    powerSaveBlocker: {
      isStarted: (id: number) => activePowerSaveIds.has(id),
      start: () => {
        const id = ++nextPowerSaveId;
        activePowerSaveIds.add(id);
        return id;
      },
      stop: (id: number) => {
        activePowerSaveIds.delete(id);
      },
    },
    screen: {
      getCursorScreenPoint: () => ({ ...mockCursorScreenPoint }),
      getDisplayMatching: () => ({
        scaleFactor: 1,
        displayFrequency: mockDisplayFrequencyHz,
      }),
      getDisplayNearestPoint: () => ({
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        displayFrequency: mockDisplayFrequencyHz,
      }),
      getAllDisplays: () => [],
    },
    session: {
      fromPath: () => ({ protocol: { handle: () => {} } }),
    },
    shell: {},
    net: {},
    protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
    Tray: class {},
  },
});

const {
  DISPLAY_FRAME_INTERVAL_MAX_MS,
  DISPLAY_FRAME_INTERVAL_MIN_MS,
  desktopDaemonArgs,
  applyStartupCloseBehavior,
  armUpdateWaiterBeforeQuit,
  attachMainWindowReveal,
  createQuitLifecycle,
  formatWindowsUpdateHandoffErrorDialog,
  handleDesktopHtmlPreview,
  handleHostEventSideEffects,
  minimizeMainWindowToTray,
  buildSaveDialogOptions,
  computeMoveBounds,
  computeResizeBounds,
  createElectronSessionLogPaths,
  executeAppUpdateApplyAction,
  extractDaemonErrorInfo,
  extractSafeUpdateReleaseUrl,
  formatElectronLogLine,
  splitDaemonInvokeArgs,
  isExpectedQuietInvokeError,
  mapInBatches,
  parseDesktopCardChangedPayload,
  planAppUpdateApplyAction,
  resolveDaemonBinaryPath,
  resolveDisplayFrameIntervalMs,
  resolveSandboxUserDataDir,
  registerIpcHandlers,
  startWindowMoveDragLoop,
  startWindowResizeDragLoop,
  stopWindowDragLoop,
  validatePathJoinParts,
} = await import('./main.ts');

test('renderer veto keeps the daemon and tray usable, including after an aborted restart', async () => {
  const calls: string[] = [];
  let release!: () => void;
  const stopped = new Promise<void>(resolve => { release = resolve; });
  const beforeQuit = { preventDefault: mock.fn() };
  const closeMain = () => { calls.push('close-main'); };
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const lifecycle = createQuitLifecycle({
    quit: () => { calls.push('quit'); lifecycle.beforeQuit(beforeQuit, closeMain); },
    cleanup: async () => { calls.push('destroy-tray/stop-daemon'); await stopped; },
    exit: relaunch => { calls.push(relaunch ? 'relaunch' : 'exit'); },
  });
  const veto = { preventDefault: mock.fn() };

  lifecycle.request(true, async () => { calls.push('vetoed-installer'); });
  lifecycle.request(true);
  await flush();
  await flush();
  assert.equal(beforeQuit.preventDefault.mock.callCount(), 1); // Auxiliary windows stay open.
  assert.equal(lifecycle.closingWindows, true);
  lifecycle.onUnloadVeto(veto, () => false);
  assert.equal(veto.preventDefault.mock.callCount(), 0);
  assert.equal(lifecycle.closingWindows, false);
  assert.equal(lifecycle.committed, false);
  assert.deepEqual(calls, ['quit', 'close-main']);

  lifecycle.request(false, async () => { calls.push('handoff'); });
  await flush();
  await flush();
  lifecycle.onUnloadVeto(veto, () => true);
  assert.equal(veto.preventDefault.mock.callCount(), 1);
  assert.equal(lifecycle.committed, false);
  assert.deepEqual(calls, ['quit', 'close-main', 'quit', 'close-main']);
  lifecycle.mainClosed();
  await flush();
  assert.equal(beforeQuit.preventDefault.mock.callCount(), 2); // Second pass may now close the rest.
  const event = { preventDefault: mock.fn() };
  const finish = lifecycle.willQuit(event); // Electron emits this only after beforeunload accepted.
  await lifecycle.willQuit(event);
  assert.equal(event.preventDefault.mock.callCount(), 2);
  assert.equal(lifecycle.committed, true);
  assert.deepEqual(calls, ['quit', 'close-main', 'quit', 'close-main', 'quit', 'destroy-tray/stop-daemon']);
  release();
  await finish;
  assert.deepEqual(calls.slice(-3), ['destroy-tray/stop-daemon', 'handoff', 'exit']);
  assert.ok(!calls.includes('vetoed-installer'));
});

test('preview HEAD never requests file bytes; concurrent GET decodes the same #/% filename once', async () => {
  const url = 'flint-preview://preview-id/docs/a%23b%2525.html?previewToken=fixture';
  const calls: unknown[] = [];
  const invoke = async <T>(command: string, params?: Record<string, unknown>): Promise<T> => {
    const request = params?.request as { sessionId: string; resourcePath: string; metadataOnly: boolean };
    assert.equal(command, 'html_preview_read_resource');
    assert.equal(request.resourcePath, 'docs/a#b%25.html');
    calls.push(request.metadataOnly);
    return { ok: true, resource: { metadata: { mimeType: 'text/html' },
      dataBase64: request.metadataOnly ? null : Buffer.from('page').toString('base64') } } as T;
  };
  const [head, get] = await Promise.all(['HEAD', 'GET'].map(method =>
    handleDesktopHtmlPreview(new Request(url, { method }), invoke),
  ));
  assert.deepEqual(calls, [true, false]);
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.equal(await get.text(), 'page');
});

test('startup ask honors the decision, including cancel, without hiding a trayless window', async () => {
  const calls: string[] = [];
  const target = { hide: () => { calls.push('hide'); }, minimize: () => { calls.push('minimize'); }, isDestroyed: () => false };
  for (const choice of ['cancel', 'minimize_to_tray', 'quit'] as const) {
    await applyStartupCloseBehavior('ask', {
      ask: async () => { calls.push('ask'); return choice; },
      quit: () => { calls.push('quit'); },
      minimizeToTray: () => minimizeMainWindowToTray(target, () => null),
    });
  }
  assert.deepEqual(calls, ['ask', 'ask', 'minimize', 'ask', 'quit']);
  const ask = mock.fn(async () => 'cancel' as const);
  await applyStartupCloseBehavior('minimize_to_tray', {
    ask, quit: () => assert.fail(),
    minimizeToTray: () => minimizeMainWindowToTray(target, () => ({
      setUnreadCount() {}, getUnreadCount: () => 0, setLocale() {}, getLocale: () => 'en', destroy() {},
    })),
  });
  assert.equal(ask.mock.callCount(), 0);
  assert.equal(calls.at(-1), 'hide');
});

test('only an interactive desktop requests daemon memory maintenance', () => {
  assert.deepEqual(desktopDaemonArgs(false, false, {}, []), ['--stdio', '--memory2-maintenance']);
  assert.deepEqual(desktopDaemonArgs(true, false, {}, []), ['--stdio']);
  assert.deepEqual(desktopDaemonArgs(false, true, {}, []), ['--stdio']);
  for (const env of [{ FLINT_ELECTRON_QA_HEADLESS: '1' }, { NODE_ENV: 'test' }, { NODE_TEST_CONTEXT: 'child-v8' }]) {
    assert.deepEqual(desktopDaemonArgs(false, false, env, []), ['--stdio']);
  }
  for (const flag of ['--headless', '--headless=new']) {
    assert.deepEqual(desktopDaemonArgs(false, false, {}, [flag]), ['--stdio']);
  }
});

test('isolated Electron user data requires all Flint storage overrides', () => {
  const root = path.resolve('qa-sandbox');
  const env = {
    FLINT_ELECTRON_USER_DATA_DIR: path.join(root, 'electron'),
    FLINT_DATA_DIR: path.join(root, 'data'),
    FLINT_CONFIG_PATH: path.join(root, 'config', 'app.json'),
    FLINT_HOME_DIR: path.join(root, 'home'),
  };
  assert.equal(resolveSandboxUserDataDir({}), null);
  assert.equal(resolveSandboxUserDataDir(env), env.FLINT_ELECTRON_USER_DATA_DIR);
  for (const key of Object.keys(env)) {
    assert.throws(() => resolveSandboxUserDataDir({ ...env, [key]: 'relative' }), new RegExp(key));
  }
});

test('themes preload IPC watches only the real themes root, debounces changes and releases its owner', async () => {
  const { createDesktopHostBridge } = await import('./preload.ts');
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'flint-native-theme-watch-'));
  const previous = process.env.FLINT_DATA_DIR;
  process.env.FLINT_DATA_DIR = data;
  const sender = Object.assign(new EventEmitter(), { id: 12, isDestroyed: () => false });
  const renderer = new EventEmitter();
  const frame = { detached: false, send: (channel: string, ...args: unknown[]) => renderer.emit(channel, {}, ...args) };
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  let trusted = true;
  registerIpcHandlers({ allowsIpc: () => trusted } as unknown as Parameters<typeof registerIpcHandlers>[0]);
  const host = createDesktopHostBridge({ ipc: {
    invoke: async (channel, ...args) => handlers.get(channel)!(event, ...args),
    send: () => {},
    on: (channel, cb) => renderer.on(channel, cb),
    removeListener: (channel, cb) => renderer.off(channel, cb),
  } });
  const received = new EventEmitter();
  const next = (name: string) => once(received, name, { signal: AbortSignal.timeout(5_000) });
  let changes = 0;
  const notify = (kind: 'changed' | 'invalidated') => {
    if (kind === 'changed') changes++;
    received.emit(kind);
  };
  let stop: (() => void) | undefined;
  try {
    trusted = false;
    await assert.rejects(host.fs.watchThemes(notify), /denied/);
    assert.equal(renderer.listenerCount('flint:fs:theme-event'), 0);
    trusted = true;
    stop = await host.fs.watchThemes(notify);
    const file = path.join(data, 'themes', 'fixture.json');
    await fs.writeFile(path.join(data, 'unrelated'), 'outside');
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(changes, 0);
    let changed = next('changed');
    await fs.writeFile(file, '{}');
    await fs.writeFile(file, '{"color":1}');
    await changed;
    assert.equal(changes, 1);
    changed = next('changed');
    await fs.writeFile(file, '{"color":2}');
    await changed;
    changed = next('changed');
    await fs.unlink(file);
    await changed;
    assert.equal(changes, 3);
    const invalidated = next('invalidated');
    await fs.rename(path.join(data, 'themes'), path.join(data, 'moved-themes'));
    await invalidated;
    stop();
    assert.equal(sender.listenerCount('destroyed'), 0);
    assert.equal(renderer.listenerCount('flint:fs:theme-event'), 0);

    // Reject a symlink/junction rather than watching outside the app data root.
    const root = path.join(data, 'themes');
    const elsewhere = path.join(data, 'not-themes');
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, root, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(host.fs.watchThemes(notify));
    await fs.unlink(root);
    stop = await host.fs.watchThemes(notify);
    await fs.writeFile(file, 'queued');
    sender.emit('destroyed');
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(changes, 3);
    assert.equal(sender.listenerCount('did-start-navigation'), 0);
  } finally {
    stop?.();
    if (previous === undefined) delete process.env.FLINT_DATA_DIR;
    else process.env.FLINT_DATA_DIR = previous;
    await fs.rm(data, { recursive: true, force: true });
  }
});

test('mapInBatches bounds concurrency strictly and preserves output order', async () => {
  const items = Array.from({ length: 150 }, (_, i) => i);
  let active = 0;
  let peak = 0;

  const out = await mapInBatches(items, 64, async item => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, item % 3));
    active -= 1;
    return item * 2;
  });

  assert.equal(peak <= 64, true);
  assert.equal(peak > 1, true);
  assert.equal(out.length, 150);
  assert.equal(out[0], 0);
  assert.equal(out[149], 298);
});

test('validatePathJoinParts enforces array of strings', () => {
  assert.deepEqual(validatePathJoinParts(['a', 'b', 'c']), ['a', 'b', 'c']);
  assert.throws(() => validatePathJoinParts('not-an-array'), TypeError);
  assert.throws(() => validatePathJoinParts(['a', 42]), TypeError);
  assert.throws(() => validatePathJoinParts(null), TypeError);
});

test('buildSaveDialogOptions preserves canCreateDirectories', () => {
  const withCreate = buildSaveDialogOptions({
    title: 'Save',
    defaultPath: '/tmp/out.txt',
    canCreateDirectories: true,
    filters: [{ name: 'Text', extensions: ['txt'] }],
  });
  assert.deepEqual(withCreate.properties, ['createDirectory']);
  assert.equal(withCreate.title, 'Save');

  const withoutCreate = buildSaveDialogOptions({ title: 'Save' });
  assert.equal(withoutCreate.properties, undefined);
});

test('extractDaemonErrorInfo and isExpectedQuietInvokeError preserve structured RPC errors', () => {
  const rpcErr = new DaemonRpcError({
    code: -32001,
    message: 'External source error',
    data: { code: 'host_unavailable', detail: 'Remote unreachable', retryable: true },
  });
  const info = extractDaemonErrorInfo(rpcErr);
  assert.equal(info.code, -32001);
  assert.deepEqual(info.data, {
    code: 'host_unavailable',
    detail: 'Remote unreachable',
    retryable: true,
  });

  assert.equal(
    isExpectedQuietInvokeError('get_external_source_status', {}, info.error, info.code, info.data),
    true,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'get_config',
      { request: { path: 'x', skipRetryOnNotFound: true } },
      "Config path not found: 'x'",
    ),
    true,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'get_operation_summary',
      { request: { sessionId: 's1', operationId: 'call_123' } },
      'Operation not found: call_123',
    ),
    true,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'get_operation_summary',
      { request: { sessionId: 's1', operationId: 'call_123' } },
      'Database IO error',
    ),
    false,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'read_file_content',
      {
        request: {
          filePath: 'C:\\Users\\demo\\.flint\\personal_assistant\\workspace\\BOOTSTRAP.md',
          assistantBootstrapProbe: true,
        },
      },
      'File does not exist (os error 2)',
    ),
    true,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'get_file_metadata',
      {
        request: {
          path: 'C:\\Users\\demo\\.flint\\personal_assistant\\workspace\\BOOTSTRAP.md',
          assistantBootstrapProbe: true,
        },
      },
      'No such file or directory (os error 2)',
    ),
    true,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'get_file_metadata',
      {
        request: {
          path: '/home/user/.flint/personal_assistant/workspace/BOOTSTRAP.md',
          assistantBootstrapProbe: true,
        },
      },
      'Remote file does not exist: /home/user/.flint/personal_assistant/workspace/BOOTSTRAP.md',
    ),
    true,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'get_file_metadata',
      { request: { path: '/home/user/repo/BOOTSTRAP.md' } },
      'Remote file does not exist: /home/user/repo/BOOTSTRAP.md',
    ),
    false,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'get_file_metadata',
      { request: { path: '/abs/ENOENT/BOOTSTRAP.md', assistantBootstrapProbe: true } },
      'Failed to stat /abs/ENOENT/BOOTSTRAP.md: Permission denied (os error 13)',
    ),
    false,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'read_file_content',
      { request: { filePath: '/repo/docs/BOOTSTRAP.md' } },
      'File does not exist (os error 2)',
    ),
    false,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'read_file_content',
      {
        request: {
          filePath: 'C:\\Users\\demo\\.flint\\personal_assistant\\workspace\\BOOTSTRAP.md',
          assistantBootstrapProbe: true,
        },
      },
      'Permission denied (os error 13)',
    ),
    false,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'read_file_content',
      { request: { filePath: 'BOOTSTRAP.md', assistantBootstrapProbe: true } },
      "Failed to read file '/abs/ENOENT/BOOTSTRAP.md': Permission denied (os error 13)",
    ),
    false,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'read_file_content',
      { request: { filePath: '/project/docs/bootstrap.md', assistantBootstrapProbe: true } },
      'No such file or directory (os error 2)',
    ),
    false,
  );
  assert.equal(
    isExpectedQuietInvokeError(
      'read_file_content',
      {
        request: {
          filePath: 'C:\\Users\\demo\\.flint\\personal_assistant\\workspace\\SOUL.md',
          assistantBootstrapProbe: true,
        },
      },
      'File does not exist (os error 2)',
    ),
    false,
  );
  assert.equal(
    isExpectedQuietInvokeError('open_workspace', {}, 'Disk full'),
    false,
  );
});

test('computeResizeBounds anchors opposite edges and enforces minimum dimensions', () => {
  const start = { x: 200, y: 150, width: 400, height: 300 };

  assert.deepEqual(computeResizeBounds('SouthEast', start, 50, 40, 200, 150), {
    x: 200,
    y: 150,
    width: 450,
    height: 340,
  });

  // Shrinking from NorthWest anchors bottom-right (600, 450) and clamps at min (200, 150)
  assert.deepEqual(computeResizeBounds('NorthWest', start, 350, 250, 200, 150), {
    x: 400, // 600 - 200
    y: 300, // 450 - 150
    width: 200,
    height: 150,
  });
});

test('parseDesktopCardChangedPayload validates cardId and parses payload', () => {
  assert.equal(parseDesktopCardChangedPayload(null), null);
  assert.equal(parseDesktopCardChangedPayload({ cardId: '../evil' }), null);

  const parsed = parseDesktopCardChangedPayload({
    cardId: 'card-abc_1',
    deleted: false,
    card: { id: 'card-abc_1', title: 'Clock', visible: true, alwaysOnTop: true },
  });
  assert.deepEqual(parsed, {
    cardId: 'card-abc_1',
    deleted: false,
    card: { id: 'card-abc_1', title: 'Clock', visible: true, alwaysOnTop: true },
  });
});

test('startup bootstrap loads appearance & locale, detects Win11 acrylic, encodes/decodes arg, and syncs legacy themes without overwrite', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const {
    decodeBootstrapArg,
    encodeBootstrapArg,
    isNativeSidebarMaterialAvailable,
    loadStartupBootstrapConfig,
    syncLegacyThemesDirectory,
  } = await import('./startupBootstrap.ts');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-bootstrap-'));
  try {
    const configFile = path.join(tmpDir, 'app.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        app: { language: 'en-US' },
        appearance: { selection: 'flint-obsidian' },
      }),
      'utf8',
    );

    const cfg = loadStartupBootstrapConfig({
      configPath: configFile,
      shouldUseDarkColors: false,
      platform: 'win32',
      release: '10.0.22631',
      env: {},
    });
    assert.equal(cfg.locale, 'en-US');
    assert.equal(cfg.appearanceSelection, 'flint-obsidian');
    assert.equal(cfg.appearance.id, 'flint-prism-warm');
    assert.equal(cfg.appearance.bgPrimary, '#120f0c');
    assert.equal(cfg.showStartupWindowControls, true);
    assert.equal(cfg.nativeSidebarMaterial, false);

    fs.writeFileSync(
      configFile,
      JSON.stringify({
        app: { language: 'en-US' },
        appearance: { selection: 'system', temperature: 'cool' },
      }),
      'utf8',
    );
    const coolDark = loadStartupBootstrapConfig({
      configPath: configFile,
      shouldUseDarkColors: true,
      platform: 'win32',
      release: '10.0.22631',
      env: {},
    });
    assert.equal(coolDark.appearanceSelection, 'system');
    assert.equal(coolDark.appearance.id, 'flint-prism-obsidian');
    const coolLight = loadStartupBootstrapConfig({
      configPath: configFile,
      shouldUseDarkColors: false,
      platform: 'win32',
      release: '10.0.22631',
      env: {},
    });
    assert.equal(coolLight.appearanceSelection, 'system');
    assert.equal(coolLight.appearance.id, 'flint-prism-crystal');

    const arg = encodeBootstrapArg(cfg);
    assert.deepEqual(decodeBootstrapArg(['--other', arg]), cfg);

    assert.equal(
      isNativeSidebarMaterialAvailable({ platform: 'win32', release: '10.0.19045', env: {} }),
      false,
    );
    assert.equal(
      isNativeSidebarMaterialAvailable({
        platform: 'win32',
        release: '10.0.22621',
        env: {},
      }),
      false,
    );
    assert.equal(
      isNativeSidebarMaterialAvailable({
        platform: 'win32',
        release: '10.0.22621',
        env: { OPENBITFUN_NATIVE_WINDOW_MATERIAL: '1' },
      }),
      true,
    );
    assert.equal(
      isNativeSidebarMaterialAvailable({
        platform: 'win32',
        release: '10.0.22621',
        env: { OPENBITFUN_NATIVE_WINDOW_MATERIAL: '0' },
      }),
      false,
    );

    const legacyThemes = path.join(tmpDir, 'dev.yunmeng.flint', 'themes');
    const flintThemes = path.join(tmpDir, 'flint', 'themes');
    fs.mkdirSync(legacyThemes, { recursive: true });
    fs.mkdirSync(flintThemes, { recursive: true });
    fs.writeFileSync(path.join(legacyThemes, 'legacy.css'), '/* legacy */', 'utf8');
    fs.writeFileSync(path.join(legacyThemes, 'shared.css'), '/* old */', 'utf8');
    fs.writeFileSync(path.join(flintThemes, 'shared.css'), '/* keep-new */', 'utf8');

    const copied = syncLegacyThemesDirectory(tmpDir);
    assert.equal(copied, 1);
    assert.equal(fs.readFileSync(path.join(flintThemes, 'legacy.css'), 'utf8'), '/* legacy */');
    assert.equal(fs.readFileSync(path.join(flintThemes, 'shared.css'), 'utf8'), '/* keep-new */');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeMoveBounds preserves exact width and height across fractional DPI moves', () => {
  const start = { x: 100, y: 80, width: 1280, height: 800 };
  assert.deepEqual(computeMoveBounds(start, 37.4, -19.6), {
    x: 137,
    y: 60,
    width: 1280,
    height: 800,
  });
});

test('resolveDaemonBinaryPath honors FLINT_DAEMON_BIN and uses only the configured Cargo tree in fixed order', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-daemon-resolve-'));
  try {
    const exeName = 'flint-daemon';
    const baseDir = path.join(tmpDir, 'dist');
    const cargoTarget = path.join(tmpDir, 'cargo-target');
    const distBin = path.join(baseDir, 'bin', exeName);
    const releaseBin = path.join(cargoTarget, 'release', exeName);
    const debugBin = path.join(cargoTarget, 'debug', exeName);

    fs.mkdirSync(path.dirname(distBin), { recursive: true });
    fs.mkdirSync(path.dirname(releaseBin), { recursive: true });
    fs.mkdirSync(path.dirname(debugBin), { recursive: true });
    fs.writeFileSync(distBin, 'dist-bin');
    fs.writeFileSync(releaseBin, 'release-bin');
    fs.writeFileSync(debugBin, 'debug-bin');

    const tOld = new Date(Date.now() - 60_000);
    const tMid = new Date(Date.now() - 30_000);
    const tNew = new Date(Date.now());
    fs.utimesSync(releaseBin, tOld, tOld);
    fs.utimesSync(debugBin, tMid, tMid);
    fs.utimesSync(distBin, tNew, tNew);

    // Explicit FLINT_DAEMON_BIN always wins
    assert.equal(
      resolveDaemonBinaryPath({
        env: { FLINT_DAEMON_BIN: '/explicit/flint-daemon', CARGO_TARGET_DIR: cargoTarget },
        platform: 'linux',
        resourcesPath: path.join(tmpDir, 'missing-resources'),
        baseDir,
      }),
      '/explicit/flint-daemon',
    );

    // Even a newer staged binary cannot supersede an explicitly selected Cargo tree.
    assert.equal(
      resolveDaemonBinaryPath({
        env: { CARGO_TARGET_DIR: cargoTarget },
        platform: 'linux',
        resourcesPath: path.join(tmpDir, 'missing-resources'),
        baseDir,
      }),
      releaseBin,
    );

    // A missing explicit cache cannot fall back to the staged binary. An
    // installed shell cannot fall back to development candidates at all.
    const local = { baseDir, resourcesPath: path.join(tmpDir, 'missing-resources'), platform: 'linux' as const };
    assert.equal(resolveDaemonBinaryPath({ ...local, env: { CARGO_TARGET_DIR: path.join(tmpDir, 'absent') } }), undefined);
    assert.equal(resolveDaemonBinaryPath({ ...local, packaged: true, env: { CARGO_TARGET_DIR: cargoTarget } }), undefined);

    // Selection is stable across rebuild timestamps.
    const tNewest = new Date(Date.now() + 10_000);
    fs.utimesSync(releaseBin, tNewest, tNewest);
    assert.equal(
      resolveDaemonBinaryPath({
        env: { CARGO_TARGET_DIR: cargoTarget },
        platform: 'linux',
        resourcesPath: path.join(tmpDir, 'missing-resources'),
        baseDir,
      }),
      releaseBin,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('stage-daemon skips overwriting a newer dist/bin binary unless --force or FLINT_DAEMON_BIN is provided', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { pathToFileURL } = await import('node:url');
  const stageModuleUrl = pathToFileURL(path.resolve(import.meta.dirname, '..', 'stage-daemon.mjs')).href;
  const { runStageDaemon } = (await import(stageModuleUrl)) as {
    runStageDaemon: (options?: {
      argv?: string[];
      env?: NodeJS.ProcessEnv;
      platform?: NodeJS.Platform;
      outDir?: string;
      repoRootDir?: string;
      verify?: (bin: string) => void;
    }) => { status: 'missing' | 'skipped' | 'staged'; outPath?: string; sourcePath?: string };
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-stage-daemon-'));
  try {
    const cargoTarget = path.join(tmpDir, 'cargo-target');
    const outDir = path.join(tmpDir, 'dist', 'bin');
    const exeName = 'flint-daemon';
    const sourceBin = path.join(cargoTarget, 'release', exeName);
    const outBin = path.join(outDir, exeName);
    const verified: string[] = [];
    const verify = (bin: string) => { assert.equal(bin, outBin); verified.push(fs.readFileSync(bin, 'utf8')); };

    fs.mkdirSync(path.dirname(sourceBin), { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(sourceBin, 'older-local-build');
    fs.writeFileSync(outBin, 'newer-remote-build');

    const tOld = new Date(Date.now() - 60_000);
    const tNew = new Date(Date.now());
    fs.utimesSync(sourceBin, tOld, tOld);
    fs.utimesSync(outBin, tNew, tNew);

    // Default run protects newer dist/bin binary
    const skipped = runStageDaemon({
      argv: [],
      env: { CARGO_TARGET_DIR: cargoTarget },
      platform: 'linux',
      outDir,
      repoRootDir: tmpDir, verify,
    });
    assert.equal(skipped.status, 'skipped');
    assert.equal(fs.readFileSync(outBin, 'utf8'), 'newer-remote-build');

    // --force overrides protection
    const forced = runStageDaemon({
      argv: ['--force'],
      env: { CARGO_TARGET_DIR: cargoTarget },
      platform: 'linux',
      outDir,
      repoRootDir: tmpDir, verify,
    });
    assert.equal(forced.status, 'staged');
    assert.equal(fs.readFileSync(outBin, 'utf8'), 'older-local-build');

    // Explicit FLINT_DAEMON_BIN overrides protection even when older
    fs.writeFileSync(outBin, 'newer-remote-build-2');
    const tFuture = new Date(Date.now() + 60_000);
    fs.utimesSync(outBin, tFuture, tFuture);
    const explicit = runStageDaemon({
      argv: [],
      env: { FLINT_DAEMON_BIN: sourceBin },
      platform: 'linux',
      outDir,
      repoRootDir: tmpDir, verify,
    });
    assert.equal(explicit.status, 'staged');
    assert.deepEqual(verified, ['newer-remote-build', 'older-local-build', 'older-local-build']);
    assert.equal(fs.readFileSync(outBin, 'utf8'), 'older-local-build');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('attachMainWindowReveal shows on ready-to-show once and falls back if ready-to-show stalls', async () => {
  const { EventEmitter } = await import('node:events');

  const createMockWin = () => {
    const emitter = new EventEmitter();
    let visible = false;
    let showCount = 0;
    let maximizeCount = 0;
    let destroyed = false;
    return {
      emitter,
      get showCount() {
        return showCount;
      },
      get maximizeCount() {
        return maximizeCount;
      },
      once: (event: 'ready-to-show' | 'closed', listener: () => void) => emitter.once(event, listener),
      isDestroyed: () => destroyed,
      isVisible: () => visible,
      maximize: () => {
        maximizeCount += 1;
      },
      show: () => {
        visible = true;
        showCount += 1;
      },
      destroy: () => {
        destroyed = true;
        emitter.emit('closed');
      },
    };
  };

  // Case 1: ready-to-show fires before fallback timer
  const win1 = createMockWin();
  const triggers1: string[] = [];
  attachMainWindowReveal(win1, {
    maximized: true,
    fallbackMs: 40,
    onRevealed: trigger => triggers1.push(trigger),
  });
  win1.emitter.emit('ready-to-show');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(win1.showCount, 1);
  assert.equal(win1.maximizeCount, 1);
  assert.deepEqual(triggers1, ['ready-to-show']);

  // Case 2: ready-to-show never fires -> fallback timer reveals window
  const win2 = createMockWin();
  const triggers2: string[] = [];
  attachMainWindowReveal(win2, {
    fallbackMs: 25,
    onRevealed: trigger => triggers2.push(trigger),
  });
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.equal(win2.showCount, 1);
  assert.deepEqual(triggers2, ['fallback-timer']);

  // Case 3: hidden sandbox window stays hidden
  const win3 = createMockWin();
  attachMainWindowReveal(win3, { hidden: true, fallbackMs: 15 });
  win3.emitter.emit('ready-to-show');
  await new Promise(resolve => setTimeout(resolve, 35));
  assert.equal(win3.showCount, 0);
});

test('loadStartupBootstrapState parses host side effects from disk in a single read', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const { loadStartupBootstrapState } = await import('./startupBootstrap.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-bootstrap-state-'));
  try {
    const configPath = path.join(tmpDir, 'app.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        app: { language: 'zh-CN', prevent_sleep: true },
        system: { launch_at_login: true },
        appearance: { selection: 'flint-prism-warm' },
      }),
      'utf8',
    );
    const state = loadStartupBootstrapState({ configPath, shouldUseDarkColors: true });
    assert.equal(state.payload.locale, 'zh-CN');
    assert.equal(state.payload.appearance.id, 'flint-prism-warm');
    assert.deepEqual(state.sideEffects, {
      preventSleep: true,
      launchAtLogin: true,
      locale: 'zh-CN',
      loadedFromDisk: true,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('session log paths include webview, electron, and daemon files and format lines consistently', () => {
  const paths = createElectronSessionLogPaths({
    env: { FLINT_SESSION_LOG_DIR: path.resolve('tmp-flint-logs') },
  });
  assert.equal(path.basename(paths.webview), 'webview.log');
  assert.equal(path.basename(paths.electron), 'electron.log');
  assert.equal(path.basename(paths.daemon), 'daemon.log');
  assert.equal(
    formatElectronLogLine('electron', 'info', '[startup] app_ready (+42ms)', '2026-12-09T00:00:00.000Z'),
    '[2026-12-09T00:00:00.000Z][INFO][electron] [startup] app_ready (+42ms)\n',
  );
});

test('extractSafeUpdateReleaseUrl only accepts https GitHub release URLs', () => {
  assert.equal(
    extractSafeUpdateReleaseUrl({
      releaseUrl: 'https://github.com/YunMengXue42/flint/releases/tag/v1.0.12-preview.20261209-2',
    }),
    'https://github.com/YunMengXue42/flint/releases/tag/v1.0.12-preview.20261209-2',
  );
  assert.equal(
    extractSafeUpdateReleaseUrl({ releaseUrl: 'http://github.com/YunMengXue42/flint/releases' }),
    null,
  );
  assert.equal(
    extractSafeUpdateReleaseUrl({ releaseUrl: 'https://evil.example.com/flint.exe' }),
    null,
  );
  assert.equal(extractSafeUpdateReleaseUrl({ releaseUrl: 'javascript:alert(1)' }), null);
  assert.equal(extractSafeUpdateReleaseUrl(null), null);
});

test('buildDaemonSpawnEnv injects bundled FLASHGREP_DAEMON_BIN and OPENBITFUN_DSH_PROFILE_DIR when packaged resources exist', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-bundled-resources-'));
  try {
    const resourcesDir = path.join(tmpDir, 'resources');
    const binDir = path.join(resourcesDir, 'bin');
    const flashgrepDir = path.join(resourcesDir, 'flashgrep');
    const dshProfileDir = path.join(resourcesDir, 'resources', 'dsh-profile');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(flashgrepDir, { recursive: true });
    fs.mkdirSync(dshProfileDir, { recursive: true });

    const daemonBin = path.join(binDir, 'flint-daemon.exe');
    const flashgrepBin = path.join(flashgrepDir, 'flashgrep-x86_64-pc-windows-msvc.exe');
    fs.writeFileSync(daemonBin, 'daemon');
    fs.writeFileSync(flashgrepBin, 'flashgrep');
    fs.writeFileSync(path.join(dshProfileDir, '.openbitfun-bridge.json'), '{"profile":"openbitfun-acp"}');

    assert.equal(
      resolveBundledFlashgrepBin({
        binaryPath: daemonBin,
        resourcesPath: resourcesDir,
        platform: 'win32',
        arch: 'x64',
      }),
      flashgrepBin,
    );
    assert.equal(
      resolveBundledDshProfileDir({
        binaryPath: daemonBin,
        resourcesPath: resourcesDir,
      }),
      dshProfileDir,
    );

    const env = buildDaemonSpawnEnv({
      binaryPath: daemonBin,
      resourcesPath: resourcesDir,
      platform: 'win32',
      arch: 'x64',
      baseEnv: {},
      parentPid: 12345,
    });
    assert.equal(env.FLINT_HOST_SHELL, 'electron');
    assert.equal(env.FLINT_PARENT_PID, '12345');
    assert.equal(env.FLASHGREP_DAEMON_BIN, flashgrepBin);
    assert.equal(env.OPENBITFUN_DSH_PROFILE_DIR, dshProfileDir);

    // Explicit overrides must be respected and never overwritten
    const overrideEnv = buildDaemonSpawnEnv({
      binaryPath: daemonBin,
      resourcesPath: resourcesDir,
      platform: 'win32',
      arch: 'x64',
      baseEnv: {
        FLASHGREP_DAEMON_BIN: '/custom/flashgrep',
        OPENBITFUN_DSH_PROFILE_DIR: '/custom/dsh-profile',
      },
    });
    assert.equal(overrideEnv.FLASHGREP_DAEMON_BIN, '/custom/flashgrep');
    assert.equal(overrideEnv.OPENBITFUN_DSH_PROFILE_DIR, '/custom/dsh-profile');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('planAppUpdateApplyAction and executeAppUpdateApplyAction enforce install-mode safety and path containment', async () => {
  const stageDir = path.resolve('tmp-flint-stage');
  const setupExe = path.join(stageDir, 'Flint-1.0.12-x64-setup.exe');
  const portableExe = path.join(stageDir, 'Flint-1.0.12-x64-portable.exe');
  const macDmg = path.join(stageDir, 'Flint-1.0.12-arm64.dmg');
  const escapedExe = path.resolve(stageDir, '..', 'evil.exe');
  const releaseUrl = 'https://github.com/YunMengXue42/flint/releases/tag/v1.0.12-preview.20261209-3';
  const existingFiles = new Set([setupExe, portableExe, macDmg, escapedExe]);
  const isFileSync = (p: string) => existingFiles.has(path.resolve(p));

  // 1. unpacked-direct is strictly blocked from launching/replacing local files
  const blocked = planAppUpdateApplyAction(
    {
      installMode: 'unpacked-direct',
      stageDir,
      assetPath: setupExe,
      applyMode: 'launch-installer',
      releaseUrl,
    },
    { isFileSync },
  );
  assert.deepEqual(blocked, { kind: 'blocked-unpacked-direct', releaseUrl });

  const openedExternals: string[] = [];
  let quitCount = 0;
  await executeAppUpdateApplyAction(blocked, {
    openPath: async () => {
      throw new Error('must not open local path for unpacked-direct');
    },
    showItemInFolder: () => {
      throw new Error('must not reveal local path for unpacked-direct');
    },
    openExternal: async url => {
      openedExternals.push(url);
    },
    requestInstallerQuit: async () => {
      quitCount += 1;
    },
    warn: () => {},
  });
  assert.deepEqual(openedExternals, [releaseUrl]);
  assert.equal(quitCount, 0);

  // Unchecked/old manifests may only open the release page.
  const sha256 = 'a'.repeat(64);
  for (const checksumVerified of [undefined, false]) {
    assert.deepEqual(planAppUpdateApplyAction({ releaseUrl, staged: { stageDir,
      assetPath: setupExe, applyMode: 'launch-installer', binarySha256: sha256, checksumVerified },
    }, { isFileSync }), { kind: 'open-release-url', releaseUrl });
  }
  // Verified NSIS requests a cancellable quit; never openPath the installer.
  const installerAction = planAppUpdateApplyAction(
    {
      installMode: 'nsis',
      staged: { checksumVerified: true, binarySha256: sha256, stageDir,
      assetPath: setupExe,
      artifactKind: 'nsis-installer',
      applyMode: 'launch-installer',
      }, releaseUrl,
    },
    { isFileSync },
  );
  assert.deepEqual(installerAction, {
    kind: 'launch-installer',
    assetPath: setupExe,
    sha256,
  });

  const verified = { checksumVerified: true, binarySha256: sha256, stageDir, assetPath: setupExe,
    artifactKind: 'nsis-installer', applyMode: 'launch-installer' };
  for (const payload of [
    { staged: { ...verified, artifactKind: 'portable-exe' }, releaseUrl },
    { staged: { ...verified, applyMode: 'reveal-package' }, releaseUrl },
    { staged: verified, installMode: 'portable', releaseUrl },
  ]) assert.deepEqual(planAppUpdateApplyAction(payload, { isFileSync }), { kind: 'open-release-url', releaseUrl });
  assert.equal(planAppUpdateApplyAction({ staged: verified, __openbitfunSourceDeviceId: 'peer' }, { isFileSync }).kind, 'noop');
  const openedPaths: string[] = [];
  await executeAppUpdateApplyAction(installerAction, {
    openPath: async p => {
      openedPaths.push(p);
      return '';
    },
    showItemInFolder: () => {},
    openExternal: async () => {},
    requestInstallerQuit: async () => {
      quitCount += 1;
    },
    warn: () => {},
  });
  assert.deepEqual(openedPaths, []);
  assert.equal(quitCount, 1);

  // 3. Portable executable reveals in folder when target is not writable,
  // or plans atomic self-replace + relaunch when running from a writable portable exe
  const portableAction = planAppUpdateApplyAction(
    {
      installMode: 'portable',
      staged: { checksumVerified: true, binarySha256: sha256, stageDir,
      assetPath: portableExe,
      artifactKind: 'portable-exe',
      applyMode: 'reveal-package',
      }, releaseUrl,
    },
    { isFileSync },
  );
  assert.deepEqual(portableAction, { kind: 'reveal-package', assetPath: portableExe });

  const portableReplaceAction = planAppUpdateApplyAction(
    {
      installMode: 'portable',
      staged: { checksumVerified: true, binarySha256: sha256, stageDir,
      assetPath: portableExe,
      artifactKind: 'portable-exe',
      applyMode: 'replace-portable',
      }, releaseUrl,
    },
    { isFileSync, portableTargetExePath: 'D:\\Apps\\Flint-portable.exe' },
  );
  assert.deepEqual(portableReplaceAction, {
    kind: 'replace-portable',
    assetPath: portableExe,
    sha256,
    targetExePath: 'D:\\Apps\\Flint-portable.exe',
  });
  let portableReplaceCalls = 0;
  await executeAppUpdateApplyAction(portableReplaceAction, {
    openPath: async () => '',
    showItemInFolder: () => {
      throw new Error('should replace portable instead of revealing');
    },
    openExternal: async () => {},
    requestInstallerQuit: async () => {},
    requestPortableReplaceQuit: async (asset, digest, target) => {
      assert.equal(asset, portableExe);
      assert.equal(digest, sha256);
      assert.equal(target, 'D:\\Apps\\Flint-portable.exe');
      portableReplaceCalls += 1;
    },
  });
  assert.equal(portableReplaceCalls, 1);

  const revealedPaths: string[] = [];
  await executeAppUpdateApplyAction(portableAction, {
    openPath: async () => '',
    showItemInFolder: p => revealedPaths.push(p),
    openExternal: async () => {},
    requestInstallerQuit: async () => {
      quitCount += 1;
    },
  });
  assert.deepEqual(revealedPaths, [portableExe]);
  assert.equal(quitCount, 1);

  // 4. macOS DMG/ZIP opens package when bundle is read-only, or plans in-place .app replace + relaunch when writable
  const macZip = path.join(stageDir, 'Flint-1.0.12-mac-arm64.zip');
  existingFiles.add(macZip);
  const dmgAction = planAppUpdateApplyAction(
    {
      staged: { checksumVerified: true, binarySha256: sha256, stageDir,
      assetPath: macDmg,
      artifactKind: 'dmg',
      applyMode: 'open-package',
      }, releaseUrl,
    },
    { isFileSync },
  );
  assert.deepEqual(dmgAction, { kind: 'open-package', assetPath: macDmg });

  const macReplaceAction = planAppUpdateApplyAction(
    {
      staged: { checksumVerified: true, binarySha256: sha256, stageDir,
      assetPath: macZip,
      artifactKind: 'archive',
      applyMode: 'open-package',
      }, releaseUrl,
    },
    { isFileSync, macOsTargetAppPath: '/Applications/Flint.app' },
  );
  assert.deepEqual(macReplaceAction, {
    kind: 'replace-macos-app',
    assetPath: macZip,
    sha256,
    targetAppPath: '/Applications/Flint.app',
    artifactKind: 'archive',
  });
  let macReplaceCalls = 0;
  await executeAppUpdateApplyAction(macReplaceAction, {
    openPath: async () => {
      throw new Error('should replace macOS app instead of opening archive');
    },
    showItemInFolder: () => {},
    openExternal: async () => {},
    requestInstallerQuit: async () => {},
    requestMacOsAppReplaceQuit: async (asset, digest, target, kind) => {
      assert.equal(asset, macZip);
      assert.equal(digest, sha256);
      assert.equal(target, '/Applications/Flint.app');
      assert.equal(kind, 'archive');
      macReplaceCalls += 1;
    },
  });
  assert.equal(macReplaceCalls, 1);

  // 5. Path traversal outside stageDir is rejected and falls back to safe GitHub release URL
  const traversalAction = planAppUpdateApplyAction(
    {
      staged: { checksumVerified: true, binarySha256: sha256, stageDir,
      assetPath: escapedExe,
      applyMode: 'launch-installer',
      }, releaseUrl,
    },
    { isFileSync },
  );
  assert.deepEqual(traversalAction, { kind: 'open-release-url', releaseUrl });

  // 6. Missing file with unsafe URL becomes noop
  const noopAction = planAppUpdateApplyAction(
    {
      staged: { checksumVerified: true, binarySha256: sha256, stageDir,
      assetPath: path.join(stageDir, 'missing.exe'),
      applyMode: 'launch-installer',
      }, releaseUrl: 'https://evil.example.com/payload.exe',
    },
    { isFileSync },
  );
  assert.equal(noopAction.kind, 'noop');
});

test('Electron carries zero/custom transfer deadlines through IPC without putting them on the wire', async t => {
  const client = new FlintDaemonClient({
    binaryPath: process.execPath,
    args: ['-e', "require('node:readline').createInterface({input:process.stdin}).on('line', l => { const r=JSON.parse(l); if (r.method === 'daemon_shutdown') process.exit(); if (!r.params?.hang) console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result:r.params})); })"],
    onHostEvent: () => {},
  });
  client.start();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const cmd = 'remote_download_to_local_path';
    const invoke = (ms: number | undefined, params: Record<string, unknown>) => {
      const wire = splitDaemonInvokeArgs(cmd, {
        ...params, ...(ms !== undefined ? { __flintDaemonTimeoutMs: ms } : {}),
      });
      return client.invoke(cmd, wire.params, wire.timeoutMs);
    };
    const unlimited = invoke(0, { transferId: 'slow-download' });
    const extended = invoke(240_000, { transferId: 'long-deadline' });
    const normal = assert.rejects(invoke(undefined, { hang: true }), /120000ms/);
    const short = assert.rejects(invoke(30, { hang: true }), /30ms/);
    t.mock.timers.tick(120_001);
    await Promise.all([normal, short]);
    assert.deepEqual(await unlimited, { transferId: 'slow-download' });
    assert.deepEqual(await extended, { transferId: 'long-deadline' });
    assert.throws(() => splitDaemonInvokeArgs(cmd, { __flintDaemonTimeoutMs: -1 }), /override/);
  } finally {
    t.mock.timers.reset();
    await client.stopAndWait();
  }
});

test('stderr, structured RPC errors and session diagnostics never publish fixture credentials', async () => {
  assert.match(formatElectronLogLine('daemon', 'warn', 'task-runner: disk-full'), /task-runner: disk-full/);
  const marker = 'fixture-sensitive';
  const lines = [
    'Authorization: Bearer fixture-sensitive-one',
    'authorization: Basic fixture-sensitive-two',
    'https://fixture-sensitive-user:pw@example.invalid/health',
    '{"api_key":"fixture-sensitive-three"}',
    "accessToken='fixture-sensitive-four' password: fixture-sensitive-five",
    'secret="fixture-sensitive-six with spaces"',
    'rejected sk-proj-fixture-sensitive-seven',
    'ghp_fixture-sensitive-eight',
    'https://fixture-sensitive-' + '界'.repeat(5000) + '@example.invalid',
  ];
  const logs: string[] = [];
  const script = [
    "process.stderr.write(JSON.parse(process.env.FIXTURE_LINES).join(String.fromCharCode(10)) + String.fromCharCode(10));",
    "process.stderr.write('missing runtime' + String.fromCharCode(10));",
    "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
    "const r=JSON.parse(line); if(r.method==='daemon_shutdown') process.exit();",
    "console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,error:{code:-32,message:'Authorization: Basic fixture-sensitive-one',data:{password:'fixture-sensitive-two',diagnostic:'https://fixture-sensitive-user:pw@example.invalid',retryable:true}}})); });",
  ].join(' ');
  const client = new FlintDaemonClient({
    binaryPath: process.execPath, args: ['-e', script], env: { FIXTURE_LINES: JSON.stringify(lines) },
    onHostEvent: () => {}, onLog: (_level, msg) => logs.push(msg),
  });
  client.start();
  try {
    await assert.rejects(client.invoke('fixture'), err => {
      assert.ok(err instanceof DaemonRpcError);
      assert.ok(!err.message.includes(marker));
      assert.ok(!JSON.stringify(extractDaemonErrorInfo(err)).includes(marker));
      assert.deepEqual((err.data as Record<string, unknown>).retryable, true);
      return true;
    });
  } finally { await client.stopAndWait(); }
  assert.ok(logs.some(line => line.includes('missing runtime')));
  assert.ok(logs.some(line => /exceeded 4096/.test(line)));
  assert.ok(!logs.join('\n').includes(marker));
  for (const source of ['electron', 'webview', 'daemon'] as const) {
    for (const line of lines) {
      const result = formatElectronLogLine(source, 'warn', line);
      assert.ok(!result.includes(marker));
      assert.ok(Buffer.byteLength(result) < 4096);
    }
  }
});

test('handleHostEventSideEffects handles daemon host:// and flint://spark-pip-changed events', () => {
  activePowerSaveIds.clear();
  clipboardWrittenImages.length = 0;

  const windowCalls: string[] = [];
  let minimized = true;
  const fakeMainWindow = {
    isDestroyed: () => false,
    isMinimized: () => minimized,
    restore: () => {
      minimized = false;
      windowCalls.push('restore');
    },
    show: () => {
      windowCalls.push('show');
    },
    focus: () => {
      windowCalls.push('focus');
    },
    hide: () => {
      windowCalls.push('hide');
    },
    minimize: () => {
      minimized = true;
      windowCalls.push('minimize');
    },
    webContents: {
      openDevTools: (opts?: { mode?: string }) => {
        windowCalls.push(`devtools-open:${opts?.mode ?? ''}`);
      },
      closeDevTools: () => {
        windowCalls.push('devtools-close');
      },
    },
  } as unknown as BrowserWindow;

  const pipOpened: Array<{ label?: string; corner?: string }> = [];
  const pipClosed: string[] = [];
  const fakeWindows = {
    openAuxiliaryWindow: (opts: { label?: string; corner?: string }) => {
      pipOpened.push(opts);
      return null as unknown as never;
    },
    snapWindowToCorner: () => false,
    closeWindowByLabel: (label: string) => {
      pipClosed.push(label);
      return true;
    },
  };
  const deps = { resolveMainWindow: () => fakeMainWindow, windows: fakeWindows };

  // host://prevent-sleep-changed
  handleHostEventSideEffects({ event: 'host://prevent-sleep-changed', payload: { enabled: true } }, deps);
  assert.equal(activePowerSaveIds.size, 1);
  handleHostEventSideEffects({ event: 'host://prevent-sleep-changed', payload: { enabled: false } }, deps);
  assert.equal(activePowerSaveIds.size, 0);

  // host://window-show & host://window-hide
  handleHostEventSideEffects({ event: 'host://window-show', payload: {} }, deps);
  handleHostEventSideEffects({ event: 'host://window-hide', payload: {} }, deps);

  // host://devtools-open & host://devtools-close
  handleHostEventSideEffects({ event: 'host://devtools-open', payload: {} }, deps);
  handleHostEventSideEffects({ event: 'host://devtools-close', payload: {} }, deps);

  assert.deepEqual(windowCalls, [
    'restore',
    'show',
    'focus',
    'minimize',
    'devtools-open:detach',
    'devtools-close',
  ]);

  // host://clipboard-write-image
  const sampleBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  handleHostEventSideEffects(
    {
      event: 'host://clipboard-write-image',
      payload: { base64: sampleBytes.toString('base64'), mimeType: 'image/png' },
    },
    deps,
  );
  assert.equal(clipboardWrittenImages.length, 1);
  assert.deepEqual(clipboardWrittenImages[0], sampleBytes);

  // flint://spark-pip-changed (open & close)
  handleHostEventSideEffects(
    {
      event: 'flint://spark-pip-changed',
      payload: {
        appId: 'spark-clock',
        title: 'Clock',
        url: 'spark://spark-clock.localhost/?surface=pip',
        corner: 'tr',
        width: 360,
        height: 240,
        visible: true,
      },
    },
    deps,
  );
  assert.equal(pipOpened.length, 1);
  assert.equal(pipOpened[0]?.label, 'spark-pip');
  assert.equal(pipOpened[0]?.corner, 'tr');

  handleHostEventSideEffects({ event: 'flint://spark-pip-changed', payload: null }, deps);
  assert.deepEqual(pipClosed, ['spark-pip']);
});

test('set_prevent_sleep_enabled rolls back powerSaveBlocker and surfaces error when daemon persistence fails', async () => {
  activePowerSaveIds.clear();
  const mockWindows = {
    allowsIpc: () => true,
    getMainWindow: () => null,
    broadcastHostEvent: () => {},
    openAuxiliaryWindow: () => {},
    snapWindowToCorner: () => {},
    closeWindowByLabel: () => {},
  } as unknown as Parameters<typeof registerIpcHandlers>[0];

  // 1. Persisting true fails -> rolls back to false and returns ok: false
  const failingDaemon = {
    isRunning: () => true,
    invoke: async () => {
      throw new Error('disk full while saving app.prevent_sleep');
    },
  };
  registerIpcHandlers(mockWindows, failingDaemon);
  const invokeHandler = handlers.get(IPC_CHANNELS.TRANSPORT_INVOKE);
  assert.ok(invokeHandler, 'TRANSPORT_INVOKE handler must be registered');

  const failEnableRes = (await invokeHandler(
    {} as IpcMainInvokeEvent,
    'set_prevent_sleep_enabled',
    { request: { enabled: true } },
  )) as { ok: boolean; error?: string };
  assert.equal(failEnableRes.ok, false);
  assert.match(failEnableRes.error ?? '', /disk full/);
  assert.equal(activePowerSaveIds.size, 0, 'powerSaveBlocker must roll back to disabled');

  // 2. Persisting true succeeds -> keeps blocker active; subsequent disable failure rolls back to active
  let shouldFail = false;
  const flakyDaemon = {
    isRunning: () => true,
    invoke: async <T,>() => {
      if (shouldFail) throw new Error('config write failed');
      return null as T;
    },
  };
  registerIpcHandlers(mockWindows, flakyDaemon);
  const flakyInvoke = handlers.get(IPC_CHANNELS.TRANSPORT_INVOKE)!;

  const okEnableRes = (await flakyInvoke(
    {} as IpcMainInvokeEvent,
    'set_prevent_sleep_enabled',
    { request: { enabled: true } },
  )) as { ok: boolean; value?: unknown };
  assert.equal(okEnableRes.ok, true);
  assert.equal(activePowerSaveIds.size, 1);

  shouldFail = true;
  const failDisableRes = (await flakyInvoke(
    {} as IpcMainInvokeEvent,
    'set_prevent_sleep_enabled',
    { request: { enabled: false } },
  )) as { ok: boolean; error?: string };
  assert.equal(failDisableRes.ok, false);
  assert.match(failDisableRes.error ?? '', /config write failed/);
  assert.equal(activePowerSaveIds.size, 1, 'powerSaveBlocker must roll back to enabled');

  // Clean up blocker state for subsequent tests
  shouldFail = false;
  await flakyInvoke({} as IpcMainInvokeEvent, 'set_prevent_sleep_enabled', { request: { enabled: false } });
  assert.equal(activePowerSaveIds.size, 0);
});

test('reveal_in_explorer falls through to daemon for workspace-scoped relative paths and accepts file_path', async () => {
  const mockWindows = {
    allowsIpc: () => true,
    getMainWindow: () => null,
    broadcastHostEvent: () => {},
    openAuxiliaryWindow: () => {},
    snapWindowToCorner: () => {},
    closeWindowByLabel: () => {},
  } as unknown as Parameters<typeof registerIpcHandlers>[0];
  registerIpcHandlers(mockWindows);
  const invokeHandler = handlers.get(IPC_CHANNELS.TRANSPORT_INVOKE);
  assert.ok(invokeHandler, 'TRANSPORT_INVOKE handler must be registered');

  // Relative path with workspaceId must NOT fail locally with "Path does not exist";
  // it must fall through to the daemon (which rejects here because no daemon is running in unit test).
  const relRes = (await invokeHandler(
    {} as IpcMainInvokeEvent,
    'reveal_in_explorer',
    { request: { path: 'docs/README.md', workspaceId: 'ws-1' } },
  )) as { ok: boolean; error?: string };
  assert.equal(relRes.ok, false);
  assert.doesNotMatch(relRes.error ?? '', /Path does not exist/);

  // Missing path with snake_case file_path should be extracted (not "requires a non-empty path").
  const missingAbs = path.join(os.tmpdir(), `flint-nonexistent-${Date.now()}`);
  const absRes = (await invokeHandler(
    {} as IpcMainInvokeEvent,
    'reveal_in_explorer',
    { request: { file_path: missingAbs } },
  )) as { ok: boolean; error?: string };
  assert.equal(absRes.ok, false);
  assert.match(absRes.error ?? '', /Path does not exist/);
});

test('resolveDisplayFrameIntervalMs maps display refresh rates and clamps to [4, 16] ms', () => {
  assert.equal(DISPLAY_FRAME_INTERVAL_MIN_MS, 4);
  assert.equal(DISPLAY_FRAME_INTERVAL_MAX_MS, 16);
  assert.equal(resolveDisplayFrameIntervalMs(undefined), 16);
  assert.equal(resolveDisplayFrameIntervalMs(0), 16);
  assert.equal(resolveDisplayFrameIntervalMs(-60), 16);
  assert.equal(resolveDisplayFrameIntervalMs(Number.NaN), 16);
  assert.equal(resolveDisplayFrameIntervalMs(Number.POSITIVE_INFINITY), 16);
  assert.equal(resolveDisplayFrameIntervalMs(30), 16);
  assert.equal(resolveDisplayFrameIntervalMs(60), 16);
  assert.equal(resolveDisplayFrameIntervalMs(75), 13);
  assert.equal(resolveDisplayFrameIntervalMs(120), 8);
  assert.equal(resolveDisplayFrameIntervalMs(144), 6);
  assert.equal(resolveDisplayFrameIntervalMs(165), 6);
  assert.equal(resolveDisplayFrameIntervalMs(240), 4);
  assert.equal(resolveDisplayFrameIntervalMs(360), 4);
});

test('startWindowMoveDragLoop and startWindowResizeDragLoop adapt timer cadence to high-refresh displays and skip redundant setBounds', (t) => {
  const scheduledDelays: number[] = [];
  const scheduledCallbacks: Array<() => void> = [];
  const clearedHandles = new Set<unknown>();
  let nextHandleId = 1;

  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    mockDisplayFrequencyHz = 60;
    mockCursorScreenPoint = { x: 200, y: 200 };
  });

  globalThis.setTimeout = ((fn: () => void, delay?: number) => {
    const handle = { id: nextHandleId++ } as unknown as NodeJS.Timeout;
    scheduledDelays.push(delay ?? 0);
    scheduledCallbacks.push(() => {
      if (!clearedHandles.has(handle)) {
        fn();
      }
    });
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: unknown) => {
    clearedHandles.add(handle);
  }) as unknown as typeof clearTimeout;

  const createDragWindow = () => {
    const emitter = new EventEmitter();
    const boundsHistory: Array<{ x: number; y: number; width: number; height: number }> = [];
    let currentBounds = { x: 100, y: 100, width: 1000, height: 700 };
    return {
      emitter,
      boundsHistory,
      once: (event: string, listener: () => void) => emitter.once(event, listener),
      removeListener: (event: string, listener: () => void) => emitter.removeListener(event, listener),
      isDestroyed: () => false,
      isFullScreen: () => false,
      isMaximized: () => false,
      isResizable: () => true,
      getBounds: () => ({ ...currentBounds }),
      getNormalBounds: () => ({ ...currentBounds }),
      getMinimumSize: () => [800, 600] as [number, number],
      setBounds: (next: { x: number; y: number; width: number; height: number }) => {
        currentBounds = { ...next };
        boundsHistory.push({ ...next });
      },
    };
  };

  // Move drag starts on a 165Hz display (6ms cadence), then moves onto a 240Hz display (4ms cadence).
  mockDisplayFrequencyHz = 165;
  mockCursorScreenPoint = { x: 200, y: 200 };
  const moveWin = createDragWindow();
  startWindowMoveDragLoop(moveWin as unknown as BrowserWindow);
  assert.equal(scheduledDelays[0], 6);

  // Stationary cursor skips redundant setBounds while still re-arming timer.
  scheduledCallbacks[0]!();
  assert.equal(moveWin.boundsHistory.length, 0);
  assert.equal(scheduledDelays[1], 6);

  // Moving cursor onto a 240Hz display updates bounds and adapts next tick to 4ms.
  mockDisplayFrequencyHz = 240;
  mockCursorScreenPoint = { x: 240, y: 215 };
  scheduledCallbacks[1]!();
  assert.deepEqual(moveWin.boundsHistory, [{ x: 140, y: 115, width: 1000, height: 700 }]);
  assert.equal(scheduledDelays[2], 4);

  // Stopping the drag clears pending timer so no further work executes.
  stopWindowDragLoop(moveWin as unknown as BrowserWindow);
  scheduledCallbacks[2]!();
  assert.equal(scheduledDelays.length, 3);

  // Resize drag uses the active display's refresh cadence (144Hz -> 6ms) and enforces minimum size.
  scheduledDelays.length = 0;
  scheduledCallbacks.length = 0;
  mockDisplayFrequencyHz = 144;
  mockCursorScreenPoint = { x: 1100, y: 800 };
  const resizeWin = createDragWindow();
  startWindowResizeDragLoop(resizeWin as unknown as BrowserWindow, 'SouthEast');
  assert.equal(scheduledDelays[0], 6);

  mockCursorScreenPoint = { x: 1180, y: 850 };
  scheduledCallbacks[0]!();
  assert.deepEqual(resizeWin.boundsHistory, [{ x: 100, y: 100, width: 1080, height: 750 }]);
  assert.equal(scheduledDelays[1], 6);

  // Blur stops the active drag loop cleanly.
  resizeWin.emitter.emit('blur');
  scheduledCallbacks[1]!();
  assert.equal(scheduledDelays.length, 2);
});

test('will-quit arms the hard-exit watchdog and never disarms it while cleanup hangs', async () => {
  const calls: string[] = [];
  const watchdog = {
    arm: (reason?: string) => calls.push(`arm:${reason ?? ''}`),
    disarm: () => calls.push('disarm'),
  };
  const lifecycle = createQuitLifecycle({
    quit: () => {},
    // Never settles — exactly the zombie scenario from the 2026-12-17 incident.
    cleanup: () => new Promise<void>(() => {}),
    exit: () => calls.push('exit'),
    watchdog,
    log: message => calls.push(`log:${message}`),
  });
  const event = { preventDefault: mock.fn() };
  void lifecycle.willQuit(event);
  await Promise.resolve();
  assert.equal(event.preventDefault.mock.callCount(), 1);
  assert.equal(lifecycle.committed, true);
  assert.ok(calls.includes('arm:will-quit cleanup committed'), calls.join('|'));
  assert.ok(calls.some(c => c.includes('will-quit received; shutdown committed')));
  assert.ok(!calls.includes('disarm'), 'the watchdog must stay armed while the chain is hung');
  assert.ok(
    !calls.includes('exit'),
    'a hung cleanup never reaches host.exit; the watchdog owns the forced exit',
  );

  // Re-entry must not re-arm the watchdog or re-run cleanup.
  await lifecycle.willQuit({ preventDefault: mock.fn() });
  assert.equal(calls.filter(c => c.startsWith('arm:')).length, 1);
});

test('a settled shutdown logs every stage and reaches exit; a failed handoff still exits', async () => {
  const run = async (handoff?: () => Promise<void>): Promise<{ calls: string[]; logs: string[] }> => {
    const calls: string[] = [];
    const logs: string[] = [];
    const lifecycle = createQuitLifecycle({
      quit: () => {},
      cleanup: async () => { calls.push('cleanup'); },
      exit: restart => { calls.push(`exit:${restart}`); },
      log: message => logs.push(message),
    });
    lifecycle.request(false, handoff);
    await new Promise(resolve => setImmediate(resolve));
    await lifecycle.willQuit({ preventDefault: mock.fn() });
    return { calls, logs };
  };

  const healthy = await run(async () => {});
  assert.deepEqual(healthy.calls, ['cleanup', 'exit:false']);
  assert.ok(healthy.logs.some(l => l.includes('host cleanup settled; running post-exit handoff')));
  assert.ok(healthy.logs.some(l => l.includes('exiting (restart=false)')));

  const failing = await run(async () => { throw new Error('installer waiter died'); });
  assert.deepEqual(failing.calls, ['cleanup', 'exit:false'], 'handoff failure must not skip the exit');
  assert.ok(failing.logs.some(l => l.includes('shutdown or post-exit handoff failed') && l.includes('installer waiter died')));
  assert.ok(failing.logs.some(l => l.includes('exiting (restart=false)')));

  // A restart request is preserved through the whole shutdown chain.
  const calls: string[] = [];
  const lifecycle = createQuitLifecycle({
    quit: () => {},
    cleanup: async () => {},
    exit: restart => { calls.push(`exit:${restart}`); },
  });
  lifecycle.request(true, async () => {});
  await new Promise(resolve => setImmediate(resolve));
  await lifecycle.willQuit({ preventDefault: mock.fn() });
  assert.deepEqual(calls, ['exit:true']);
});

test('a hung or crashed renderer cannot hold quit hostage: bounded retry then destroy fallback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stageMs = 1_000;
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));

  // Scenario 1: crashed renderer -> retry, then destroy-crashed removes it.
  const stages1: string[] = [];
  let destroyed1 = false;
  let closeCalls1 = 0;
  const win1 = {
    isDestroyed: () => destroyed1,
    webContents: { isCrashed: () => true },
    destroy: () => { destroyed1 = true; },
  };
  const lifecycle1 = createQuitLifecycle({
    quit: () => {},
    cleanup: async () => {},
    exit: () => {},
    mainCloseStallMs: stageMs,
    onMainCloseStall: (closeMain, stage) => {
      if (stage === 'retry') closeMain();
      if (stage === 'destroy-crashed') win1.destroy();
      stages1.push(stage);
    },
  });
  lifecycle1.beforeQuit({ preventDefault: mock.fn() }, () => { closeCalls1 += 1; });
  await flush();
  assert.equal(closeCalls1, 1, 'before-quit must attempt the close immediately');
  t.mock.timers.tick(stageMs - 1);
  assert.deepEqual(stages1, []);
  t.mock.timers.tick(1);
  assert.deepEqual(stages1, ['retry']);
  assert.equal(closeCalls1, 2, 'the retry stage re-issues the close');
  t.mock.timers.tick(stageMs);
  assert.deepEqual(stages1, ['retry', 'destroy-crashed']);
  assert.equal(destroyed1, true, 'a crashed renderer is destroyed at stage two');

  // Scenario 2: the window closes in time -> no fallback stage may fire.
  const stages2: string[] = [];
  const lifecycle2 = createQuitLifecycle({
    quit: () => {},
    cleanup: async () => {},
    exit: () => {},
    mainCloseStallMs: stageMs,
    onMainCloseStall: (_closeMain, stage) => { stages2.push(stage); },
  });
  lifecycle2.beforeQuit({ preventDefault: mock.fn() }, () => {});
  lifecycle2.mainClosed();
  t.mock.timers.tick(stageMs * 10);
  assert.deepEqual(stages2, []);

  // Scenario 3: the user cancels the quit -> the fallback timer is cancelled.
  const stages3: string[] = [];
  const lifecycle3 = createQuitLifecycle({
    quit: () => {},
    cleanup: async () => {},
    exit: () => {},
    mainCloseStallMs: stageMs,
    onMainCloseStall: (_closeMain, stage) => { stages3.push(stage); },
  });
  lifecycle3.beforeQuit({ preventDefault: mock.fn() }, () => {});
  lifecycle3.onUnloadVeto({ preventDefault: mock.fn() }, () => false);
  t.mock.timers.tick(stageMs * 10);
  assert.deepEqual(stages3, []);
});

test('armUpdateWaiterBeforeQuit aborts loudly on failure and deduplicates concurrent triggers', async () => {
  // 1) Failure must NOT quit the app; it shows an error dialog, resets in-flight state, and broadcasts abort.
  let inFlight = false;
  let armedPid: number | null = null;
  let quitCalls = 0;
  const abortedReasons: string[] = [];
  const dialogErrors: string[] = [];

  const failedOk = await armUpdateWaiterBeforeQuit({
    isInFlight: () => inFlight,
    setInFlight: active => { inFlight = active; },
    setArmedWaiterPid: pid => { armedPid = pid; },
    armWaiter: async () => { throw new Error('receipt timeout'); },
    requestQuit: () => { quitCalls += 1; },
    showErrorDialog: async err => { dialogErrors.push(err instanceof Error ? err.message : String(err)); },
    broadcastAborted: reason => { abortedReasons.push(reason); },
  });
  assert.equal(failedOk, false);
  assert.equal(inFlight, false, 'in-flight flag must reset after failure so user can retry');
  assert.equal(armedPid, null);
  assert.equal(quitCalls, 0, 'handoff failure must not silently quit the app');
  assert.deepEqual(dialogErrors, ['receipt timeout']);
  assert.deepEqual(abortedReasons, ['handoff-failed']);

  // 2) Success arms PID and requests quit; duplicate calls while in-flight are ignored.
  let armCalls = 0;
  const okFirst = await armUpdateWaiterBeforeQuit({
    isInFlight: () => inFlight,
    setInFlight: active => { inFlight = active; },
    setArmedWaiterPid: pid => { armedPid = pid; },
    armWaiter: async () => {
      armCalls += 1;
      return 4242;
    },
    requestQuit: () => { quitCalls += 1; },
    showErrorDialog: async () => { throw new Error('should not show dialog on success'); },
    broadcastAborted: reason => { abortedReasons.push(reason); },
  });
  assert.equal(okFirst, true);
  assert.equal(inFlight, true);
  assert.equal(armedPid, 4242);
  assert.equal(quitCalls, 1);

  const okDuplicate = await armUpdateWaiterBeforeQuit({
    isInFlight: () => inFlight,
    setInFlight: active => { inFlight = active; },
    setArmedWaiterPid: pid => { armedPid = pid; },
    armWaiter: async () => {
      armCalls += 1;
      return 9999;
    },
    requestQuit: () => { quitCalls += 1; },
    showErrorDialog: async () => {},
    broadcastAborted: reason => { abortedReasons.push(reason); },
  });
  assert.equal(okDuplicate, false);
  assert.equal(armCalls, 1, 'duplicate update trigger must not spawn a second waiter');
  assert.equal(armedPid, 4242);
  assert.equal(quitCalls, 1);

  // 3) Localized error dialog copy preserves diagnostic details and log path.
  const zhCopy = formatWindowsUpdateHandoffErrorDialog(new Error('boom'), 'C:\\logs\\update-handoff.log', 'zh-CN');
  assert.ok(zhCopy.detail.includes('boom') && zhCopy.detail.includes('C:\\logs\\update-handoff.log'));
  const enCopy = formatWindowsUpdateHandoffErrorDialog('boom-en', 'C:\\logs\\update-handoff.log', 'en-US');
  assert.ok(enCopy.detail.includes('boom-en') && enCopy.detail.includes('C:\\logs\\update-handoff.log'));
});

test('CLIPBOARD_PASTE delegates to event.sender.paste and guards destroyed senders', async () => {
  const { createDesktopHostBridge } = await import('./preload.ts');
  registerIpcHandlers({ allowsIpc: () => true } as unknown as Parameters<typeof registerIpcHandlers>[0]);
  const pasteHandler = handlers.get(IPC_CHANNELS.CLIPBOARD_PASTE);
  assert.equal(typeof pasteHandler, 'function');

  let pasteCalls = 0;
  let destroyed = false;
  const sender = {
    isDestroyed: () => destroyed,
    paste: () => {
      pasteCalls += 1;
    },
  };
  const event = { sender } as unknown as IpcMainInvokeEvent;

  const host = createDesktopHostBridge({
    ipc: {
      invoke: async (channel, ...args) => handlers.get(channel)!(event, ...args),
      send: () => {},
      on: () => {},
      removeListener: () => {},
    },
  });

  assert.equal(await host.clipboard.paste(), true);
  assert.equal(pasteCalls, 1);

  destroyed = true;
  assert.equal(await pasteHandler!(event), false);
  assert.equal(pasteCalls, 1);

  assert.equal(await pasteHandler!({} as unknown as IpcMainInvokeEvent), false);
  assert.equal(pasteCalls, 1);
});
