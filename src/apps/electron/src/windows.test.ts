import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock, type TestContext } from 'node:test';
import { IPC_CHANNELS } from './protocol.ts';

class MockWebContents extends EventEmitter {
  destroyed = false;
  mainFrame = { url: 'flint://app/index.html', send: (channel: string, ...args: unknown[]) => this.send(channel, ...args) };
  sent: Array<{ channel: string; args: unknown[] }> = [];
  windowOpenHandler: ((details: { url: string }) => { action: 'deny' }) | null = null;

  isDestroyed(): boolean {
    return this.destroyed;
  }

  send(channel: string, ...args: unknown[]): void {
    this.sent.push({ channel, args });
  }

  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void {
    this.windowOpenHandler = handler;
  }
}

class MockBrowserWindow extends EventEmitter {
  static instances: MockBrowserWindow[] = [];
  options: Record<string, unknown>;
  webContents = new MockWebContents();
  destroyed = false;
  visible = false;
  focused = false;
  alwaysOnTop = false;
  minimized = false;
  title = '';
  bounds = { x: 100, y: 100, width: 440, height: 270 };
  loadedUrls: string[] = [];
  loadedFiles: string[] = [];

  constructor(options: Record<string, unknown> = {}) {
    super();
    this.options = options;
    this.title = typeof options.title === 'string' ? options.title : '';
    if (typeof options.width === 'number') this.bounds.width = options.width;
    if (typeof options.height === 'number') this.bounds.height = options.height;
    MockBrowserWindow.instances.push(this);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  destroy(): void {
    this.destroyed = true;
    this.webContents.destroyed = true;
    this.emit('closed');
  }

  close(): void {
    this.destroy();
  }

  show(): void {
    this.visible = true;
  }

  hide(): void {
    this.visible = false;
    this.focused = false;
  }

  focus(): void {
    this.focused = true;
  }

  isVisible(): boolean {
    return this.visible;
  }

  isFocused(): boolean {
    return this.focused;
  }

  isMinimized(): boolean {
    return this.minimized;
  }

  restore(): void {
    this.minimized = false;
  }

  isAlwaysOnTop(): boolean {
    return this.alwaysOnTop;
  }

  setAlwaysOnTop(flag: boolean): void {
    this.alwaysOnTop = flag;
  }

  getTitle(): string {
    return this.title;
  }

  setTitle(t: string): void {
    this.title = t;
  }

  getBounds() {
    return { ...this.bounds };
  }

  setContentSize(width: number, height: number): void {
    this.bounds.width = width;
    this.bounds.height = height;
  }

  setPosition(x: number, y: number): void {
    this.bounds.x = x;
    this.bounds.y = y;
  }

  async loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url);
  }

  async loadFile(filePath: string): Promise<void> {
    this.loadedFiles.push(filePath);
  }
}

const registeredSchemes: unknown[] = [];
const protocolHandlers = new Map<string, (req: Request) => Promise<Response>>();
const openedExternalUrls: string[] = [];
let mockDisplayFrequencyHz: number | undefined = 60;
mock.module('electron', {
  namedExports: {
    BrowserWindow: MockBrowserWindow,
    net: {
      fetch: async (url: string) => new Response(`fetched:${url}`, { status: 200 }),
    },
    protocol: {
      registerSchemesAsPrivileged: (schemes: unknown[]) => {
        registeredSchemes.push(...schemes);
      },
      handle: (scheme: string, handler: (req: Request) => Promise<Response>) => {
        protocolHandlers.set(scheme, handler);
      },
    },
    screen: {
      getDisplayMatching: () => ({
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        displayFrequency: mockDisplayFrequencyHz,
      }),
    },
    shell: {
      openExternal: async (url: string) => {
        openedExternalUrls.push(url);
      },
    },
  },
});

const {
  DISPLAY_FRAME_INTERVAL_MAX_MS,
  DISPLAY_FRAME_INTERVAL_MIN_MS,
  FlintWindowManager,
  createFlintAppProtocolHandler,
  handleFlintAppProtocolRequest,
  handleFlintPreviewProtocolRequest,
  handleSparkProtocolRequest,
  isInternalWindowUrl,
  registerFlintAppSchemePrivileges,
  resolveActiveWorkbenchIndexPath,
  resolveDevRendererUrl,
  resolveDisplayFrameIntervalMs,
  resolveRendererDistIndexPath,
  resolveSafeChildPath,
  resolveWindowFrameIntervalMs,
  resetWindowCachesForTests,
  resolveSparksRootDir,
  resolveUiTrack,
  splitAsarArchivePath,
} = await import('./windows.ts');

test('preview script permission comes only from the session, including HEAD and direct navigations', async () => {
  for (const enabled of [false, true]) {
    const res = await handleFlintPreviewProtocolRequest(new Request(
      'flint-preview://fixture/index.html?allowScripts=true', { method: 'HEAD' }
    ), { daemonInvoke: async <T,>(_cmd: string, args?: Record<string, unknown>) => {
      assert.equal((args?.request as { metadataOnly: boolean }).metadataOnly, true);
      return { ok: true, resource: { metadata: { mimeType: 'text/html', scriptsAllowed: enabled } } } as T;
    } });
    const policy = res.headers.get('content-security-policy')!;
    assert.match(policy, enabled ? /sandbox allow-scripts;/ : /sandbox;/);
    assert.match(policy, /connect-src 'none'/);
    assert.doesNotMatch(policy.split('frame-ancestors')[0], /https?:|wss?:|allow-same-origin/);
  }
  const win = new MockBrowserWindow();
  const manager = new FlintWindowManager('/fixture/preload.js');
  manager.registerMainWindow(win as unknown as Electron.BrowserWindow);
  for (const target of ['https://unused.invalid/', 'flint-preview://other/site.html', 'flint-preview://fixture/page.html']) {
    let prevented = false;
    win.webContents.emit('will-frame-navigate', {
      url: target, frame: { url: 'flint-preview://fixture/index.html' }, preventDefault() { prevented = true; },
    });
    assert.equal(prevented, !target.startsWith('flint-preview://fixture/'));
  }
});

test('app protocol rejects directory links without SPA fallback or a pathname re-open', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-resources-'));
  try {
    const dir = path.join(tmp, 'dist');
    const outside = path.join(tmp, 'other');
    fs.mkdirSync(dir); fs.mkdirSync(outside);
    const index = path.join(dir, 'index.html');
    fs.writeFileSync(index, 'fixture');
    fs.writeFileSync(path.join(outside, 'fixture.js'), 'outside');
    fs.symlinkSync(outside, path.join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const resource of ['linked/fixture.js', 'linked/missing-route']) {
      for (const method of ['GET','HEAD']) {
        const res = await handleFlintAppProtocolRequest(new Request('flint://app/' + resource, { method }), { distIndexPath: index });
        assert.equal(res.status, 403);
      }
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('registerFlintAppSchemePrivileges registers flint, spark, and flint-preview', () => {
  registeredSchemes.length = 0;
  registerFlintAppSchemePrivileges();
  const names = registeredSchemes.map(s => (s as { scheme: string }).scheme);
  assert.deepEqual(names, ['flint', 'spark', 'flint-preview']);
});

test('origin isolation: external URLs omit preload and are excluded from broadcastHostEvent', () => {
  MockBrowserWindow.instances.length = 0;
  const manager = new FlintWindowManager('/abs/preload.js');

  assert.equal(isInternalWindowUrl('flint://app/index.html'), true);
  assert.equal(isInternalWindowUrl('spark://my-app.localhost/?surface=pip'), true);
  assert.equal(isInternalWindowUrl('flint-preview://sess-1/index.html'), true);
  assert.equal(isInternalWindowUrl('http://localhost:1422/', 'http://localhost:1422'), true);
  assert.equal(isInternalWindowUrl('https://example.com/page', 'http://localhost:1422'), false);
  assert.equal(isInternalWindowUrl('http://127.0.0.1:9999/', 'http://localhost:1422'), false);

  const internalOpts = manager.buildWindowOptions('aux-int', 'auxiliary', {
    label: 'aux-int',
    url: 'spark://demo.localhost/',
  });
  // A Spark is an internal resource, not a privileged shell document.
  assert.equal(internalOpts.webPreferences?.preload, undefined);
  assert.equal(internalOpts.webPreferences?.sandbox, true);

  const externalOpts = manager.buildWindowOptions('aux-ext', 'auxiliary', {
    label: 'aux-ext',
    url: 'https://example.com/auth',
  });
  assert.equal(externalOpts.webPreferences?.preload, undefined);

  const mainWin = new MockBrowserWindow();
  manager.registerMainWindow(mainWin as unknown as Electron.BrowserWindow);

  manager.openAuxiliaryWindow({
    label: 'ext-browser',
    url: 'https://example.com/',
  });
  const extWin = MockBrowserWindow.instances.at(-1)!;
  assert.equal(extWin.options.webPreferences && (extWin.options.webPreferences as { preload?: string }).preload, undefined);

  manager.broadcastHostEvent({ event: 'config://changed', payload: { path: 'x' } });
  assert.equal(
    mainWin.webContents.sent.some(m => m.channel === IPC_CHANNELS.TRANSPORT_EVENT),
    true,
  );
  assert.equal(
    extWin.webContents.sent.some(m => m.channel === IPC_CHANNELS.TRANSPORT_EVENT),
    false,
  );

  // Re-opening same label as internal must destroy external window instead of reusing it.
  manager.openAuxiliaryWindow({
    label: 'ext-browser',
    url: 'spark://demo.localhost/',
  });
  assert.equal(extWin.isDestroyed(), true);
});

const pipOptions = {
  label: 'spark-pip',
  kind: 'spark-pip',
  url: 'spark://timer.localhost/?surface=pip',
} as const;

// Each invocation gets its own promise, even for repeated loads of the same URL.
function controlPipLoads(t: TestContext) {
  const loads: Array<{ resolve: () => void; reject: (reason: Error) => void }> = [];
  t.mock.method(MockBrowserWindow.prototype, 'loadURL', function (this: MockBrowserWindow, url: string) {
    this.loadedUrls.push(url);
    return new Promise<void>((resolve, reject) => loads.push({ resolve, reject }));
  });
  return loads;
}

test('spark-pip clamps bounds, stays hidden and retires the window on initial load failure', async t => {
  const loads = controlPipLoads(t);
  const manager = new FlintWindowManager('/abs/preload.js');
  const opened = manager.openAuxiliaryWindow({ ...pipOptions, width: 50, height: 2000 });
  const win = MockBrowserWindow.instances.at(-1)!;
  assert.equal(win.bounds.width, 280);
  assert.equal(win.bounds.height, 640);
  assert.equal(win.alwaysOnTop, true);
  win.emit('ready-to-show');
  win.webContents.emit('did-finish-load');
  assert.equal(win.visible, false);

  loads[0].reject(new Error('navigation failed'));
  await assert.rejects(Promise.resolve(opened), /navigation failed/);
  assert.equal(win.isDestroyed(), true);
  assert.equal(manager.getWindowByLabel('spark-pip'), null);
});

test('spark-pip reuse waits for its own load before reveal and retires a failed replacement', async t => {
  const loads = controlPipLoads(t);
  const manager = new FlintWindowManager('/abs/preload.js');
  const opened = manager.openAuxiliaryWindow(pipOptions);
  const win = MockBrowserWindow.instances.at(-1)!;
  loads[0].resolve();
  assert.equal((await opened).focused, true);

  const url = 'spark://other.localhost/?surface=pip';
  const reused = manager.openAuxiliaryWindow({ ...pipOptions, url, focus: false });
  assert.equal(MockBrowserWindow.instances.at(-1), win);
  assert.equal(win.visible, false);
  loads[1].resolve();
  const summary = await reused;
  assert.equal(summary.visible, true);
  assert.equal(summary.focused, false);
  assert.deepEqual(win.loadedUrls, [pipOptions.url, url]);

  const failed = manager.openAuxiliaryWindow(pipOptions);
  assert.equal(win.visible, false);
  loads[2].reject(new Error('replacement failed'));
  await assert.rejects(Promise.resolve(failed), /replacement failed/);
  assert.equal(win.isDestroyed(), true);
  assert.equal(manager.getWindowByLabel('spark-pip'), null);
});

test('spark-pip same-URL supersession ignores stale success before and stale failure after the winner', async t => {
  const loads = controlPipLoads(t);
  const manager = new FlintWindowManager('/abs/preload.js');
  const first = manager.openAuxiliaryWindow(pipOptions);
  const win = MockBrowserWindow.instances.at(-1)!;
  const second = manager.openAuxiliaryWindow(pipOptions);
  const winner = manager.openAuxiliaryWindow({ ...pipOptions, focus: false });
  await Promise.all([
    assert.rejects(Promise.resolve(first), /superseded/),
    assert.rejects(Promise.resolve(second), /superseded/),
  ]);

  loads[0].resolve();
  win.webContents.emit('did-finish-load');
  await Promise.resolve();
  assert.equal(win.visible, false);
  loads[2].resolve();
  assert.equal((await winner).visible, true);
  loads[1].reject(new Error('stale failure'));
  win.webContents.emit('did-fail-load', {}, -105, 'failed', pipOptions.url, true);
  await Promise.resolve();
  assert.equal(manager.getWindowByLabel('spark-pip'), win);
  assert.equal(win.visible, true);
  assert.equal(win.focused, false);
});

test('closing a pending spark-pip cancels open without waiting for navigation', async t => {
  const loads = controlPipLoads(t);
  const manager = new FlintWindowManager('/abs/preload.js');
  const pending = manager.openAuxiliaryWindow(pipOptions);
  const closed = MockBrowserWindow.instances.at(-1)!;
  manager.closeWindowByLabel(pipOptions.label);
  await assert.rejects(Promise.resolve(pending), /closed/);
  const replacement = manager.openAuxiliaryWindow(pipOptions);
  loads[1].resolve();
  assert.equal((await replacement).visible, true);
  loads[0].resolve();
  await Promise.resolve();
  assert.equal(closed.visible, false);
  assert.notEqual(manager.getWindowByLabel('spark-pip'), closed);
});

test('non-PiP opens and reuses still return synchronous summaries', () => {
  const manager = new FlintWindowManager('/abs/preload.js');
  const options = { label: 'ordinary', kind: 'auxiliary', url: 'https://example.com/' } as const;
  assert.equal(manager.openAuxiliaryWindow(options).label, 'ordinary');
  assert.equal(manager.openAuxiliaryWindow(options).visible, true);
});

test('resize events are coalesced and timer is cleared on closed', async () => {
  const manager = new FlintWindowManager('/abs/preload.js');
  const win = new MockBrowserWindow();
  manager.registerMainWindow(win as unknown as Electron.BrowserWindow, false);

  assert.equal(manager.isWindowDecorated(win as unknown as Electron.BrowserWindow), false);
  manager.setWindowDecorations(win as unknown as Electron.BrowserWindow, true);
  assert.equal(manager.isWindowDecorated(win as unknown as Electron.BrowserWindow), true);

  for (let i = 0; i < 10; i += 1) {
    win.emit('resize');
  }
  await new Promise(resolve => setTimeout(resolve, 40));
  const resizeMsgs = win.webContents.sent.filter(m => m.channel === IPC_CHANNELS.WINDOW_EVENT_RESIZED);
  assert.equal(resizeMsgs.length, 1);

  // Resize followed immediately by close must not send after destroy
  win.emit('resize');
  win.destroy();
  await new Promise(resolve => setTimeout(resolve, 40));
  const afterCloseMsgs = win.webContents.sent.filter(m => m.channel === IPC_CHANNELS.WINDOW_EVENT_RESIZED);
  assert.equal(afterCloseMsgs.length, 1);
});

test('flint:// protocol handler blocks path traversal with 403 and serves dist assets', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-app-proto-'));
  try {
    const distDir = path.join(tempDir, 'dist');
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    const distIndex = path.join(distDir, 'index.html');
    fs.writeFileSync(distIndex, '<html><body>Flint</body></html>', 'utf8');
    fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log(1)', 'utf8');
    fs.writeFileSync(path.join(tempDir, 'secret.txt'), 'TOP_SECRET', 'utf8');

    const okRes = await handleFlintAppProtocolRequest(
      new Request('flint://app/assets/app.js'),
      { distIndexPath: distIndex },
    );
    assert.equal(okRes.status, 200);
    assert.equal(await okRes.text(), 'console.log(1)');

    const spaFallback = await handleFlintAppProtocolRequest(
      new Request('flint://app/settings/general'),
      { distIndexPath: distIndex },
    );
    assert.equal(spaFallback.status, 200);
    assert.match(await spaFallback.text(), /Flint/);

    const missingAsset = await handleFlintAppProtocolRequest(
      new Request('flint://app/assets/missing.js'),
      { distIndexPath: distIndex },
    );
    assert.equal(missingAsset.status, 404);

    for (const badReq of [
      { url: 'flint://app/../secret.txt', method: 'GET' } as unknown as Request,
      { url: 'flint://app/%2e%2e/secret.txt', method: 'GET' } as unknown as Request,
      { url: 'flint://app/assets/../../secret.txt', method: 'GET' } as unknown as Request,
      { url: 'flint://app/assets/..\\..\\secret.txt', method: 'GET' } as unknown as Request,
    ]) {
      const res = await handleFlintAppProtocolRequest(badReq, {
        distIndexPath: distIndex,
      });
      assert.equal(res.status, 403, `Expected 403 for ${badReq.url}`);
    }

    assert.equal(resolveSafeChildPath(distDir, '../secret.txt'), null);
    assert.equal(resolveSafeChildPath(distDir, 'assets\\app.js'), null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('spark:// protocol handler serves isolated spark HTML/assets and blocks private files & traversal with 403', async () => {
  const sparksRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-sparks-proto-'));
  try {
    const appDir = path.join(sparksRoot, 'my-spark');
    fs.mkdirSync(path.join(appDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'compiled.html'),
      '<!doctype html><html><body>Spark OK</body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(appDir, 'assets', 'icon.svg'), '<svg></svg>', 'utf8');
    fs.writeFileSync(path.join(appDir, 'storage.json'), '{"secret":1}', 'utf8');
    fs.writeFileSync(path.join(appDir, 'data.db'), 'sqlite', 'utf8');

    const htmlRes = await handleSparkProtocolRequest(
      new Request('spark://my-spark.localhost/?surface=pip'),
      { sparksRoot },
    );
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Spark OK/);
    const defaultCsp = htmlRes.headers.get('content-security-policy') ?? '';
    assert.match(defaultCsp, /frame-ancestors/);
    assert.match(defaultCsp, /connect-src 'self';/);
    assert.doesNotMatch(defaultCsp.split('frame-ancestors')[0], /https?:|wss?:|unsafe-eval/);

    const readPolicy = async (record: unknown) => {
      fs.writeFileSync(path.join(appDir, 'spark.json'), JSON.stringify(record));
      const res = await handleSparkProtocolRequest(new Request('spark://my-spark.localhost/'), { sparksRoot });
      assert.equal(res.status, 200);
      return res.headers.get('content-security-policy')!.split('frame-ancestors')[0];
    };
    const permitted = await readPolicy({ permissions: { net: { allow: ['images.example.invalid'] } } });
    assert.match(permitted, /connect-src 'self' https:\/\/images\.example\.invalid:\*/);
    assert.match(permitted, /img-src [^;]*https:\/\/\*\.images\.example\.invalid:\*/);
    for (const record of [
      { permissions: { net: { allow: 'bad' } } },
      { permissions: { net: { allow: ['example.invalid; invalid'] } } },
      { runtime_profile: 'unknown', permissions: { net: { allow: ['*'] } } },
    ]) assert.doesNotMatch(await readPolicy(record), /https?:|wss?:/);

    const assetRes = await handleSparkProtocolRequest(
      new Request('spark://my-spark.localhost/assets/icon.svg'),
      { sparksRoot },
    );
    assert.equal(assetRes.status, 200);
    assert.equal(await assetRes.text(), '<svg></svg>');

    // The host-generated record, not a tag in the document, sets market CSP.
    fs.writeFileSync(path.join(appDir, 'spark.json'), JSON.stringify({ runtime_profile: 'market_strict' }));
    const reviewed = await handleSparkProtocolRequest(new Request('spark://my-spark.localhost/'), { sparksRoot });
    assert.equal(reviewed.status, 200);
    const policy = reviewed.headers.get('content-security-policy') ?? '';
    assert.match(policy, /connect-src 'none'/);
    assert.match(policy, /worker-src 'none'/);
    assert.doesNotMatch(policy, /unsafe-eval/);

    for (const blockedUrl of [
      'spark://my-spark.localhost/data.db',
      'spark://my-spark.localhost/storage.json',
      'spark://my-spark.localhost/assets/../storage.json',
      'spark://my-spark.localhost/assets/%2e%2e/data.db',
    ]) {
      const res = await handleSparkProtocolRequest(new Request(blockedUrl), { sparksRoot });
      assert.equal(res.status, 403, `Expected 403 for ${blockedUrl}`);
    }

    const postRes = await handleSparkProtocolRequest(
      new Request('spark://my-spark.localhost/', { method: 'POST' }),
      { sparksRoot },
    );
    assert.equal(postRes.status, 405);
  } finally {
    fs.rmSync(sparksRoot, { recursive: true, force: true });
  }
});

test('spark:// rejects linked path components, including the Spark directory and HTML fallback', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spark-resource-boundary-'));
  try {
    const sparksRoot = path.join(root, 'sparks');
    const assets = path.join(sparksRoot, 'demo', 'assets');
    const sibling = path.join(root, 'sibling');
    fs.mkdirSync(assets, { recursive: true });
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, 'example.txt'), 'fixture');
    fs.writeFileSync(path.join(sibling, 'compiled.html'), '<p>fixture</p>');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(sibling, path.join(assets, 'nested'), linkType);
    fs.symlinkSync(sibling, path.join(sparksRoot, 'linked'), linkType);
    let daemonReads = 0;
    const options = { sparksRoot, daemonInvoke: async () => { daemonReads++; throw new Error('unexpected fallback'); } };
    for (const method of ['HEAD', 'GET']) {
      for (const url of ['spark://demo.localhost/assets/nested/example.txt',
        'spark://linked.localhost/', 'spark://linked.localhost/health']) {
        const response = await handleSparkProtocolRequest(new Request(url, { method }), options);
        assert.equal(response.status, 403, `${method} ${url}`);
      }
    }
    assert.equal(daemonReads, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('spark:// and flint:// handlers serve one-time migration pages with validated spark ids', async () => {
  const sparksRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-sparks-migrate-'));
  try {
    // Spark frame page: carries the isolated origin storage key, exposes no app data.
    const frameRes = await handleSparkProtocolRequest(
      new Request('spark://my-spark.localhost/__flint-migrate-frame'),
      { sparksRoot },
    );
    assert.equal(frameRes.status, 200);
    const frameHtml = await frameRes.text();
    assert.match(frameHtml, /data-flint-migration-frame="my-spark"/);
    assert.doesNotMatch(frameHtml, /Spark OK/);
    assert.match(frameRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);

    // Invalid spark ids are rejected on the migration frame path.
    const badFrameRes = await handleSparkProtocolRequest(
      new Request('spark://..%2Fdata.localhost/__flint-migrate-frame'),
      { sparksRoot },
    );
    assert.equal(badFrameRes.status, 404);

    // flint://app host page embeds the spark migration frame.
    const hostRes = await handleFlintAppProtocolRequest(
      new Request('flint://app/__flint-migrate-host?spark=my-spark'),
      { sparksRoot, distIndexPath: path.join(sparksRoot, 'missing-index.html') },
    );
    assert.equal(hostRes.status, 200);
    const hostHtml = await hostRes.text();
    assert.match(hostHtml, /<iframe[^>]*src="spark:\/\/my-spark\.localhost\/__flint-migrate-frame"/);

    // Missing/invalid spark query falls through to normal app-shell handling.
    const noSparkRes = await handleFlintAppProtocolRequest(
      new Request('flint://app/__flint-migrate-host'),
      { sparksRoot, distIndexPath: path.join(sparksRoot, 'missing-index.html') },
    );
    assert.notEqual(noSparkRes.status, 200);
    assert.doesNotMatch(await noSparkRes.text(), /__flint-migrate-frame/);

    const badSparkRes = await handleFlintAppProtocolRequest(
      new Request('flint://app/__flint-migrate-host?spark=..%2Fsecret'),
      { sparksRoot, distIndexPath: path.join(sparksRoot, 'missing-index.html') },
    );
    assert.doesNotMatch(await badSparkRes.text(), /__flint-migrate-frame/);
  } finally {
    fs.rmSync(sparksRoot, { recursive: true, force: true });
  }
});

test('flint-preview:// protocol handler proxies daemon resources and blocks path traversal with 403', async () => {
  const calls: Array<{ cmd: string; params?: Record<string, unknown> }> = [];
  const daemonInvoke = async <T>(cmd: string, params?: Record<string, unknown>): Promise<T> => {
    calls.push({ cmd, params });
    return {
      ok: true,
      resource: {
        metadata: { mimeType: 'text/html' },
        dataBase64: Buffer.from('<h1>Preview</h1>', 'utf8').toString('base64'),
      },
    } as T;
  };

  const okRes = await handleFlintPreviewProtocolRequest(
    new Request('flint-preview://sess-abc/docs/index.html?previewToken=tok123'),
    { daemonInvoke },
  );
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), '<h1>Preview</h1>');
  const csp = okRes.headers.get('content-security-policy')!;
  assert.match(csp, /script-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /(?:^|; )sandbox;/);
  assert.doesNotMatch(csp.split('frame-ancestors')[0], /https?:|wss?:|allow-same-origin/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'html_preview_read_resource');

  for (const badReq of [
    { url: 'flint-preview://sess-abc/../../etc/passwd', method: 'GET' } as unknown as Request,
    { url: 'flint-preview://sess-abc/%2e%2e/secret.txt', method: 'GET' } as unknown as Request,
    { url: 'flint-preview://sess-abc/..\\secret.txt', method: 'GET' } as unknown as Request,
  ]) {
    const res = await handleFlintPreviewProtocolRequest(badReq, { daemonInvoke });
    assert.equal(res.status, 403, `Expected 403 for ${badReq.url}`);
  }
});

test('resolveSparksRootDir prefers data/sparks and falls back to legacy sparks when only legacy exists', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-sparks-root-'));
  try {
    const env = { FLINT_DATA_DIR: tempRoot } as NodeJS.ProcessEnv;
    // Neither exists -> canonical data/sparks
    assert.equal(resolveSparksRootDir(env), path.join(tempRoot, 'data', 'sparks'));

    // Only legacy exists -> falls back to legacy sparks
    fs.mkdirSync(path.join(tempRoot, 'sparks'), { recursive: true });
    assert.equal(resolveSparksRootDir(env), path.join(tempRoot, 'sparks'));

    // Both exist -> canonical data/sparks wins
    fs.mkdirSync(path.join(tempRoot, 'data', 'sparks'), { recursive: true });
    assert.equal(resolveSparksRootDir(env), path.join(tempRoot, 'data', 'sparks'));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('resolveActiveWorkbenchIndexPath serves confirmed revision when allowWorkbenchRevision is enabled', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-workbench-'));
  try {
    const env = { FLINT_DATA_DIR: tempRoot } as NodeJS.ProcessEnv;
    assert.equal(resolveActiveWorkbenchIndexPath(env), null);

    const revDir = path.join(tempRoot, 'data', 'frontend-workbench', 'revisions', 'rev-42');
    fs.mkdirSync(revDir, { recursive: true });
    fs.writeFileSync(path.join(revDir, 'index.html'), '<html>Workbench Rev 42</html>', 'utf8');
    fs.writeFileSync(
      path.join(tempRoot, 'data', 'frontend-workbench', 'state.json'),
      JSON.stringify({ schemaVersion: 2, activeRevision: 'rev-42' }),
      'utf8',
    );

    const resolved = resolveActiveWorkbenchIndexPath(env);
    assert.equal(resolved, path.join(revDir, 'index.html'));

    const res = await handleFlintAppProtocolRequest(new Request('flint://app/index.html'), {
      allowWorkbenchRevision: true,
      env,
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '<html>Workbench Rev 42</html>');

    // Stale bundled-* snapshots from another shell/version must NOT override Electron's own dist.
    const bundledDir = path.join(tempRoot, 'data', 'frontend-workbench', 'revisions', 'bundled-deadbeef');
    fs.mkdirSync(bundledDir, { recursive: true });
    fs.writeFileSync(path.join(bundledDir, 'index.html'), '<html>Stale Bundled</html>', 'utf8');
    fs.writeFileSync(
      path.join(tempRoot, 'data', 'frontend-workbench', 'state.json'),
      JSON.stringify({ schemaVersion: 2, bundledRevision: 'bundled-deadbeef', activeRevision: 'bundled-deadbeef' }),
      'utf8',
    );
    assert.equal(resolveActiveWorkbenchIndexPath(env), null);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('will-navigate blocks non-internal URLs in internal windows and opens http/https/mailto externally', () => {
  MockBrowserWindow.instances.length = 0;
  openedExternalUrls.length = 0;
  const manager = new FlintWindowManager('/abs/preload.js');

  const mainWin = new MockBrowserWindow();
  manager.registerMainWindow(mainWin as unknown as Electron.BrowserWindow);

  const emitWillNavigate = (win: MockBrowserWindow, url: string): boolean => {
    let prevented = false;
    win.webContents.emit(
      'will-navigate',
      {
        preventDefault: () => {
          prevented = true;
        },
      },
      url,
    );
    return prevented;
  };

  // Only shell documents can navigate the privileged main frame.
  assert.equal(emitWillNavigate(mainWin, 'flint://app/settings'), false);
  assert.equal(emitWillNavigate(mainWin, 'spark://demo.localhost/'), true);
  assert.deepEqual(openedExternalUrls, []);

  // External http/https/mailto are prevented in-app and routed to shell.openExternal
  assert.equal(emitWillNavigate(mainWin, 'https://example.com/docs'), true);
  assert.equal(emitWillNavigate(mainWin, 'http://example.com/blog'), true);
  assert.equal(emitWillNavigate(mainWin, 'mailto:support@example.com'), true);
  assert.deepEqual(openedExternalUrls, [
    'https://example.com/docs',
    'http://example.com/blog',
    'mailto:support@example.com',
  ]);

  // Dangerous non-http protocols are blocked without calling shell.openExternal
  assert.equal(emitWillNavigate(mainWin, 'file:///etc/passwd'), true);
  assert.equal(emitWillNavigate(mainWin, 'javascript:alert(1)'), true);
  assert.equal(openedExternalUrls.length, 3);

  // External auxiliary windows can navigate freely without triggering the internal guard
  manager.openAuxiliaryWindow({
    label: 'ext-oauth',
    url: 'https://example.com/login',
  });
  const extWin = MockBrowserWindow.instances.at(-1)!;
  assert.equal(emitWillNavigate(extWin, 'https://idp.example.com/callback'), false);
  assert.equal(openedExternalUrls.length, 3);
});

test('FLINT_UI_NEXT dual-track resolution, dev URL priority, and workbench hijack bypass', async t => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-ui-track-'));
  try {
    // 1) Precedence: CLI > env > config/ui-track.json > legacy default
    assert.equal(resolveUiTrack({}, [], tempRoot), 'legacy');
    assert.equal(resolveUiTrack({ FLINT_UI_NEXT: '1' }, [], tempRoot), 'next');
    assert.equal(resolveUiTrack({ FLINT_UI_NEXT: '1' }, ['--ui-legacy'], tempRoot), 'legacy');
    assert.equal(resolveUiTrack({ FLINT_UI_NEXT: '0' }, ['--ui-next'], tempRoot), 'next');

    fs.mkdirSync(path.join(tempRoot, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(tempRoot, 'config', 'ui-track.json'),
      JSON.stringify({ track: 'next' }),
      'utf8',
    );
    assert.equal(resolveUiTrack({}, [], tempRoot), 'next');
    assert.equal(resolveUiTrack({ FLINT_UI_NEXT: '0' }, [], tempRoot), 'legacy');

    // 2) Dev renderer URL & internal origin check for port 1423
    assert.equal(
      resolveDevRendererUrl('next', {
        FLINT_RENDERER_URL: 'http://localhost:1422',
        FLINT_UI_NEXT_URL: 'http://localhost:1423',
      }),
      'http://localhost:1423',
    );
    assert.equal(
      isInternalWindowUrl('http://localhost:1423/', undefined, 'http://localhost:1423'),
      true,
    );

    // 3) Even when an active legacy frontend-workbench revision exists AND allowWorkbenchRevision=true,
    // uiTrack='next' MUST bypass workbench revision and serve web-ui-next dist.
    const revDir = path.join(tempRoot, 'data', 'frontend-workbench', 'revisions', 'rev-hijack');
    fs.mkdirSync(revDir, { recursive: true });
    fs.writeFileSync(path.join(revDir, 'index.html'), '<html>Legacy Workbench Hijack</html>', 'utf8');
    fs.writeFileSync(
      path.join(tempRoot, 'data', 'frontend-workbench', 'state.json'),
      JSON.stringify({ schemaVersion: 2, activeRevision: 'rev-hijack' }),
      'utf8',
    );

    const resources = path.join(tempRoot, 'resources');
    const nextDist = path.join(resources, 'web-ui-next', 'dist');
    const nextDistIndex = path.join(nextDist, 'index.html');
    const nextDocument = '<html>Next renderer</html>';
    fs.mkdirSync(nextDist, { recursive: true });
    fs.writeFileSync(nextDistIndex, nextDocument, 'utf8');
    const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
    resetWindowCachesForTests();
    t.after(() => {
      if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources);
      else Reflect.deleteProperty(process, 'resourcesPath');
      resetWindowCachesForTests();
    });
    assert.equal(resolveRendererDistIndexPath('next'), nextDistIndex);

    const res = await handleFlintAppProtocolRequest(new Request('flint://app/index.html'), {
      uiTrack: 'next',
      allowWorkbenchRevision: true,
      env: { FLINT_DATA_DIR: tempRoot } as NodeJS.ProcessEnv,
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(!body.includes('Legacy Workbench Hijack'));
    assert.equal(body, nextDocument);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('attachAuxiliaryWindowReveal falls back when ready-to-show stalls and cancels on close', async () => {
  const { attachAuxiliaryWindowReveal } = await import('./windows.ts');
  const win = new MockBrowserWindow();
  let beforeShowCalls = 0;
  attachAuxiliaryWindowReveal(win as unknown as Electron.BrowserWindow, {
    fallbackMs: 25,
    beforeShow: () => {
      beforeShowCalls += 1;
    },
  });
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.equal(win.visible, true);
  assert.equal(win.focused, true);
  assert.equal(beforeShowCalls, 1);

  // Closing before reveal must cancel fallback timer without showing
  const closedWin = new MockBrowserWindow();
  attachAuxiliaryWindowReveal(closedWin as unknown as Electron.BrowserWindow, {
    fallbackMs: 25,
  });
  closedWin.destroy();
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.equal(closedWin.visible, false);
});

test('document navigation pins both positive and negative workbench lookups', async () => {
  let probes = 0;
  const handler = createFlintAppProtocolHandler({ allowWorkbenchRevision: true }, () => {
    probes++;
    return probes === 1 ? null : path.resolve('missing-revision', 'index.html');
  });
  for (let nav = 1; nav <= 2; nav++) {
    await handler(new Request('flint://app/index.html'));
    await Promise.all(Array.from({ length: 300 }, (_, i) => handler(new Request('flint://app/assets/' + i + '.js'))));
    assert.equal(probes, nav);
  }
});

test('sameLocalFileIdentity tolerates Windows libuv lstat dev=0n while enforcing ino/size/mtimeNs', async () => {
  const { sameLocalFileIdentity } = await import('./windows.ts');
  const lstatWin = { dev: 0n, ino: 1125899907134064n, size: 30859n, mtimeNs: 1796901061000000000n };
  const openedWin = { dev: 1346253263n, ino: 1125899907134064n, size: 30859n, mtimeNs: 1796901061000000000n };
  assert.equal(sameLocalFileIdentity(lstatWin, openedWin, 'win32'), true);
  assert.equal(sameLocalFileIdentity(lstatWin, { ...openedWin, ino: 999n }, 'win32'), false);
  assert.equal(sameLocalFileIdentity(lstatWin, { ...openedWin, size: 30860n }, 'win32'), false);
  assert.equal(sameLocalFileIdentity(lstatWin, { ...openedWin, mtimeNs: 1n }, 'win32'), false);
  assert.equal(sameLocalFileIdentity({ ...lstatWin, ino: 0n }, { ...openedWin, ino: 0n }, 'win32'), false);
  assert.equal(sameLocalFileIdentity(lstatWin, openedWin, 'linux'), false);
});

test('resolveDisplayFrameIntervalMs and resize coalescing adapt to high-refresh displays', (t) => {
  assert.equal(DISPLAY_FRAME_INTERVAL_MIN_MS, 4);
  assert.equal(DISPLAY_FRAME_INTERVAL_MAX_MS, 16);
  assert.equal(resolveDisplayFrameIntervalMs(undefined), 16);
  assert.equal(resolveDisplayFrameIntervalMs(0), 16);
  assert.equal(resolveDisplayFrameIntervalMs(-120), 16);
  assert.equal(resolveDisplayFrameIntervalMs(Number.NaN), 16);
  assert.equal(resolveDisplayFrameIntervalMs(60), 16);
  assert.equal(resolveDisplayFrameIntervalMs(120), 8);
  assert.equal(resolveDisplayFrameIntervalMs(144), 6);
  assert.equal(resolveDisplayFrameIntervalMs(165), 6);
  assert.equal(resolveDisplayFrameIntervalMs(240), 4);
  assert.equal(resolveDisplayFrameIntervalMs(360), 4);

  const scheduledDelays: number[] = [];
  const scheduledCallbacks: Array<() => void> = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  t.after(() => {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    mockDisplayFrequencyHz = 60;
  });

  globalThis.setTimeout = ((fn: () => void, delay?: number) => {
    scheduledDelays.push(delay ?? 0);
    scheduledCallbacks.push(fn);
    return { id: scheduledDelays.length } as unknown as NodeJS.Timeout;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = (() => {}) as unknown as typeof clearTimeout;

  const manager = new FlintWindowManager('/abs/preload.js');
  const win = new MockBrowserWindow();
  manager.registerMainWindow(win as unknown as Electron.BrowserWindow, false);

  // 165Hz display -> 6ms resize coalescing interval
  mockDisplayFrequencyHz = 165;
  assert.equal(resolveWindowFrameIntervalMs(win as unknown as Electron.BrowserWindow), 6);
  win.emit('resize');
  win.emit('resize');
  assert.deepEqual(scheduledDelays, [6]);
  scheduledCallbacks[0]!();
  assert.equal(
    win.webContents.sent.filter(m => m.channel === IPC_CHANNELS.WINDOW_EVENT_RESIZED).length,
    1,
  );

  // Moving to a 240Hz display drops coalescing interval to 4ms floor
  mockDisplayFrequencyHz = 240;
  win.emit('resize');
  assert.deepEqual(scheduledDelays, [6, 4]);
  scheduledCallbacks[1]!();
  assert.equal(
    win.webContents.sent.filter(m => m.channel === IPC_CHANNELS.WINDOW_EVENT_RESIZED).length,
    2,
  );

  // Missing refresh rate falls back safely to 16ms
  mockDisplayFrequencyHz = undefined;
  win.emit('resize');
  assert.deepEqual(scheduledDelays, [6, 4, 16]);
  win.destroy();
});

test('ASAR renderer resolution, static serving, SPA fallback, and traversal guards work cleanly', async t => {
  // 1) splitAsarArchivePath handles Windows/POSIX paths and rejects non-asar directories
  assert.deepEqual(
    splitAsarArchivePath('C:\\Program Files\\Flint\\resources\\app.asar\\web-ui\\dist\\index.html', path.win32),
    {
      archivePath: 'C:\\Program Files\\Flint\\resources\\app.asar',
      innerPath: 'web-ui/dist/index.html',
    },
  );
  assert.deepEqual(
    splitAsarArchivePath('/Applications/Flint.app/Contents/Resources/app.asar/web-ui-next/dist', path.posix),
    {
      archivePath: '/Applications/Flint.app/Contents/Resources/app.asar',
      innerPath: 'web-ui-next/dist',
    },
  );
  assert.equal(splitAsarArchivePath('/tmp/plain/web-ui/dist/index.html', path.posix), null);
  assert.equal(splitAsarArchivePath('/tmp/.asar/web-ui/dist/index.html', path.posix), null);

  // 2) Packaged app.asar takes priority over loose version.json dir while keeping legacy loose fallback
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flint-asar-protocol-'));
  const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  t.after(() => {
    if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources);
    else Reflect.deleteProperty(process, 'resourcesPath');
    resetWindowCachesForTests();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const resources = path.join(tempRoot, 'resources');
  const asarRoot = path.join(resources, 'app.asar');
  const webUiDist = path.join(asarRoot, 'web-ui', 'dist');
  const webUiNextDist = path.join(asarRoot, 'web-ui-next', 'dist');
  fs.mkdirSync(path.join(webUiDist, 'assets'), { recursive: true });
  fs.mkdirSync(webUiNextDist, { recursive: true });
  fs.mkdirSync(path.join(resources, 'web-ui', 'dist'), { recursive: true });
  // Only version.json remains loose outside app.asar for Rust flint-daemon
  fs.writeFileSync(path.join(resources, 'web-ui', 'dist', 'version.json'), '{"gitCommit":"abc123"}', 'utf8');
  // Sibling secret inside app.asar (outside web-ui/dist) must never be reachable via traversal
  fs.writeFileSync(path.join(asarRoot, 'package.json'), '{"name":"secret-app-meta"}', 'utf8');
  fs.writeFileSync(path.join(webUiDist, 'index.html'), '<!doctype html><html><body>ASAR Legacy</body></html>', 'utf8');
  fs.writeFileSync(path.join(webUiDist, 'assets', 'app.js'), 'console.log("asar-ok");', 'utf8');
  fs.writeFileSync(path.join(webUiNextDist, 'index.html'), '<!doctype html><html><body>ASAR Next</body></html>', 'utf8');

  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
  resetWindowCachesForTests();

  assert.equal(resolveRendererDistIndexPath('legacy'), path.join(webUiDist, 'index.html'));
  assert.equal(resolveRendererDistIndexPath('next'), path.join(webUiNextDist, 'index.html'));

  // 3) GET, HEAD, MIME, SPA fallback, and 404 inside app.asar
  const indexRes = await handleFlintAppProtocolRequest(new Request('flint://app/index.html'));
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type') ?? '', /^text\/html/);
  assert.ok((await indexRes.text()).includes('ASAR Legacy'));

  const headRes = await handleFlintAppProtocolRequest(new Request('flint://app/assets/app.js', { method: 'HEAD' }));
  assert.equal(headRes.status, 200);
  assert.match(headRes.headers.get('content-type') ?? '', /javascript/);
  assert.equal(await headRes.text(), '');

  const jsRes = await handleFlintAppProtocolRequest(new Request('flint://app/assets/app.js'));
  assert.equal(jsRes.status, 200);
  assert.equal(await jsRes.text(), 'console.log("asar-ok");');

  const spaRes = await handleFlintAppProtocolRequest(new Request('flint://app/settings/updates'));
  assert.equal(spaRes.status, 200);
  assert.ok((await spaRes.text()).includes('ASAR Legacy'));

  const missingAssetRes = await handleFlintAppProtocolRequest(new Request('flint://app/assets/does-not-exist.js'));
  assert.equal(missingAssetRes.status, 404);

  // 4) Traversal escapes out of web-ui/dist inside app.asar must never leak app.asar/package.json
  // WHATWG Request normalizes bare `/../package.json` to `/package.json` (which must 404 inside web-ui/dist).
  const normalizedRes = await handleFlintAppProtocolRequest(new Request('flint://app/../package.json'));
  assert.equal(normalizedRes.status, 404);
  assert.ok(!(await normalizedRes.text()).includes('secret-app-meta'));

  for (const evil of [
    'flint://app/../package.json',
    'flint://app/%2e%2e/package.json',
    'flint://app/%2e%2e/%2e%2e/package.json',
    'flint://app/assets/../../../package.json',
    'flint://app/%2e%2e%5cpackage.json',
  ]) {
    const res = await handleFlintAppProtocolRequest({
      url: evil,
      method: 'GET',
      headers: new Headers(),
    } as unknown as Request);
    assert.equal(res.status, 403, `expected 403 for ${evil}`);
  }

  // 5) Symlinked app.asar archive must be rejected with 403
  const linkedResources = path.join(tempRoot, 'linked-resources');
  fs.mkdirSync(linkedResources, { recursive: true });
  const linkedAsar = path.join(linkedResources, 'app.asar');
  fs.symlinkSync(asarRoot, linkedAsar, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedRes = await handleFlintAppProtocolRequest(new Request('flint://app/index.html'), {
    distIndexPath: path.join(linkedAsar, 'web-ui', 'dist', 'index.html'),
  });
  assert.equal(linkedRes.status, 403);
});


