import assert from 'node:assert/strict';
import path from 'node:path';
import test, { mock } from 'node:test';
import {
  buildDaemonSpawnEnv,
  DaemonRpcError,
  resolveBundledDshProfileDir,
  resolveBundledFlashgrepBin,
} from './daemonClient.ts';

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
    clipboard: {},
    dialog: {},
    ipcMain: { handle: () => {}, on: () => {} },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu: () => {} },
    nativeImage: {},
    nativeTheme: { shouldUseDarkColors: false },
    Notification: { isSupported: () => false },
    powerSaveBlocker: { isStarted: () => false, start: () => 1, stop: () => {} },
    screen: {
      getDisplayMatching: () => ({ scaleFactor: 1 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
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
  attachMainWindowReveal,
  buildSaveDialogOptions,
  computeMoveBounds,
  computeResizeBounds,
  createElectronSessionLogPaths,
  executeAppUpdateApplyAction,
  extractDaemonErrorInfo,
  extractSafeUpdateReleaseUrl,
  formatElectronLogLine,
  isExpectedQuietInvokeError,
  mapInBatches,
  parseDesktopCardChangedPayload,
  planAppUpdateApplyAction,
  resolveDaemonBinaryPath,
  resolveSandboxUserDataDir,
  validatePathJoinParts,
} = await import('./main.ts');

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
    assert.equal(cfg.appearance.id, 'flint-obsidian');
    assert.equal(cfg.appearance.bgPrimary, '#171614');
    assert.equal(cfg.showStartupWindowControls, true);
    assert.equal(cfg.nativeSidebarMaterial, false);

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

test('resolveDaemonBinaryPath honors FLINT_DAEMON_BIN and otherwise prefers newest binary across dist/bin and Cargo targets', async () => {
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

    // Newer dist/bin wins over older Cargo release/debug
    assert.equal(
      resolveDaemonBinaryPath({
        env: { CARGO_TARGET_DIR: cargoTarget },
        platform: 'linux',
        resourcesPath: path.join(tmpDir, 'missing-resources'),
        baseDir,
      }),
      distBin,
    );

    // When Cargo release is rebuilt newer than dist/bin, Cargo release wins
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
    quitApp: () => {
      quitCount += 1;
    },
    warn: () => {},
  });
  assert.deepEqual(openedExternals, [releaseUrl]);
  assert.equal(quitCount, 0);

  // 2. NSIS installer launches and quits cleanly
  const installerAction = planAppUpdateApplyAction(
    {
      installMode: 'nsis',
      stageDir,
      assetPath: setupExe,
      artifactKind: 'nsis-installer',
      applyMode: 'launch-installer',
      releaseUrl,
    },
    { isFileSync },
  );
  assert.deepEqual(installerAction, {
    kind: 'launch-installer',
    assetPath: setupExe,
    shouldQuit: true,
  });

  const openedPaths: string[] = [];
  await executeAppUpdateApplyAction(installerAction, {
    openPath: async p => {
      openedPaths.push(p);
      return '';
    },
    showItemInFolder: () => {},
    openExternal: async () => {},
    quitApp: () => {
      quitCount += 1;
    },
    warn: () => {},
  });
  assert.deepEqual(openedPaths, [setupExe]);
  assert.equal(quitCount, 1);

  // 3. Portable executable reveals in folder without force-quitting
  const portableAction = planAppUpdateApplyAction(
    {
      installMode: 'portable',
      stageDir,
      assetPath: portableExe,
      artifactKind: 'portable-exe',
      applyMode: 'reveal-package',
      releaseUrl,
    },
    { isFileSync },
  );
  assert.deepEqual(portableAction, { kind: 'reveal-package', assetPath: portableExe });

  const revealedPaths: string[] = [];
  await executeAppUpdateApplyAction(portableAction, {
    openPath: async () => '',
    showItemInFolder: p => revealedPaths.push(p),
    openExternal: async () => {},
    quitApp: () => {
      quitCount += 1;
    },
  });
  assert.deepEqual(revealedPaths, [portableExe]);
  assert.equal(quitCount, 1);

  // 4. macOS DMG opens package directly
  const dmgAction = planAppUpdateApplyAction(
    {
      stageDir,
      assetPath: macDmg,
      artifactKind: 'dmg',
      applyMode: 'open-package',
      releaseUrl,
    },
    { isFileSync },
  );
  assert.deepEqual(dmgAction, { kind: 'open-package', assetPath: macDmg });

  // 5. Path traversal outside stageDir is rejected and falls back to safe GitHub release URL
  const traversalAction = planAppUpdateApplyAction(
    {
      stageDir,
      assetPath: escapedExe,
      applyMode: 'launch-installer',
      releaseUrl,
    },
    { isFileSync },
  );
  assert.deepEqual(traversalAction, { kind: 'open-release-url', releaseUrl });

  // 6. Missing file with unsafe URL becomes noop
  const noopAction = planAppUpdateApplyAction(
    {
      stageDir,
      assetPath: path.join(stageDir, 'missing.exe'),
      applyMode: 'launch-installer',
      releaseUrl: 'https://evil.example.com/payload.exe',
    },
    { isFileSync },
  );
  assert.equal(noopAction.kind, 'noop');
});
